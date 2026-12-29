import { IEngine } from './engine.interface';
import { AbstractEngine } from './abstract-engine';
import { Session } from 'generated/prisma';
import {
  ConflictException,
  Inject,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import type Redlock from 'redlock';
import { REDIS_CLIENT, REDLOCK } from 'src/modules/redis/redis.module';
import type Redis from 'ioredis';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import {
  makeWASocket,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  isJidNewsletter,
} from 'baileys';
import type { BaileysEventMap, proto, WASocket, WAVersion } from 'baileys';
import {
  BaileysConnector,
  SessionAttributes,
} from 'src/common/types/session.type';
import { useBaileysAuthState } from 'src/common/utils/baileys-auth';
import { formatDateTime, getAppVersion } from 'src/common/utils/general.util';
import {
  cacheIncomingMessage,
  destroyAllListeners,
  mapBaileysStatusMessage,
  removeAllListeners,
} from 'src/common/utils/baileys.util';
import { advanceMessageStatus } from 'src/common/utils/message-status.util';
import { ConnectorRegistry } from './connector-registry.service';
import { SessionLeaseService } from './session-lease.service';
import { pino } from 'pino';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import {
  MessagePayload,
  SessionEvent,
  SessionPayload,
} from 'src/common/types/wabot-event.types';
import { wabot } from 'src/common/events/wabot.events';
import { AuthStateDecryptionError } from 'src/common/utils/crypto.util';

const RECONNECT_BASE_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60_000;
const LOGOUT_TIMEOUT_MS = 5_000;

type ConnectResult =
  { type: 'open' | 'closed' | 'timeout' } | { type: 'qr'; url: string };

/** Socket milik satu session, termasuk yang masih menunggu scan QR */
interface SocketHandle {
  sessionId: string;
  sock?: WASocket;
  closed: boolean;
  result: Promise<ConnectResult>;
  /** Selesaikan connect(); hanya panggilan pertama yang berpengaruh */
  finish: (result: ConnectResult) => void;
}

const transportLog =
  process.env.NODE_ENV === 'production'
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          levelFirst: true,
          translateTime: 'yyyy-mm-dd HH:MM:ss',
        },
      };
const baileysLogger = pino({
  level: process.env.NODE_ENV === 'production' ? 'error' : 'debug',
  transport: transportLog,
});

