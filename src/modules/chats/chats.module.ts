import { Module } from '@nestjs/common';
import { ChatsService } from './chats.service';
import { ChatsController } from './chats.controller';
import { PrismaService } from 'src/prisma/prisma.service';
import { SessionsModule } from 'src/modules/sessions/sessions.module';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { WebhookModule } from 'src/modules/webhook/webhook.module';

@Module({
  imports: [SessionsModule, WebhookModule],
  controllers: [ChatsController],
  providers: [
    ChatsService,
    PrismaService,
    BaileysMessageEngine,
    WWebJSMessageEngine,
    WppConnectMessageEngine,
  ],
})
export class ChatsModule {}
