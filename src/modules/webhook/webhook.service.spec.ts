import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { WebhookService } from './webhook.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { WebhookQueueService } from './webhook-queue.service';
import { MessagePayload } from 'src/common/types/wabot-event.types';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('WebhookService', () => {
  let service: WebhookService;
  const findUnique = jest.fn<AsyncFn>();
  const enqueue = jest.fn<AsyncFn>();

  const payload = {
    id: 'MSG1',
    session_id: 's1',
    from: '628123@s.whatsapp.net',
    direction: 'incoming',
  } as unknown as MessagePayload;

  beforeEach(async () => {
    findUnique.mockReset();
    enqueue.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookService,
        { provide: PrismaService, useValue: { session: { findUnique } } },
        { provide: WebhookQueueService, useValue: { enqueue } },
      ],
    }).compile();

    service = module.get<WebhookService>(WebhookService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('incomingMessage', () => {
    it('enqueue webhook (asinkron, bukan HTTP langsung)', async () => {
      findUnique.mockResolvedValue({
        attributes: { webhook_url: 'http://hook', webhook_secret: 'sec' },
      });

      await service.incomingMessage('message.incoming', 's1', payload);

      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'http://hook',
          secret: 'sec',
          event: 'message.incoming',
          payload,
          isAdmin: false,
        }),
      );
    });

    it('skip kalau kuota habis', async () => {
      findUnique.mockResolvedValue({
        attributes: {
          webhook_url: 'http://hook',
          webhook_secret: 'sec',
          quota: 0,
        },
      });

      await service.incomingMessage('message.incoming', 's1', payload);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('skip kalau webhook_url belum diset', async () => {
      findUnique.mockResolvedValue({ attributes: {} });

      await service.incomingMessage('message.incoming', 's1', payload);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });
});
