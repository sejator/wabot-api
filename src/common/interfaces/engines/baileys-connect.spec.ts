import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { wabot } from 'src/common/events/wabot.events';
import { ConflictException } from '@nestjs/common';
import { ConnectorRegistry } from './connector-registry.service';
import type { SessionLeaseService } from './session-lease.service';
import type { BaileysEngine as Engine } from './baileys.engine';
import type { Session } from 'generated/prisma';
import type { BaileysConnector } from 'src/common/types/session.type';
import type { SessionEvent } from 'src/common/types/wabot-event.types';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { WebhookService } from 'src/modules/webhook/webhook.service';

type AsyncFn = (...args: any[]) => Promise<any>;

class FakeSocket {
  ev = new EventEmitter();
  user: { id: string } | undefined;
  ws = {
    isOpen: true,
    isClosed: false,
    isClosing: false,
    close: jest.fn(() => {
      this.ws.isOpen = false;
      this.ws.isClosed = true;
      return Promise.resolve();
    }),
  };
  logout = jest.fn<AsyncFn>().mockResolvedValue(undefined);

  open() {
    this.user = { id: '628@s.whatsapp.net' };
    this.ev.emit('connection.update', { connection: 'open' });
  }
  qr() {
    this.ev.emit('connection.update', { qr: 'kode-qr' });
  }
  close(statusCode: number) {
    this.ws.isOpen = false;
    this.ws.isClosed = true;
    this.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode } } },
    });
  }
}

const sockets: FakeSocket[] = [];
const makeWASocket = jest.fn(() => {
  const sock = new FakeSocket();
  sockets.push(sock);
  return sock;
});
const useBaileysAuthState = jest.fn<AsyncFn>();

const EVENTS: SessionEvent[] = [
  'session.connected',
  'session.disconnected',
  'session.qr_generated',
  'session.qr_timeout',
];

