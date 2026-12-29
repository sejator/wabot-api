import { Module } from '@nestjs/common';
import { SessionsService } from './sessions.service';
import { SessionsController } from './sessions.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { EngineModule } from 'src/common/interfaces/engines/engine.module';
import { WebhookModule } from 'src/modules/webhook/webhook.module';
import { QrCacheService } from './qr-cache.service';

@Module({
  imports: [PrismaModule, EngineModule, WebhookModule],
  controllers: [SessionsController],
  providers: [SessionsService, QrCacheService],
  exports: [SessionsService, EngineModule],
})
export class SessionsModule {}
