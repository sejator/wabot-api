import { NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { Message } from 'generated/prisma';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from '../engines/connector-registry.service';
import { sanitizeMessage } from 'src/common/utils/message.util';

export abstract class AbstractMessageEngine {
  protected readonly logger: FileLoggerService;

  constructor(
    protected readonly prisma: PrismaService,
    private readonly connectorRegistry: ConnectorRegistry<Connector>,
    public readonly name: string,
  ) {
    this.logger = new FileLoggerService(name);
  }

  abstract sendText(dto: any): Promise<Message>;
  abstract sendImage(dto: any): Promise<Message>;
  abstract sendVideo(dto: any): Promise<Message>;
  abstract sendDocument(dto: any): Promise<Message>;
  abstract sendLocation(dto: any): Promise<Message>;
  abstract sendContact(dto: any): Promise<Message>;

  /**
   * Tandai chat/pesan sebagai sudah dibaca (read receipt).
   * @param sessionId ID sesi
   * @param phone Nomor telepon
   * @param messageId ID pesan (wajib untuk baileys, diabaikan engine lain)
   * @param isGroup Apakah ini grup
   */
  abstract sendSeen(
    sessionId: string,
    phone: string,
    messageId?: string,
    isGroup?: boolean,
  ): Promise<{ success: boolean }>;

  /**
   * Verifikasi JID untuk nomor WhatsApp atau grup.
   * @param sessionId ID sesi
   * @param phone Nomor telepon
   * @param isGroup Apakah ini grup
   */
  abstract verifyJid(
    sessionId: string,
    phone: string,
    isGroup?: boolean,
  ): Promise<{ connector: Connector | null; jid: string | null }>;

  /**
   * Verifikasi JID lalu lempar NotFoundException kalau session tidak connect
   * atau nomor tidak terdaftar di WhatsApp. Dipakai bersama oleh sendSeen/
   * sendLocation/sendContact supaya guard-nya tidak diulang di tiap engine.
   */
  protected async requireConnectorAndJid(
    sessionId: string,
    phone: string,
    isGroup = false,
  ): Promise<{ connector: Connector; jid: string }> {
    const { connector, jid } = await this.verifyJid(sessionId, phone, isGroup);
    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid) {
      throw new NotFoundException(
        `Nomor tidak terdaftar di WhatsApp : ${phone}`,
      );
    }
    return { connector, jid };
  }

  /**
   * Ambil connector aktif
   * @param sessionId ID sesi
   * @returns Connector yang terhubung
   */
  protected getConnector(sessionId: string): Connector {
    const connector = this.connectorRegistry.get(sessionId);
    if (!connector)
      throw new Error(`Connector not found for session ${sessionId}`);

    return connector;
  }

  /**
   * Hapus field sensitif dari message sebelum dikembalikan ke API response
   */
  protected sanitizeMessage(message: Message) {
    return sanitizeMessage(message);
  }
}
