import { Global, Module } from '@nestjs/common';
import Redis from 'ioredis';
import Redlock, { CompatibleRedisClient } from 'redlock';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';

const logger = new FileLoggerService('RedisModule');

export const REDIS_CLIENT = 'REDIS_CLIENT';
export const REDLOCK = 'REDLOCK';

/**
 * Modul Redis global yang menyediakan klien ioredis dan instance Redlock
 *
 * @remarks
 * Modul ini secara otomatis tersedia di seluruh aplikasi karena didekorasi dengan @Global().
 * Menyediakan dua provider utama:
 * - REDIS_CLIENT: Instance klien Redis menggunakan ioredis
 * - REDLOCK: Instance Redlock untuk distributed locking
 *
 * @example
 * ```typescript
 * // Menggunakan dalam service
 * constructor(
 *   @Inject(REDIS_CLIENT) private redis: Redis,
 *   @Inject(REDLOCK) private redlock: Redlock
 * ) {}
 * ```
 *
 * @public
 */
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: () => {
        // ioredis 6 default RESP3; pakai RESP2 biar reply (termasuk eval Redlock) sama seperti v5
        const protocol = 2;
        const redisUrl = process.env.REDIS_URL;
        if (redisUrl) {
          return new Redis(redisUrl, { protocol });
        }
        const host = process.env.REDIS_HOST || '127.0.0.1';
        const port = parseInt(process.env.REDIS_PORT || '6379', 10);
        return new Redis({ host, port, protocol });
      },
    },
    {
      provide: REDLOCK,
      inject: [REDIS_CLIENT],
      useFactory: (redisClient: Redis) => {
        const clientForRedlock =
          redisClient as unknown as CompatibleRedisClient;

        const redlock = new Redlock([clientForRedlock], {
          driftFactor: 0.01,
          retryCount: 3,
          retryDelay: 200,
          retryJitter: 200,
        });

        redlock.on('clientError', (err) => {
          logger.warn(`Redlock clientError: ${String(err)}`);
        });

        return redlock;
      },
    },
  ],
  exports: [REDIS_CLIENT, REDLOCK],
})
export class RedisModule {}