describe('BaileysEngine.connect', () => {
  const session = {
    id: 's1',
    name: 'toko',
    engine: 'baileys',
    attributes: { quota: 1 },
  } as unknown as Session;

  const update = jest.fn<AsyncFn>();
  const findUnique = jest.fn<AsyncFn>();
  const deleteMany = jest.fn<AsyncFn>();
  const prisma = {
    session: { update, findUnique },
    authKey: { deleteMany },
  } as unknown as PrismaService;
  const webhook = {
    webhookServerAdmin: jest.fn<AsyncFn>().mockResolvedValue(undefined),
  } as unknown as WebhookService;

  /** Lease tiruan: `held` = dipegang instance ini */
  const held = new Set<string>();
  let loseLease: (session_id: string) => void;
  const lease = {
    onLost: (listener: typeof loseLease) => (loseLease = listener),
    acquire: jest.fn<AsyncFn>(),
    release: jest.fn((id: string) => Promise.resolve(held.delete(id))),
    isOwner: (id: string) => Promise.resolve(held.has(id)),
    shutdown: async (closeSockets: () => Promise<unknown>) => {
      await closeSockets();
      held.clear();
    },
  };

  let BaileysEngine: typeof Engine;
  let registry: ConnectorRegistry<BaileysConnector>;
  let engine: Engine;
  let events: string[];
  const listeners = EVENTS.map((event) => ({
    event,
    listener: () => void events.push(event),
  }));

  /** Beri giliran untuk I/O nyata (setImmediate tidak dipalsukan) */
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 2000 && !check(); i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(check()).toBe(true);
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const nextSocket = async (count: number) => {
    await waitFor(() => sockets.length === count);
    await settle();
    return sockets[count - 1];
  };
  const connectOpen = async () => {
    const pending = engine.connect(session);
    const sock = await nextSocket(sockets.length + 1);
    sock.open();
    await pending;
    return sock;
  };

  // mock ESM harus dipasang sebelum engine dimuat
  beforeAll(async () => {
    const actual = await import('baileys');
    jest.unstable_mockModule('baileys', () => ({
      ...actual,
      makeWASocket,
      makeCacheableSignalKeyStore: (keys: unknown) => keys,
      fetchLatestBaileysVersion: () =>
        Promise.resolve({ version: [2, 3000, 1], isLatest: true }),
    }));
    jest.unstable_mockModule('src/common/utils/baileys-auth', () => ({
      useBaileysAuthState,
    }));
    ({ BaileysEngine } = await import('./baileys.engine.js'));
  }, 30_000);

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.clearAllMocks();
    sockets.length = 0;
    events = [];
    update.mockReset().mockResolvedValue({ attributes: { quota: 9 } });
    findUnique.mockReset().mockResolvedValue(session);
    deleteMany.mockReset().mockResolvedValue({});
    useBaileysAuthState.mockReset().mockResolvedValue({
      state: { creds: { me: { id: '628' } }, keys: {} },
      saveCreds: jest.fn<AsyncFn>().mockResolvedValue(undefined),
    });
    held.clear();
    lease.acquire.mockReset().mockImplementation((id: string) => {
      held.add(id);
      return Promise.resolve();
    });
    registry = new ConnectorRegistry<BaileysConnector>();
    engine = new BaileysEngine(
      prisma,
      registry,
      webhook,
      {} as never,
      lease as unknown as SessionLeaseService,
    );
    listeners.forEach(({ event, listener }) => wabot.on(event, listener));
  });

  afterEach(() => {
    listeners.forEach(({ event, listener }) => wabot.off(event, listener));
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('open: terdaftar dengan atribut terbaru dan event connected sekali', async () => {
    const pending = engine.connect(session);
    (await nextSocket(1)).open();

    await expect(pending).resolves.toMatchObject({ status: 'connected' });
    expect(registry.get('s1')?.sessionAttributes).toEqual({ quota: 9 });
    expect(events).toEqual(['session.connected']);
  });

  it('isAwaitingScan: true hanya selama QR tampil', async () => {
    const pending = engine.connect(session);
    const sock = await nextSocket(1);
    expect(engine.isAwaitingScan('s1')).toBe(false);
    sock.qr();
    await pending;
    expect(engine.isAwaitingScan('s1')).toBe(true);
    sock.open();
    await settle();
    expect(engine.isAwaitingScan('s1')).toBe(false);
    // terputus tetapi event close belum datang
    sock.ws.isOpen = false;
    expect(engine.isAwaitingScan('s1')).toBe(false);
  });

  it('stop: logout dikirim selagi socket masih terbuka', async () => {
    const sock = await connectOpen();
    let openAtLogout = false;
    sock.logout.mockImplementation(() => {
      openAtLogout = sock.ws.isOpen;
      return Promise.resolve();
    });

    await engine.stop('s1');

    expect(openAtLogout).toBe(true);
    expect(sock.ws.isClosed).toBe(true);
    expect(registry.has('s1')).toBe(false);
  });

  it('stop: logout yang macet tidak menahan penutupan socket', async () => {
    const sock = await connectOpen();
    sock.logout.mockReturnValue(new Promise(() => {}));

    const stopping = engine.stop('s1');
    await jest.advanceTimersByTimeAsync(5_000);
    await stopping;

    expect(sock.ws.isClosed).toBe(true);
  });

  it('close sebelum open: tidak terdaftar dan tanpa event connected', async () => {
    const pending = engine.connect(session);
    (await nextSocket(1)).close(428);

    await expect(pending).resolves.toMatchObject({ status: 'disconnected' });
    expect(registry.has('s1')).toBe(false);
    expect(events).toEqual([]);
  });

  it('logout: auth dibersihkan, tidak reconnect', async () => {
    const pending = engine.connect(session);
    (await nextSocket(1)).close(401);

    await expect(pending).resolves.toMatchObject({ status: 'disconnected' });
    expect(deleteMany).toHaveBeenCalled();
    expect(events).toEqual(['session.disconnected']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('440: tidak reconnect dan tidak mengubah DB', async () => {
    const sock = await connectOpen();
    update.mockClear();
    sock.close(440);
    await settle();

    expect(registry.has('s1')).toBe(false);
    expect(events).toEqual(['session.connected', 'session.disconnected']);
    expect(update).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('connect paralel hanya membuat satu socket', async () => {
    const first = engine.connect(session);
    const second = engine.connect(session);
    (await nextSocket(1)).open();

    expect(await second).toEqual(await first);
    expect(makeWASocket).toHaveBeenCalledTimes(1);
  });

  it('session yang sudah tersambung tidak diganti', async () => {
    const sock = await connectOpen();

    await expect(engine.connect(session)).resolves.toMatchObject({
      status: 'connected',
    });
    expect(makeWASocket).toHaveBeenCalledTimes(1);
    expect(sock.ws.close).not.toHaveBeenCalled();
    expect(events).toEqual(['session.connected']);
  });

  it('connect baru menutup socket yang menunggu scan QR', async () => {
    const pending = engine.connect(session);
    const waiting = await nextSocket(1);
    waiting.qr();
    await expect(pending).resolves.toMatchObject({ status: 'qr_generated' });

    await connectOpen();
    expect(waiting.ws.close).toHaveBeenCalled();
    expect(registry.get('s1')?.wabot).toBe(sockets[1]);
  });

  it('QR melewati batas: qr_timeout dan socket ditutup', async () => {
    const pending = engine.connect(session);
    const sock = await nextSocket(1);
    sock.qr();
    await pending;
    sock.qr();
    await settle();

    expect(events).toEqual(['session.qr_generated', 'session.qr_timeout']);
    expect(sock.ws.close).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('belum login dan tidak ada QR sampai batas waktu: qr_timeout', async () => {
    useBaileysAuthState.mockResolvedValue({
      state: { creds: {}, keys: {} },
      saveCreds: jest.fn<AsyncFn>(),
    });
    const pending = engine.connect(session);
    await nextSocket(1);
    jest.advanceTimersByTime(60_000);

    await expect(pending).resolves.toMatchObject({ status: 'qr_timeout' });
    expect(registry.has('s1')).toBe(false);
    expect(events).toEqual(['session.qr_timeout']);
  });

  it('stop menutup socket yang menunggu QR', async () => {
    const pending = engine.connect(session);
    const sock = await nextSocket(1);
    sock.qr();
    await pending;
    await engine.stop('s1');

    expect(sock.ws.close).toHaveBeenCalled();
    expect(events).toEqual(['session.qr_generated', 'session.disconnected']);
  });

  it('stop saat connect masih disiapkan: socket tidak dibuat', async () => {
    let ready!: (value: unknown) => void;
    useBaileysAuthState.mockReturnValue(new Promise((r) => (ready = r)));
    const pending = engine.connect(session);
    await engine.stop('s1');
    ready({ state: { creds: {}, keys: {} }, saveCreds: jest.fn() });

    await expect(pending).resolves.toMatchObject({ status: 'disconnected' });
    expect(makeWASocket).not.toHaveBeenCalled();
  });

  describe('lease', () => {
    it('diambil sebelum auth state dibaca', async () => {
      useBaileysAuthState.mockImplementation(() => {
        expect(held.has('s1')).toBe(true);
        return Promise.resolve({
          state: { creds: {}, keys: {} },
          saveCreds: jest.fn(),
        });
      });
      await connectOpen();
      expect(useBaileysAuthState).toHaveBeenCalledTimes(1);
    });

    it('dipegang instance lain: ditolak tanpa membaca auth state', async () => {
      lease.acquire.mockRejectedValue(new ConflictException());

      await expect(engine.connect(session)).rejects.toMatchObject({
        status: 409,
      });
      expect(useBaileysAuthState).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('tetap dipegang selama reconnect tertunda', async () => {
      (await connectOpen()).close(428);
      await settle();
      expect(held.has('s1')).toBe(true);
    });

    it('reconnect berhenti jika session dilanjutkan instance lain', async () => {
      (await connectOpen()).close(428);
      lease.acquire.mockRejectedValue(new ConflictException());
      jest.advanceTimersByTime(5000);
      await settle();

      expect(makeWASocket).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([401, 440])('dilepas setelah ditutup dengan kode %i', async (c) => {
      (await connectOpen()).close(c);
      await settle();
      expect(held.has('s1')).toBe(false);
    });

    it('dilepas setelah QR melewati batas', async () => {
      const pending = engine.connect(session);
      const sock = await nextSocket(1);
      sock.qr();
      await pending;
      expect(held.has('s1')).toBe(true);
      sock.qr();
      await settle();
      expect(held.has('s1')).toBe(false);
    });

    it('dilepas setelah connect gagal', async () => {
      useBaileysAuthState.mockRejectedValue(new Error('db mati'));
      await expect(engine.connect(session)).rejects.toThrow('db mati');
      expect(held.has('s1')).toBe(false);
    });

    it('dilepas setelah stop', async () => {
      await connectOpen();
      await engine.stop('s1');
      expect(held.has('s1')).toBe(false);
    });

    it('stop sebelum lease diperoleh tidak menyisakan lease', async () => {
      let grant!: () => void;
      lease.acquire.mockReturnValue(
        new Promise<void>((resolve) => {
          grant = () => {
            held.add('s1');
            resolve();
          };
        }),
      );
      const pending = engine.connect(session);
      await engine.stop('s1');
      grant();

      await expect(pending).resolves.toMatchObject({ status: 'disconnected' });
      expect(makeWASocket).not.toHaveBeenCalled();
      expect(held.has('s1')).toBe(false);
    });

    it('hilang: socket ditutup tanpa logout dan tanpa mengubah DB', async () => {
      const sock = await connectOpen();
      update.mockClear();
      held.delete('s1');
      loseLease('s1');
      await settle();

      expect(sock.ws.close).toHaveBeenCalled();
      expect(sock.logout).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(deleteMany).not.toHaveBeenCalled();
      expect(registry.has('s1')).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('aplikasi berhenti: socket ditutup tanpa logout', async () => {
      const sock = await connectOpen();
      update.mockClear();
      await engine.onModuleDestroy();

      expect(sock.ws.close).toHaveBeenCalled();
      expect(sock.logout).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(held.size).toBe(0);
    });
  });

  describe('reconnect', () => {
    it('jeda membesar sampai 5 menit dan kembali 5 detik setelah open', async () => {
      const delays = [5, 10, 20, 40, 80, 160, 300, 300];
      const pending = engine.connect(session);
      (await nextSocket(1)).close(428);
      await pending;

      let count = 1;
      for (const seconds of delays) {
        jest.advanceTimersByTime(seconds * 1000 - 1);
        await settle();
        expect(sockets).toHaveLength(count);
        jest.advanceTimersByTime(1);
        const sock = await nextSocket(++count);
        if (count <= delays.length) sock.close(428);
        else sock.open();
        await settle();
      }

      expect(registry.has('s1')).toBe(true);
      sockets[count - 1].close(428);
      jest.advanceTimersByTime(5000);
      await nextSocket(count + 1);
    });

    it('515 setelah scan QR reconnect dalam 5 detik', async () => {
      const pending = engine.connect(session);
      const sock = await nextSocket(1);
      sock.qr();
      await pending;
      sock.close(515);
      jest.advanceTimersByTime(5000);
      (await nextSocket(2)).open();
      await settle();

      expect(events).toEqual(['session.qr_generated', 'session.connected']);
    });

    it('berhenti jika session sudah tidak ada', async () => {
      (await connectOpen()).close(428);
      findUnique.mockResolvedValue(null);
      jest.advanceTimersByTime(5000);
      await settle();

      expect(makeWASocket).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('dijadwalkan lagi jika DB atau connect gagal', async () => {
      (await connectOpen()).close(428);
      findUnique.mockRejectedValueOnce(new Error('db mati'));
      jest.advanceTimersByTime(5000);
      await settle();
      expect(jest.getTimerCount()).toBe(1);

      useBaileysAuthState.mockRejectedValueOnce(new Error('db mati'));
      jest.advanceTimersByTime(10_000);
      await settle();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(20_000);
      await nextSocket(2);
    });

    it('stop selagi timer membaca DB membatalkan reconnect', async () => {
      (await connectOpen()).close(428);
      let fail!: (err: Error) => void;
      findUnique.mockReturnValueOnce(new Promise((_, rej) => (fail = rej)));
      jest.advanceTimersByTime(5000);
      await engine.stop('s1');
      fail(new Error('db mati'));
      await settle();

      expect(makeWASocket).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('connect manual menggantikan reconnect tertunda', async () => {
      (await connectOpen()).close(428);
      const sock = await connectOpen();
      jest.advanceTimersByTime(10_000);
      await settle();

      expect(makeWASocket).toHaveBeenCalledTimes(2);
      expect(sock.ws.close).not.toHaveBeenCalled();
    });
  });
});
