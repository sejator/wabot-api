import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  OnModuleInit,
  InternalServerErrorException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { delay } from 'src/common/utils/general.util';
import { Prisma, Session } from 'generated/prisma';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { UpdateSessionDto } from './dto/update-session.dto';
import {
  Connector,
  EngineTypes,
  SessionAttributes,
} from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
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

/**
 * SessionsService — lifecycle session untuk engine "baileys", "wwebjs",
 * dan "wppconnect".
 *
 * Catatan penting:
 * - Baileys: auth state di DB (creds terenkripsi di `session.auth_state`,
 *   key granular di tabel `auth_keys`). WWebJS/WPPConnect: di filesystem.
 * - Pastikan hanya satu proses yang melakukan koneksi ke sebuah sesi
 *   pada waktu yang sama (gunakan Redis lock atau DB advisory lock
 *   jika aplikasi berjalan di beberapa instance).
 */

@Injectable()
export class SessionsService implements OnModuleInit {
  private readonly logger = new FileLoggerService(SessionsService.name);
  private readonly reconnectDelayMs =
    parseInt(process.env.DELAY_RESTART || '10', 10) * 1000;
  private readonly maxStartupAttempts = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly engineRegistry: EngineManager,
    private readonly qrCache: QrCacheService,
  ) {}

  onModuleInit() {
    void this.reconnectOnStartup();
  }

  async findAll() {
    const sessions = await this.prisma.session.findMany({
      orderBy: { created_at: 'desc' },
    });

    return sessions.map((session) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = session;
      return sessionSafe;
    });
  }

  /**
   * Ambil status koneksi terkini tanpa memicu percobaan connect baru.
   */
  async status(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });
    if (!session) throw new NotFoundException('Session not found');

    const connector = this.connectorRegistry.get(session_id);

    return {
      session_id: session.id,
      name: session.name,
      engine: session.engine,
      connected: connector ? connector.isConnected() : session.connected,
    };
  }

  /** Ambil QR code terakhir untuk session lewat REST (tanpa WebSocket) */
  async getQr(session_id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
    });
    if (!session) throw new NotFoundException('Session not found');

    if (session.connected) {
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
    return sessionSafe;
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
            ...before,
            ...dto.attributes,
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
      // api_key hanya ditampilkan sekali saat session baru dibuat
      return isNew ? { ...sessionSafe, api_key } : sessionSafe;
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
          const after: SessionAttributes = { ...before, ...dto.attributes };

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
      return sessionSafe;
    } catch (error) {
      this.logger.error(`Gagal update session ${id}: ${error}`);
      throw new InternalServerErrorException('Internal server error');
    }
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

  async stop(session_id: string) {
    const connector = this.connectorRegistry.get(session_id);
    if (connector && connector.isConnected()) {
      const engine = this.engineRegistry.get(connector.engine);
      return await engine.stop(session_id);
    }
  }

  /**
   * Sambungkan ulang semua session saat startup. Yang gagal dicoba lagi setelah
   * session lain selesai. auth_state tidak pernah dihapus di sini, penghapusan
   * hanya terjadi saat logout (ditangani engine).
   */
  private async reconnectOnStartup() {
    let failedIds: string[] | undefined;

    for (let attempt = 1; attempt <= this.maxStartupAttempts; attempt++) {
      await delay(this.reconnectDelayMs);

      try {
        const sessions = await this.prisma.session.findMany({
          where: {
            connected: true,
            ...(failedIds && { id: { in: failedIds } }),
          },
        });
        failedIds = await this.connectSessions(sessions);
      } catch (err) {
        this.logger.error(
          `Gagal mengambil daftar session (percobaan ${attempt}): ${err}`,
        );
        continue;
      }

      if (failedIds.length === 0) return;
    }

    this.logger.error(
      `Reconnect startup menyerah setelah ${this.maxStartupAttempts} percobaan: ${failedIds?.join(', ') ?? 'daftar session tidak terbaca'}`,
    );
  }

  /** Connect satu per satu, return ID session yang gagal dan layak dicoba lagi */
  private async connectSessions(sessions: Session[]): Promise<string[]> {
    const failedIds: string[] = [];

    for (const s of sessions) {
      // has(): sudah disambungkan lewat API selagi menunggu giliran
      if (
        this.connectorRegistry.isDeleting(s.id) ||
        this.connectorRegistry.has(s.id)
      ) {
        continue;
      }

      try {
        const engine = this.engineRegistry.get(s.engine ?? 'baileys');
        await engine.connect(s);
      } catch (err) {
        if (err instanceof AuthStateDecryptionError) {
          // masalah key, percuma dicoba lagi
          this.logger.error(
            `Session [${s.name}] gagal didekripsi (cek AUTH_STATE_ENCRYPTION_KEY): ${err.message}`,
          );
        } else {
          this.logger.error(`Session [${s.name}] gagal reconnect: ${err}`);
          failedIds.push(s.id);
        }
      }

      // Random delay between 1–3 seconds
      const minDelay = 1000;
      const maxDelay = 3000;
      const randomDelay = minDelay + Math.random() * (maxDelay - minDelay);
      await delay(randomDelay);
    }

    return failedIds;
  }

  async forceDelete(session_id: string) {
    this.connectorRegistry.markDeleting(session_id);

    try {
      await this.stopEngine(session_id);

      await this.prisma.session.update({
        where: { id: session_id },
        data: {
          connected: false,
          auth_state: Prisma.DbNull,
        },
      });

      await this.prisma.authKey.deleteMany({
        where: { session_id },
      });

      this.connectorRegistry.unregister(session_id);
      wabot.emit('session.access_revoked', { session_id });

      return { success: true, sessionId: session_id };
    } finally {
      this.connectorRegistry.unmarkDeleting(session_id);
    }
  }

  /**
   * Hentikan engine untuk forceDelete. Tetap dipanggil walau connector tidak
   * ada, karena engine bisa punya reconnect tertunda. Error tidak dilempar
   * supaya pembersihan auth tetap jalan.
   */
  private async stopEngine(session_id: string): Promise<void> {
    try {
      const session = await this.prisma.session.findUnique({
        where: { id: session_id },
        select: { engine: true },
      });
      const engineName =
        this.connectorRegistry.peek(session_id)?.engine ??
        session?.engine ??
        'baileys';
      await this.engineRegistry.get(engineName).stop(session_id);
    } catch (err) {
      this.logger.error(`Gagal menghentikan session ${session_id}: ${err}`);
    }
  }
}
