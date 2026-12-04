import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MessageEvent,
  MessagePayload,
  SessionEvent,
  SessionPayload,
} from 'src/common/types/wabot-event.types';
import { SessionAttributes } from 'src/common/types/session.type';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { WebhookQueueService } from './webhook-queue.service';
import { wabot } from 'src/common/events/wabot.events';

@Injectable()
export class WebhookService {
  private readonly logger = new FileLoggerService(WebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: WebhookQueueService,
  ) {}

  /** Daftar webhook yang gagal permanen (dead-letter) untuk investigasi */
  async listFailedWebhooks(limit = 50, offset = 0) {
    return this.prisma.failedWebhook.findMany({
      orderBy: { created_at: 'desc' },
      take: Math.min(limit, 200),
      skip: offset,
    });
  }

  /** Retry manual webhook dari dead-letter */
  async retryFailedWebhook(id: string): Promise<void> {
    const failed = await this.prisma.failedWebhook.findUnique({
      where: { id },
    });
    if (!failed) throw new NotFoundException('Failed webhook not found');

    const payload = failed.payload as unknown as
      MessagePayload | SessionPayload;

    const session = await this.prisma.session.findUnique({
      where: { id: payload.session_id },
      select: { attributes: true },
    });
    const secret = (session?.attributes as SessionAttributes | undefined)
      ?.webhook_secret;

    if (!secret) {
      throw new BadRequestException(
        'Secret webhook tidak tersedia (session.webhook_secret belum diset), tidak bisa retry',
      );
    }

    await this.queue.enqueue({
      url: failed.url,
      secret,
      event: failed.event as MessageEvent | SessionEvent,
      payload,
      isAdmin: failed.is_admin,
      createdAt: Date.now(),
      retryCount: 0,
    });

    await this.prisma.failedWebhook.delete({ where: { id } });
  }

  /**
   * Kirim webhook status pesan (sent/delivered/read/failed). Kalau caller
   * sudah punya `attributes` di memori (mis. dari connector), oper langsung
   * lewat parameter ketiga supaya tidak perlu query session lagi ke DB.
   */
  async statusMessage(
    event: MessageEvent,
    payload: MessagePayload,
    attributes?: SessionAttributes,
  ): Promise<void> {
    // realtime ke klien WebSocket (satu titik untuk ketiga engine)
    wabot.emit(event, payload);
    await this.webhookServerAdmin(event, payload, attributes);
  }

  /**
   * Webhook pesan masuk — asinkron lewat queue (retry + dead-letter).
   * Response body webhook tidak lagi dipakai untuk auto-reply; client
   * membalas lewat endpoint POST /send/reply.
   */
  async incomingMessage(
    event: MessageEvent,
    sessionId: string,
    payload: SessionPayload | MessagePayload,
  ): Promise<void> {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { attributes: true },
    });
    const attributes = session?.attributes as SessionAttributes | undefined;

    if (attributes?.quota === 0) {
      this.logger.warn(`[QUOTA] Session ${sessionId} kuota habis`);
      return;
    }

    // realtime ke klien WebSocket, juga untuk session tanpa webhook_url
    wabot.emit(event, payload as MessagePayload);

    if (!attributes?.webhook_url) return;

    if (!attributes.webhook_secret) {
      this.logger.warn(
        `webhook_secret belum diset untuk session, webhook incoming dibatalkan: ${sessionId}`,
      );
      return;
    }

    await this.queue.enqueue({
      url: attributes.webhook_url,
      secret: attributes.webhook_secret,
      event,
      payload,
      isAdmin: false,
      createdAt: Date.now(),
    });
  }

  /**
   * Kirim webhook ke attributes.webhook_url session (semua event). Kalau
   * `attributes` tidak dioper (caller belum punya di memori), fetch dari DB.
   */
  async webhookServerAdmin(
    event: SessionEvent | MessageEvent,
    payload: SessionPayload | MessagePayload,
    attributes?: SessionAttributes,
  ): Promise<void> {
    if (!attributes) {
      const session = await this.prisma.session.findUnique({
        where: { id: payload.session_id },
        select: { attributes: true },
      });
      attributes = session?.attributes as SessionAttributes | undefined;
    }

    const webhookUrl = attributes?.webhook_url;
    if (!webhookUrl) return;

    const secret = attributes?.webhook_secret;
    if (!secret) {
      this.logger.warn(
        `webhook_secret belum diset, webhook admin dibatalkan untuk session ${payload.session_id}`,
      );
      return;
    }

    await this.queue.enqueue({
      url: webhookUrl,
      secret,
      event,
      payload,
      isAdmin: true,
      createdAt: Date.now(),
    });
  }
}
