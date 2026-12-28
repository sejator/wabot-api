import { createHash, randomUUID } from 'crypto';
import { Injectable, Inject } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import {
  SessionEvent,
  MessageEvent,
  MessagePayload,
  SessionPayload,
} from 'src/common/types/wabot-event.types';

export interface WebhookQueueItem {
  /** Diisi saat enqueue; membuat setiap job unik di sorted set Redis */
  id?: string;
  url: string;
  secret: string;
  event: SessionEvent | MessageEvent;
  payload: SessionPayload | MessagePayload;
  isAdmin: boolean;
  createdAt: number;
  retryCount?: number;
}

/** Job yang sedang diproses; `raw` adalah kunci ack-nya di Redis */
export interface ClaimedWebhook {
  raw: string;
  destination: string;
  item: WebhookQueueItem & { id: string };
}

/** Harus lebih lama dari batas waktu kirim webhook + simpan dead-letter */
export const WEBHOOK_LEASE_MS = 30_000;

const MOVE_BATCH = 100;

const ENQUEUE_SCRIPT = `
redis.call('LPUSH', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], 'NX', ARGV[2], ARGV[3])
return 1`;

const CLAIM_SCRIPT = `
local raw = redis.call('RPOP', KEYS[1])
if not raw then
  redis.call('ZREM', KEYS[2], ARGV[1])
  return false
end
redis.call('ZADD', KEYS[3], ARGV[3], raw)
if redis.call('LLEN', KEYS[1]) == 0 then
  redis.call('ZREM', KEYS[2], ARGV[1])
else
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
end
return raw`;

const RETRY_SCRIPT = `
if redis.call('ZREM', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
return 1`;

// ARGV[4] = '1': taruh paling depan (job yang prosesnya mati), selain itu paling belakang
const RELEASE_SCRIPT = `
if redis.call('ZREM', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call(ARGV[4] == '1' and 'RPUSH' or 'LPUSH', KEYS[2], ARGV[1])
redis.call('ZADD', KEYS[3], 'NX', ARGV[2], ARGV[3])
return 1`;

const MIGRATE_SCRIPT = `
if redis.call('LREM', KEYS[1], -1, ARGV[1]) == 0 then return 0 end
if ARGV[2] ~= '' then
  redis.call('LPUSH', KEYS[2], ARGV[2])
  redis.call('ZADD', KEYS[3], 'NX', ARGV[3], ARGV[4])
end
return 1`;

/**
 * Antrian webhook yang tahan restart: satu list per URL tujuan, sorted set
 * `processing` (skor = akhir lease), dan sorted set `retry` (skor = jadwal).
 * Setiap job selalu berada di salah satunya sampai di-ack.
 */
@Injectable()
export class WebhookQueueService {
  private readonly logger = new FileLoggerService(WebhookQueueService.name);

  /** List tunggal dari versi lama, hanya dikuras oleh `migrateLegacy` */
  private readonly LEGACY_KEY = 'webhook:queue';
  /** Tujuan yang punya antrian, skor = terakhir dilayani */
  private readonly DESTINATIONS_KEY = 'webhook:destinations';
  private readonly PROCESSING_KEY = 'webhook:processing';
  private readonly RETRY_KEY = 'webhook:retry';

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async enqueue(data: WebhookQueueItem): Promise<void> {
    const destination = this.destinationOf(data.url);

    await this.redis.eval(
      ENQUEUE_SCRIPT,
      2,
      this.listKey(destination),
      this.DESTINATIONS_KEY,
      this.serialize(data),
      Date.now(),
      destination,
    );
  }

