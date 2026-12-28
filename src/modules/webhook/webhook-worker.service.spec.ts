import { jest } from '@jest/globals';
import { of, throwError, Subject } from 'rxjs';
import { WebhookWorkerService } from './webhook-worker.service';
import { ClaimedWebhook } from './webhook-queue.service';

type AsyncFn = (...args: any[]) => Promise<any>;

const makeJob = (url: string, extra = {}): ClaimedWebhook =>
  ({
    raw: `raw-${url}`,
    destination: url,
    item: {
      id: 'job-1',
      url,
      secret: 'sec',
      event: 'message.sent',
      payload: { session_id: 's1' },
      isAdmin: false,
      createdAt: Date.now(),
      retryCount: 0,
      ...extra,
    },
  }) as unknown as ClaimedWebhook;

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('WebhookWorkerService', () => {
  const post = jest.fn<(...args: any[]) => any>();
  const upsert = jest.fn<AsyncFn>();
  const queue = {
    migrateLegacy: jest.fn<AsyncFn>(),
    releaseDue: jest.fn<AsyncFn>(),
    claim: jest.fn<AsyncFn>(),
    ack: jest.fn<AsyncFn>(),
    retryLater: jest.fn<AsyncFn>(),
  };
  let worker: WebhookWorkerService;

  beforeEach(() => {
    post.mockReset();
    upsert.mockReset().mockResolvedValue({});
    Object.values(queue).forEach((fn) =>
      fn.mockReset().mockResolvedValue(undefined),
    );
    queue.claim.mockResolvedValue([]);
    worker = new WebhookWorkerService(
      { post } as any,
      queue as any,
      { failedWebhook: { upsert } } as any,
    );
  });

  afterEach(() => worker.onModuleDestroy());

  const start = async (...jobs: ClaimedWebhook[]) => {
    queue.claim.mockResolvedValueOnce(jobs);
    worker.onModuleInit();
    await flush();
  };

  it('ack setelah terkirim', async () => {
    post.mockReturnValue(of({ status: 200 }));
    const job = makeJob('http://a');

    await start(job);

    expect(queue.ack).toHaveBeenCalledWith(job);
    expect(queue.retryLater).not.toHaveBeenCalled();
  });

  it('gagal: dijadwalkan ulang lewat Redis dengan backoff', async () => {
    post.mockReturnValue(throwError(() => new Error('down')));
    const job = makeJob('http://a', { retryCount: 1 });

    await start(job);

    expect(queue.retryLater).toHaveBeenCalledWith(job, 2, 4000);
    expect(queue.ack).not.toHaveBeenCalled();
  });

  it('retry habis: simpan dead-letter lalu ack', async () => {
    post.mockReturnValue(throwError(() => new Error('down')));
    const job = makeJob('http://a', { retryCount: 3 });

    await start(job);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'job-1' } }),
    );
    expect(queue.ack).toHaveBeenCalledWith(job);
  });

  it('dead-letter gagal disimpan: job tidak hilang', async () => {
    post.mockReturnValue(throwError(() => new Error('down')));
    upsert.mockRejectedValue(new Error('db mati'));
    const job = makeJob('http://a', { retryCount: 3 });

    await start(job);

    expect(queue.retryLater).toHaveBeenCalledWith(job, 3, 60_000);
    expect(queue.ack).not.toHaveBeenCalled();
  });

  it('dead-letter gagal lebih dari 24 jam: job dibuang', async () => {
    post.mockReturnValue(throwError(() => new Error('down')));
    upsert.mockRejectedValue(new Error('payload ditolak'));
    const job = makeJob('http://a', {
      retryCount: 3,
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
    });

    await start(job);

    expect(queue.retryLater).not.toHaveBeenCalled();
    expect(queue.ack).toHaveBeenCalledWith(job);
  });

  it('tujuan lambat tidak menahan tujuan lain', async () => {
    const slow = new Subject<any>();
    post.mockImplementation((url: string) =>
      url === 'http://slow' ? slow : of({ status: 200 }),
    );
    const next = makeJob('http://b');
    queue.claim
      .mockResolvedValueOnce([makeJob('http://slow'), makeJob('http://a')])
      .mockResolvedValueOnce([next]);

    worker.onModuleInit();
    await flush();

    // slot yang kosong langsung diisi, dan tujuan lambat tetap dianggap sibuk
    expect(queue.ack).toHaveBeenCalledWith(next);
    expect(queue.claim.mock.calls.at(-1)![0]).toBe(9);
    expect([...(queue.claim.mock.calls.at(-1)![1] as Set<string>)]).toEqual([
      'http://slow',
    ]);
    slow.complete();
  });
});
