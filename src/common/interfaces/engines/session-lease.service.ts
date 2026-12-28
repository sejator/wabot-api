import { randomUUID } from 'crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/modules/redis/redis.module';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';

export const SESSION_LEASE_TTL_MS = 30_000;
export const SESSION_LEASE_RENEW_MS = 10_000;
const COMMAND_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 3_000;

// Dipakai untuk mengambil dan memperpanjang. Key yang hilang (mis. Redis
// restart) diambil lagi selama belum ada pemilik baru.
const CLAIM_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1`;

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])`;

interface Lease {
  expiresAt: number;
}

/**
 * Penanda di Redis bahwa sebuah session dipegang satu instance, supaya dua
 * instance tidak membuka socket dan menulis auth state yang sama.
 */
@Injectable()
export class SessionLeaseService {
  private readonly logger = new FileLoggerService(SessionLeaseService.name);
  private readonly owner = randomUUID();
  private readonly held = new Map<string, Lease>();
  private lostListener?: (session_id: string) => void;
  private timer?: NodeJS.Timeout;
  private renewing = false;
  private closed = false;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Dipanggil saat lease ternyata sudah diambil instance lain */
  onLost(listener: (session_id: string) => void): void {
    this.lostListener = listener;
  }

  /**
   * Ambil lease; aman dipanggil lagi oleh pemiliknya.
   * 409 kalau dipegang instance lain, 503 kalau Redis tidak bisa dipakai.
   */
  async acquire(session_id: string): Promise<void> {
    this.assertOpen();
    const sentAt = Date.now();
    if (!(await this.request(() => this.claim(session_id)))) {
      throw this.heldElsewhere();
    }

    const lease = this.held.get(session_id) ?? { expiresAt: 0 };
    lease.expiresAt = sentAt + SESSION_LEASE_TTL_MS;
    this.held.set(session_id, lease);

    if (this.closed) {
      await this.release(session_id);
      this.assertOpen();
    }
    this.timer ??= setInterval(
      () => void this.renewAll(),
      SESSION_LEASE_RENEW_MS,
    ).unref();
  }

  /** Lempar 409 kalau session dipegang instance lain, tanpa mengambil lease */
  async assertNotHeldElsewhere(session_id: string): Promise<void> {
    const owner = await this.request(() =>
      this.withTimeout(this.redis.get(this.key(session_id))),
    );
    if (owner && owner !== this.owner) throw this.heldElsewhere();
  }

  /** Lepas lease milik sendiri (best-effort, sisanya kedaluwarsa lewat TTL) */
  async release(session_id: string): Promise<void> {
    if (!this.held.delete(session_id)) return;
    if (this.redis.status !== 'ready') return;

    try {
      await this.withTimeout(
        this.redis.eval(RELEASE_SCRIPT, 1, this.key(session_id), this.owner),
      );
    } catch (err) {
      this.logger.warn(`Gagal melepas lease session ${session_id}: ${err}`);
    }
  }

  /**
   * Apakah instance ini masih pemilik session. Lease yang lewat waktu (mis.
   * proses sempat terhenti) dipastikan dulu ke Redis. Kalau Redis mati, pemilik
   * terakhir tetap dianggap pemilik karena tidak ada yang bisa mengambil alih.
   */
  async isOwner(session_id: string): Promise<boolean> {
    const lease = this.held.get(session_id);
    if (!lease) return false;
    if (Date.now() < lease.expiresAt || this.redis.status !== 'ready') {
      return true;
    }

    try {
      return await this.renew(session_id, lease);
    } catch {
      return true;
    }
  }

  /** Tolak lease baru, tutup socket, lalu lepas semua lease */
  async shutdown(closeSockets: () => Promise<unknown>): Promise<void> {
    this.closed = true;
    try {
      await this.withTimeout(closeSockets(), CLOSE_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`Gagal menutup socket saat berhenti: ${err}`);
    }
    clearInterval(this.timer);
    await Promise.all([...this.held.keys()].map((id) => this.release(id)));
  }

  private async renewAll(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      const results = await Promise.allSettled(
        [...this.held].map(([id, lease]) => this.renew(id, lease)),
      );
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length > 0) {
        this.logger.warn(
          `Gagal memperpanjang ${failed.length} lease session: ${failed[0].reason}`,
        );
      }
    } finally {
      this.renewing = false;
    }
  }

  private async renew(session_id: string, lease: Lease): Promise<boolean> {
    const sentAt = Date.now();
    if (await this.claim(session_id)) {
      lease.expiresAt = sentAt + SESSION_LEASE_TTL_MS;
      return true;
    }

    // bisa sudah dilepas atau dilaporkan selagi menunggu Redis
    if (this.held.get(session_id) === lease) {
      this.held.delete(session_id);
      this.logger.warn(`Session ${session_id} diambil alih instance lain`);
      this.lostListener?.(session_id);
    }
    return false;
  }

  private async claim(session_id: string): Promise<boolean> {
    const claimed = await this.withTimeout(
      this.redis.eval(
        CLAIM_SCRIPT,
        1,
        this.key(session_id),
        this.owner,
        SESSION_LEASE_TTL_MS,
      ),
    );
    return claimed === 1;
  }

  private async request<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      this.logger.error(`Lease session gagal, Redis bermasalah: ${err}`);
      throw new ServiceUnavailableException('Redis tidak tersedia');
    }
  }

  /** Tanpa batas waktu, perintah ioredis menunggu selama koneksi menggantung */
  private async withTimeout<T>(
    promise: Promise<T>,
    ms = COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`tidak selesai dalam ${ms}ms`)),
        ms,
      );
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ServiceUnavailableException('Aplikasi sedang berhenti');
    }
  }

  private heldElsewhere(): ConflictException {
    return new ConflictException('Session sedang dipegang instance lain');
  }

  private key(session_id: string): string {
    return `wa:session-lease:${session_id}`;
  }
}
