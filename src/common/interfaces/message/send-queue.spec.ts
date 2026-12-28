import { jest } from '@jest/globals';
import { BaileysMessageEngine } from './baileys-message.engine';
import { WWebJSMessageEngine } from './wwebjs-message.engine';
import { WppConnectMessageEngine } from './wppconnect-message.engine';

type AsyncFn = (...args: any[]) => Promise<any>;

describe.each([
  ['baileys', BaileysMessageEngine],
  ['wwebjs', WWebJSMessageEngine],
  ['wppconnect', WppConnectMessageEngine],
])('antrean kirim teks %s', (name, EngineClass) => {
  const Engine = EngineClass as unknown as new (...args: any[]) => {
    sendText: AsyncFn;
  };

  const makeConnector = (sessionId: string, send: AsyncFn, delay = 5) => ({
    sessionId,
    sessionName: sessionId,
    engine: name,
    sessionAttributes: { message_delay: delay },
    wabot: { sendMessage: send, sendText: send },
  });

  const setup = () => {
    const connectors = new Map<string, ReturnType<typeof makeConnector>>();
    let id = 0;
    const row = { created_at: new Date(), updated_at: new Date(), to: '1' };
    const update = jest.fn<AsyncFn>().mockResolvedValue(row);
    const prisma = {
      message: {
        create: jest.fn<AsyncFn>(() => Promise.resolve({ id: `m${++id}` })),
        update,
      },
    };
    const engine = new Engine(
      prisma,
      { statusMessage: jest.fn<AsyncFn>().mockResolvedValue({}) },
      { get: (sessionId: string) => connectors.get(sessionId) ?? null },
      {},
    );
    Object.assign(engine, {
      logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() },
      sendTyping: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      refundQuota: jest.fn<AsyncFn>().mockResolvedValue(undefined),
      verifyJid: (sessionId: string, phone: string) =>
        Promise.resolve({
          connector: connectors.get(sessionId),
          jid: `${phone}@c.us`,
        }),
    });
    const send = (session_id: string, phone: string) =>
      engine.sendText({ session_id, phone, message: 'halo' });
    return { engine, connectors, send, update };
  };

  const okSend = () =>
    jest.fn<AsyncFn>().mockResolvedValue({
      key: {},
      id: { id: 'x', _serialized: 'x' },
      chatId: 'x',
    });

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('memberi jeda message_delay antar-pesan, antar-session paralel', async () => {
    const { engine, connectors, send } = setup();
    const a = okSend();
    const b = okSend();
    connectors.set('a', makeConnector('a', a));
    connectors.set('b', makeConnector('b', b));

    await send('a', '1');
    await send('a', '2');
    await send('b', '3');

    await jest.advanceTimersByTimeAsync(5000);
    expect(a.mock.calls.map((c) => c[0] as string)).toEqual(['1@c.us']);
    expect(b).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(4900);
    expect(a).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(200);
    expect(a.mock.calls.map((c) => c[0] as string)).toEqual([
      '1@c.us',
      '2@c.us',
    ]);
    expect(
      (engine as unknown as { sendQueues: Map<string, unknown> }).sendQueues
        .size,
    ).toBe(0);
  });

  it('pesan gagal tidak menghentikan antrean', async () => {
    const { connectors, send, update } = setup();
    const wa = okSend().mockRejectedValueOnce(new Error('gagal'));
    connectors.set('a', makeConnector('a', wa, 0));

    await send('a', '1');
    await send('a', '2');
    await jest.advanceTimersByTimeAsync(0);

    expect(wa).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[0][0]).toMatchObject({
      where: { id: 'm1' },
      data: { status: 'failed' },
    });
  });

  it('pesan macet dilewati setelah batas waktu', async () => {
    const { connectors, send } = setup();
    const wa = okSend().mockReturnValueOnce(new Promise(() => {}));
    connectors.set('a', makeConnector('a', wa, 0));

    await send('a', '1');
    await send('a', '2');
    await jest.advanceTimersByTimeAsync(59_000);
    expect(wa).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(wa).toHaveBeenCalledTimes(2);
  });

  it('memakai koneksi terbaru setelah reconnect', async () => {
    const { connectors, send } = setup();
    const lama = okSend();
    const baru = okSend();
    connectors.set('a', makeConnector('a', lama));
    await send('a', '1');
    await send('a', '2');
    await jest.advanceTimersByTimeAsync(1000);

    connectors.set('a', makeConnector('a', baru));
    await jest.advanceTimersByTimeAsync(10_000);
    expect(lama).toHaveBeenCalledTimes(1);
    expect(baru).toHaveBeenCalledTimes(1);
  });
});
