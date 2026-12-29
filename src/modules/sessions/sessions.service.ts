import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { delay, formatDateTime } from 'src/common/utils/general.util';
import { Prisma, Session } from 'generated/prisma';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { UpdateSessionDto } from './dto/update-session.dto';
import {
  Connector,
  EngineTypes,
  SessionAttributes,
} from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { SessionLeaseService } from 'src/common/interfaces/engines/session-lease.service';
import { EngineManager } from 'src/common/interfaces/engines/engine-manager';
import { CreateSessionDto } from './dto/create-session.dto';
import { QrCacheService } from './qr-cache.service';
import {
  generateApiKey,
  generateWebhookSecret,
  AuthStateDecryptionError,
} from 'src/common/utils/crypto.util';
import { decrementQuota, incrementQuota } from 'src/common/utils/quota.util';
import { signWsToken } from 'src/common/utils/ws-token.util';
import { wabot } from 'src/common/events/wabot.events';
import { SessionPayload } from 'src/common/types/wabot-event.types';
import { PublicServiceUnavailableException } from 'src/common/exceptions/public-service-unavailable.exception';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import {
  AbstractEngine,
  SESSION_START_ERROR,
} from 'src/common/interfaces/engines/abstract-engine';

/**
 * SessionsService — lifecycle session untuk engine "baileys", "wwebjs",
 * dan "wppconnect".
 *
 * Catatan penting:
 * - Baileys: auth state di DB (creds terenkripsi di `session.auth_state`,
 *   key granular di tabel `auth_keys`). WWebJS/WPPConnect: di filesystem.
 * - Baileys: satu session hanya dipegang satu instance lewat
 *   SessionLeaseService. WWebJS/WPPConnect hanya untuk satu instance.
 */

