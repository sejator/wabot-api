import { jest } from '@jest/globals';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SessionsService } from './sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { SessionLeaseService } from 'src/common/interfaces/engines/session-lease.service';
import { EngineManager } from 'src/common/interfaces/engines/engine-manager';
import { QrCacheService } from './qr-cache.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { AuthStateDecryptionError } from 'src/common/utils/crypto.util';
import { Connector } from 'src/common/types/session.type';
import { wabot } from 'src/common/events/wabot.events';
import { WebhookService } from 'src/modules/webhook/webhook.service';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('SessionsService', () => {
  let service: SessionsService;
  let registry: ConnectorRegistry;

  const prisma = {
    session: {
      findMany: jest.fn<AsyncFn>(),
      findFirst: jest.fn<AsyncFn>(),
      findUnique: jest.fn<AsyncFn>(),
      update: jest.fn<AsyncFn>(),
      upsert: jest.fn<AsyncFn>(),
    },
    authKey: { deleteMany: jest.fn<AsyncFn>() },
    $queryRaw: jest.fn<AsyncFn>(),
    $transaction: jest.fn<AsyncFn>(),
  };
  const engine = {
    connect: jest.fn<AsyncFn>(),
    stop: jest.fn<AsyncFn>(),
    closeFailed: jest.fn<AsyncFn>(),
    isAwaitingScan: jest.fn<(id: string) => boolean>(),
  };
  const webhook = { webhookServerAdmin: jest.fn<AsyncFn>() };
  const lease = {
    acquire: jest.fn<AsyncFn>(),
    release: jest.fn<AsyncFn>(),
    isOwner: jest.fn<AsyncFn>(),
    assertNotHeldElsewhere: jest.fn<AsyncFn>(),
  };
  const engines = { get: jest.fn(() => engine) };
  const qrCache = { get: jest.fn<AsyncFn>() };

  beforeEach(async () => {
    jest.resetAllMocks();
    engines.get.mockReturnValue(engine);
    prisma.$transaction.mockImplementation((run: AsyncFn) => run(prisma));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionsService,
        ConnectorRegistry,
        { provide: PrismaService, useValue: prisma },
        { provide: EngineManager, useValue: engines },
        { provide: QrCacheService, useValue: qrCache },
        { provide: SessionLeaseService, useValue: lease },
        { provide: WebhookService, useValue: webhook },
      ],
    }).compile();

    service = module.get<SessionsService>(SessionsService);
    registry = module.get(ConnectorRegistry);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('open', () => {
    const errors: unknown[] = [];
    const onError = (payload: unknown) => void errors.push(payload);
    const flush = () => new Promise((r) => setImmediate(r));
    const connector = (connected: boolean) =>
      registry.register({
        sessionId: 's1',
        isConnected: () => connected,
      } as unknown as Connector);
    const pendingReply = { session_id: 's1', name: 'satu', status: 'pending' };

    beforeEach(() => {
      errors.length = 0;
      wabot.on('session.error', onError);
      webhook.webhookServerAdmin.mockResolvedValue(undefined);
      engine.closeFailed.mockResolvedValue(undefined);
      prisma.session.findUnique.mockResolvedValue({
        id: 's1',
        name: 'satu',
        engine: 'baileys',
        auth_state: 'rahasia',
        api_key: 'rahasia',
      });
    });
    afterEach(() => wabot.off('session.error', onError));

    it('membalas pending tanpa menunggu connect selesai', async () => {
      engine.connect.mockReturnValue(new Promise(() => {}));
      await expect(service.open('s1')).resolves.toEqual(pendingReply);
      await flush();
      expect(engine.connect).toHaveBeenCalledTimes(1);
    });

    it('dua open bersamaan hanya membuka satu koneksi', async () => {
      engine.connect.mockReturnValue(new Promise(() => {}));
      await expect(
        Promise.all([service.open('s1'), service.open('s1')]),
      ).resolves.toEqual([pendingReply, pendingReply]);
      await flush();
      expect(engine.connect).toHaveBeenCalledTimes(1);
    });

    it('QR sudah tampil: pending tanpa connect ulang', async () => {
      engine.isAwaitingScan.mockReturnValue(true);
      await expect(service.open('s1')).resolves.toEqual(pendingReply);
      await flush();
      expect(engine.connect).not.toHaveBeenCalled();
    });

    it('sudah tersambung: connected tanpa menyentuh engine', async () => {
      connector(true);
      await expect(service.open('s1')).resolves.toEqual({
        ...pendingReply,
        status: 'connected',
      });
      await flush();
      expect(engine.connect).not.toHaveBeenCalled();
    });

    it('connector lama yang terputus bisa dibuka lagi', async () => {
      connector(false);
      await expect(service.open('s1')).resolves.toEqual(pendingReply);
      await flush();
      expect(engine.connect).toHaveBeenCalledTimes(1);
    });

    it('bisa dibuka lagi setelah percobaan sebelumnya gagal', async () => {
      engine.connect.mockRejectedValueOnce(new Error('gagal'));
      await service.open('s1');
      await flush();
      await service.open('s1');
      await flush();
      expect(engine.connect).toHaveBeenCalledTimes(2);
      expect(errors).toHaveLength(1);
    });

    it('session tidak ada: 404', async () => {
      prisma.session.findUnique.mockResolvedValue(null);
      await expect(service.open('s1')).rejects.toMatchObject({ status: 404 });
    });

    it('sedang dihapus: 409, juga kalau baru dihapus selama cek lease', async () => {
      registry.markDeleting('s1');
      await expect(service.open('s1')).rejects.toMatchObject({ status: 409 });
      registry.unmarkDeleting('s1');

      lease.assertNotHeldElsewhere.mockImplementation(() => {
        registry.markDeleting('s1');
        return Promise.resolve();
      });
      await expect(service.open('s1')).rejects.toMatchObject({ status: 409 });
      await flush();
      expect(engine.connect).not.toHaveBeenCalled();
    });

    it.each([
      [409, 'dipegang', new ConflictException('dipegang')],
      [
        503,
        'Layanan sedang tidak tersedia, coba lagi nanti',
        new ServiceUnavailableException('Redis tidak tersedia'),
      ],
    ])('lease gagal dicek: %i', async (status, message, error) => {
      lease.assertNotHeldElsewhere.mockRejectedValue(error);
      await expect(service.open('s1')).rejects.toMatchObject({
        status,
        message,
      });
      await flush();
      expect(engine.connect).not.toHaveBeenCalled();
      expect(errors).toHaveLength(0);
    });

    it.each(['wwebjs', 'wppconnect'])(
      '%s tidak memakai lease',
      async (name) => {
        prisma.session.findUnique.mockResolvedValue({
          id: 's1',
          name: 'satu',
          engine: name,
        });
        await expect(service.open('s1')).resolves.toEqual(pendingReply);
        expect(lease.assertNotHeldElsewhere).not.toHaveBeenCalled();
      },
    );

    it('gagal di latar belakang: satu session.error tanpa detail internal', async () => {
      engine.connect.mockRejectedValue(new Error('password db salah'));
      await service.open('s1');
      await flush();

      expect(errors).toEqual([
        {
          session_id: 's1',
          name: 'satu',
          engine: 'baileys',
          status: 'error',
          message: 'Gagal memulai koneksi session',
          timestamp: expect.any(String) as string,
        },
      ]);
      expect(webhook.webhookServerAdmin.mock.calls).toEqual([
        ['session.error', errors[0]],
      ]);
    });

    it('kegagalan yang sudah dilaporkan engine tidak dikirim lagi', async () => {
      engine.connect.mockResolvedValue({ status: 'error' });
      await service.open('s1');
      await flush();
      expect(errors).toHaveLength(0);
      expect(webhook.webhookServerAdmin).not.toHaveBeenCalled();
    });
  });

  describe('status', () => {
    const status = async (engineName: string, connected = true) => {
      prisma.session.findUnique.mockResolvedValue({
        id: 's1',
        name: 'satu',
        engine: engineName,
        connected,
      });
      return (await service.status('s1')).connected;
    };

    it('connector aktif: true', async () => {
      registry.register({
        sessionId: 's1',
        isConnected: () => true,
      } as unknown as Connector);
      await expect(status('baileys')).resolves.toBe(true);
    });

    it.each(['baileys', 'wwebjs', 'wppconnect'])(
      '%s tanpa connector: false walau DB masih true',
      async (name) => {
        await expect(status(name)).resolves.toBe(false);
      },
    );

    it('baileys dipegang instance lain: ikut nilai DB', async () => {
      lease.assertNotHeldElsewhere.mockRejectedValue(new ConflictException());
      await expect(status('baileys')).resolves.toBe(true);
      await expect(status('baileys', false)).resolves.toBe(false);
    });
  });

  describe('connected selama reconnect (DB masih true)', () => {
    const row = {
      id: 's1',
      name: 'satu',
      engine: 'baileys',
      connected: true,
      auth_state: 'rahasia',
      api_key: 'rahasia',
      created_at: new Date(0),
      updated_at: new Date(1),
    };

    beforeEach(() => {
      prisma.session.findMany.mockResolvedValue([row]);
      prisma.session.findFirst.mockResolvedValue(row);
      prisma.session.findUnique.mockResolvedValue(row);
      prisma.session.update.mockResolvedValue(row);
      prisma.session.upsert.mockResolvedValue(row);
      prisma.$queryRaw.mockResolvedValue([{ attributes: {} }]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['findAll', async () => (await service.findAll())[0]],
      ['find', () => service.find('satu')],
      ['create', () => service.create({ name: 'satu', engine: 'baileys' })],
      ['update', () => service.update('s1', {})],
    ])('%s: false tanpa membocorkan auth', async (_name, run) => {
      const result = await run();
      expect(result).toMatchObject({ id: 's1', connected: false });
      expect(result).not.toHaveProperty('auth_state');
      expect(result).not.toHaveProperty('api_key');
    });

    it('findAll: true jika dipegang instance lain', async () => {
      lease.assertNotHeldElsewhere.mockRejectedValue(new ConflictException());
      expect((await service.findAll())[0].connected).toBe(true);
    });

    it('getQr mengembalikan QR yang tersedia', async () => {
      qrCache.get.mockResolvedValue({
        qrCodeUrl: 'data:qr',
        timeout: 57,
        generatedAt: new Date(),
      });
      await expect(service.getQr('s1')).resolves.toMatchObject({
        qrCodeUrl: 'data:qr',
      });
    });

    it('getQr 400 jika benar-benar tersambung', async () => {
      registry.register({
        sessionId: 's1',
        isConnected: () => true,
      } as unknown as Connector);
      await expect(service.getQr('s1')).rejects.toMatchObject({ status: 400 });
    });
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

    it('session yang dipegang instance lain ditunggu sampai bebas', async () => {
      prisma.session.findMany.mockResolvedValue([s1]);
      for (let i = 0; i < 5; i++) {
        engine.connect.mockRejectedValueOnce(new ConflictException());
      }
      engine.connect.mockResolvedValue({});

      await start();

      expect(engine.connect).toHaveBeenCalledTimes(6);
    });

    it('berhenti menunggu setelah aplikasi ditutup', async () => {
      prisma.session.findMany.mockResolvedValue([s1]);
      engine.connect.mockRejectedValue(new ConflictException());

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      const calls = engine.connect.mock.calls.length;
      service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(calls).toBeGreaterThan(0);
      expect(engine.connect).toHaveBeenCalledTimes(calls);
    });

    it('error dekripsi tidak dicoba lagi', async () => {
      prisma.session.findMany.mockResolvedValue([s1]);
      engine.connect.mockRejectedValue(new AuthStateDecryptionError('kunci'));

      await start();

      expect(engine.connect).toHaveBeenCalledTimes(1);
      expect(prisma.session.update).not.toHaveBeenCalled();
    });
  });

  describe('merge attributes', () => {
    // kuota sudah terpotong di antara pembacaan awal dan penguncian baris
    const stale = { quota: 10, webhook_secret: 'lama' };
    const locked = { quota: 7, webhook_secret: 'lama' };
    const row = {
      id: 's1',
      name: 'satu',
      attributes: locked,
      created_at: new Date(0),
      updated_at: new Date(1),
    };
    const attributes = { message_delay: 2 };

    beforeEach(() => {
      prisma.session.findUnique.mockResolvedValue({
        ...row,
        attributes: stale,
      });
      prisma.$queryRaw.mockResolvedValue([{ attributes: locked }]);
      prisma.session.update.mockResolvedValue(row);
      prisma.session.upsert.mockResolvedValue(row);
    });

    it('update memakai kuota dari baris yang dikunci', async () => {
      await service.update('s1', { attributes });

      expect((prisma.$queryRaw.mock.calls[0][0] as string[]).join('')).toMatch(
        /FOR UPDATE/,
      );
      expect(prisma.session.update).toHaveBeenCalledWith({
        where: { id: 's1' },
        data: { engine: undefined, attributes: { ...locked, ...attributes } },
      });
    });

    it('create pada session lama memakai kuota dari baris yang dikunci', async () => {
      await service.create({ name: 'satu', engine: 'baileys', attributes });

      const [{ update }] = prisma.session.upsert.mock.calls[0] as [
        { update: unknown },
      ];
      expect(update).toEqual({
        engine: 'baileys',
        attributes: { ...locked, ...attributes },
      });
    });

    it('atribut yang tidak dikirim (undefined) tidak menghapus nilai lama', async () => {
      const partial = {
        message_delay: 2,
        quota: undefined,
        webhook_url: undefined,
        webhook_secret: undefined,
      };
      await service.update('s1', { attributes: partial });
      await service.create({
        name: 'satu',
        engine: 'baileys',
        attributes: partial,
      });

      const merged = { ...locked, message_delay: 2 };
      const [updated] = prisma.session.update.mock.calls[0] as [
        { data: { attributes: unknown } },
      ];
      const [upserted] = prisma.session.upsert.mock.calls[0] as [
        { update: { attributes: unknown } },
      ];
      expect(updated.data.attributes).toStrictEqual(merged);
      expect(upserted.update.attributes).toStrictEqual(merged);
    });

    it('quota null tetap menjadikan kuota tanpa batas', async () => {
      await service.update('s1', { attributes: { quota: null } });

      const [{ data }] = prisma.session.update.mock.calls[0] as [
        { data: { attributes: unknown } },
      ];
      expect(data.attributes).toStrictEqual({ ...locked, quota: null });
    });

    it('create session baru membuat webhook_secret', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await service.create({ name: 'satu', engine: 'baileys' });

      const [{ create }] = prisma.session.upsert.mock.calls[0] as [
        { create: { attributes: { webhook_secret?: string } } },
      ];
      expect(create.attributes.webhook_secret).toBeTruthy();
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
      prisma.$queryRaw.mockResolvedValue([{ attributes: row.attributes }]);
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

  describe('stop', () => {
    it('409 jika session dipegang instance lain', async () => {
      prisma.session.findUnique.mockResolvedValue({ engine: 'baileys' });
      lease.assertNotHeldElsewhere.mockRejectedValue(new ConflictException());

      await expect(service.stop('s1')).rejects.toMatchObject({ status: 409 });
      expect(engine.stop).not.toHaveBeenCalled();
      expect(prisma.session.update).not.toHaveBeenCalled();
    });

    it.each(['baileys', 'wwebjs', 'wppconnect'])(
      '%s yang menunggu QR (tanpa connector) ikut dihentikan',
      async (name) => {
        prisma.session.findUnique.mockResolvedValue({
          engine: name,
          connected: false,
        });

        await service.stop('s1');

        expect(engines.get).toHaveBeenCalledWith(name);
        expect(engine.stop).toHaveBeenCalledWith('s1');
        expect(prisma.session.update).not.toHaveBeenCalled();
      },
    );

    it('pemilik lease tetap bisa menghentikan saat Redis mati', async () => {
      prisma.session.findUnique.mockResolvedValue({
        engine: 'baileys',
        connected: false,
      });
      lease.isOwner.mockResolvedValue(true);
      lease.assertNotHeldElsewhere.mockRejectedValue(
        new ServiceUnavailableException(),
      );

      await service.stop('s1');

      expect(engine.stop).toHaveBeenCalledWith('s1');
    });

    it('session tanpa koneksi yang masih connected di DB dibersihkan', async () => {
      prisma.session.findUnique.mockResolvedValue({
        engine: 'baileys',
        connected: true,
      });
      prisma.session.update.mockImplementation(() => {
        expect(lease.acquire).toHaveBeenCalledWith('s1');
        expect(lease.release).not.toHaveBeenCalled();
        expect(registry.isDeleting('s1')).toBe(true);
        return Promise.resolve({});
      });

      await service.stop('s1');

      expect(prisma.session.update).toHaveBeenCalledTimes(1);
      expect(prisma.authKey.deleteMany).toHaveBeenCalledWith({
        where: { session_id: 's1' },
      });
      expect(lease.release).toHaveBeenCalledWith('s1');
      expect(registry.isDeleting('s1')).toBe(false);
    });

    it('session yang tidak ada diabaikan', async () => {
      prisma.session.findUnique.mockResolvedValue(null);
      await service.stop('s1');
      expect(engine.stop).not.toHaveBeenCalled();
    });

    it('engine selain baileys tidak memeriksa lease', async () => {
      prisma.session.findUnique.mockResolvedValue({ engine: 'wwebjs' });

      await expect(service.stop('s1')).resolves.toBeUndefined();
      expect(lease.assertNotHeldElsewhere).not.toHaveBeenCalled();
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

    it('ditolak tanpa mengubah data jika dipegang instance lain', async () => {
      lease.isOwner.mockResolvedValue(false);
      lease.acquire.mockRejectedValue(new ConflictException());

      await expect(service.forceDelete('s1')).rejects.toMatchObject({
        status: 409,
      });
      expect(engine.stop).not.toHaveBeenCalled();
      expect(prisma.session.update).not.toHaveBeenCalled();
      expect(prisma.authKey.deleteMany).not.toHaveBeenCalled();
      expect(registry.isDeleting('s1')).toBe(false);
    });

    it('lease dilepas setelah auth dibersihkan', async () => {
      prisma.authKey.deleteMany.mockImplementation(() => {
        expect(lease.release).not.toHaveBeenCalled();
        return Promise.resolve({});
      });
      await service.forceDelete('s1');
      expect(lease.release).toHaveBeenCalledWith('s1');
    });

    it('engine selain baileys tidak memakai lease', async () => {
      registry.unregister('s1');
      await service.forceDelete('s1');
      expect(lease.acquire).not.toHaveBeenCalled();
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
