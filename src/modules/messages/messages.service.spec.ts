import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { MessagesService } from './messages.service';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { SessionsService } from 'src/modules/sessions/sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateMessageDto, ReplyMessageDto } from './dto';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('MessagesService', () => {
  let service: MessagesService;

  const connector = { engine: 'baileys', isConnected: () => true };
  const registry = { getOrThrow: jest.fn(() => connector) };
  const sessions = {
    consumeQuota: jest.fn<AsyncFn>(),
    refundQuota: jest.fn<AsyncFn>(),
    forceDelete: jest.fn<AsyncFn>(),
  };
  const baileys = {
    sendText: jest.fn<AsyncFn>(),
    getSanitizedMessage: jest.fn((m: unknown) => m),
  };

  const prisma = {
    message: { findMany: jest.fn<AsyncFn>(), findFirst: jest.fn<AsyncFn>() },
  };

  const dto: CreateMessageDto = {
    session_id: 's1',
    phone: '08123',
    message: 'halo',
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessagesService,
        { provide: ConnectorRegistry, useValue: registry },
        { provide: BaileysMessageEngine, useValue: baileys },
        { provide: WWebJSMessageEngine, useValue: {} },
        { provide: WppConnectMessageEngine, useValue: {} },
        { provide: SessionsService, useValue: sessions },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get<MessagesService>(MessagesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('refund kuota kalau kirim gagal', async () => {
    sessions.consumeQuota.mockResolvedValue(true);
    baileys.sendText.mockRejectedValue(new Error('gagal'));

    await expect(service.sendMessage({ ...dto })).rejects.toThrow('gagal');
    expect(sessions.refundQuota).toHaveBeenCalledWith('s1');
  });

  it('tidak refund kalau kuota unlimited (tidak dipotong)', async () => {
    sessions.consumeQuota.mockResolvedValue(false);
    baileys.sendText.mockRejectedValue(new Error('gagal'));

    await expect(service.sendMessage({ ...dto })).rejects.toThrow('gagal');
    expect(sessions.refundQuota).not.toHaveBeenCalled();
  });

  it('tidak refund kalau kirim sukses', async () => {
    sessions.consumeQuota.mockResolvedValue(true);
    baileys.sendText.mockResolvedValue({ id: 'm1' });

    await expect(service.sendMessage({ ...dto })).resolves.toEqual({
      id: 'm1',
    });
    expect(sessions.refundQuota).not.toHaveBeenCalled();
  });

  it('sendReply meneruskan message_id ke engine sendText', async () => {
    sessions.consumeQuota.mockResolvedValue(false);
    baileys.sendText.mockResolvedValue({ id: 'm2' });
    const reply: ReplyMessageDto = {
      ...dto,
      phone: '628123@lid',
      message_id: 'WAMSG1',
    };

    await service.sendReply(reply);
    expect(baileys.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ message_id: 'WAMSG1', phone: '628123@lid' }),
    );
  });

  it('menolak baca pesan tanpa session_id (filter undefined = semua session)', async () => {
    const kosong = undefined as unknown as string;

    await expect(service.listMessages(kosong)).rejects.toThrow(
      'session_id wajib diisi',
    );
    await expect(service.getMessage(kosong, 'm1')).rejects.toThrow(
      'session_id wajib diisi',
    );
    expect(prisma.message.findMany).not.toHaveBeenCalled();
    expect(prisma.message.findFirst).not.toHaveBeenCalled();
  });
});
