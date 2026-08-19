import { Injectable, NotFoundException } from '@nestjs/common';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';

@Injectable()
export class ContactsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async getContactInfo(sessionId: string, phone: string, isGroup = false) {
    const connector = this.connectorRegistry.get(sessionId);
    if (!connector) throw new NotFoundException('Session not connected');

    switch (connector.engine) {
      case 'baileys':
        return this.baileysMessage.getContactInfo(sessionId, phone, isGroup);
      case 'wwebjs':
        return this.wwebjsMessage.getContactInfo(sessionId, phone, isGroup);
      case 'wppconnect':
        return this.wppconnectMessage.getContactInfo(sessionId, phone, isGroup);
      default:
        throw new Error('Engine tidak dikenali');
    }
  }
}
