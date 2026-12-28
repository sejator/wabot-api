import { Module, OnModuleInit, Logger } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { EngineManager } from './engine-manager';
import { ConnectorRegistry } from './connector-registry.service';
import { SessionLeaseService } from './session-lease.service';
import { BaileysEngine } from './baileys.engine';
import { WWebJSEngine } from './wwebjs.engine';
import { WebhookModule } from 'src/modules/webhook/webhook.module';
import { WppConnectEngine } from './wppconnect.engine';

@Module({
  imports: [PrismaModule, WebhookModule],
  providers: [
    EngineManager,
    ConnectorRegistry,
    SessionLeaseService,
    BaileysEngine,
    WWebJSEngine,
    WppConnectEngine,
  ],
  exports: [EngineManager, ConnectorRegistry, SessionLeaseService],
})
export class EngineModule implements OnModuleInit {
  private readonly logger = new Logger(EngineModule.name);

  constructor(
    private readonly engineManager: EngineManager,
    private readonly baileysEngine: BaileysEngine,
    private readonly wwebjsEngine: WWebJSEngine,
    private readonly wppconnect: WppConnectEngine,
  ) {}

  onModuleInit() {
    this.engineManager.register(this.baileysEngine);
    this.engineManager.register(this.wwebjsEngine);
    this.engineManager.register(this.wppconnect);
    this.logger.log('Engines registered');
  }
}
