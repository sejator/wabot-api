import { Injectable, NotFoundException } from '@nestjs/common';
import {
  CreateMessageDto,
  CreateMessageMultipleDto,
  CreateImageMessageDto,
  CreateVideoMessageDto,
  CreateDocumentMessageDto,
  CheckNumberDto,
  MarkAsReadDto,
  CreateLocationMessageDto,
  CreateContactMessageDto,
  CreateStickerMessageDto,
  SendPresenceDto,
  SendReactionDto,
  DeleteMessageDto,
} from './dto';
import { BaileysMessageEngine } from 'src/common/interfaces/message/baileys-message.engine';
import { removeHtmlEntities } from 'src/common/utils/general.util';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from 'src/common/interfaces/engines/connector-registry.service';
import { WWebJSMessageEngine } from 'src/common/interfaces/message/wwebjs-message.engine';
import { WppConnectMessageEngine } from 'src/common/interfaces/message/wppconnect-message.engine';
import { DisconnectReason } from 'baileys';
import { Boom } from '@hapi/boom';
import { SessionsService } from 'src/modules/sessions/sessions.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { sanitizeMessage } from 'src/common/utils/message.util';

@Injectable()
export class MessagesService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    private readonly baileysMessage: BaileysMessageEngine,
    private readonly wwebjsMessage: WWebJSMessageEngine,
    private readonly wppconnectMessage: WppConnectMessageEngine,
    private readonly sessions: SessionsService,
    private readonly prisma: PrismaService,
  ) {}

  /** Ambil riwayat pesan untuk sebuah session */
  async listMessages(sessionId: string, limit = 50, offset = 0) {
    const messages = await this.prisma.message.findMany({
      where: { session_id: sessionId },
      orderBy: { created_at: 'desc' },
      take: Math.min(limit, 200),
      skip: offset,
    });

    return messages.map((m) => sanitizeMessage(m));
  }

  /** Ambil status satu pesan berdasarkan ID (diverifikasi milik session tsb) */
  async getMessage(sessionId: string, messageId: string) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, session_id: sessionId },
    });
    if (!message) throw new NotFoundException('Message not found');

    return sanitizeMessage(message);
  }

  /** Kirim pesan teks */
  async sendMessage(dto: CreateMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.message = removeHtmlEntities(dto.message);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendText(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendText(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendText(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'message');
    }
  }

  async sendImage(dto: CreateImageMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendImage(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendImage(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendImage(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'image');
    }
  }

  async sendVideo(dto: CreateVideoMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendVideo(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendVideo(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendVideo(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'video');
    }
  }

  async sendDocument(dto: CreateDocumentMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendDocument(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendDocument(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendDocument(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'document');
    }
  }

  async sendLocation(dto: CreateLocationMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendLocation(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendLocation(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendLocation(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'location');
    }
  }

  async sendContact(dto: CreateContactMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.contactName = removeHtmlEntities(dto.contactName);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendContact(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendContact(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendContact(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'contact');
    }
  }

  async sendSticker(dto: CreateStickerMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return this.executeWithEngine(connector, dto, {
        baileys: async (d) => {
          const msg = await this.baileysMessage.sendSticker(d);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async (d) => {
          const msg = await this.wwebjsMessage.sendSticker(d);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async (d) => {
          const msg = await this.wppconnectMessage.sendSticker(d);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'sticker');
    }
  }

  /** Kirim status presence (typing/recording/online/offline/paused) */
  async sendPresence(dto: SendPresenceDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await this.executeWithEngine(connector, dto, {
        baileys: (d) => this.baileysMessage.sendPresence(d),
        wwebjs: (d) => this.wwebjsMessage.sendPresence(d),
        wppconnect: (d) => this.wppconnectMessage.sendPresence(d),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'presence');
    }
  }

  /** Kirim/hapus reaksi emoji ke sebuah pesan */
  async sendReaction(dto: SendReactionDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await this.executeWithEngine(connector, dto, {
        baileys: (d) => this.baileysMessage.sendReaction(d),
        wwebjs: (d) => this.wwebjsMessage.sendReaction(d),
        wppconnect: (d) => this.wppconnectMessage.sendReaction(d),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'reaction');
    }
  }

  /** Hapus/revoke pesan yang sudah dikirim */
  async deleteMessage(dto: DeleteMessageDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await this.executeWithEngine(connector, dto, {
        baileys: (d) => this.baileysMessage.deleteMessage(d),
        wwebjs: (d) => this.wwebjsMessage.deleteMessage(d),
        wppconnect: (d) => this.wppconnectMessage.deleteMessage(d),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'delete-message');
    }
  }

  /** Kirim ke banyak penerima */
  async sendMessageMultiple(dto: CreateMessageMultipleDto) {
    return Promise.all(dto.data.map((d) => this.sendMessage(d)));
  }

  /** Cek apakah nomor terdaftar di WhatsApp */
  async checkNumber(dto: CheckNumberDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);

      const { jid } = await this.executeWithEngine(connector, dto, {
        baileys: (d) =>
          this.baileysMessage
            .verifyJid(d.session_id, d.phone, d.isGroup)
            .then(({ jid }) => ({ jid })),
        wwebjs: (d) =>
          this.wwebjsMessage
            .verifyJid(d.session_id, d.phone, d.isGroup)
            .then(({ jid }) => ({ jid })),
        wppconnect: (d) =>
          this.wppconnectMessage
            .verifyJid(d.session_id, d.phone, d.isGroup)
            .then(({ jid }) => ({ jid })),
      });

      return { phone: dto.phone, exists: !!jid, jid };
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'check-number');
    }
  }

  /** Tandai chat sebagai sudah dibaca */
  async markAsRead(dto: MarkAsReadDto) {
    try {
      const connector = this.getConnectorOrThrow(dto.session_id);

      return await this.executeWithEngine(connector, dto, {
        baileys: (d) =>
          this.baileysMessage.sendSeen(
            d.session_id,
            d.phone,
            d.message_id,
            d.isGroup,
          ),
        wwebjs: (d) =>
          this.wwebjsMessage.sendSeen(
            d.session_id,
            d.phone,
            d.message_id,
            d.isGroup,
          ),
        wppconnect: (d) =>
          this.wppconnectMessage.sendSeen(
            d.session_id,
            d.phone,
            d.message_id,
            d.isGroup,
          ),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'mark-as-read');
    }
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

  private async handleError(
    error: unknown,
    sessionId: string,
    type: string,
  ): Promise<never> {
    if (this.isLoggedOutError(error)) {
      await this.sessions.forceDelete(sessionId);
    }

    if (error instanceof Error) {
      throw error;
    }

    throw new Error(`Unknown error occurred while sending ${type}`);
  }

  private getConnectorOrThrow(sessionId: string): Connector {
    const connector = this.connectorRegistry.get(sessionId);

    if (!connector) {
      throw new Error('Session tidak ditemukan');
    }

    return connector;
  }

  private isLoggedOutError(error: unknown): boolean {
    return (
      error instanceof Boom &&
      error.output.statusCode === Number(DisconnectReason.loggedOut)
    );
  }
}
