import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { WsGateway } from './ws.gateway';
import { SessionsService } from '../sessions/sessions.service';
import { signWsToken } from 'src/common/utils/ws-token.util';
import type { WebSocket } from 'ws';
import type { Request } from 'express';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('WsGateway', () => {
  let gateway: WsGateway;
  const find = jest.fn<AsyncFn>();

  const session = {
    id: 's1',
    name: 'dev1',
    engine: 'baileys',
    connected: true,
    attributes: { webhook_secret: 'sec' },
  };

  const fakeClient = () => {
    const close = jest.fn();
    const socket = {
      close,
      on: jest.fn(),
      send: jest.fn(),
    } as unknown as WebSocket;
    return { socket, close };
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
    delete process.env.WS_AUTH_REQUIRED;

    const module: TestingModule = await Test.createTestingModule({
      providers: [WsGateway, { provide: SessionsService, useValue: { find } }],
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
});
