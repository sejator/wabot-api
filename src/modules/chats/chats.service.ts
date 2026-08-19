import { Injectable } from '@nestjs/common';
import { DeleteChatDto, ArchiveChatDto, PinChatDto } from './dto';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';

@Injectable()
export class ChatsService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
  ) {}

  async archiveChat(dto: ArchiveChatDto) {
    const connector = this.getConnectorOrThrow(dto.session_id);
    return this.executeWithEngine(connector, dto, {
      baileys: (d) => this.baileysMessage.archiveChat(d),
      wwebjs: (d) => this.wwebjsMessage.archiveChat(d),
      wppconnect: (d) => this.wppconnectMessage.archiveChat(d),
    });
  }

  async pinChat(dto: PinChatDto) {
    const connector = this.getConnectorOrThrow(dto.session_id);
    return this.executeWithEngine(connector, dto, {
      baileys: (d) => this.baileysMessage.pinChat(d),
      wwebjs: (d) => this.wwebjsMessage.pinChat(d),
      wppconnect: (d) => this.wppconnectMessage.pinChat(d),
    });
  }

  async deleteChat(dto: DeleteChatDto) {
    const connector = this.getConnectorOrThrow(dto.session_id);
    return this.executeWithEngine(connector, dto, {
      baileys: (d) => this.baileysMessage.deleteChat(d),
      wwebjs: (d) => this.wwebjsMessage.deleteChat(d),
      wppconnect: (d) => this.wppconnectMessage.deleteChat(d),
    });
  }

  private async executeWithEngine<TDto, TResult>(
    connector: Connector,
    dto: TDto,
    executor: {
      baileys: (dto: TDto) => Promise<TResult>;
      wwebjs: (dto: TDto) => Promise<TResult>;
      wppconnect: (dto: TDto) => Promise<TResult>;
    },
  ): Promise<TResult> {
    switch (connector.engine) {
      case 'baileys':
        return executor.baileys(dto);
      case 'wwebjs':
        return executor.wwebjs(dto);
      case 'wppconnect':
        return executor.wppconnect(dto);
      default:
        throw new Error('Engine tidak dikenali');
    }
  }

  private getConnectorOrThrow(sessionId: string): Connector {
    const connector = this.connectorRegistry.get(sessionId);
    if (!connector) throw new Error('Session tidak ditemukan');
    return connector;
  }
}
