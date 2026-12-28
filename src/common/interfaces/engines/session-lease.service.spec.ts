import { jest } from '@jest/globals';
import type Redis from 'ioredis';
import {
  SESSION_LEASE_RENEW_MS,
  SESSION_LEASE_TTL_MS,
  SessionLeaseService,
} from './session-lease.service';

/** Redis tiruan: GET dan dua script lease, lengkap dengan TTL */
class FakeRedis {
  status = 'ready';
  fail = false;
  private readonly data = new Map<string, { value: string; until: number }>();

  get(key: string): Promise<string | null> {
    if (this.fail) return Promise.reject(new Error('redis mati'));
    const entry = this.data.get(key);
    return Promise.resolve(
      entry && entry.until > Date.now() ? entry.value : null,
    );
  }

  async eval(
    script: string,
    _keys: number,
    key: string,
    owner: string,
    ttl?: number,
  ): Promise<number> {
    const current = await this.get(key);
    if (script.includes("'DEL'")) {
      if (current !== owner) return 0;
      this.data.delete(key);
      return 1;
    }
    if (current && current !== owner) return 0;
    this.data.set(key, { value: owner, until: Date.now() + ttl! });
    return 1;
  }

  flush() {
    this.data.clear();
  }
}

describe('SessionLeaseService', () => {
  let redis: FakeRedis;
  let a: SessionLeaseService;
  let b: SessionLeaseService;

  beforeEach(() => {
    jest.useFakeTimers();
    redis = new FakeRedis();
    a = new SessionLeaseService(redis as unknown as Redis);
    b = new SessionLeaseService(redis as unknown as Redis);
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('hanya satu instance yang memegang session', async () => {
    await a.acquire('s1');
    await a.acquire('s1');

    await expect(b.acquire('s1')).rejects.toMatchObject({ status: 409 });
    await expect(b.assertNotHeldElsewhere('s1')).rejects.toMatchObject({
      status: 409,
    });
    await expect(a.assertNotHeldElsewhere('s1')).resolves.toBeUndefined();
    await expect(a.isOwner('s1')).resolves.toBe(true);
    await expect(b.isOwner('s1')).resolves.toBe(false);
  });

  it('diperpanjang selama dipegang, lalu bebas setelah dilepas', async () => {
    await a.acquire('s1');
    await jest.advanceTimersByTimeAsync(SESSION_LEASE_TTL_MS * 3);
    await expect(b.acquire('s1')).rejects.toMatchObject({ status: 409 });

    await a.release('s1');
    await expect(b.acquire('s1')).resolves.toBeUndefined();
    await expect(a.isOwner('s1')).resolves.toBe(false);
  });

  it('release dari bukan pemilik tidak menghapus lease', async () => {
    await a.acquire('s1');
    await b.release('s1');
    await expect(b.acquire('s1')).rejects.toMatchObject({ status: 409 });
  });

  it('melapor sekali saat lease diambil instance lain', async () => {
    const lost = jest.fn();
    a.onLost(lost);
    await a.acquire('s1');
    redis.flush();
    await b.acquire('s1');
    await jest.advanceTimersByTimeAsync(SESSION_LEASE_RENEW_MS * 2);

    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith('s1');
    await expect(a.isOwner('s1')).resolves.toBe(false);
    await expect(b.isOwner('s1')).resolves.toBe(true);
  });

  it('isOwner memeriksa Redis setelah proses sempat terhenti', async () => {
    const lost = jest.fn();
    a.onLost(lost);
    await a.acquire('s1');
    // jam maju tanpa menjalankan timer perpanjangan
    jest.setSystemTime(Date.now() + SESSION_LEASE_TTL_MS + 1);
    await b.acquire('s1');

    await expect(a.isOwner('s1')).resolves.toBe(false);
    expect(lost).toHaveBeenCalledWith('s1');
  });

  it('Redis mati: pemilik dipertahankan, connect baru ditolak 503', async () => {
    const lost = jest.fn();
    a.onLost(lost);
    await a.acquire('s1');
    redis.fail = true;
    await jest.advanceTimersByTimeAsync(SESSION_LEASE_TTL_MS * 2);

    await expect(a.isOwner('s1')).resolves.toBe(true);
    await expect(a.acquire('s2')).rejects.toMatchObject({ status: 503 });
    expect(lost).not.toHaveBeenCalled();

    // Redis kembali tanpa data: diambil lagi oleh pemegang lama
    redis.fail = false;
    redis.flush();
    await jest.advanceTimersByTimeAsync(SESSION_LEASE_RENEW_MS);
    await expect(b.acquire('s1')).rejects.toMatchObject({ status: 409 });
  });

  it('Redis menggantung: ditolak 503 setelah batas waktu', async () => {
    jest.spyOn(redis, 'eval').mockReturnValue(new Promise(() => {}));
    const pending = expect(a.acquire('s1')).rejects.toMatchObject({
      status: 503,
    });
    await jest.advanceTimersByTimeAsync(5_000);
    await pending;
  });

  it('shutdown menutup socket dulu, lalu melepas semua lease', async () => {
    await a.acquire('s1');
    await a.acquire('s2');
    await a.shutdown(async () => {
      await expect(b.acquire('s1')).rejects.toMatchObject({ status: 409 });
    });

    await b.acquire('s1');
    await b.acquire('s2');
    await expect(a.acquire('s3')).rejects.toMatchObject({ status: 503 });
  });
});
