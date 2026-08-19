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
import { Prisma } from 'generated/prisma';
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

/**
 * SessionsService (authState berbasis database) yang mendukung engine:
 * - "baileys"
 * - "wwebjs"
 *
 * Catatan penting:
 * - authState disimpan di database (pada kolom JSON: session.authState).
 *   Untuk lingkungan produksi, sangat disarankan agar data ini dienkripsi.
 * - Pastikan hanya satu proses yang melakukan koneksi ke sebuah sesi
 *   pada waktu yang sama (gunakan Redis lock atau DB advisory lock
 *   jika aplikasi berjalan di beberapa instance).
 */

@Injectable()
export class SessionsService implements OnModuleInit {
  private readonly logger = new FileLoggerService(SessionsService.name);
  private readonly reconnectDelayMs =
    parseInt(process.env.DELAY_RESTART || '10', 10) * 1000;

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

  /**
   * Ambil QR code terakhir yang di-generate untuk session (lewat REST, tanpa WebSocket).
   * QR bersifat transient dan hanya tersedia sesaat setelah connect() dipanggil.
   */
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
   * Cek & kurangi kuota kirim pesan session sebelum sebuah pengiriman diproses.
   * quota null/undefined = unlimited. quota 0 = tidak bisa kirim.
   * @throws ForbiddenException jika kuota sudah habis
   */
  async consumeQuota(session_id: string): Promise<void> {
    const session = await this.prisma.session.findUnique({
      where: { id: session_id },
      select: { attributes: true },
    });
    if (!session) throw new NotFoundException('Session not found');

    const attributes = (session.attributes as SessionAttributes) || {};
    if (attributes.quota === null || attributes.quota === undefined) return;

    // Decrement atomik di level DB (bukan read-then-write) supaya beberapa
    // request bersamaan tidak bisa sama-sama lolos cek quota > 0 sebelum
    // salah satu sempat menulis hasil decrement-nya (race/TOCTOU).
    const updated = await this.prisma.$executeRaw`
      UPDATE sessions
      SET attributes = jsonb_set(
        attributes,
        '{quota}',
        to_jsonb((attributes->>'quota')::int - 1)
      )
      WHERE id = ${session_id}
        AND (attributes->>'quota')::int > 0
    `;

    if (updated === 0) {
      throw new ForbiddenException('Kuota pengiriman pesan sudah habis');
    }

    const connector = this.connectorRegistry.get(session_id);
    if (connector) {
      const fresh = await this.prisma.session.findUnique({
        where: { id: session_id },
        select: { attributes: true },
      });
      if (fresh)
        connector.sessionAttributes = fresh.attributes as SessionAttributes;
    }
  }

  async find(name: string) {
    const session = await this.prisma.session.findFirst({ where: { name } });
    if (!session) throw new NotFoundException('Session not found');

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { auth_state, api_key, ...sessionSafe } = session;
    return sessionSafe;
  }

  async create(dto: CreateSessionDto) {
    if (!EngineTypes.includes(dto.engine)) {
      throw new BadRequestException(`Unsupported engine type: ${dto.engine}`);
    }

    try {
      const existing = await this.prisma.session.findUnique({
        where: { name: dto.name },
        select: { attributes: true },
      });
      const existingAttributes =
        (existing?.attributes as SessionAttributes) || {};

      // merge (bukan replace total) supaya field seperti webhook_secret yang
      // sudah pernah di-generate tidak hilang kalau client update session
      // tanpa menyertakannya lagi.
      const mergedAttributes: SessionAttributes = {
        ...existingAttributes,
        ...dto.attributes,
        webhook_secret:
          dto.attributes?.webhook_secret ||
          existingAttributes.webhook_secret ||
          generateWebhookSecret(),
      };

      const session = await this.prisma.session.upsert({
        where: { name: dto.name },
        update: {
          engine: dto.engine,
          attributes: mergedAttributes as unknown as Prisma.InputJsonValue,
        },
        create: {
          name: dto.name,
          engine: dto.engine,
          attributes: mergedAttributes as unknown as Prisma.InputJsonValue,
          api_key: generateApiKey(),
        },
      });

      // created_at === updated_at persis hanya terjadi tepat setelah row dibuat
      // (@updatedAt selalu mengubah updated_at di setiap update()), jadi aman
      // dipakai sebagai penanda "baru dibuat" tanpa query tambahan/race.
      const isNew =
        session.created_at.getTime() === session.updated_at.getTime();

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { auth_state, api_key, ...sessionSafe } = session;
      // api_key hanya ditampilkan sekali saat session baru dibuat
      return isNew ? { ...sessionSafe, api_key } : sessionSafe;
    } catch (error) {
      console.error('Error saat create/update session:', error);
      throw new InternalServerErrorException('Internal server error');
    }
  }

  async update(id: string, dto: UpdateSessionDto) {
    if (dto.engine && !EngineTypes.includes(dto.engine)) {
      throw new BadRequestException(`Unsupported engine type: ${dto.engine}`);
    }

    try {
      const attributes = dto.attributes
        ? (dto.attributes as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull;

      const updatedSession = await this.prisma.session.update({
        where: { id },
        data: {
          engine: dto.engine,
          attributes: attributes,
        },
      });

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
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (error) {
      throw new InternalServerErrorException('Internal server error');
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

  private async reconnectOnStartup() {
    // on startup, auto-connect all sessions
    await delay(this.reconnectDelayMs);
    const sessions = await this.prisma.session.findMany({
      where: { connected: true },
    });

    for (const s of sessions) {
      try {
        if (this.connectorRegistry.isDeleting(s.id)) {
          continue;
        }
        const engine = this.engineRegistry.get(s.engine ?? 'baileys');
        await engine.connect(s);
      } catch (err) {
        if (err instanceof AuthStateDecryptionError) {
          // masalah konfigurasi (AUTH_STATE_ENCRYPTION_KEY hilang/berubah/data corrupt),
          // BUKAN sesi WA yang invalid — jangan hapus auth_state, biar bisa dipulihkan
          // begitu key yang benar dipasang kembali.
          this.logger.error(
            `Session [${s.name}] gagal didekripsi (cek AUTH_STATE_ENCRYPTION_KEY): ${err.message}`,
          );
          continue;
        }

        // jika gagal login karena auth invalid, tandai disconnected
        await this.prisma.session.update({
          where: { id: s.id },
          data: { connected: false, auth_state: Prisma.DbNull },
        });
        this.logger.warn(
          `Session [${s.name}] expired or invalid. Marked disconnected.`,
        );
      }

      // Random delay between 1–3 seconds
      const minDelay = 1000;
      const maxDelay = 3000;
      const randomDelay = minDelay + Math.random() * (maxDelay - minDelay);
      await delay(randomDelay);
    }
  }

  async forceDelete(session_id: string) {
    this.connectorRegistry.markDeleting(session_id);

    try {
      const connector = this.connectorRegistry.get(session_id);

      if (connector) {
        const engine = this.engineRegistry.get(connector.engine);
        await engine.stop(session_id);
      }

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

      return { success: true, sessionId: session_id };
    } finally {
      this.connectorRegistry.unmarkDeleting(session_id);
    }
  }
}
