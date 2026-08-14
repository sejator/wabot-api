import { Injectable, OnModuleInit } from '@nestjs/common';
import { wabot } from 'src/common/events/wabot.events';
import { SessionPayload } from 'src/common/types/wabot-event.types';

export interface CachedQr {
  qrCodeUrl: string;
  timeout: number;
  generatedAt: Date;
}

/**
 * Menyimpan QR code terakhir yang di-generate per session secara in-memory,
 * supaya bisa diambil ulang lewat REST (GET) tanpa perlu memicu connect() baru
 * dan tanpa WebSocket. QR bersifat transient, jadi tidak disimpan ke DB.
 */
@Injectable()
export class QrCacheService implements OnModuleInit {
  private readonly cache = new Map<string, CachedQr>();

  onModuleInit() {
    wabot.on('session.qr_generated', (payload: SessionPayload) => {
      if (!payload.qrCodeUrl) return;
      this.cache.set(payload.session_id, {
        qrCodeUrl: payload.qrCodeUrl,
        timeout: payload.timeout ?? 60,
        generatedAt: new Date(),
      });
    });

    const clearEvents = [
      'session.connected',
      'session.disconnected',
      'session.qr_timeout',
    ] as const;

    clearEvents.forEach((event) => {
      wabot.on(event, (payload: SessionPayload) => {
        this.cache.delete(payload.session_id);
      });
    });
  }

  get(sessionId: string): CachedQr | null {
    return this.cache.get(sessionId) ?? null;
  }
}
