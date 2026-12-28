import { jest } from '@jest/globals';
import { proto } from 'baileys';
import { AckType } from '@wppconnect-team/wppconnect';
import type { Ack } from '@wppconnect-team/wppconnect';
import type { MessageAck } from 'whatsapp-web.js';
import type { Session } from 'generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import type { WppConnectConnector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { WppConnectEngine } from 'src/common/interfaces/engines/wppconnect.engine';
import { mapBaileysStatusMessage } from './baileys.util';
import { mapWwebjsStatusMessage } from './wwebjs.util';
import { advanceMessageStatus, MessageStatus } from './message-status.util';

type AsyncFn = (...args: any[]) => Promise<any>;
type UpdateArgs = { where: { status: { in: string[] } }; data: object };

/** Prisma tiruan berisi satu pesan yang menghormati filter status */
function makePrisma(status: MessageStatus) {
  const row: Record<string, unknown> = { id: 'm1', status };
  const updateMany = jest.fn((args: UpdateArgs) => {
    const { where, data } = args;
    if (!where.status.in.includes(row.status as string)) {
      return Promise.resolve({ count: 0 });
    }
    Object.assign(row, data);
    return Promise.resolve({ count: 1 });
  });
  const prisma = {
    message: { updateMany, findFirst: jest.fn(() => Promise.resolve(row)) },
  } as unknown as PrismaService;
  return { prisma, row };
}

describe('advanceMessageStatus', () => {
  it.each<[MessageStatus, MessageStatus, boolean]>([
    ['pending', 'sent', true],
    ['sent', 'delivered', true],
    ['sent', 'read', true],
    ['delivered', 'read', true],
    ['sent', 'failed', true],
    ['failed', 'delivered', true],
    ['read', 'delivered', false],
    ['read', 'sent', false],
    ['delivered', 'sent', false],
    ['delivered', 'failed', false],
    ['read', 'failed', false],
    ['read', 'read', false],
    ['sent', 'pending', false],
  ])('%s lalu %s: berubah = %s', async (before, next, changed) => {
    const { prisma, row } = makePrisma(before);

    const message = await advanceMessageStatus(prisma, 's1', 'wa1', next);

    expect(message !== null).toBe(changed);
    expect(row.status).toBe(changed ? next : before);
  });

  it('read lalu delivered tidak mengisi delivered_at', async () => {
    const { prisma, row } = makePrisma('sent');
    await advanceMessageStatus(prisma, 's1', 'wa1', 'read');
    await advanceMessageStatus(prisma, 's1', 'wa1', 'delivered');

    expect(row.status).toBe('read');
    expect(row.read_at).toBeInstanceOf(Date);
    expect(row.delivered_at).toBeUndefined();
  });
});

describe('ack sebelum message_id tersimpan', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('dicoba lagi sampai pesan ditemukan', async () => {
    const { prisma, row } = makePrisma('sent');
    const { updateMany, findFirst } = prisma.message as unknown as {
      updateMany: jest.Mock<AsyncFn>;
      findFirst: jest.Mock<AsyncFn>;
    };
    updateMany.mockResolvedValueOnce({ count: 0 });
    findFirst.mockResolvedValueOnce(null);

    const pending = advanceMessageStatus(prisma, 's1', 'wa1', 'delivered');
    await jest.advanceTimersByTimeAsync(500);

    expect(await pending).toBe(row);
    expect(row.status).toBe('delivered');
  });

  it('menyerah kalau pesannya memang tidak ada', async () => {
    const updateMany = jest.fn<AsyncFn>().mockResolvedValue({ count: 0 });
    const findFirst = jest.fn<AsyncFn>().mockResolvedValue(null);
    const prisma = {
      message: { updateMany, findFirst },
    } as unknown as PrismaService;

    const pending = advanceMessageStatus(prisma, 's1', 'wa1', 'read');
    await jest.advanceTimersByTimeAsync(5000);

    expect(await pending).toBeNull();
    expect(updateMany).toHaveBeenCalledTimes(4);
  });
});

describe('pemetaan status tiap engine', () => {
  const { Status } = proto.WebMessageInfo;

  it.each([
    [Status.ERROR, 'failed'],
    [Status.PENDING, 'pending'],
    [Status.SERVER_ACK, 'sent'],
    [Status.DELIVERY_ACK, 'delivered'],
    [Status.READ, 'read'],
    [Status.PLAYED, 'read'],
  ])('baileys %s menjadi %s', (status, expected) => {
    expect(mapBaileysStatusMessage(status)).toBe(expected);
  });

  it.each([
    [-1, 'failed'],
    [0, 'pending'],
    [1, 'sent'],
    [2, 'delivered'],
    [3, 'read'],
    [4, 'read'],
  ])('wwebjs %s menjadi %s', (ack, expected) => {
    expect(mapWwebjsStatusMessage(ack as MessageAck)).toBe(expected);
  });

  it.each([
    [AckType.FAILED, 'failed', 1],
    [AckType.CLOCK, 'pending', 0],
    [AckType.SENT, 'sent', 1],
    [AckType.RECEIVED, 'delivered', 1],
    [AckType.READ, 'read', 1],
    [AckType.PLAYED, 'read', 1],
    [AckType.PEER, 'pending', 0],
  ])(
    'wppconnect %s menjadi %s dengan %s webhook',
    async (ack, expected, sent) => {
      const { prisma, row } = makePrisma('pending');
      const statusMessage = jest.fn<AsyncFn>().mockResolvedValue({});
      const engine = new WppConnectEngine(
        prisma,
        new ConnectorRegistry<WppConnectConnector>(),
        { statusMessage } as unknown as WebhookService,
      ) as unknown as {
        handleAckMessage(session: Session, ack: Ack): Promise<void>;
      };

      await engine.handleAckMessage(
        { id: 's1', name: 'satu' } as Session,
        { ack, id: { _serialized: 'wa1' } } as unknown as Ack,
      );

      expect(row.status).toBe(expected);
      expect(statusMessage).toHaveBeenCalledTimes(sent);
    },
  );
});
