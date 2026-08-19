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
import { dispatchByEngine } from 'src/common/interfaces/engines/engine-dispatcher.util';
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
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.message = removeHtmlEntities(dto.message);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendText(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendText(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendText(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'message');
    }
  }

  async sendImage(dto: CreateImageMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendImage(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendImage(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendImage(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'image');
    }
  }

  async sendVideo(dto: CreateVideoMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendVideo(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendVideo(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendVideo(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'video');
    }
  }

  async sendDocument(dto: CreateDocumentMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.caption = removeHtmlEntities(dto.caption);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendDocument(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendDocument(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendDocument(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'document');
    }
  }

  async sendLocation(dto: CreateLocationMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendLocation(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendLocation(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendLocation(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'location');
    }
  }

  async sendContact(dto: CreateContactMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);
      dto.contactName = removeHtmlEntities(dto.contactName);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendContact(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendContact(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendContact(dto);
          return this.wppconnectMessage.getSanitizedMessage(msg);
        },
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'contact');
    }
  }

  async sendSticker(dto: CreateStickerMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return dispatchByEngine(connector, {
        baileys: async () => {
          const msg = await this.baileysMessage.sendSticker(dto);
          return this.baileysMessage.getSanitizedMessage(msg);
        },
        wwebjs: async () => {
          const msg = await this.wwebjsMessage.sendSticker(dto);
          return this.wwebjsMessage.getSanitizedMessage(msg);
        },
        wppconnect: async () => {
          const msg = await this.wppconnectMessage.sendSticker(dto);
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
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await dispatchByEngine(connector, {
        baileys: () => this.baileysMessage.sendPresence(dto),
        wwebjs: () => this.wwebjsMessage.sendPresence(dto),
        wppconnect: () => this.wppconnectMessage.sendPresence(dto),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'presence');
    }
  }

  /** Kirim/hapus reaksi emoji ke sebuah pesan */
  async sendReaction(dto: SendReactionDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await dispatchByEngine(connector, {
        baileys: () => this.baileysMessage.sendReaction(dto),
        wwebjs: () => this.wwebjsMessage.sendReaction(dto),
        wppconnect: () => this.wppconnectMessage.sendReaction(dto),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'reaction');
    }
  }

  /** Hapus/revoke pesan yang sudah dikirim */
  async deleteMessage(dto: DeleteMessageDto) {
    try {
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);
      await this.sessions.consumeQuota(dto.session_id);

      return await dispatchByEngine(connector, {
        baileys: () => this.baileysMessage.deleteMessage(dto),
        wwebjs: () => this.wwebjsMessage.deleteMessage(dto),
        wppconnect: () => this.wppconnectMessage.deleteMessage(dto),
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
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);

      const { jid } = await dispatchByEngine(connector, {
        baileys: () =>
          this.baileysMessage
            .verifyJid(dto.session_id, dto.phone, dto.isGroup)
            .then(({ jid }) => ({ jid })),
        wwebjs: () =>
          this.wwebjsMessage
            .verifyJid(dto.session_id, dto.phone, dto.isGroup)
            .then(({ jid }) => ({ jid })),
        wppconnect: () =>
          this.wppconnectMessage
            .verifyJid(dto.session_id, dto.phone, dto.isGroup)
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
      const connector = this.connectorRegistry.getOrThrow(dto.session_id);

      return await dispatchByEngine(connector, {
        baileys: () =>
          this.baileysMessage.sendSeen(
            dto.session_id,
            dto.phone,
            dto.message_id,
            dto.isGroup,
          ),
        wwebjs: () =>
          this.wwebjsMessage.sendSeen(
            dto.session_id,
            dto.phone,
            dto.message_id,
            dto.isGroup,
          ),
        wppconnect: () =>
          this.wppconnectMessage.sendSeen(
            dto.session_id,
            dto.phone,
            dto.message_id,
            dto.isGroup,
          ),
      });
    } catch (error: unknown) {
      return this.handleError(error, dto.session_id, 'mark-as-read');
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

  private isLoggedOutError(error: unknown): boolean {
    return (
      error instanceof Boom &&
      error.output.statusCode === Number(DisconnectReason.loggedOut)
    );
  }
}