export class BaileysEngine
  extends AbstractEngine
  implements IEngine, OnModuleDestroy
{
  readonly name = 'baileys';

  private qrRetryCounter = new Map<string, number>();
  private readonly sockets = new Map<string, SocketHandle>();
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly qrTimeout =
    parseInt(process.env.QRCODE_TIME_OUT || '60', 10) * 1000;
  private readonly maxQrRetry = parseInt(
    process.env.QRCODE_MAX_RETRY || '1',
    10,
  );

  constructor(
    readonly prisma: PrismaService,
    private readonly connectorRegistry: ConnectorRegistry<BaileysConnector>,
    readonly webhook: WebhookService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly lease: SessionLeaseService,
    @Inject(REDLOCK) @Optional() readonly redlock?: Redlock,
  ) {
    super(prisma, 'BaileysEngine');
    this.lease.onLost((sessionId) => void this.closeLocal(sessionId));
  }

  /** Tutup semua socket tanpa logout, supaya instance lain bisa melanjutkan */
  async onModuleDestroy() {
    await this.lease.shutdown(() => {
      const ids = [...this.sockets.keys(), ...this.reconnectTimers.keys()];
      return Promise.all(ids.map((id) => this.closeLocal(id)));
    });
  }

  /** Tutup koneksi di instance ini saja; auth dan status di DB tidak diubah */
  private async closeLocal(sessionId: string): Promise<void> {
    clearTimeout(this.reconnectTimers.get(sessionId));
    this.reconnectTimers.delete(sessionId);
    this.reconnectAttempts.delete(sessionId);

    const handle = this.sockets.get(sessionId);
    if (!handle) return;
    const closing = this.detach(handle);
    handle.finish({ type: 'closed' });
    await closing;
  }

  /** Lepas lease kalau session tidak lagi dipakai di instance ini */
  private async releaseLease(sessionId: string): Promise<void> {
    if (
      // dilepas forceDelete setelah auth selesai dibersihkan
      this.connectorRegistry.isDeleting(sessionId) ||
      this.sockets.has(sessionId) ||
      this.reconnectTimers.has(sessionId)
    ) {
      return;
    }
    await this.lease.release(sessionId);
  }

  private buildPayload(
    session: Session,
    status: SessionPayload['status'],
    extra: Partial<SessionPayload> = {},
  ): SessionPayload {
    return {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'baileys',
      status,
      ...extra,
      timestamp: formatDateTime(new Date()),
    };
  }

  /** Kirim event session ke websocket dan webhook */
  private publish(event: SessionEvent, payload: SessionPayload): void {
    wabot.emit(event, payload);
    this.webhook.webhookServerAdmin(event, payload).catch(() => {});
  }

  private createHandle(sessionId: string): SocketHandle {
    let finish!: SocketHandle['finish'];
    const result = new Promise<ConnectResult>((resolve) => {
      finish = resolve;
    });
    const handle = { sessionId, closed: false, result, finish };
    this.sockets.set(sessionId, handle);
    return handle;
  }

  /** Lepas handle dari pelacakan & registry (langsung), lalu tutup socketnya */
  private async detach(handle: SocketHandle, logout = false): Promise<void> {
    const { sessionId, sock } = handle;
    handle.closed = true;
    if (this.sockets.get(sessionId) === handle) this.sockets.delete(sessionId);
    if (!sock) return;

    if (this.connectorRegistry.peek(sessionId)?.wabot === sock) {
      this.connectorRegistry.unregister(sessionId);
    }
    if (logout) await this.logoutSocket(sessionId, sock);
    await destroyAllListeners(sock);
  }

  /** Lepas tautan perangkat; harus dipanggil selagi socket masih terbuka */
  private async logoutSocket(sessionId: string, sock: WASocket): Promise<void> {
    // creds.update setelah ini tidak boleh menulis ulang auth yang dihapus
    removeAllListeners(sock);

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('logout melewati batas waktu')),
        LOGOUT_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([sock.logout(), timeout]);
    } catch (err) {
      this.logger.error(`Error logout session ${sessionId}: ${err}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Jadwalkan reconnect dengan jeda yang membesar sampai batas maksimal */
  private scheduleReconnect(sessionId: string, statusCode?: number): void {
    if (this.connectorRegistry.isDeleting(sessionId)) return;

    let wait = RECONNECT_BASE_DELAY_MS;
    // 515 adalah bagian normal dari login setelah scan QR, bukan kegagalan
    if (statusCode !== (DisconnectReason.restartRequired as number)) {
      const attempt = this.reconnectAttempts.get(sessionId) ?? 0;
      wait = Math.min(wait * 2 ** attempt, RECONNECT_MAX_DELAY_MS);
      this.reconnectAttempts.set(sessionId, attempt + 1);
    }

    this.logger.warn(
      `Reconnecting session ${sessionId} after ${wait / 1000}s...`,
    );
    clearTimeout(this.reconnectTimers.get(sessionId));
    const timer = setTimeout(() => {
      void this.runReconnect(sessionId, timer);
    }, wait);
    this.reconnectTimers.set(sessionId, timer);
  }

  private async runReconnect(
    sessionId: string,
    timer: NodeJS.Timeout,
  ): Promise<void> {
    let connecting = false;
    try {
      // baca ulang: atribut bisa berubah sejak koneksi sebelumnya
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
      });

      // timer dilepas oleh stop() atau connect manual selagi membaca DB
      if (this.reconnectTimers.get(sessionId) !== timer) return;
      this.reconnectTimers.delete(sessionId);

      if (!session || this.connectorRegistry.isDeleting(sessionId)) {
        this.reconnectAttempts.delete(sessionId);
        this.logger.warn(`Reconnect dibatalkan, session ${sessionId} dihapus`);
        await this.releaseLease(sessionId);
        return;
      }

      connecting = true;
      await this.connect(session);
    } catch (err) {
      this.logger.error(`Reconnect session ${sessionId} gagal: ${err}`);
      // masalah key, percuma dicoba lagi
      if (err instanceof AuthStateDecryptionError) return;
      // sudah dilanjutkan instance lain
      if (err instanceof ConflictException) return;

      // jangan jadwalkan kalau sudah dibatalkan atau dijadwalkan pihak lain
      const current = this.reconnectTimers.get(sessionId);
      const stillOurs = connecting
        ? !current && !this.sockets.has(sessionId)
        : current === timer;
      if (stillOurs) {
        this.scheduleReconnect(sessionId);
      }
    }
  }

  protected hasPending(sessionId: string): boolean {
    const handle = this.sockets.get(sessionId);
    if (!handle) return false;
    // sudah terdaftar = pernah tersambung, jadi bukan lagi menunggu
    const registered = this.connectorRegistry.peek(sessionId)?.wabot;
    return !registered || registered !== handle.sock;
  }

  protected async openConnection(session: Session): Promise<SessionPayload> {
    if (this.connectorRegistry.isDeleting(session.id)) {
      this.logger.warn(`Skip connect() session ${session.id} sedang dihapus`);

      const payload = this.buildPayload(session, 'disconnected');
      this.publish('session.disconnected', payload);
      return payload;
    }

    // Yang sudah tersambung tidak diganti
    if (this.connectorRegistry.get(session.id)) {
      return this.buildPayload(session, 'connected');
    }

    // Handle baru dipasang sebelum await pertama supaya stop() bisa membatalkan
    const previous = this.sockets.get(session.id);
    const handle = this.createHandle(session.id);

    try {
      if (previous) {
        this.logger.warn(`Menutup socket lama session ${session.id}`);
        await this.detach(previous);
      }
      // auth state dibaca setelah lease diperoleh, jadi selalu yang terbaru
      await this.lease.acquire(session.id);
      await this.startSocket(session, handle);
    } catch (err) {
      const stopped = handle.closed;
      if (!stopped) void this.detach(handle);
      void this.releaseLease(session.id);
      // sudah dihentikan stop(): bukan kegagalan connect
      if (stopped) return this.buildPayload(session, 'disconnected');
      throw err;
    }
    // stop() bisa selesai sebelum lease diperoleh
    if (handle.closed) await this.releaseLease(session.id);

    const result = await handle.result;
    switch (result.type) {
      case 'open':
        return this.buildPayload(session, 'connected');
      case 'timeout':
        return this.buildPayload(session, 'qr_timeout');
      case 'closed':
        return this.buildPayload(session, 'disconnected');
      case 'qr': {
        const payload = this.buildPayload(session, 'qr_generated', {
          qrCodeUrl: result.url,
          timeout: parseInt(process.env.QRCODE_TIME_OUT || '60', 10) - 3, // untuk sinyal ke client
        });
        this.publish('session.qr_generated', payload);
        return payload;
      }
    }
  }

  /** Buat socket dan pasang listener; hasilnya dilaporkan lewat handle.finish */
  private async startSocket(
    session: Session,
    handle: SocketHandle,
  ): Promise<void> {
    const { state, saveCreds } = await useBaileysAuthState(
      this.prisma,
      session.id,
      this.redlock,
      () => this.lease.isOwner(session.id),
    );

    // default version whatsapp
    let versionWhatsapp: WAVersion = [2, 3000, 1027934701];
    try {
      const { version, isLatest } = await fetchLatestBaileysVersion();
      versionWhatsapp = version;
      this.logger.log(
        `Versi WhatsApp v${version.join('.')}, isLatest: ${isLatest}`,
      );
    } catch (error) {
      this.logger.error(`failed to fetch latest Baileys version: ${error}`);
    }

    const versionInfo = await getAppVersion();
    const browser: [string, string, string] = [
      `SendNotif v${versionInfo}`,
      'Chrome',
      versionInfo,
    ];

    // stop() dipanggil selagi menyiapkan koneksi
    if (handle.closed) return;

    // Socket baru menggantikan reconnect yang tertunda
    clearTimeout(this.reconnectTimers.get(session.id));
    this.reconnectTimers.delete(session.id);

    // Reset counter setiap kali mencoba connect baru
    this.qrRetryCounter.set(session.id, 0);

    const sock = makeWASocket({
      version: versionWhatsapp,
      generateHighQualityLinkPreview: true,
      qrTimeout: this.qrTimeout,
      printQRInTerminal:
        (process.env.QRCODE_TERMINAL || 'false').toLowerCase() === 'true' &&
        process.env.NODE_ENV !== 'production',
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys),
      },
      browser,
      logger: baileysLogger,
    });
    handle.sock = sock;

    // Save credentials
    sock.ev.on('creds.update', () => {
      this.logger.debug(`creds.update for session ${session.id}`);
      void saveCreds();

      const payload = {
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'synchronized',
        timestamp: formatDateTime(new Date()),
      } as SessionPayload;

      // webhook disabled by design (too noisy, creds.update fires often)
      wabot.emit('session.synchronized', payload);
    });

    const timeout = setTimeout(() => {
      if (handle.closed) return;
      this.logger.warn(`Connect timeout for session ${session.id}`);
      void this.detach(handle);

      if (state.creds.me) {
        // sudah pernah login: bukan masalah QR, coba lagi
        this.scheduleReconnect(session.id);
        handle.finish({ type: 'closed' });
      } else {
        void this.releaseLease(session.id);
        this.publish(
          'session.qr_timeout',
          this.buildPayload(session, 'qr_timeout'),
        );
        handle.finish({ type: 'timeout' });
      }
    }, this.qrTimeout);
    void handle.result.then(() => clearTimeout(timeout));

    // Fungsi untuk menangani pembaruan koneksi
    const handleConnectionUpdate = async (
      update: BaileysEventMap['connection.update'],
    ) => {
      if (handle.closed) return;
      if (this.connectorRegistry.isDeleting(session.id)) {
        this.logger.warn(
          `Ignore connection.update session ${session.id} sedang dihapus`,
        );
        return;
      }

      const { connection, lastDisconnect, qr } = update;

      // Jika ada QR baru yang dihasilkan
      if (qr) {
        // Update counter
        const currentRetry = this.qrRetryCounter.get(session.id) ?? 0;
        this.qrRetryCounter.set(session.id, currentRetry + 1);

        this.logger.log(
          `QR generated for session ${session.id}, attempt ${currentRetry + 1}`,
        );

        // Cek jika sudah melebihi max retry
        if (currentRetry + 1 > this.maxQrRetry) {
          this.logger.warn(
            `QR timeout for session ${session.id} after ${this.qrTimeout / 1000}s (max retries: ${this.maxQrRetry})`,
          );

          void this.detach(handle);
          this.qrRetryCounter.delete(session.id);
          this.reconnectAttempts.delete(session.id);
          void this.releaseLease(session.id);
          this.publish(
            'session.qr_timeout',
            this.buildPayload(session, 'qr_timeout'),
          );
          handle.finish({ type: 'timeout' });
          return;
        }

        try {
          const url = await QRCode.toDataURL(qr);
          if (
            process.env.QRCODE_TERMINAL === 'true' &&
            process.env.NODE_ENV !== 'production'
          ) {
            const qrcodeTerminal = (await import('qrcode-terminal')).default;
            this.logger.log('Scan the QR code below:');
            qrcodeTerminal.generate(qr, { small: true });
          }
          handle.finish({ type: 'qr', url });
        } catch (error) {
          this.logger.error(`Failed to generate QR code: ${error}`);
          void this.detach(handle);
          void this.releaseLease(session.id);
          this.publish(
            'session.error',
            this.buildPayload(session, 'error', {
              message: 'Failed to generate QR code',
            }),
          );
          handle.finish({ type: 'closed' });
        }
      }

      // Jika koneksi terbuka -> daftarkan dan tandai sebagai connected
      if (connection === 'open') {
        this.qrRetryCounter.delete(session.id);
        this.reconnectAttempts.delete(session.id);

        let attributes = session.attributes;
        try {
          const updated = await this.prisma.session.update({
            where: { id: session.id },
            data: { connected: true },
          });
          attributes = updated.attributes;
        } catch (err) {
          this.logger.error(
            `Gagal menyimpan status connected ${session.id}: ${err}`,
          );
        }
        // koneksi bisa tertutup atau dihentikan selagi menulis DB
        if (handle.closed) return;

        this.connectorRegistry.register({
          engine: 'baileys',
          wabot: sock,
          sessionId: session.id,
          sessionName: session.name,
          sessionAttributes: attributes as SessionAttributes,
          isConnected: () => !!sock.user && sock.ws.isOpen,
        });
        this.logger.log(`Session connected: ${session.id}`);

        this.publish(
          'session.connected',
          this.buildPayload(session, 'connected'),
        );
        handle.finish({ type: 'open' });
      }

      // Jika koneksi ditutup -> bersihkan, lalu tentukan perlu reconnect atau tidak
      if (connection === 'close') {
        void this.detach(handle);

        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output
          ?.statusCode;

        if (statusCode === (DisconnectReason.loggedOut as number)) {
          this.reconnectAttempts.delete(session.id);
          this.logger.warn(`Session logged out: ${session.id}`);

          try {
            await this.updateSessionConnectedState(session.id, false);
            await this.prisma.authKey.deleteMany({
              where: { session_id: session.id },
            });
          } catch (err) {
            this.logger.error(
              `Gagal membersihkan auth session ${session.id}: ${err}`,
            );
          }
          await this.releaseLease(session.id);

          this.publish(
            'session.disconnected',
            this.buildPayload(session, 'disconnected'),
          );
        } else if (
          statusCode === (DisconnectReason.connectionReplaced as number)
        ) {
          // Dipakai koneksi lain; reconnect hanya membuat keduanya saling mengganti
          this.reconnectAttempts.delete(session.id);
          this.logger.warn(
            `Session ${session.id} digantikan koneksi lain, tidak di-reconnect`,
          );
          void this.releaseLease(session.id);
          this.publish(
            'session.disconnected',
            this.buildPayload(session, 'disconnected'),
          );
        } else {
          this.scheduleReconnect(session.id, statusCode);
        }

        handle.finish({ type: 'closed' });
      }
    };

    // Fungsi untuk menangani incoming messages (bisa digunakan untuk auto-reply, chatbot, dll)
    const handleMessagesUpsert = async (
      events: BaileysEventMap['messages.upsert'],
    ) => {
      // Hanya proses tipe 'notify' ('append' untuk pesan lama saat sinkronisasi)
      if (events.type !== 'notify') return;

      // Hanya proses pesan baru
      for (const msg of events.messages) {
        if (
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text
        ) {
          const text =
            msg.message?.conversation || msg.message?.extendedTextMessage?.text;

          if (
            !msg.key.fromMe &&
            !isJidNewsletter(msg.key?.remoteJid || undefined)
          ) {
            // siapkan payload untuk webhook
            const messageTimestamp = new Date();

            const payload: MessagePayload = {
              id: msg.key.id!,
              session_id: session.id,
              name: session.name,
              engine: session.engine || 'baileys',
              from: msg.key.remoteJid!,
              body: text,
              content_type: 'chat',
              direction: 'incoming',
              created_at: formatDateTime(messageTimestamp),
              updated_at: formatDateTime(messageTimestamp),
            };

            // cache untuk quoted di /send/reply
            cacheIncomingMessage(this.redis, session.id, msg).catch((err) => {
              this.logger.warn(
                `Gagal cache pesan masuk ${msg.key.id}: ${(err as Error).message}`,
              );
            });

            // webhook asinkron lewat queue; balasan dikirim client via /send/reply
            await this.webhook.incomingMessage(
              'message.incoming',
              session.id,
              payload,
            );

            await sock.sendPresenceUpdate('unavailable').catch(() => {});
          }
        }
      }
    };

    // Fungsi untuk update message status (delivered, read)
    const handleMessageUpdate = async (
      events: BaileysEventMap['messages.update'],
    ) => {
      const handleUpdate = async ({ key, update }: (typeof events)[number]) => {
        // Lewatkan jika tidak ada status atau ini adalah update polling (bukan status message biasa)
        if (update.status === undefined || update.pollUpdates) return;
        if (!key.id) return;

        const newStatus = mapBaileysStatusMessage(
          update.status as proto.WebMessageInfo.Status,
        );

        try {
          const message = await advanceMessageStatus(
            this.prisma,
            session.id,
            key.id,
            newStatus,
          );
          if (!message) return;

          const payload = {
            id: message.id,
            session_id: session.id,
            name: session.name,
            engine: session.engine || 'baileys',
            status: message.status,
            to: message.to,
            content_type: message.content_type,
            direction: message.direction,
            error_message: message.error_message,
            read_at: formatDateTime(message.read_at),
            delivered_at: formatDateTime(message.delivered_at),
            created_at: formatDateTime(message.created_at),
            updated_at: formatDateTime(message.updated_at),
          } as MessagePayload;

          this.webhook
            .statusMessage('message.updated', payload)
            .catch(() => {});
        } catch (err) {
          this.logger.error(
            `Gagal memperbarui status pesan ${key.id} : ${err}`,
          );
        }
      };

      // paralel: ack yang menunggu message_id tidak menahan ack lain
      await Promise.all(events.map(handleUpdate));
    };

    // Event listeners
    sock.ev.on('connection.update', (update) => {
      void handleConnectionUpdate(update);
    });

    sock.ev.on('messages.upsert', (messages) => {
      void handleMessagesUpsert(messages);
    });

    sock.ev.on('messages.update', (messages) => {
      void handleMessageUpdate(messages);
    });

    // TODO: masih debugging untuk event message update
    sock.ev.on('message-receipt.update', (receipt) => {
      this.logger.debug(`message.receipt event: ${JSON.stringify(receipt)}`);
    });

    sock.ev.on('messages.media-update', (media) => {
      this.logger.debug(
        `messages.media-update event: ${JSON.stringify(media)}`,
      );
    });

    sock.ev.on('messages.delete', (message) => {
      this.logger.debug(`messages.delete event: ${JSON.stringify(message)}`);
    });

    // end of event listeners
  }

  async stop(sessionId: string) {
    // batalkan reconnect tertunda agar session tidak tersambung lagi
    const timer = this.reconnectTimers.get(sessionId);
    clearTimeout(timer);
    this.reconnectTimers.delete(sessionId);
    this.reconnectAttempts.delete(sessionId);

    // handle juga mencakup socket yang masih menunggu scan QR
    const handle = this.sockets.get(sessionId);
    const connector = this.connectorRegistry.peek(sessionId);
    if (!connector && !handle && !timer) return;

    try {
      if (handle) {
        const closing = this.detach(handle, true);
        handle.finish({ type: 'closed' });
        await closing;
      } else if (connector) {
        await this.logoutSocket(sessionId, connector.wabot);
        await destroyAllListeners(connector.wabot);
      }
    } catch (err) {
      this.logger.error(`Error stopping session ${sessionId}: ${err}`);
    }

    this.connectorRegistry.unregister(sessionId);
    try {
      await this.updateSessionConnectedState(sessionId, false);
    } finally {
      await this.releaseLease(sessionId);
    }

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) return;

    // event session.disconnected
    const payload = {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'baileys',
      status: 'disconnected',
      timestamp: formatDateTime(new Date()),
    } as SessionPayload;

    wabot.emit('session.disconnected', payload);
    this.webhook
      .webhookServerAdmin('session.disconnected', payload)
      .catch(() => {});
  }
}
