import { Injectable, OnModuleInit } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { WebhookQueueItem, WebhookQueueService } from './webhook-queue.service';
import {
  signWebhookPayload,
  buildWebhookHeaders,
} from 'src/common/utils/webhook-signature.util';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { AxiosError } from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'generated/prisma';

@Injectable()
export class WebhookWorkerService implements OnModuleInit {
  private readonly logger = new FileLoggerService(WebhookWorkerService.name);

  constructor(
    private readonly http: HttpService,
    private readonly queue: WebhookQueueService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    void this.startWorker();
  }

  private async startWorker(): Promise<void> {
    const processQueue = async (): Promise<void> => {
      try {
        // proses 5 item per batch
        for (let i = 0; i < 5; i++) {
          const item = await this.queue.dequeue();
          if (!item) break;
          await this.processWebhook(item);
        }
      } catch (err) {
        this.logger.error(`Worker error: ${(err as Error).message}`);
      } finally {
        setTimeout(() => void processQueue(), 1000);
      }
    };

    await processQueue();
  }

  private async processWebhook(item: WebhookQueueItem): Promise<void> {
    const { url, secret, event, payload, isAdmin } = item;
    const retryCount = item.retryCount ?? 0;

    const { signature } = signWebhookPayload(payload, secret);

    try {
      const response = await firstValueFrom(
        this.http.post(
          url,
          { data: payload },
          {
            headers: buildWebhookHeaders(event, signature),
            timeout: 10000,
          },
        ),
      );

      this.logger.debug(
        `[${isAdmin ? 'ADMIN' : 'DEVICE'}] Webhook OK ${event} -> ${url} (${response.status})`,
      );
    } catch (error) {
      const err = error as AxiosError;

      this.logger.error(
        `[${isAdmin ? 'ADMIN' : 'DEVICE'}] Webhook ${event} -> ${url} GAGAL | session ${
          payload.session_id
        } | percobaan ke-${retryCount} | error: ${err.response?.status || err.message}`,
      );

      // maksimal 3 percobaan
      if (retryCount >= 3) {
        this.logger.error(
          `[${isAdmin ? 'ADMIN' : 'DEVICE'}] Webhook ${event} -> ${url} gagal setelah 3x percobaan`,
        );
        await this.deadLetter(item, err.response?.status || err.message);
        return;
      }

      await this.requeueWithDelay(item);
    }
  }

  /** Simpan webhook yang gagal permanen (setelah max retry) untuk investigasi/retry manual */
  private async deadLetter(
    item: WebhookQueueItem,
    error: string | number | undefined,
  ): Promise<void> {
    try {
      await this.prisma.failedWebhook.create({
        data: {
          url: item.url,
          event: item.event,
          payload: item.payload as unknown as Prisma.InputJsonValue,
          is_admin: item.isAdmin,
          retry_count: item.retryCount ?? 0,
          error: error ? String(error) : null,
        },
      });
    } catch (err) {
      this.logger.error(
        `Gagal menyimpan dead-letter webhook: ${(err as Error).message}`,
      );
    }
  }

  // non-blocking: delay dijadwalkan terpisah supaya worker tetap lanjut proses item lain
  private requeueWithDelay(item: WebhookQueueItem): Promise<void> {
    const retry = (item.retryCount ?? 0) + 1;

    const delay = Math.pow(2, retry) * 1000; // exponential backoff: 2s, 4s, 8s

    this.logger.warn(
      `Retry webhook ${item.event} -> ${item.url} dalam ${delay / 1000}s (percobaan ${retry})`,
    );

    setTimeout(() => {
      this.queue.enqueue({ ...item, retryCount: retry }).catch((err) => {
        this.logger.error(
          `Gagal requeue webhook ${item.event} -> ${item.url}: ${(err as Error).message}`,
        );
      });
    }, delay);

    return Promise.resolve();
  }
}
