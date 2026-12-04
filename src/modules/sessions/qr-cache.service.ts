import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/modules/redis/redis.module';
import { wabot } from 'src/common/events/wabot.events';
import { SessionPayload } from 'src/common/types/wabot-event.types';

export interface CachedQr {
  qrCodeUrl: string;
  timeout: number;
  generatedAt: Date;
}

const KEY_PREFIX = 'qr:';

/** Cache QR code terakhir per session di Redis (multi-instance-safe, auto-expire via TTL) */
@Injectable()
export class QrCacheService implements OnModuleInit {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private key(sessionId: string): string {
    return `${KEY_PREFIX}${sessionId}`;
  }

  onModuleInit() {
    wabot.on('session.qr_generated', (payload: SessionPayload) => {
      if (!payload.qrCodeUrl) return;
      const timeout = payload.timeout ?? 60;
      const value: CachedQr = {
        qrCodeUrl: payload.qrCodeUrl,
        timeout,
        generatedAt: new Date(),
      };

      this.redis
        .set(this.key(payload.session_id), JSON.stringify(value), 'EX', timeout)
        .catch(() => {});
    });

    const clearEvents = [
      'session.connected',
      'session.disconnected',
      'session.qr_timeout',
    ] as const;

    clearEvents.forEach((event) => {
      wabot.on(event, (payload: SessionPayload) => {
        this.redis.del(this.key(payload.session_id)).catch(() => {});
      });
    });
  }

  async get(sessionId: string): Promise<CachedQr | null> {
    const raw = await this.redis.get(this.key(sessionId));
    if (!raw) return null;

    const parsed = JSON.parse(raw) as CachedQr;
    return { ...parsed, generatedAt: new Date(parsed.generatedAt) };
  }
}
