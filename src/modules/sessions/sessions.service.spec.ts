import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { SessionsService } from './sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { EngineManager } from 'src/common/interfaces/engines/engine-manager';
import { QrCacheService } from './qr-cache.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { AuthStateDecryptionError } from 'src/common/utils/crypto.util';
import { Connector } from 'src/common/types/session.type';
import { wabot } from 'src/common/events/wabot.events';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('SessionsService', () => {
  let service: SessionsService;
  let registry: ConnectorRegistry;

  const prisma = {
    session: {
      findMany: jest.fn<AsyncFn>(),
      findUnique: jest.fn<AsyncFn>(),
      update: jest.fn<AsyncFn>(),
      upsert: jest.fn<AsyncFn>(),
    },
    authKey: { deleteMany: jest.fn<AsyncFn>() },
  };
  const engine = { connect: jest.fn<AsyncFn>(), stop: jest.fn<AsyncFn>() };
  const engines = { get: jest.fn(() => engine) };

  beforeEach(async () => {
    jest.resetAllMocks();
    engines.get.mockReturnValue(engine);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionsService,
        ConnectorRegistry,
        { provide: PrismaService, useValue: prisma },
        { provide: EngineManager, useValue: engines },
        { provide: QrCacheService, useValue: {} },
      ],
    }).compile();

    service = module.get<SessionsService>(SessionsService);
    registry = module.get(ConnectorRegistry);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('reconnect saat startup', () => {
    const s1 = { id: 's1', name: 'satu', engine: 'baileys' };
    const s2 = { id: 's2', name: 'dua', engine: 'baileys' };

    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    const start = async () => {
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(300_000);
    };

    it('error DB tidak menghapus auth_state, lalu dicoba lagi', async () => {
      prisma.session.findMany
        .mockResolvedValueOnce([s1, s2])
        .mockResolvedValueOnce([s1]);
      engine.connect
        .mockRejectedValueOnce(new Error('pool timeout'))
        .mockResolvedValue({});

      await start();

      expect(
        engine.connect.mock.calls.map(([s]) => (s as { id: string }).id),
      ).toEqual(['s1', 's2', 's1']);
      expect(prisma.session.findMany).toHaveBeenLastCalledWith({
        where: { connected: true, id: { in: ['s1'] } },
      });
      expect(prisma.session.update).not.toHaveBeenCalled();
    });

    it('berhenti setelah 3 percobaan', async () => {
      prisma.session.findMany.mockResolvedValue([s1]);
      engine.connect.mockRejectedValue(new Error('gagal'));

      await start();

      expect(engine.connect).toHaveBeenCalledTimes(3);
      expect(prisma.session.update).not.toHaveBeenCalled();
    });

    it('gagal membaca daftar session tidak menghentikan retry', async () => {
      prisma.session.findMany
        .mockRejectedValueOnce(new Error('DB mati'))
        .mockResolvedValueOnce([s1]);
      engine.connect.mockResolvedValue({});

      await start();

      expect(engine.connect).toHaveBeenCalledTimes(1);
    });

    it('error dekripsi tidak dicoba lagi', async () => {
      prisma.session.findMany.mockResolvedValue([s1]);
      engine.connect.mockRejectedValue(new AuthStateDecryptionError('kunci'));

      await start();

      expect(engine.connect).toHaveBeenCalledTimes(1);
      expect(prisma.session.update).not.toHaveBeenCalled();
    });
  });

  describe('pencabutan akses WebSocket', () => {
    const revoked = jest.fn();
    const row = {
      id: 's1',
      name: 'satu',
      attributes: { webhook_secret: 'lama' },
      created_at: new Date(0),
      updated_at: new Date(1),
    };

    beforeEach(() => {
      wabot.on('session.access_revoked', revoked);
      prisma.session.findUnique.mockResolvedValue(row);
      prisma.session.update.mockResolvedValue(row);
      prisma.session.upsert.mockResolvedValue(row);
    });
    afterEach(() => {
      wabot.off('session.access_revoked', revoked);
    });

    const attrs = (webhook_secret: string) => ({
      attributes: { webhook_secret } as CreateSessionDto['attributes'],
    });

    it('update hanya mencabut akses kalau secret berubah', async () => {
      await service.update('s1', attrs('lama'));
      expect(revoked).not.toHaveBeenCalled();
      await service.update('s1', attrs('baru'));
      expect(revoked).toHaveBeenCalledWith({ session_id: 's1' });
    });

    it('create pada session lama mencabut akses kalau secret berubah', async () => {
      const dto = { name: 'satu', engine: 'baileys' as const };
      await service.create({ ...dto, ...attrs('lama') });
      expect(revoked).not.toHaveBeenCalled();
      await service.create({ ...dto, ...attrs('baru') });
      expect(revoked).toHaveBeenCalledTimes(1);
    });

    it('forceDelete mencabut akses', async () => {
      prisma.authKey.deleteMany.mockResolvedValue({});
      await service.forceDelete('s1');
      expect(revoked).toHaveBeenCalledWith({ session_id: 's1' });
    });
  });

  describe('forceDelete', () => {
    beforeEach(() => {
      prisma.session.findUnique.mockResolvedValue({ engine: 'wwebjs' });
      registry.register({
        engine: 'baileys',
        sessionId: 's1',
        isConnected: () => false,
      } as unknown as Connector);
    });

    it('memanggil engine.stop saat session masih ditandai deleting', async () => {
      engine.stop.mockImplementation((id: string) => {
        expect(registry.isDeleting(id)).toBe(true);
        registry.unregister(id);
        expect(registry.isDeleting(id)).toBe(true);
        return Promise.resolve();
      });

      await expect(service.forceDelete('s1')).resolves.toEqual({
        success: true,
        sessionId: 's1',
      });

      expect(engines.get).toHaveBeenCalledWith('baileys');
      expect(engine.stop).toHaveBeenCalledWith('s1');
      expect(registry.isDeleting('s1')).toBe(false);
    });

    it('auth tetap dibersihkan walau engine.stop gagal', async () => {
      engine.stop.mockRejectedValue(new Error('browser mati'));

      await service.forceDelete('s1');

      expect(prisma.session.update).toHaveBeenCalled();
      expect(prisma.authKey.deleteMany).toHaveBeenCalledWith({
        where: { session_id: 's1' },
      });
      expect(registry.peek('s1')).toBeNull();
    });
  });
});
