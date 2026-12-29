import { Injectable, Inject, Optional } from '@nestjs/common';
import { AbstractEngine } from './abstract-engine';
import { IEngine } from './engine.interface';
import { Session } from 'generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConnectorRegistry } from './connector-registry.service';
import { PendingConnection, PendingConnections } from './pending-connections';
import {
  SessionAttributes,
  WppConnectConnector,
} from 'src/common/types/session.type';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import type Redlock from 'redlock';
import { REDLOCK } from 'src/modules/redis/redis.module';
import {
  Ack,
  AckType,
  create,
  StatusFind,
  SocketState,
  Message as WppMessage,
  Whatsapp as WppClient,
} from '@wppconnect-team/wppconnect';
import {
  delay,
  formatDateTime,
  stringifyError,
} from 'src/common/utils/general.util';
import { advanceMessageStatus } from 'src/common/utils/message-status.util';
import { wabot } from 'src/common/events/wabot.events';
import {
  MessagePayload,
  SessionPayload,
} from 'src/common/types/wabot-event.types';

type WppStatusFind =
  | StatusFind
  | SocketState
  | 'autocloseCalled'
  | 'browserClose'
  | 'disconnectedMobile'
  | 'inChat'
  | 'isLogged'
  | 'notLogged'
  | 'phoneNotConnected'
  | 'qrReadError'
  | 'qrReadFail'
  | 'qrReadSuccess'
  | 'serverClose';

@Injectable()
export class WppConnectEngine extends AbstractEngine implements IEngine {
  readonly name = 'wppconnect';

  private readonly pending = new PendingConnections();
  /** Koneksi yang sudah login, per session */
  private readonly loggedIn = new Map<string, PendingConnection>();

  private readonly qrTimeout = 60 * 1000;

  constructor(
    readonly prisma: PrismaService,
    private readonly connectorRegistry: ConnectorRegistry<WppConnectConnector>,
    private readonly webhook: WebhookService,
    @Inject(REDLOCK) @Optional() readonly redlock?: Redlock,
  ) {
    super(prisma, 'WppConnectEngine');
  }

  private async handleStateChange(
    state: WppStatusFind,
    session: Session,
    connection: PendingConnection,
    client?: WppClient,
  ) {
    // sudah login: QR tidak lagi relevan, jadi ini berarti koneksinya berakhir
    if (client && this.loggedIn.get(session.id) === connection) {
      if (state === 'browserClose') {
        return this.handleDisconnected(session, connection, client, false);
      }
      if (
        [
          'disconnectedMobile',
          'serverClose',
          'autocloseCalled',
          'qrReadError',
        ].includes(state)
      ) {
        return this.handleDisconnected(session, connection, client, true);
      }
    }

    if (state === 'qrReadSuccess') {
      const payload = {
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'wppconnect',
        status: 'synchronized',
        timestamp: formatDateTime(new Date()),
      } as SessionPayload;

      // webhook disabled by design (too noisy)
      wabot.emit('session.synchronized', payload);
    }

    if (['isLogged', 'inChat'].includes(state) && client) {
      const payload = {
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'wppconnect',
        status: 'connected',
        timestamp: formatDateTime(new Date()),
      } as SessionPayload;

      wabot.emit('session.connected', payload);
      this.webhook
        .webhookServerAdmin('session.connected', payload)
        .catch(() => {});
    }

    if (['qrReadError', 'autocloseCalled', 'browserClose'].includes(state)) {
      const payload = {
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'wppconnect',
        status: 'qr_timeout',
        timestamp: formatDateTime(new Date()),
      } as SessionPayload;

      wabot.emit('session.qr_timeout', payload);
      this.webhook
        .webhookServerAdmin('session.qr_timeout', payload)
        .catch(() => {});
    }
  }

  /**
   * Koneksi yang sudah login berakhir. Browser ditutup sebelum event dikirim,
   * karena folder auth-nya tidak bisa dipakai browser baru selama masih terbuka.
   * Kalau hanya browser yang mati, status di DB dibiarkan supaya session
   * disambungkan lagi saat startup.
   */
  private async handleDisconnected(
    session: Session,
    connection: PendingConnection,
    client: WppClient,
    loggedOut: boolean,
  ): Promise<void> {
    // status lain dari koneksi ini (mis. browserClose) tidak diproses lagi
    connection.stopped = true;
    this.loggedIn.delete(session.id);
    this.connectorRegistry.unregister(session.id);
    this.logger.warn(
      `Session ${session.id} ${loggedOut ? 'logged out' : 'terputus, browser tertutup'}`,
    );

    if (loggedOut) {
      await this.updateSessionConnectedState(session.id, false).catch((err) =>
        this.logger.error(
          `Gagal menyimpan status ${session.id}: ${stringifyError(err)}`,
        ),
      );
      await client.close().catch(() => null);
    }

    const payload: SessionPayload = {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'wppconnect',
      status: 'disconnected',
      timestamp: formatDateTime(new Date()),
    };
    wabot.emit('session.disconnected', payload);
    this.webhook
      .webhookServerAdmin('session.disconnected', payload)
      .catch(() => {});
  }

