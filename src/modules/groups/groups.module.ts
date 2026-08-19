import { Module } from '@nestjs/common';
import { GroupsService } from './groups.service';
import { GroupsController } from './groups.controller';
import { PrismaService } from 'src/prisma/prisma.service';
import { SessionsModule } from 'src/modules/sessions/sessions.module';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { WebhookModule } from 'src/modules/webhook/webhook.module';

@Module({
  imports: [SessionsModule, WebhookModule],
  controllers: [GroupsController],
  providers: [
    GroupsService,
    PrismaService,
    BaileysMessageEngine,
    WWebJSMessageEngine,
    WppConnectMessageEngine,
  ],
})
export class GroupsModule {}
