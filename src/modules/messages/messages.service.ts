import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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
  ReplyMessageDto,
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
import { stringifyError } from 'src/common/utils/general.util';
import { MultipleMessageResult } from 'src/common/types/message.type';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';

@Injectable()
export class MessagesService {
  private readonly logger = new FileLoggerService(MessagesService.name);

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
    this.assertSessionId(sessionId);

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
    this.assertSessionId(sessionId);

    const message = await this.prisma.message.findFirst({
      where: { id: messageId, session_id: sessionId },
    });
    if (!message) throw new NotFoundException('Message not found');

    return sanitizeMessage(message);
  }

  /** Prisma mengabaikan filter undefined, tanpa cek ini pesan semua session ikut terbaca */
  private assertSessionId(sessionId: unknown): void {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new BadRequestException('session_id wajib diisi');
    }
  }

  /** Kirim pesan teks */
  async sendMessage(dto: CreateMessageDto) {
    return this.runWithQuota(dto.session_id, 'message', async (connector) => {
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
    });
  }

  /**
   * Balas pesan masuk (quoted + tandai dibaca). Pengganti auto-reply dari
   * response webhook; memotong kuota seperti kirim teks biasa.
   */
  async sendReply(dto: ReplyMessageDto) {
    return this.sendMessage(dto);
  }

  async sendImage(dto: CreateImageMessageDto) {
    return this.runWithQuota(dto.session_id, 'image', async (connector) => {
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
    });
  }

  async sendVideo(dto: CreateVideoMessageDto) {
    return this.runWithQuota(dto.session_id, 'video', async (connector) => {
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
    });
  }

  async sendDocument(dto: CreateDocumentMessageDto) {
    return this.runWithQuota(dto.session_id, 'document', async (connector) => {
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
    });
  }

  async sendLocation(dto: CreateLocationMessageDto) {
    return this.runWithQuota(dto.session_id, 'location', async (connector) => {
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
    });
  }

  async sendContact(dto: CreateContactMessageDto) {
    return this.runWithQuota(dto.session_id, 'contact', async (connector) => {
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
    });
  }

  async sendSticker(dto: CreateStickerMessageDto) {
    return this.runWithQuota(dto.session_id, 'sticker', async (connector) => {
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
    });
  }

  /** Kirim status presence (typing/recording/online/offline/paused) */
  async sendPresence(dto: SendPresenceDto) {
    return this.runWithQuota(dto.session_id, 'presence', async (connector) => {
      return dispatchByEngine(connector, {
        baileys: () => this.baileysMessage.sendPresence(dto),
        wwebjs: () => this.wwebjsMessage.sendPresence(dto),
        wppconnect: () => this.wppconnectMessage.sendPresence(dto),
      });
    });
  }

  /** Kirim/hapus reaksi emoji ke sebuah pesan */
  async sendReaction(dto: SendReactionDto) {
    return this.runWithQuota(dto.session_id, 'reaction', async (connector) => {
      return dispatchByEngine(connector, {
        baileys: () => this.baileysMessage.sendReaction(dto),
        wwebjs: () => this.wwebjsMessage.sendReaction(dto),
        wppconnect: () => this.wppconnectMessage.sendReaction(dto),
      });
    });
  }

  /** Hapus/revoke pesan yang sudah dikirim */
  async deleteMessage(dto: DeleteMessageDto) {
    return this.runWithQuota(
      dto.session_id,
      'delete-message',
      async (connector) => {
        return dispatchByEngine(connector, {
          baileys: () => this.baileysMessage.deleteMessage(dto),
          wwebjs: () => this.wwebjsMessage.deleteMessage(dto),
          wppconnect: () => this.wppconnectMessage.deleteMessage(dto),
        });
      },
    );
  }

  /**
   * Kirim ke banyak penerima. Item gagal tidak menggagalkan item lain.
   * Berurutan per session, paralel antar-session.
   */
  async sendMessageMultiple(
    dto: CreateMessageMultipleDto,
  ): Promise<MultipleMessageResult[]> {
    const results: MultipleMessageResult[] = [];
    const indexesBySession = new Map<string, number[]>();
    dto.data.forEach((item, index) => {
      const indexes = indexesBySession.get(item.session_id) ?? [];
      indexes.push(index);
      indexesBySession.set(item.session_id, indexes);
    });

    await Promise.all(
      [...indexesBySession.values()].map(async (indexes) => {
        for (const index of indexes) {
          results[index] = await this.sendMultipleItem(dto.data[index]);
        }
      }),
    );

    return results;
  }

  private async sendMultipleItem(
    item: CreateMessageDto,
  ): Promise<MultipleMessageResult> {
    try {
      return { success: true, ...(await this.sendMessage(item)) };
    } catch (error: unknown) {
      this.logger.error(
        `Gagal kirim massal session ${item.session_id}: ${stringifyError(error)}`,
      );

      // Samakan dengan HttpExceptionFilter: detail error >= 500 tidak dikirim
      const code =
        error instanceof HttpException
          ? error.getStatus()
          : Number(HttpStatus.INTERNAL_SERVER_ERROR);
      return {
        success: false,
        session_id: item.session_id,
        phone: item.phone,
        code,
        message:
          code >= 500 ? 'Internal server error' : (error as Error).message,
      };
    }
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

  /**
   * Jalankan pengiriman yang memotong kuota. Kalau gagal (sinkron), kuota
   * dikembalikan; kegagalan async ditangani refund di message-engine.
   */
  private async runWithQuota<T>(
    sessionId: string,
    type: string,
    send: (connector: Connector) => Promise<T>,
  ): Promise<T> {
    let consumed = false;
    try {
      const connector = this.connectorRegistry.getOrThrow(sessionId);
      consumed = await this.sessions.consumeQuota(sessionId);
      return await send(connector);
    } catch (error: unknown) {
      if (consumed) await this.sessions.refundQuota(sessionId);
      return this.handleError(error, sessionId, type);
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