  private async handleAckMessage(session: Session, ack: Ack) {
    let newStatus: 'sent' | 'delivered' | 'read' | 'failed';
    switch (ack.ack) {
      case AckType.CLOCK: // masih pending, status di DB belum berubah
      case AckType.PEER: // ack antar perangkat sendiri, bukan status penerima
        return;
      case AckType.SENT:
        newStatus = 'sent';
        break;
      case AckType.RECEIVED:
        newStatus = 'delivered';
        break;
      case AckType.READ:
      case AckType.PLAYED:
        newStatus = 'read';
        break;
      default:
        newStatus = 'failed';
    }

    try {
      const message = await advanceMessageStatus(
        this.prisma,
        session.id,
        ack.id._serialized,
        newStatus,
      );
      if (!message) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'wppconnect',
        status: newStatus,
        to: message.to,
        content_type: message.content_type,
        direction: 'outgoing',
        error_message: message.error_message,
        read_at: formatDateTime(message.read_at),
        delivered_at: formatDateTime(message.delivered_at),
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook.statusMessage('message.updated', payload).catch(() => {});
    } catch (err) {
      this.logger.error(
        `Gagal memperbarui status pesan ${session.id} : ${stringifyError(err)}`,
      );
    }
  }

  /**
   * Tunggu login. Dengan waitForLogin: false library tidak lagi memantau
   * session yang keluar, jadi pemantauannya dipasang di sini.
   */
  private async waitForLogin(client: WppClient): Promise<void> {
    if (!(await client.waitForLogin())) throw new Error('Not Logged');

    let relogin: Promise<unknown> | null = null;
    const watchLogin = async () => {
      if (await client.isAuthenticated()) return;
      await delay(2000);
      relogin ??= client
        .waitForLogin()
        .catch(() => {})
        .finally(() => (relogin = null));
      await relogin;
    };
    client.onStateChange(() => {
      watchLogin().catch((err) =>
        this.logger.warn(`Gagal memeriksa login: ${stringifyError(err)}`),
      );
    });
  }

