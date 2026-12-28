import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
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
  initialize = jest.fn<AsyncFn>().mockResolvedValue(undefined);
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
  const prisma = {
    session: {
      update: jest.fn<AsyncFn>().mockResolvedValue({}),
      findUnique: jest.fn<AsyncFn>().mockResolvedValue(null),
    },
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

    it('login gagal: browser ditutup dan connect ditolak', async () => {
      const { client, engine } = setup();
      client.waitForLogin.mockRejectedValue(new Error('Auto Close Called'));
      client.close.mockResolvedValue(true);

      await expect(engine.connect(session)).rejects.toThrow('Auto Close');
      expect(client.close).toHaveBeenCalled();
    });
  });
});
