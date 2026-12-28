import { jest } from '@jest/globals';
import { WebhookQueueItem, WebhookQueueService } from './webhook-queue.service';

type AsyncFn = (...args: any[]) => Promise<any>;

const item = {
  url: 'http://a',
  secret: 'sec',
  event: 'message.sent',
  payload: { session_id: 's1' },
  isAdmin: false,
  createdAt: 1,
} as unknown as WebhookQueueItem;

/** Perilaku skrip Lua diuji terpisah dengan Redis sungguhan */
describe('WebhookQueueService', () => {
  const redis = {
    eval: jest.fn<AsyncFn>(),
    zrange: jest.fn<AsyncFn>(),
    zrem: jest.fn<AsyncFn>(),
    zrangebyscore: jest.fn<AsyncFn>(),
    lrange: jest.fn<AsyncFn>(),
  };
  let queue: WebhookQueueService;

  beforeEach(() => {
    Object.values(redis).forEach((fn) =>
      fn.mockReset().mockResolvedValue(null),
    );
    queue = new WebhookQueueService(redis as any);
  });

  it('enqueue: list per tujuan dan id unik', async () => {
    await queue.enqueue(item);
    await queue.enqueue(item);
    await queue.enqueue({ ...item, url: 'http://b' });

    const [a, b, c] = redis.eval.mock.calls;
    expect(a[2]).toBe(b[2]);
    expect(a[2]).not.toBe(c[2]);
    expect(a[4]).not.toBe(b[4]);
    expect(JSON.parse(a[4] as string)).toMatchObject({
      url: 'http://a',
      retryCount: 0,
    });
  });

  it('claim: melewati tujuan sibuk dan membatasi jumlah', async () => {
    redis.zrange.mockResolvedValue(['d1', 'd2', 'd3', 'd4']);
    redis.eval.mockResolvedValue(JSON.stringify({ ...item, id: 'x' }));

    const jobs = await queue.claim(2, new Set(['d1']));

    expect(jobs.map((job) => job.destination)).toEqual(['d2', 'd3']);
  });

  it('claim: job yang terambil tetap dikembalikan saat claim lain gagal', async () => {
    redis.zrange.mockResolvedValue(['d1', 'd2']);
    redis.eval
      .mockRejectedValueOnce(new Error('putus'))
      .mockResolvedValueOnce(JSON.stringify({ ...item, id: 'x' }));

    const jobs = await queue.claim(2, new Set());

    expect(jobs.map((job) => job.destination)).toEqual(['d2']);
  });

  it('claim: job rusak dibuang', async () => {
    redis.zrange.mockResolvedValue(['d1']);
    redis.eval.mockResolvedValue('{rusak');

    await expect(queue.claim(1, new Set())).resolves.toEqual([]);
    expect(redis.zrem).toHaveBeenCalledWith('webhook:processing', '{rusak');
  });
});
