import { Module } from '@nestjs/common';
import { ContactsService } from './contacts.service';
import { ContactsController } from './contacts.controller';
import { PrismaService } from 'src/prisma/prisma.service';
import { SessionsModule } from 'src/modules/sessions/sessions.module';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { WebhookModule } from 'src/modules/webhook/webhook.module';

@Module({
  imports: [SessionsModule, WebhookModule],
  controllers: [ContactsController],
  providers: [
    ContactsService,
    PrismaService,
    BaileysMessageEngine,
    WWebJSMessageEngine,
    WppConnectMessageEngine,
  ],
})
export class ContactsModule {}