@Injectable()
export class SessionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new FileLoggerService(SessionsService.name);
  private readonly reconnectDelayMs =
    parseInt(process.env.DELAY_RESTART || '10', 10) * 1000;
  private readonly maxStartupAttempts = 3;
  private stopped = false;
  /** Session yang sedang dibuka lewat open() */
  private readonly opening = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly engineRegistry: EngineManager,
    private readonly qrCache: QrCacheService,
    private readonly lease: SessionLeaseService,
    private readonly webhook: WebhookService,
  ) {}

  onModuleInit() {
    void this.reconnectOnStartup();
  }

  onModuleDestroy() {
    this.stopped = true;
  }

  async findAll() {
    const sessions = await this.prisma.session.findMany({
      orderBy: { created_at: 'desc' },
    });

    return Promise.all(
      sessions.map(async (session) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { auth_state, api_key, ...sessionSafe } = session;
        return { ...sessionSafe, connected: await this.isConnected(session) };
      }),
    );
  }

  /**
   * Ambil status koneksi terkini tanpa memicu percobaan connect baru.
   */
  async status(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });
    if (!session) throw new NotFoundException('Session not found');

    return {
      session_id: session.id,
      name: session.name,
      engine: session.engine,
      connected: await this.isConnected(session),
    };
  }

  /**
   * Nilai `connected` di DB tetap true selama reconnect, jadi hanya dipakai
   * kalau koneksinya mungkin ada di instance lain (khusus Baileys).
   */
  private async isConnected(session: Session): Promise<boolean> {
    if (this.connectorRegistry.get(session.id)) return true;
    if (!session.connected || (session.engine ?? 'baileys') !== 'baileys') {
      return false;
    }

    try {
      await this.lease.assertNotHeldElsewhere(session.id);
      return false;
    } catch {
      // dipegang instance lain, atau Redis tidak bisa dicek
      return session.connected;
    }
  }

  /** Ambil QR code terakhir untuk session lewat REST (tanpa WebSocket) */
  async getQr(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });
    if (!session) throw new NotFoundException('Session not found');

    if (await this.isConnected(session)) {
      throw new BadRequestException(
        'Session sudah terhubung, QR tidak tersedia',
      );
    }

    const cached = await this.qrCache.get(session_id);
    if (!cached) {
      throw new NotFoundException(
        'QR belum tersedia, panggil endpoint connect terlebih dahulu',
      );
    }

    const elapsedSeconds = Math.floor(
      (Date.now() - cached.generatedAt.getTime()) / 1000,
    );
    const remaining = cached.timeout - elapsedSeconds;

    if (remaining <= 0) {
      throw new NotFoundException(
        'QR sudah kedaluwarsa, panggil ulang connect',
      );
    }

    return {
      session_id,
      qrCodeUrl: cached.qrCodeUrl,
      timeout: remaining,
    };
  }

  /**
   * Cek & kurangi kuota kirim pesan session (quota null = unlimited).
   * Return true kalau kuota benar-benar dipotong (perlu di-refund kalau kirim gagal).
   */
  async consumeQuota(session_id: string): Promise<boolean> {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
      select: { attributes: true },
    });
    if (!session) throw new NotFoundException('Session not found');

    const attributes = (session.attributes as SessionAttributes) || {};
    if (attributes.quota === null || attributes.quota === undefined) {
      return false;
    }

    // decrement atomik di DB + RETURNING, biar tidak race dan tidak perlu re-fetch
    const updated = await decrementQuota(this.prisma, session_id);
    if (!updated) {
      throw new ForbiddenException('Kuota pengiriman pesan sudah habis');
    }

    this.syncConnectorAttributes(session_id, updated);
    return true;
  }

  /** Kembalikan 1 kuota saat pengiriman gagal (best-effort, tidak melempar error) */
  async refundQuota(session_id: string): Promise<void> {
    try {
      const updated = await incrementQuota(this.prisma, session_id);
      if (updated) this.syncConnectorAttributes(session_id, updated);
    } catch (err) {
      this.logger.error(`Gagal refund kuota session ${session_id}: ${err}`);
    }
  }

  private syncConnectorAttributes(
    session_id: string,
    attributes: SessionAttributes,
  ): void {
    const connector = this.connectorRegistry.get(session_id);
    if (connector) connector.sessionAttributes = attributes;
  }

  async find(name: string) {
    const session = await this.prisma.session.findFirst({ where: { name } });
    if (!session) throw new NotFoundException('Session not found');

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { auth_state, api_key, ...sessionSafe } = session;
    return { ...sessionSafe, connected: await this.isConnected(session) };
  }

  /** Buat token WebSocket untuk session (ditandatangani webhook_secret session) */
  async createWsToken(session_id: string, ttl?: number) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
      select: { id: true, name: true, attributes: true },
    });
    if (!session) throw new NotFoundException('Session not found');

    const secret = (session.attributes as SessionAttributes | null)
      ?.webhook_secret;
    if (!secret) {
      throw new BadRequestException(
        'webhook_secret session belum diset, token WebSocket tidak bisa dibuat',
      );
    }

    const { token, expires_at } = signWsToken(session.name, secret, ttl);
    return {
      session_id: session.id,
      name: session.name,
      token,
      expires_at,
    };
  }

  async create(dto: CreateSessionDto) {
    if (!EngineTypes.includes(dto.engine)) {
      throw new BadRequestException(`Unsupported engine type: ${dto.engine}`);
    }

    try {
      const { session, before, after } = await this.prisma.$transaction(
        async (tx) => {
          const before = await this.lockAttributes(
            tx,
            Prisma.sql`name = ${dto.name}`,
          );

          // merge, bukan replace, biar webhook_secret lama tidak hilang saat update
          const after: SessionAttributes = {
            ...this.mergeAttributes(before, dto.attributes),
            webhook_secret:
              dto.attributes?.webhook_secret ||
              before?.webhook_secret ||
              generateWebhookSecret(),
          };

          const session = await tx.session.upsert({
            where: { name: dto.name },
            update: {
              engine: dto.engine,
              attributes: after as unknown as Prisma.InputJsonValue,
            },
            create: {
              name: dto.name,
              engine: dto.engine,
              attributes: after as unknown as Prisma.InputJsonValue,
              api_key: generateApiKey(),
            },
          });
          return { session, before, after };
        },
      );

      if (before) {
        this.revokeAccessIfSecretChanged(session.id, before, after);
      }

      // created_at === updated_at hanya persis setelah row baru dibuat
      const isNew =
        session.created_at.getTime() === session.updated_at.getTime();

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = session;
      const result = {
        ...sessionSafe,
        connected: await this.isConnected(session),
      };
      // api_key hanya ditampilkan sekali saat session baru dibuat
      return isNew ? { ...result, api_key } : result;
    } catch (error) {
      this.logger.error(`Gagal create/update session ${dto.name}: ${error}`);
      throw new InternalServerErrorException('Internal server error');
    }
  }

  async update(id: string, dto: UpdateSessionDto) {
    if (dto.engine && !EngineTypes.includes(dto.engine)) {
      throw new BadRequestException(`Unsupported engine type: ${dto.engine}`);
    }

    const existing = await this.prisma.session.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Session not found');

    try {
      const { updatedSession, before, after } = await this.prisma.$transaction(
        async (tx) => {
          const before =
            (await this.lockAttributes(tx, Prisma.sql`id = ${id}`)) ?? {};

          // merge, bukan replace, biar webhook_secret lama tidak hilang saat update
          const after = this.mergeAttributes(before, dto.attributes);

          const updatedSession = await tx.session.update({
            where: { id },
            data: {
              engine: dto.engine,
              attributes: after as unknown as Prisma.InputJsonValue,
            },
          });
          return { updatedSession, before, after };
        },
      );

      this.revokeAccessIfSecretChanged(id, before, after);

      const connector = this.connectorRegistry.get(id);
      if (connector) {
        connector.sessionAttributes = updatedSession.attributes as Record<
          string,
          any
        >;
      }

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = updatedSession;
      return {
        ...sessionSafe,
        connected: await this.isConnected(updatedSession),
      };
    } catch (error) {
      this.logger.error(`Gagal update session ${id}: ${error}`);
      throw new InternalServerErrorException('Internal server error');
    }
  }

  /**
   * Field yang tidak dikirim bernilai undefined setelah validasi DTO, jadi
   * diabaikan. null tetap dipakai (quota null = unlimited).
   */
  private mergeAttributes(
    before: SessionAttributes | null,
    changes: CreateSessionDto['attributes'],
  ): SessionAttributes {
    const sent = Object.entries(changes ?? {}).filter(
      ([, value]) => value !== undefined,
    );
    return { ...before, ...Object.fromEntries(sent) };
  }

  /**
   * Baca attributes sambil mengunci baris session sampai transaksi selesai,
   * supaya potongan/refund kuota yang bersamaan menunggu dan tidak tertimpa.
   * Return null kalau session belum ada.
   */
  private async lockAttributes(
    tx: Prisma.TransactionClient,
    condition: Prisma.Sql,
  ): Promise<SessionAttributes | null> {
    const rows = await tx.$queryRaw<{ attributes: SessionAttributes | null }[]>`
      SELECT attributes FROM sessions WHERE ${condition} FOR UPDATE
    `;
    return rows[0] ? (rows[0].attributes ?? {}) : null;
  }

  /** Token WebSocket ditandatangani webhook_secret, jadi ikut gugur saat diganti */
  private revokeAccessIfSecretChanged(
    session_id: string,
    before: SessionAttributes,
    after: SessionAttributes,
  ): void {
    if (before.webhook_secret !== after.webhook_secret) {
      wabot.emit('session.access_revoked', { session_id });
    }
  }

  async connect(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });

    if (!session) throw new NotFoundException('Session not found');

    const hashConnectorExists = this.connectorRegistry.has(session_id);
    if (hashConnectorExists) {
      // Jika connector sudah ada di registry, kembalikan langsung
      const connector = this.connectorRegistry.get(session_id);
      if (!connector?.isConnected())
        throw new NotFoundException('Session not connected');

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = session;
      return sessionSafe;
    } else {
      if (this.connectorRegistry.isDeleting(session.id)) {
        return;
      }
      const engine = this.engineRegistry.get(session.engine ?? 'baileys');
      return engine.connect(session);
    }
  }

  async reconnect(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });

    if (!session) throw new NotFoundException('Session not found');

    const connector = this.connectorRegistry.get(session_id);

    if (connector?.isConnected()) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = session;
      return sessionSafe;
    } else {
      const engine = this.engineRegistry.get(session.engine ?? 'baileys');
      return engine.connect(session);
    }
  }

  /**
   * Mulai koneksi di latar belakang tanpa menunggu QR. Hasilnya dikirim lewat
   * event session.
   */
  async open(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });
    if (!session) throw new NotFoundException('Session not found');
    this.assertNotDeleting(session_id);

    const reply = <T extends string>(status: T) => ({
      session_id: session.id,
      name: session.name,
      status,
    });
    if (this.connectorRegistry.get(session_id)) return reply('connected');

    const engineName = session.engine ?? 'baileys';
    const engine = this.engineRegistry.get(engineName);
    if (engineName === 'baileys') {
      try {
        await this.lease.assertNotHeldElsewhere(session_id);
      } catch (err) {
        if (err instanceof ServiceUnavailableException) {
          throw new PublicServiceUnavailableException();
        }
        throw err;
      }
    }

    // Keadaan bisa berubah selama menunggu lease. Mulai dari sini tanpa await,
    // supaya dua permintaan bersamaan tidak sama-sama membuka koneksi.
    this.assertNotDeleting(session_id);
    if (this.connectorRegistry.get(session_id)) return reply('connected');

    if (!this.opening.has(session_id)) {
      this.opening.add(session_id);
      void this.openInBackground(session, engine).finally(() =>
        this.opening.delete(session_id),
      );
    }
    return reply('pending');
  }

  private assertNotDeleting(session_id: string): void {
    if (this.connectorRegistry.isDeleting(session_id)) {
      throw new ConflictException('Session sedang dihapus');
    }
  }

  /**
   * Tidak pernah melempar error. Kegagalan yang sudah dikirim engine sebagai
   * session.error tidak melempar dari connect(), jadi event-nya tidak ganda.
   */
  private async openInBackground(
    session: Session,
    engine: AbstractEngine,
  ): Promise<void> {
    try {
      await engine.closeFailed(session.id);
      if (
        this.connectorRegistry.isDeleting(session.id) ||
        this.connectorRegistry.get(session.id) ||
        engine.isAwaitingScan(session.id)
      ) {
        return;
      }
      await engine.connect(session);
    } catch (err) {
      this.logger.error(`Gagal membuka session [${session.name}]: ${err}`);

      const payload: SessionPayload = {
        session_id: session.id,
        name: session.name,
        engine: session.engine ?? 'baileys',
        status: 'error',
        message:
          err instanceof ConflictException ? err.message : SESSION_START_ERROR,
        timestamp: formatDateTime(new Date()),
      };
      wabot.emit('session.error', payload);
      this.webhook.webhookServerAdmin('session.error', payload).catch(() => {});
    }
  }

  /** Hentikan session, termasuk yang menunggu scan QR atau reconnect */
  async stop(session_id: string): Promise<void> {
    const engineName =
      this.connectorRegistry.peek(session_id)?.engine ??
      (await this.findEngineName(session_id));
    if (!engineName) return;

    // pemilik lease tetap bisa menghentikan session walau Redis mati
    if (engineName === 'baileys' && !(await this.lease.isOwner(session_id))) {
      await this.lease.assertNotHeldElsewhere(session_id);
    }

    await this.engineRegistry.get(engineName).stop(session_id);
    await this.clearStaleSession(session_id, engineName);
  }

  /**
   * engine.stop() tidak berbuat apa-apa kalau tidak ada koneksi (mis. setelah
   * 440), padahal session yang masih `connected` di DB akan disambungkan lagi
   * saat startup.
   */
  private async clearStaleSession(
    session_id: string,
    engineName: string,
  ): Promise<void> {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
      select: { connected: true },
    });
    if (!session?.connected || this.connectorRegistry.has(session_id)) return;

    this.connectorRegistry.markDeleting(session_id);
    try {
      if (engineName === 'baileys') await this.lease.acquire(session_id);
      await this.clearAuth(session_id);
    } finally {
      await this.lease.release(session_id);
      this.connectorRegistry.unmarkDeleting(session_id);
    }
  }

  private async clearAuth(session_id: string): Promise<void> {
    await this.prisma.session.update({
      where: { id: session_id },
      data: { connected: false, auth_state: Prisma.DbNull },
    });
    await this.prisma.authKey.deleteMany({ where: { session_id } });
  }

  /** Return null kalau session tidak ada */
  private async findEngineName(session_id: string): Promise<string | null> {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
      select: { engine: true },
    });
    return session && (session.engine ?? 'baileys');
  }

  /**
   * Sambungkan ulang semua session saat startup. Yang gagal dicoba lagi setelah
   * session lain selesai, maksimal 3 kali. Yang masih dipegang instance lain
   * (atau Redis mati) ditunggu tanpa batas. auth_state tidak pernah dihapus di
   * sini, penghapusan hanya terjadi saat logout (ditangani engine).
   */
  private async reconnectOnStartup() {
    /** ID session yang belum tersambung -> jumlah kegagalannya */
    let pending: Map<string, number> | undefined;
    let listFailures = 0;

    while (!pending || pending.size > 0) {
      // jeda minimum saat mengulang, supaya DELAY_RESTART=0 tidak membanjiri DB
      await delay(
        pending || listFailures > 0
          ? Math.max(this.reconnectDelayMs, 5000)
          : this.reconnectDelayMs,
      );
      if (this.stopped) return;

      let sessions: Session[];
      try {
        sessions = await this.prisma.session.findMany({
          where: {
            connected: true,
            ...(pending && { id: { in: [...pending.keys()] } }),
          },
        });
      } catch (err) {
        this.logger.error(`Gagal mengambil daftar session: ${err}`);
        if (!pending && ++listFailures >= this.maxStartupAttempts) {
          this.logger.error(
            'Reconnect startup menyerah: daftar session tidak terbaca',
          );
          return;
        }
        continue;
      }

      pending = await this.connectSessions(sessions, pending);
    }
  }

  /** Connect satu per satu, return session yang masih perlu dicoba lagi */
  private async connectSessions(
    sessions: Session[],
    previous: Map<string, number> = new Map(),
  ): Promise<Map<string, number>> {
    const pending = new Map<string, number>();

    for (const s of sessions) {
      if (this.stopped) break;

      // has(): sudah disambungkan lewat API selagi menunggu giliran
      if (
        this.connectorRegistry.isDeleting(s.id) ||
        this.connectorRegistry.has(s.id)
      ) {
        continue;
      }

      const failures = previous.get(s.id) ?? 0;
      try {
        const engine = this.engineRegistry.get(s.engine ?? 'baileys');
        await engine.connect(s);
      } catch (err) {
        if (
          err instanceof ConflictException ||
          err instanceof ServiceUnavailableException
        ) {
          // lease belum bisa diambil; WhatsApp belum dihubungi, jadi tanpa jeda
          if (!previous.has(s.id)) {
            this.logger.warn(`Session [${s.name}] menunggu: ${err.message}`);
          }
          pending.set(s.id, failures);
          continue;
        }

        if (err instanceof AuthStateDecryptionError) {
          // masalah key, percuma dicoba lagi
          this.logger.error(
            `Session [${s.name}] gagal didekripsi (cek AUTH_STATE_ENCRYPTION_KEY): ${err.message}`,
          );
        } else if (failures + 1 >= this.maxStartupAttempts) {
          this.logger.error(
            `Session [${s.name}] gagal reconnect, menyerah setelah ${this.maxStartupAttempts} percobaan: ${err}`,
          );
        } else {
          this.logger.error(`Session [${s.name}] gagal reconnect: ${err}`);
          pending.set(s.id, failures + 1);
        }
      }

      // Random delay between 1–3 seconds
      const minDelay = 1000;
      const maxDelay = 3000;
      const randomDelay = minDelay + Math.random() * (maxDelay - minDelay);
      await delay(randomDelay);
    }

    return pending;
  }

  async forceDelete(session_id: string) {
    const engineName =
      this.connectorRegistry.peek(session_id)?.engine ??
      (await this.findEngineName(session_id)) ??
      'baileys';

    this.connectorRegistry.markDeleting(session_id);

    try {
      // dipegang sampai auth bersih, supaya instance lain tidak menyambung dulu
      if (engineName === 'baileys' && !(await this.lease.isOwner(session_id))) {
        await this.lease.acquire(session_id);
      }

      await this.stopEngine(session_id, engineName);

      await this.clearAuth(session_id);

      this.connectorRegistry.unregister(session_id);
      wabot.emit('session.access_revoked', { session_id });

      return { success: true, sessionId: session_id };
    } finally {
      await this.lease.release(session_id);
      this.connectorRegistry.unmarkDeleting(session_id);
    }
  }

  /**
   * Hentikan engine untuk forceDelete. Tetap dipanggil walau connector tidak
   * ada, karena engine bisa punya reconnect tertunda. Error tidak dilempar
   * supaya pembersihan auth tetap jalan.
   */
  private async stopEngine(
    session_id: string,
    engineName: string,
  ): Promise<void> {
    try {
      await this.engineRegistry.get(engineName).stop(session_id);
    } catch (err) {
      this.logger.error(`Gagal menghentikan session ${session_id}: ${err}`);
    }
  }
}
