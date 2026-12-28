import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { WsGateway } from './ws.gateway';
import { SessionsService } from '../sessions/sessions.service';
import { wabot } from 'src/common/events/wabot.events';
import { signWsToken } from 'src/common/utils/ws-token.util';
import type { WebSocket } from 'ws';
import type { Request } from 'express';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('WsGateway', () => {
  let gateway: WsGateway;
  const find = jest.fn<AsyncFn>();
  const connect = jest.fn<AsyncFn>();
  const create = jest.fn<AsyncFn>();

  const session = {
    id: 's1',
    name: 'dev1',
    engine: 'baileys',
    connected: true,
    attributes: { webhook_secret: 'sec' },
  };

  const fakeClient = () => {
    const close = jest.fn();
    const send = jest.fn<(raw: string) => void>();
    const handlers: Record<string, (raw: Buffer) => void> = {};
    const socket = {
      CLOSING: 2,
      CLOSED: 3,
      readyState: 1,
      close,
      send,
      on: (event: string, handler: (raw: Buffer) => void) => {
        handlers[event] = handler;
      },
    } as unknown as WebSocket;
    // ws mengirim pesan teks sebagai Buffer
    const text = async (raw: string) => {
      handlers.message(Buffer.from(raw));
      await jest.advanceTimersByTimeAsync(0);
    };
    const message = async (body: unknown) => {
      await text(JSON.stringify(body));
    };
    const sent = () =>
      send.mock.calls.map(
        ([raw]) => JSON.parse(raw) as { event: string; data: any },
      );
    return { socket, close, text, message, sent };
  };
  const connectClient = async (ttl?: number) => {
    find.mockResolvedValue(session);
    const client = fakeClient();
    const { token } = signWsToken('dev1', 'sec', ttl);
    await gateway.handleConnection(client.socket, req(`token=${token}`));
    return client;
  };
  const req = (query: string) =>
    ({
      url: `/ws?${query}`,
      headers: { host: 'localhost' },
    }) as unknown as Request;

  beforeAll(() => {
    jest.useFakeTimers(); // heartbeat setInterval
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    find.mockReset();
    connect.mockReset();
    create.mockReset();
    delete process.env.WS_AUTH_REQUIRED;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WsGateway,
        { provide: SessionsService, useValue: { find, connect, create } },
      ],
    }).compile();

    gateway = module.get<WsGateway>(WsGateway);
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  it('tolak koneksi tanpa token', async () => {
    const { socket: client, close } = fakeClient();
    await gateway.handleConnection(client, req('clientId=dev1'));
    expect(close).toHaveBeenCalledWith(1008, 'Unauthorized');
    expect(find).not.toHaveBeenCalled();
  });

  it('tolak token dengan secret salah', async () => {
    find.mockResolvedValue(session);
    const { token } = signWsToken('dev1', 'salah');
    const { socket: client, close } = fakeClient();
    await gateway.handleConnection(client, req(`token=${token}`));
    expect(close).toHaveBeenCalledWith(1008, 'Unauthorized');
  });

  it('tolak kalau clientId beda dengan session di token', async () => {
    const { token } = signWsToken('dev1', 'sec');
    const { socket: client, close } = fakeClient();
    await gateway.handleConnection(client, req(`token=${token}&clientId=dev2`));
    expect(close).toHaveBeenCalledWith(1008, 'Unauthorized');
  });

  it('terima token valid', async () => {
    find.mockResolvedValue(session);
    const { token } = signWsToken('dev1', 'sec');
    const { socket: client, close } = fakeClient();
    await gateway.handleConnection(client, req(`token=${token}&clientId=dev1`));
    expect(close).not.toHaveBeenCalled();
    expect(client.id).toMatch(/^dev1#/);
  });

  it('mode legacy (WS_AUTH_REQUIRED=false) cukup clientId', async () => {
    process.env.WS_AUTH_REQUIRED = 'false';
    find.mockResolvedValue(session);
    const { socket: client, close } = fakeClient();
    await gateway.handleConnection(client, req('clientId=dev1'));
    expect(close).not.toHaveBeenCalled();
  });

  it('ping teks tidak dicatat sebagai error', async () => {
    const client = await connectClient();
    const { logger } = gateway as unknown as {
      logger: { error: (message: string) => void };
    };
    const error = jest.spyOn(logger, 'error');

    await client.text('ping');
    expect(error).not.toHaveBeenCalled();

    await client.text('bukan json');
    expect(error).toHaveBeenCalledTimes(1);
  });

  describe('masa berlaku akses', () => {
    const incoming = { id: 'm1', session_id: 's1', name: 'dev1', engine: 'x' };

    it('koneksi ditutup saat token habis dan berhenti menerima event', async () => {
      const { close, message, sent } = await connectClient(20);
      await message({ event: 'session.subscribe' });
      wabot.emit('message.incoming', incoming);
      expect(sent().at(-1)?.event).toBe('message.incoming');

      await jest.advanceTimersByTimeAsync(18_000);
      expect(close).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(close).toHaveBeenCalledWith(1008, 'Token expired');

      const before = sent().length;
      wabot.emit('message.incoming', incoming);
      await message({ event: 'session.subscribe' });
      expect(sent()).toHaveLength(before);
    });

    it('timer dibersihkan saat klien terputus', async () => {
      const { socket, close } = await connectClient(20);
      gateway.handleDisconnect(socket);
      await jest.advanceTimersByTimeAsync(20_000);
      expect(close).not.toHaveBeenCalled();
    });

    it('koneksi ditutup saat akses session dicabut', async () => {
      const { close } = await connectClient();
      wabot.emit('session.access_revoked', { session_id: 's2' });
      expect(close).not.toHaveBeenCalled();
      wabot.emit('session.access_revoked', { session_id: 's1' });
      expect(close).toHaveBeenCalledWith(1008, 'Session access revoked');
    });
  });

  describe('subscribe', () => {
    it('tidak memicu connect', async () => {
      const { message, sent } = await connectClient();
      await message({ event: 'session.subscribe', data: { name: 'dev1' } });
      expect(sent()[0]).toMatchObject({
        event: 'session.subscribed',
        data: { session_id: 's1', name: 'dev1', connected: true },
      });
      expect(connect).not.toHaveBeenCalled();
    });

    it('tolak session di luar token', async () => {
      const { message, sent } = await connectClient();
      await message({ event: 'session.subscribe', data: { name: 'dev2' } });
      expect(sent().map((m) => m.event)).toEqual(['session.error']);
    });

    it('session.created tetap memicu connect', async () => {
      const { message, sent } = await connectClient();
      connect.mockResolvedValue({ connected: true });
      await message({ event: 'session.created', data: { name: 'dev1' } });
      expect(connect).toHaveBeenCalledWith('s1');
      expect(sent().map((m) => m.event)).toEqual([
        'session.created',
        'session.connected',
      ]);
    });

    it('session.created tanpa data dibalas session.error', async () => {
      const { message, sent } = await connectClient();
      await message({ event: 'session.created' });
      expect(sent().map((m) => m.event)).toEqual(['session.error']);
    });
  });

  describe('batas handshake dan koneksi', () => {
    it('token kedaluwarsa ditolak tanpa query DB', async () => {
      const { token } = signWsToken('dev1', 'sec', 1);
      await jest.advanceTimersByTimeAsync(2_000);
      const { socket, close } = fakeClient();
      await gateway.handleConnection(socket, req(`token=${token}`));
      expect(close).toHaveBeenCalledWith(1008, 'Unauthorized');
      expect(find).not.toHaveBeenCalled();
    });

    it('koneksi ke-21 untuk session yang sama ditolak sampai ada yang putus', async () => {
      const clients: Awaited<ReturnType<typeof connectClient>>[] = [];
      for (let i = 0; i < 20; i++) clients.push(await connectClient());
      expect(clients.every((c) => c.close.mock.calls.length === 0)).toBe(true);

      const rejected = await connectClient();
      expect(rejected.close).toHaveBeenCalledWith(1008, 'Too many connections');

      gateway.handleDisconnect(clients[0].socket);
      const accepted = await connectClient();
      expect(accepted.close).not.toHaveBeenCalled();
    });

    it('klien yang putus selagi autentikasi tidak didaftarkan', async () => {
      find.mockResolvedValue(session);
      const { token } = signWsToken('dev1', 'sec');
      const { socket } = fakeClient();
      Object.assign(socket, { readyState: 3 });
      await gateway.handleConnection(socket, req(`token=${token}`));
      expect(socket.id).toBeUndefined();
    });

    it('error saat handshake menutup koneksi, bukan rejection', async () => {
      const { socket, close } = fakeClient();
      const broken = { url: '/ws', headers: { host: 'a b' } };
      await gateway.handleConnection(socket, broken as unknown as Request);
      expect(close).toHaveBeenCalledWith(1011, 'Internal error');
    });
  });

  it('session gagal dibuat dibalas session.error', async () => {
    process.env.WS_AUTH_REQUIRED = 'false';
    find.mockResolvedValueOnce(session);
    const { socket, message, sent } = fakeClient();
    await gateway.handleConnection(socket, req('clientId=dev1'));

    find.mockRejectedValueOnce(new Error('tidak ada'));
    create.mockRejectedValueOnce(new Error('db mati'));
    await message({ event: 'session.created', data: { name: 'baru' } });
    expect(sent()).toEqual([
      {
        event: 'session.error',
        data: { message: 'Gagal memproses permintaan' },
      },
    ]);
  });

  it('pesan melebihi batas diabaikan sampai jendela berikutnya', async () => {
    const { message, sent } = await connectClient();
    const count = (event: string) =>
      sent().filter((m) => m.event === event).length;

    for (let i = 0; i < 25; i++) await message({ event: 'session.subscribe' });
    expect(count('session.subscribed')).toBe(20);
    expect(count('session.error')).toBe(1);

    await jest.advanceTimersByTimeAsync(10_000);
    await message({ event: 'session.subscribe' });
    expect(count('session.subscribed')).toBe(21);
  });
});
