import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { ClaimedWebhook, WebhookQueueService } from './webhook-queue.service';
import {
  signWebhookPayload,
  buildWebhookHeaders,
} from 'src/common/utils/webhook-signature.util';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { AxiosError } from 'axios';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'generated/prisma';

const POLL_INTERVAL_MS = 1000;
/** Jumlah tujuan yang dikirimi bersamaan, masing-masing satu request */
const MAX_CONCURRENCY = 10;
const REQUEST_TIMEOUT_MS = 10_000;
/** Batas total request; `timeout` axios tidak menghentikan respons yang menetes */
const REQUEST_HARD_LIMIT_MS = 15_000;
const MAX_RETRY = 3;
/** Jeda dan batas umur saat dead-letter gagal disimpan (mis. DB mati) */
const DEAD_LETTER_RETRY_MS = 60_000;
const DEAD_LETTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class WebhookWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new FileLoggerService(WebhookWorkerService.name);

  /** Tujuan yang sedang dikirimi oleh instance ini */
  private readonly active = new Set<string>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private dispatching = false;
  private dispatchAgain = false;

  constructor(
    private readonly http: HttpService,
    private readonly queue: WebhookQueueService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    void this.poll();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async poll(): Promise<void> {
    try {
      await this.queue.migrateLegacy();
      await this.queue.releaseDue();
      await this.dispatch();
    } catch (err) {
      this.logger.error(`Worker error: ${(err as Error).message}`);
    } finally {
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.poll(), POLL_INTERVAL_MS);
      }
    }
  }

  /** Isi slot yang kosong; pemanggilan yang tumpang tindih digabung */
  private async dispatch(): Promise<void> {
    if (this.dispatching) {
      this.dispatchAgain = true;
      return;
    }

    this.dispatching = true;
    try {
      do {
        this.dispatchAgain = false;
        if (this.stopped) return;

        const jobs = await this.queue.claim(
          MAX_CONCURRENCY - this.active.size,
          this.active,
        );

        // tidak ditunggu: tujuan yang lambat tidak boleh menahan tujuan lain
        for (const job of jobs) {
          this.active.add(job.destination);
          void this.run(job);
        }
      } while (this.dispatchAgain);
    } catch (err) {
      this.logger.error(`Worker error: ${(err as Error).message}`);
    } finally {
      this.dispatching = false;
    }
  }

  private async run(job: ClaimedWebhook): Promise<void> {
    try {
      await this.processWebhook(job);
    } catch (err) {
      // belum di-ack, jadi job kembali ke antrian setelah lease habis
      this.logger.error(
        `Gagal memperbarui antrian webhook ${job.item.event} -> ${job.item.url}: ${(err as Error).message}`,
      );
    } finally {
      this.active.delete(job.destination);
      void this.dispatch();
    }
  }

  private async processWebhook(job: ClaimedWebhook): Promise<void> {
    const { item } = job;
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
            timeout: REQUEST_TIMEOUT_MS,
            signal: AbortSignal.timeout(REQUEST_HARD_LIMIT_MS),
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
      if (retryCount >= MAX_RETRY) {
        this.logger.error(
          `[${isAdmin ? 'ADMIN' : 'DEVICE'}] Webhook ${event} -> ${url} gagal setelah ${MAX_RETRY}x percobaan`,
        );
        await this.deadLetter(job, err.response?.status || err.message);
        return;
      }

      await this.scheduleRetry(job);
      return;
    }

    await this.queue.ack(job);
  }

  /** Simpan webhook yang gagal permanen (setelah max retry) untuk investigasi/retry manual */
  private async deadLetter(
    job: ClaimedWebhook,
    error: string | number | undefined,
  ): Promise<void> {
    const { item } = job;

    try {
      // upsert: job yang sama bisa sampai di sini lagi bila proses mati sebelum ack
      await this.prisma.failedWebhook.upsert({
        where: { id: item.id },
        update: {},
        create: {
          id: item.id,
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

      if (Date.now() - item.createdAt < DEAD_LETTER_MAX_AGE_MS) {
        await this.queue.retryLater(
          job,
          item.retryCount ?? 0,
          DEAD_LETTER_RETRY_MS,
        );
        return;
      }
      this.logger.error(
        `Webhook ${item.event} -> ${item.url} dibuang, dead-letter gagal disimpan lebih dari 24 jam`,
      );
    }

    await this.queue.ack(job);
  }

  private async scheduleRetry(job: ClaimedWebhook): Promise<void> {
    const { item } = job;
    const retry = (item.retryCount ?? 0) + 1;

    const delay = Math.pow(2, retry) * 1000; // exponential backoff: 2s, 4s, 8s

    this.logger.warn(
      `Retry webhook ${item.event} -> ${item.url} dalam ${delay / 1000}s (percobaan ${retry})`,
    );

    await this.queue.retryLater(job, retry, delay);
  }
}
