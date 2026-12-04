import { Injectable } from '@nestjs/common';
import { DeleteChatDto, ArchiveChatDto, PinChatDto } from './dto';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { dispatchByEngine } from 'src/common/interfaces/engines/engine-dispatcher.util';

@Injectable()
export class ChatsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async archiveChat(dto: ArchiveChatDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.archiveChat(dto),
      wwebjs: () => this.wwebjsMessage.archiveChat(dto),
      wppconnect: () => this.wppconnectMessage.archiveChat(dto),
    });
  }

  async pinChat(dto: PinChatDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.pinChat(dto),
      wwebjs: () => this.wwebjsMessage.pinChat(dto),
      wppconnect: () => this.wppconnectMessage.pinChat(dto),
    });
  }

  async deleteChat(dto: DeleteChatDto) {
    const connector = this.connectorRegistry.getOrThrow(dto.session_id);
    return dispatchByEngine(connector, {
      baileys: () => this.baileysMessage.deleteChat(dto),
      wwebjs: () => this.wwebjsMessage.deleteChat(dto),
      wppconnect: () => this.wppconnectMessage.deleteChat(dto),
    });
  }
}
