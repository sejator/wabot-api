import { Test, TestingModule } from '@nestjs/testing';
import { MessagesService } from './messages.service';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { SessionsService } from 'src/modules/sessions/sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';

describe('MessagesService', () => {
  let service: MessagesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessagesService,
        { provide: ConnectorRegistry, useValue: {} },
        { provide: BaileysMessageEngine, useValue: {} },
        { provide: WWebJSMessageEngine, useValue: {} },
        { provide: WppConnectMessageEngine, useValue: {} },
        { provide: SessionsService, useValue: {} },
        { provide: PrismaService, useValue: {} },
      ],
    }).compile();

    service = module.get<MessagesService>(MessagesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
