import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { wabot } from 'src/common/events/wabot.events';
import type { Session } from 'generated/prisma';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { WebhookService } from 'src/modules/webhook/webhook.service';
import { ConnectorRegistry } from './connector-registry.service';
import type { WWebJSEngine as WWebJS } from './wwebjs.engine';
import type { WppConnectEngine as WppConnect } from './wppconnect.engine';

type AsyncFn = (...args: any[]) => Promise<any>;

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

class FakeWWebClient extends EventEmitter {
  static last: FakeWWebClient;
  pupBrowser = { isConnected: () => true };
  info = { platform: 'android' };
  static nextInitialize: AsyncFn = () => Promise.resolve();
  initialize = jest.fn<AsyncFn>(() => FakeWWebClient.nextInitialize());
  destroy = jest.fn<AsyncFn>().mockResolvedValue(undefined);
  logout = jest.fn<AsyncFn>().mockResolvedValue(undefined);
  getWWebVersion = () => Promise.resolve('2');

  constructor() {
    super();
    FakeWWebClient.last = this;
  }
}

/** stop() harus menutup browser yang masih menunggu scan QR */
describe('stop saat menunggu QR', () => {
  const session = { id: 's1', name: 'toko', connected: false } as Session;
  const update = jest.fn<AsyncFn>().mockResolvedValue({});
  const findUnique = jest.fn<AsyncFn>().mockResolvedValue(null);
  const prisma = {
    session: { update, findUnique },
  } as unknown as PrismaService;
  const webhook = {
    webhookServerAdmin: jest.fn<AsyncFn>().mockResolvedValue(undefined),
  } as unknown as WebhookService;
  const create = jest.fn<AsyncFn>();

  let WWebJSEngine: typeof WWebJS;
  let WppConnectEngine: typeof WppConnect;

  // mock ESM harus dipasang sebelum engine dimuat
  beforeAll(async () => {
    jest.unstable_mockModule('whatsapp-web.js', () => ({
      default: { Client: FakeWWebClient, LocalAuth: class {} },
    }));
    jest.unstable_mockModule('@wppconnect-team/wppconnect', () => ({
      create,
      AckType: {},
    }));
    ({ WWebJSEngine } = await import('./wwebjs.engine.js'));
    ({ WppConnectEngine } = await import('./wppconnect.engine.js'));
  }, 30_000);

  describe('wwebjs', () => {
    it('setelah QR dikirim: browser ditutup', async () => {
      const engine = new WWebJSEngine(prisma, new ConnectorRegistry(), webhook);
      const connecting = engine.connect(session);
      await flush();
      const client = FakeWWebClient.last;
      client.emit('qr', 'kode');
      await expect(connecting).resolves.toMatchObject({
        status: 'qr_generated',
      });

      await engine.stop('s1');

      expect(client.destroy).toHaveBeenCalledTimes(1);
      expect(client.logout).not.toHaveBeenCalled();
    });

    it('sebelum QR muncul: connect selesai sebagai disconnected', async () => {
      const registry = new ConnectorRegistry<any>();
      const engine = new WWebJSEngine(prisma, registry, webhook);
      const connecting = engine.connect(session);
      await flush();

      await engine.stop('s1');

      await expect(connecting).resolves.toMatchObject({
        status: 'disconnected',
      });
      expect(FakeWWebClient.last.destroy).toHaveBeenCalled();
      FakeWWebClient.last.emit('ready');
      await flush();
      expect(registry.has('s1')).toBe(false);
    });

    it('isAwaitingScan: hanya setelah QR tampil dan browser masih hidup', async () => {
      const engine = new WWebJSEngine(prisma, new ConnectorRegistry(), webhook);
      const connecting = engine.connect(session);
      await flush();
      const client = FakeWWebClient.last;
      expect(engine.isAwaitingScan('s1')).toBe(false);
      client.emit('qr', 'kode');
      await connecting;
      expect(engine.isAwaitingScan('s1')).toBe(true);

      client.pupBrowser.isConnected = () => false;
      expect(engine.isAwaitingScan('s1')).toBe(false);
      await engine.closeFailed('s1');
      expect(client.destroy).toHaveBeenCalledTimes(1);
    });

    it('gagal init: satu session.error tanpa detail, sisa browser bisa ditutup', async () => {
      const errors: { message?: string }[] = [];
      const onError = (payload: { message?: string }) =>
        void errors.push(payload);
      wabot.on('session.error', onError);
      const engine = new WWebJSEngine(prisma, new ConnectorRegistry(), webhook);
      const original = FakeWWebClient.nextInitialize;
      FakeWWebClient.nextInitialize = () =>
        Promise.reject(new Error('C:/rahasia'));
      const result = await engine.connect(session);
      FakeWWebClient.nextInitialize = original;
      wabot.off('session.error', onError);

      expect(result.message).toContain('Initialization failed');
      expect(errors.map((e) => e.message)).toEqual([
        'Gagal memulai koneksi session',
      ]);
      expect(engine.isAwaitingScan('s1')).toBe(false);
      await engine.closeFailed('s1');
      expect(FakeWWebClient.last.destroy).toHaveBeenCalledTimes(1);
    });

    it('sesudah ready: ditutup lewat connector, sekali saja', async () => {
      const registry = new ConnectorRegistry<any>();
      const engine = new WWebJSEngine(prisma, registry, webhook);
      const connecting = engine.connect(session);
      await flush();
      const client = FakeWWebClient.last;
      client.emit('ready');
      await connecting;
      await flush();
      expect(registry.has('s1')).toBe(true);

      await engine.stop('s1');

      expect(client.logout).toHaveBeenCalledTimes(1);
      expect(client.destroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('wppconnect', () => {
    const setup = () => {
      let login!: (ok: boolean) => void;
      let fail!: (err: Error) => void;
      const client = {
        waitForLogin: jest.fn<AsyncFn>(
          () =>
            new Promise<boolean>((resolve, reject) => {
              login = resolve;
              fail = reject;
            }),
        ),
        close: jest.fn<AsyncFn>(() => {
          fail(new Error('Page Closed'));
          return Promise.resolve(true);
        }),
        logout: jest.fn<AsyncFn>().mockResolvedValue(true),
        isAuthenticated: jest.fn<AsyncFn>().mockResolvedValue(true),
        isConnected: jest.fn<AsyncFn>().mockResolvedValue(true),
        getWAVersion: jest.fn<AsyncFn>().mockResolvedValue('2'),
        onStateChange: jest.fn(),
        onAck: jest.fn(),
        onMessage: jest.fn(),
      };
      create.mockResolvedValue(client);
      const registry = new ConnectorRegistry<any>();
      const engine = new WppConnectEngine(prisma, registry, webhook);
      const sendQr = () =>
        (create.mock.lastCall![0] as { catchQR: (qr: string) => void }).catchQR(
          'data:qr',
        );
      return { client, registry, engine, sendQr, login: () => login(true) };
    };

    it('setelah QR dikirim: browser ditutup', async () => {
      const { client, registry, engine, sendQr } = setup();
      const connecting = engine.connect(session);
      await flush();
      sendQr();
      await expect(connecting).resolves.toMatchObject({
        status: 'qr_generated',
        qrCodeUrl: 'data:qr',
      });
      expect(engine.isAwaitingScan('s1')).toBe(true);

      await engine.stop('s1');
      await flush();

      expect(client.close).toHaveBeenCalled();
      expect(registry.has('s1')).toBe(false);
    });

    it('selagi browser dibuka: ditutup begitu create() selesai', async () => {
      const { client, engine } = setup();
      let opened!: (value: unknown) => void;
      create.mockReturnValue(new Promise((resolve) => (opened = resolve)));
      client.close.mockResolvedValue(true);
      const connecting = engine.connect(session);

      await engine.stop('s1');
      await expect(connecting).resolves.toMatchObject({
        status: 'disconnected',
      });
      opened(client);
      await flush();

      expect(client.close).toHaveBeenCalledTimes(1);
      expect(client.waitForLogin).not.toHaveBeenCalled();
    });

    it('login setelah QR: connector terdaftar dan login tetap dipantau', async () => {
      const { client, registry, engine, sendQr, login } = setup();
      const connecting = engine.connect(session);
      await flush();
      sendQr();
      await connecting;
      login();
      await flush();

      expect(registry.has('s1')).toBe(true);
      expect(client.onStateChange).toHaveBeenCalled();
      expect(client.close).not.toHaveBeenCalled();
    });

    describe('berakhir setelah login lewat QR', () => {
      const events: string[] = [];
      const names = ['session.disconnected', 'session.qr_timeout'] as const;
      const listeners = names.map((name) => ({
        name,
        listener: () => void events.push(name),
      }));
      beforeEach(() => {
        events.length = 0;
        update.mockClear();
        listeners.forEach((l) => wabot.on(l.name, l.listener));
      });
      afterEach(() => listeners.forEach((l) => wabot.off(l.name, l.listener)));

      const loggedIn = async () => {
        const context = setup();
        context.client.close.mockResolvedValue(true);
        const connecting = context.engine.connect(session);
        await flush();
        context.sendQr();
        await connecting;
        context.login();
        await flush();
        expect(context.registry.has('s1')).toBe(true);
        update.mockClear();
        const { statusFind } = create.mock.lastCall![0] as {
          statusFind: (state: string) => void;
        };
        return { ...context, statusFind };
      };

      it('logout dari HP: tidak lagi tersambung dan browser ditutup', async () => {
        const { client, registry, statusFind } = await loggedIn();
        statusFind('disconnectedMobile');
        statusFind('autocloseCalled');
        statusFind('browserClose');
        await flush();

        expect(registry.has('s1')).toBe(false);
        expect(client.close).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledTimes(1);
        expect(events).toEqual(['session.disconnected']);
      });

      it('browser mati: terputus tanpa mengubah status di DB', async () => {
        const { registry, statusFind } = await loggedIn();
        statusFind('browserClose');
        await flush();

        expect(registry.has('s1')).toBe(false);
        expect(update).not.toHaveBeenCalled();
        expect(events).toEqual(['session.disconnected']);
      });

      it('stop: hanya satu session.disconnected', async () => {
        const { client, engine, statusFind } = await loggedIn();
        findUnique.mockResolvedValueOnce(session);
        client.close.mockImplementation(() => {
          statusFind('browserClose');
          return Promise.resolve(true);
        });
        await engine.stop('s1');
        statusFind('disconnectedMobile');
        await flush();

        expect(events).toEqual(['session.disconnected']);
      });
    });

    it('login gagal: browser ditutup dan connect ditolak', async () => {
      const { client, engine } = setup();
      client.waitForLogin.mockRejectedValue(new Error('Auto Close Called'));
      client.close.mockResolvedValue(true);

      await expect(engine.connect(session)).rejects.toThrow('Auto Close');
      expect(client.close).toHaveBeenCalled();
    });
  });
});
