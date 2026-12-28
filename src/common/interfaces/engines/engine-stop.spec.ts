import { jest } from '@jest/globals';
import { ConnectorRegistry } from './connector-registry.service';
import { SessionLeaseService } from './session-lease.service';
import { BaileysEngine } from './baileys.engine';
import { WWebJSEngine } from './wwebjs.engine';
import { WppConnectEngine } from './wppconnect.engine';
import { PrismaService } from 'src/prisma/prisma.service';
import { WebhookService } from 'src/modules/webhook/webhook.service';

type AsyncFn = (...args: any[]) => Promise<any>;

/** stop() harus menutup koneksi walau session ditandai deleting (forceDelete) */
describe('engine.stop saat session sedang dihapus', () => {
  const prisma = {
    session: {
      update: jest.fn<AsyncFn>().mockResolvedValue({}),
      findUnique: jest.fn<AsyncFn>().mockResolvedValue(null),
    },
  } as unknown as PrismaService;
  const webhook = {} as WebhookService;

  const setup = (engine: string, wabot: unknown) => {
    const registry = new ConnectorRegistry<any>();
    registry.register({
      engine,
      wabot,
      sessionId: 's1',
      isConnected: () => false,
    } as any);
    registry.markDeleting('s1');
    return registry;
  };

  it('baileys menutup socket dan membatalkan reconnect tertunda', async () => {
    const wabot = {
      ev: { removeAllListeners: jest.fn() },
      ws: { close: jest.fn<AsyncFn>().mockResolvedValue(undefined) },
      logout: jest.fn<AsyncFn>().mockRejectedValue(new Error('closed')),
    };
    const registry = setup('baileys', wabot);
    const lease = { onLost: jest.fn() } as unknown as SessionLeaseService;
    const engine = new BaileysEngine(
      prisma,
      registry,
      webhook,
      {} as never,
      lease,
    );
    const reconnect = jest.fn();
    const { reconnectTimers } = engine as unknown as {
      reconnectTimers: Map<string, NodeJS.Timeout>;
    };
    reconnectTimers.set('s1', setTimeout(reconnect, 5));

    await engine.stop('s1');
    await new Promise((r) => setTimeout(r, 20));

    expect(wabot.ws.close).toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    expect(registry.peek('s1')).toBeNull();
  });

  it('wwebjs tetap destroy walau logout gagal', async () => {
    const wabot = {
      logout: jest.fn<AsyncFn>().mockRejectedValue(new Error('gagal')),
      destroy: jest.fn<AsyncFn>().mockResolvedValue(undefined),
    };
    const registry = setup('wwebjs', wabot);

    await new WWebJSEngine(prisma, registry, webhook).stop('s1');

    expect(wabot.destroy).toHaveBeenCalled();
    expect(registry.peek('s1')).toBeNull();
  });

  it('wppconnect tetap close walau logout gagal', async () => {
    const wabot = {
      logout: jest.fn<AsyncFn>().mockRejectedValue(new Error('gagal')),
      close: jest.fn<AsyncFn>().mockResolvedValue(true),
    };
    const registry = setup('wppconnect', wabot);

    await new WppConnectEngine(prisma, registry, webhook).stop('s1');

    expect(wabot.close).toHaveBeenCalled();
    expect(registry.peek('s1')).toBeNull();
  });
});
