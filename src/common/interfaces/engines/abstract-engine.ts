import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Session } from 'generated/prisma';
import { IEngine } from './engine.interface';
import { SessionPayload } from 'src/common/types/wabot-event.types';

/** Pesan `session.error` yang aman dibaca klien; penyebabnya hanya di log */
export const SESSION_START_ERROR = 'Gagal memulai koneksi session';

/**
 * AbstractEngine
 *
 * Base class untuk semua engine (misal: BaileysEngine, WWebJSEngine, dll).
 * Tidak lagi menyimpan registry global.
 * Setiap instance engine dikelola lewat dependency injection
 * dan diambil via EngineRegistryService.
 */
export abstract class AbstractEngine implements IEngine {
  protected readonly logger: FileLoggerService;
  private readonly connecting = new Map<string, Promise<SessionPayload>>();

  constructor(
    protected readonly prisma: PrismaService,
    public readonly name: string,
  ) {
    this.logger = new FileLoggerService(name);
  }

  /**
   * Membuat koneksi baru. Panggilan bersamaan untuk session yang sama
   * menunggu proses connect yang sedang berjalan.
   */
  connect(session: Session): Promise<SessionPayload> {
    const running = this.connecting.get(session.id);
    if (running) return running;

    const attempt = this.openConnection(session).finally(() => {
      this.connecting.delete(session.id);
    });
    this.connecting.set(session.id, attempt);
    return attempt;
  }

  /**
   * Apakah connect() sudah selesai tetapi session masih menunggu scan QR atau
   * login. Memanggil connect() lagi akan mengganti QR yang sudah tampil.
   */
  isAwaitingScan(sessionId: string): boolean {
    return !this.connecting.has(sessionId) && this.hasPending(sessionId);
  }

  /** Apakah ada koneksi yang sudah dibuka tetapi belum tersambung */
  protected abstract hasPending(sessionId: string): boolean;

  /** Tutup sisa koneksi yang gagal, supaya tidak menghalangi koneksi baru */
  closeFailed(sessionId: string): Promise<void> {
    void sessionId;
    return Promise.resolve();
  }

  /**
   * Proses connect spesifik engine, dipanggil lewat connect().
   */
  protected abstract openConnection(session: Session): Promise<SessionPayload>;

  /**
   * Menghentikan koneksi dan menghapus connector aktif.
   */
  abstract stop(sessionId: string): Promise<void>;

  /**
   * Opsional: Reconnect ke sesi lama tanpa login ulang.
   */
  reconnect?(session: Session): Promise<any>;

  /**
   * Update status koneksi di database.
   */
  protected async updateSessionConnectedState(
    sessionId: string,
    connected: boolean,
  ) {
    await this.prisma.session.update({
      where: { id: sessionId },
      data: connected
        ? { connected: true }
        : { connected: false, auth_state: Prisma.DbNull },
    });
  }

  /**
   * Menghapus field `auth_state` sebelum dikirim ke client.
   */
  protected omitAuthState<T extends { auth_state?: unknown }>(
    session: T,
  ): Omit<T, 'auth_state'> {
    const { auth_state, ...safe } = session;
    void auth_state;
    return safe;
  }
}