  private async handleIncomingMessage(session: Session, message: WppMessage) {
    if (message.body && !message.isGroupMsg) {
      // siapkan payload untuk webhook
      const messageTimestamp = new Date();

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'wppconnect',
        from: message.from,
        body: message.body,
        content_type: 'chat',
        direction: 'incoming',
        created_at: formatDateTime(messageTimestamp),
        updated_at: formatDateTime(messageTimestamp),
      };

      // webhook asinkron lewat queue; balasan dikirim client via /send/reply
      await this.webhook.incomingMessage(
        'message.incoming',
        session.id,
        payload,
      );
    }
  }

  protected hasPending(sessionId: string): boolean {
    return this.pending.isActive(sessionId);
  }

  closeFailed(sessionId: string): Promise<void> {
    return this.pending.closeFailed(sessionId);
  }

  protected async openConnection(session: Session): Promise<SessionPayload> {
    const sessionId = session.id;
    const sessionName = session.name;
    const folderNameToken = process.env.WABOT_SESSION_PATH || './.wabot_auth';

    // dilacak sampai terdaftar di registry, supaya stop() bisa menutup browser
    let opened: WppClient | null = null;
    const pending = this.pending.add(sessionId, async () => opened?.close());

    const initializeClient = async (
      session: Session,
      folderNameToken: string,
      resolve: (value: string) => void,
      reject: (reason?: any) => void,
    ) => {
      try {
        let client: WppClient | null = null;
        const configOptions = {
          session: session.id,
          headless: true,
          useChrome: true,
          debug: process.env.NODE_ENV !== 'production',
          logQR: process.env.NODE_ENV !== 'production',
          folderNameToken: `${folderNameToken}/wppconnect`,
          autoClose: this.qrTimeout,
          // client didapat sebelum login, jadi browsernya bisa ditutup
          waitForLogin: false,
          statusFind: (statusSession: WppStatusFind) => {
            if (pending.stopped) return;
            void this.handleStateChange(
              statusSession,
              session,
              pending,
              client || undefined,
            );
          },
          browserArgs: [
            '--no-sandbox',
            '--disable-extensions',
            '--disable-infobars',
            '--disable-features=site-per-process',
            '--start-maximized',
          ],
          puppeteerOptions: {
            args: [
              '--no-sandbox',
              '--disable-extensions',
              '--disable-infobars',
              '--disable-features=site-per-process',
              '--start-maximized',
            ],
          },
        };

        if (session.connected) {
          opened = await create({
            ...configOptions,
          });
        } else {
          opened = await create({
            ...configOptions,
            catchQR: (base64Qrimg: string) => {
              resolve(base64Qrimg);
            },
          });
        }

        if (pending.stopped) throw new Error('Session dihentikan');
        await this.waitForLogin(opened);
        client = opened;

        const version = await client.getWAVersion();
        this.logger.log(
          `Starting WPPConnect session ${session.id} (version: ${version})`,
        );

        client.onAck((ack) => {
          void this.handleAckMessage(session, ack);
        });

        client.onMessage((message) => {
          void this.handleIncomingMessage(session, message);
        });

        const isConnected = await client.isConnected();
        if (pending.stopped) throw new Error('Session dihentikan');
        if (isConnected) {
          // sudah terhubung
          this.updateSessionConnectedState(session.id, true).catch(() => {});
          const connector: WppConnectConnector = {
            engine: 'wppconnect',
            wabot: client,
            sessionId: session.id,
            sessionName: session.name,
            sessionAttributes: session.attributes as SessionAttributes,
            isConnected: () => isConnected,
          };

          this.connectorRegistry.register(connector);
          this.pending.remove(sessionId, pending);
          this.loggedIn.set(sessionId, pending);
          this.logger.log(
            `Session ${session.id} registered in connector registry.`,
          );

          const payload = {
            session_id: session.id,
            name: session.name,
            engine: session.engine || 'wppconnect',
            status: 'connected',
            timestamp: formatDateTime(new Date()),
          } as SessionPayload;

          wabot.emit('session.connected', payload);
          this.webhook
            .webhookServerAdmin('session.connected', payload)
            .catch(() => {});

          resolve('');
        } else {
          pending.failed = true;
          // tanpa ini connect() menggantung; diabaikan kalau QR sudah terkirim
          reject(new Error('WPPConnect client tidak terhubung'));
        }
      } catch (err) {
        // library hanya menutup browser kalau create() sendiri yang gagal
        this.pending.remove(sessionId, pending);
        await opened?.close().catch(() => null);
        if (pending.stopped) return;

        this.logger.error(
          `Error initializing WPPConnect client: ${stringifyError(err)}`,
        );
        reject(err);
      }
    };

    const qrPromise = new Promise<string>((resolve, reject) => {
      void initializeClient(session, folderNameToken, resolve, reject);
    });

    const qrCodeUrl = await Promise.race([qrPromise, pending.whenStopped]);

    if (pending.stopped) {
      return {
        session_id: session.id,
        name: session.name,
        engine: 'wppconnect',
        status: 'disconnected',
        timestamp: formatDateTime(new Date()),
      };
    }

    if (session.connected) {
      return {
        session_id: session.id,
        name: session.name,
        engine: 'wppconnect',
        status: 'connected',
        timestamp: formatDateTime(new Date()),
      };
    }
    const payload: SessionPayload = {
      session_id: sessionId,
      name: sessionName,
      engine: 'wppconnect',
      status: 'qr_generated',
      qrCodeUrl: qrCodeUrl ?? undefined,
      timeout: this.qrTimeout / 1000 - 2,
      timestamp: formatDateTime(new Date()),
    };

    wabot.emit('session.qr_generated', payload);
    this.webhook
      .webhookServerAdmin('session.qr_generated', payload)
      .catch(() => {});

    return payload;
  }

  async stop(sessionId: string) {
    const connector = this.connectorRegistry.peek(sessionId);
    if (!connector && !this.pending.has(sessionId)) return;

    // browser yang masih menunggu scan QR
    for (const err of await this.pending.stop(sessionId)) {
      this.logger.error(
        `Error menutup browser session ${sessionId}: ${stringifyError(err)}`,
      );
    }

    // logout dan penutupan browser di bawah bukan disconnect yang tidak terduga
    const connection = this.loggedIn.get(sessionId);
    if (connection) connection.stopped = true;
    this.loggedIn.delete(sessionId);

    if (connector) {
      try {
        await connector.wabot.logout();
      } catch (err) {
        this.logger.error(`Error logout session ${sessionId}: ${err}`);
      }

      // logout tidak menutup browser, jadi tutup eksplisit
      try {
        await connector.wabot.close();
      } catch (err) {
        this.logger.error(`Error stopping session ${sessionId}: ${err}`);
      }
    }

    this.connectorRegistry.unregister(sessionId);
    await this.updateSessionConnectedState(sessionId, false);

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) return;

    const payload = {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'wppconnect',
      status: 'disconnected',
      timestamp: formatDateTime(new Date()),
    } as SessionPayload;

    wabot.emit('session.disconnected', payload);
    this.webhook
      .webhookServerAdmin('session.disconnected', payload)
      .catch(() => {});
  }
}