  /** Ambil satu job dari masing-masing tujuan, dimulai dari yang paling lama menunggu */
  async claim(
    limit: number,
    busy: ReadonlySet<string>,
  ): Promise<ClaimedWebhook[]> {
    if (limit <= 0) return [];

    const candidates = await this.redis.zrange(
      this.DESTINATIONS_KEY,
      0,
      limit + busy.size - 1,
    );
    const destinations = candidates
      .filter((destination) => !busy.has(destination))
      .slice(0, limit);

    // allSettled: job yang sudah terambil tetap diproses walau claim lain gagal
    const results = await Promise.allSettled(
      destinations.map((destination) => this.claimOne(destination)),
    );

    const claimed: ClaimedWebhook[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(
          `Gagal mengambil webhook: ${(result.reason as Error).message}`,
        );
      } else if (result.value) {
        claimed.push(result.value);
      }
    }
    return claimed;
  }

  /** Tandai job selesai */
  async ack(job: ClaimedWebhook): Promise<void> {
    await this.redis.zrem(this.PROCESSING_KEY, job.raw);
  }

  /** Jadwalkan ulang job. Diabaikan bila lease-nya sudah diambil alih */
  async retryLater(
    job: ClaimedWebhook,
    retryCount: number,
    delayMs: number,
  ): Promise<void> {
    await this.redis.eval(
      RETRY_SCRIPT,
      2,
      this.PROCESSING_KEY,
      this.RETRY_KEY,
      job.raw,
      this.serialize({ ...job.item, retryCount }),
      Date.now() + delayMs,
    );
  }

  /** Kembalikan ke antrian: retry yang jatuh tempo dan job yang lease-nya habis */
  async releaseDue(): Promise<void> {
    await this.releaseFrom(this.RETRY_KEY, false);
    await this.releaseFrom(this.PROCESSING_KEY, true);
  }

  /** Pindahkan job dari list versi lama ke antrian per tujuan */
  async migrateLegacy(): Promise<void> {
    const raws = await this.redis.lrange(this.LEGACY_KEY, -MOVE_BATCH, -1);

    // ujung kanan adalah yang paling lama
    for (const raw of raws.reverse()) {
      const item = this.parse(raw);
      const destination = item ? this.destinationOf(item.url) : '';

      await this.redis.eval(
        MIGRATE_SCRIPT,
        3,
        this.LEGACY_KEY,
        this.listKey(destination),
        this.DESTINATIONS_KEY,
        raw,
        item ? this.serialize(item) : '',
        Date.now(),
        destination,
      );
    }
  }

  private async claimOne(destination: string): Promise<ClaimedWebhook | null> {
    const now = Date.now();
    const raw = (await this.redis.eval(
      CLAIM_SCRIPT,
      3,
      this.listKey(destination),
      this.DESTINATIONS_KEY,
      this.PROCESSING_KEY,
      destination,
      now,
      now + WEBHOOK_LEASE_MS,
    )) as string | null;
    if (!raw) return null;

    const item = this.parse(raw);
    if (!item) {
      await this.redis.zrem(this.PROCESSING_KEY, raw);
      return null;
    }
    return { raw, destination, item: { ...item, id: item.id ?? randomUUID() } };
  }

  private async releaseFrom(key: string, expired: boolean): Promise<void> {
    const raws = await this.redis.zrangebyscore(
      key,
      '-inf',
      Date.now(),
      'LIMIT',
      0,
      MOVE_BATCH,
    );

    for (const raw of raws) {
      const item = this.parse(raw);
      if (!item) {
        await this.redis.zrem(key, raw);
        continue;
      }
      if (expired) {
        this.logger.warn(
          `Webhook ${item.event} -> ${item.url} belum selesai diproses, dikembalikan ke antrian`,
        );
      }

      const destination = this.destinationOf(item.url);
      await this.redis.eval(
        RELEASE_SCRIPT,
        3,
        key,
        this.listKey(destination),
        this.DESTINATIONS_KEY,
        raw,
        Date.now(),
        destination,
        expired ? '1' : '0',
      );
    }
  }

  private serialize(item: WebhookQueueItem): string {
    return JSON.stringify({
      ...item,
      id: item.id ?? randomUUID(),
      retryCount: item.retryCount ?? 0,
    });
  }

  /** Isi job tidak ikut dicatat karena memuat secret */
  private parse(raw: string): WebhookQueueItem | null {
    try {
      const item = JSON.parse(raw) as WebhookQueueItem | null;
      if (typeof item?.url === 'string') return item;
    } catch {
      // ditangani di bawah
    }
    this.logger.error('Job webhook rusak di Redis, dibuang');
    return null;
  }

  private destinationOf(url: string): string {
    return createHash('sha256').update(url).digest('hex');
  }

  private listKey(destination: string): string {
    return `webhook:queue:${destination}`;
  }
}
