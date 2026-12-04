import { Injectable } from '@nestjs/common';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { dispatchByEngine } from 'src/common/interfaces/engines/engine-dispatcher.util';
import { ContactInfo } from 'src/common/types/contact.type';

@Injectable()
export class ContactsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async getContactInfo(
    sessionId: string,
    phone: string,
    isGroup = false,
  ): Promise<ContactInfo> {
    const connector = this.connectorRegistry.getOrThrow(sessionId);

    return dispatchByEngine(connector, {
      baileys: () =>
        this.baileysMessage.getContactInfo(sessionId, phone, isGroup),
      wwebjs: () =>
        this.wwebjsMessage.getContactInfo(sessionId, phone, isGroup),
      wppconnect: () =>
        this.wppconnectMessage.getContactInfo(sessionId, phone, isGroup),
    });
  }
}
