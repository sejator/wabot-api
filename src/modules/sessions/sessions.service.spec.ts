import { Test, TestingModule } from '@nestjs/testing';
import { SessionsService } from './sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { EngineManager } from 'src/common/interfaces/engines/engine-manager';

describe('SessionsService', () => {
  let service: SessionsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionsService,
        { provide: PrismaService, useValue: {} },
        { provide: ConnectorRegistry, useValue: {} },
        { provide: EngineManager, useValue: {} },
      ],
    }).compile();

    service = module.get<SessionsService>(SessionsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
