import { jest } from '@jest/globals';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { BaileysMessageEngine } from './baileys-message.engine';
import { WWebJSMessageEngine } from './wwebjs-message.engine';
import { WppConnectMessageEngine } from './wppconnect-message.engine';

type AsyncFn = (...args: any[]) => Promise<any>;
type Kind = 'Image' | 'Video' | 'Document' | 'Sticker';

/** Library WA harus menerima isi file, bukan URL dari klien */
describe('pengiriman media semua engine', () => {
  const allowedHosts = process.env.MEDIA_ALLOWED_HOSTS;
  const base64 = Buffer.from('isi').toString('base64');
  const kinds: Kind[] = ['Image', 'Video', 'Document', 'Sticker'];
  let server: Server;
  let port: number;

  beforeAll(async () => {
    process.env.MEDIA_ALLOWED_HOSTS = '127.0.0.1';
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' }).end('isi');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
    if (allowedHosts === undefined) delete process.env.MEDIA_ALLOWED_HOSTS;
    else process.env.MEDIA_ALLOWED_HOSTS = allowedHosts;
  });

  const run = async (
    Engine: new (...args: any[]) => object,
    wabot: object,
    kind: Kind,
    host: string,
  ) => {
    const update = jest.fn<AsyncFn>().mockResolvedValue({
      created_at: new Date(),
      updated_at: new Date(),
      to: '1',
    });
    const engine = Object.assign(
      Object.create(Engine.prototype as object) as Record<string, AsyncFn>,
      {
        prisma: { message: { update } },
        webhook: { statusMessage: jest.fn<AsyncFn>().mockResolvedValue({}) },
        logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() },
        sendTyping: jest.fn<AsyncFn>().mockResolvedValue(undefined),
        refundQuota: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      },
    );
    const dto = {
      session_id: 's1',
      [kind.toLowerCase()]: `http://${host}:${port}/a.png`,
    };
    await engine[`send${kind}Async`](dto, 'm1', '1@c.us', { wabot });
    return { engine, update };
  };

  it.each(kinds)('baileys %s memakai Buffer', async (kind) => {
    const sendMessage = jest.fn<AsyncFn>().mockResolvedValue({ key: {} });
    await run(BaileysMessageEngine, { sendMessage }, kind, '127.0.0.1');

    const content = sendMessage.mock.calls[0][1] as Record<string, unknown>;
    expect(content[kind.toLowerCase()]).toEqual(Buffer.from('isi'));
  });

  it.each(kinds)('wwebjs %s memakai base64', async (kind) => {
    const sendMessage = jest
      .fn<AsyncFn>()
      .mockResolvedValue({ id: { id: 'x', _serialized: 'x' } });
    await run(WWebJSMessageEngine, { sendMessage }, kind, '127.0.0.1');

    expect(sendMessage.mock.calls[0][1]).toMatchObject({ data: base64 });
  });

  it.each(kinds)('wppconnect %s memakai data URI', async (kind) => {
    const send = jest.fn<AsyncFn>().mockResolvedValue({ id: 'x' });
    const wabot = {
      sendImageFromBase64: send,
      sendFile: send,
      sendImageAsSticker: send,
    };
    await run(WppConnectMessageEngine, wabot, kind, '127.0.0.1');

    expect(send.mock.calls[0][1]).toBe(`data:image/png;base64,${base64}`);
  });

  it.each([
    ['baileys', BaileysMessageEngine],
    ['wwebjs', WWebJSMessageEngine],
    ['wppconnect', WppConnectMessageEngine],
  ])(
    '%s: host internal menjadi failed & kuota dikembalikan',
    async (_n, Engine) => {
      const { engine, update } = await run(Engine, {}, 'Document', '127.0.0.2');

      expect(engine.refundQuota).toHaveBeenCalledWith('s1');
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][0]).toMatchObject({
        data: {
          status: 'failed',
          error_message: expect.stringContaining('tidak diizinkan') as string,
        },
      });
    },
  );
});
