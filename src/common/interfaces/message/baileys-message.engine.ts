import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/modules/redis/redis.module';
import { AbstractMessageEngine } from './abstract-message-engine';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  extractMessageBaileys,
  formatPhoneToJid,
  getCachedIncomingMessage,
  mapBaileysStatusMessage,
} from 'src/common/utils/baileys.util';
import {
  buildVCard,
  delay,
  formatDateTime,
  stringifyError,
} from 'src/common/utils/general.util';
import { proto, WAMessage, WASocket } from 'baileys';
import {
  CreateDocumentMessageDto,
  CreateImageMessageDto,
  CreateVideoMessageDto,
  CreateLocationMessageDto,
  CreateContactMessageDto,
  CreateStickerMessageDto,
  SendPresenceDto,
  SendReactionDto,
  DeleteMessageDto,
  TextMessageInput,
} from 'src/modules/messages/dto';
import {
  DeleteChatDto,
  ArchiveChatDto,
  PinChatDto,
} from 'src/modules/chats/dto';
import type { GroupMetadata, GroupParticipant, MinimalMessage } from 'baileys';
import { NormalizedGroup } from 'src/common/types/group.type';
import { ContactInfo } from 'src/common/types/contact.type';
import { Message } from 'generated/prisma';
import mime from 'mime';
import { ConnectorRegistry } from '../engines/connector-registry.service';
import { BaileysConnector } from 'src/common/types/session.type';
import { MessagePayload } from 'src/common/types/wabot-event.types';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import { downloadMedia } from 'src/common/utils/media.util';

@Injectable()
export class BaileysMessageEngine extends AbstractMessageEngine {
  constructor(
    readonly prisma: PrismaService,
    readonly webhook: WebhookService,
    connectorRegistry: ConnectorRegistry<BaileysConnector>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super(prisma, connectorRegistry, 'BaileysMessageEngine');
  }

  /** Pesan asli untuk quoted reply (dari cache Redis), null kalau tidak ada */
  private async getQuotedMessage(
    sessionId: string,
    messageId: string,
  ): Promise<WAMessage | null> {
    try {
      const quoted = await getCachedIncomingMessage(
        this.redis,
        sessionId,
        messageId,
      );
      if (!quoted) {
        this.logger.warn(
          `Pesan ${messageId} tidak ada di cache, reply dikirim tanpa quote`,
        );
      }
      return quoted;
    } catch (err) {
      this.logger.warn(
        `Gagal ambil cache pesan ${messageId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  getSanitizedMessage(message: Message) {
    return this.sanitizeMessage(message);
  }

  /**
   * Verifikasi JID untuk nomor WhatsApp atau grup.
   * @param sessionId ID sesi
   * @param phone Nomor telepon
   * @param isGroup Apakah ini grup
   * @returns JID yang terverifikasi atau null
   */
  async verifyJid(
    sessionId: string,
    phone: string,
    isGroup = false,
  ): Promise<{ connector: BaileysConnector | null; jid: string | null }> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    if (!connector) return { connector: null, jid: null };

    const formatJid = formatPhoneToJid(phone, isGroup);
    if (isGroup) return { connector, jid: formatJid };

    const check = await connector.wabot.onWhatsApp(formatJid);
    return { connector, jid: check?.[0]?.jid || null };
  }

  /**
   * Tandai chat sebagai sudah dibaca. Baileys butuh message key spesifik
   * (protokol WA), jadi messageId wajib diisi.
   */
  async sendSeen(
    sessionId: string,
    phone: string,
    messageId?: string,
    isGroup = false,
  ): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      sessionId,
      phone,
      isGroup,
    )) as { connector: BaileysConnector; jid: string };

    if (!messageId) {
      this.logger.warn(
        `sendSeen dilewati untuk session ${sessionId}: message_id wajib untuk engine baileys`,
      );
      return { success: false };
    }

    await connector.wabot.readMessages([
      { remoteJid: jid, id: messageId, fromMe: false },
    ]);
    return { success: true };
  }

  private async sendTyping(
    wabot: WASocket,
    jid: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    type?: 'text' | 'image' | 'video' | 'document',
  ) {
    await wabot.presenceSubscribe(jid);
    await delay(500);
    await wabot.sendPresenceUpdate('composing', jid);
    await delay(1000);
    await wabot.sendPresenceUpdate('paused', jid);
  }

  /**
   * Mengirim pesan teks.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendText(dto: TextMessageInput) {
    const { connector, jid } = (await this.resolveTextTarget(dto)) as {
      connector: BaileysConnector | null;
      jid: string | null;
    };

    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid)
      throw new NotFoundException(
        `Nomor tidak terdaftar di WhatsApp : ${dto.phone}`,
      );

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.message,
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'text',
      },
    });

    this.enqueueSend(connector, (active) =>
      this.sendTextAsync(dto, message.id, jid, active),
    );
    return message;
  }

  /**
   * Mengirim pesan teks secara asinkron.
   * @param dto Data pesan
   * @param messageId ID pesan
   * @param jid JID penerima
   * @param connector Konektor yang digunakan
   * @returns Promise<void>
   */
  private async sendTextAsync(
    dto: TextMessageInput,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');
      const quoted = dto.message_id
        ? await this.getQuotedMessage(dto.session_id, dto.message_id)
        : null;
      const result = await wabot.sendMessage(
        jid,
        { text: dto.message },
        quoted ? { quoted } : undefined,
      );
      if (dto.message_id) {
        const key = quoted?.key ?? {
          remoteJid: jid,
          id: dto.message_id,
          fromMe: false,
        };
        await wabot.readMessages([key]).catch(() => {});
      }

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'text',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'text',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim teks: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'text',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim gambar.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendImage(dto: CreateImageMessageDto) {
    const { connector, jid } = await this.verifyJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    );
    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid)
      throw new NotFoundException(
        `Nomor tidak terdaftar di WhatsApp : ${dto.phone}`,
      );

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.caption ?? '',
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'image',
      },
    });

    this.sendImageAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  /**
   * Mengirim gambar secara asinkron.
   * @param dto Data pesan
   * @param messageId ID pesan
   * @param jid JID penerima
   * @param connector Konektor yang digunakan
   * @returns Promise<void>
   */
  private async sendImageAsync(
    dto: CreateImageMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.image, 'image');
      await this.sendTyping(wabot, jid, 'image');
      const result = await wabot.sendMessage(jid, {
        image: media.buffer,
        caption: dto.caption ?? '',
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'image',
          status,
        },
      });
      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'image',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim gambar: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'image',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim video.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendVideo(dto: CreateVideoMessageDto) {
    const { connector, jid } = await this.verifyJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    );
    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid)
      throw new NotFoundException(
        `Nomor tidak terdaftar di WhatsApp : ${dto.phone}`,
      );

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.caption ?? '',
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'video',
      },
    });

    this.sendVideoAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  /**
   * Mengirim video secara asinkron.
   * @param dto Data pesan
   * @param messageId ID pesan
   * @param jid JID penerima
   * @param connector Konektor yang digunakan
   * @returns Promise<void>
   */
  private async sendVideoAsync(
    dto: CreateVideoMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.video, 'video');
      await this.sendTyping(wabot, jid, 'video');
      const result = await wabot.sendMessage(jid, {
        video: media.buffer,
        caption: dto.caption ?? '',
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'video',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'video',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim video: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'video',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim dokumen secara asinkron.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendDocument(dto: CreateDocumentMessageDto) {
    const { connector, jid } = await this.verifyJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    );
    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid)
      throw new NotFoundException(
        `Nomor tidak terdaftar di WhatsApp : ${dto.phone}`,
      );

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.caption ?? '',
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'document',
      },
    });

    this.sendDocumentAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  /**
   * Mengirim dokumen secara asinkron.
   * @param dto Data pesan
   * @param messageId ID pesan
   * @param jid JID penerima
   * @param connector Konektor yang digunakan
   * @returns Promise<void>
   */
  private async sendDocumentAsync(
    dto: CreateDocumentMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      let filename = dto.filename?.trim() || 'document';
      if (!filename.includes('.')) {
        const extFromUrl = dto.document.split('.').pop();
        if (extFromUrl && extFromUrl.length <= 5) {
          filename += `.${extFromUrl}`;
        } else {
          filename += '.bin';
        }
      }

      const mimetype = mime.getType(filename) ?? 'application/octet-stream';

      const media = await downloadMedia(dto.document);
      await this.sendTyping(wabot, jid, 'document');

      // kirim file apa pun (ZIP, RAR, XLSX, DOCX, PPTX, dll)
      const result = await wabot.sendMessage(jid, {
        document: media.buffer,
        mimetype,
        fileName: filename,
        caption: dto.caption ?? '',
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'document',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'document',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim dokumen: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'document',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim lokasi.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendLocation(dto: CreateLocationMessageDto) {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.name ?? '',
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'location',
      },
    });

    this.sendLocationAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  private async sendLocationAsync(
    dto: CreateLocationMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');
      const result = await wabot.sendMessage(jid, {
        location: {
          degreesLatitude: dto.latitude,
          degreesLongitude: dto.longitude,
          name: dto.name,
          address: dto.address,
        },
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'location',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'location',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim lokasi: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'location',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim kartu kontak (vCard).
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendContact(dto: CreateContactMessageDto) {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: dto.contactName,
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'contact',
      },
    });

    this.sendContactAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  private async sendContactAsync(
    dto: CreateContactMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');
      const vcard = buildVCard(dto.contactName, dto.contactPhone);
      const result = await wabot.sendMessage(jid, {
        contacts: {
          displayName: dto.contactName,
          contacts: [{ displayName: dto.contactName, vcard }],
        },
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'contact',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'contact',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim kontak: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'contact',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /**
   * Mengirim stiker.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendSticker(dto: CreateStickerMessageDto) {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const message = await this.prisma.message.create({
      data: {
        session_id: dto.session_id,
        to: jid.replace(/@.*/, ''),
        body: '',
        direction: 'outgoing',
        message_type: dto.isGroup ? 'group' : 'individu',
        status: 'pending',
        content_type: 'sticker',
      },
    });

    this.sendStickerAsync(dto, message.id, jid, connector).catch(() => {});
    return message;
  }

  private async sendStickerAsync(
    dto: CreateStickerMessageDto,
    messageId: string,
    jid: string,
    connector: BaileysConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.sticker, 'image');
      const result = await wabot.sendMessage(jid, {
        sticker: media.buffer,
      });

      const extract = extractMessageBaileys(result);
      const status = mapBaileysStatusMessage(
        result?.status as proto.WebMessageInfo.Status,
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: extract?.id,
          remote_id: extract?.remoteJid,
          content_type: 'sticker',
          status,
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'baileys',
        status: 'sent',
        to: message.to,
        content_type: 'sticker',
        direction: 'outgoing',
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
        is_webhook_success: true,
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    } catch (error) {
      const errorMsg = stringifyError(error);
      await this.refundQuota(dto.session_id);
      this.logger.error(`Gagal kirim stiker: ${errorMsg}`);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: { status: 'failed', error_message: errorMsg },
        include: { session: true },
      });

      const session = message.session;
      if (!session) return;

      const payload: MessagePayload = {
        id: message.id,
        session_id: session.id,
        name: session.name,
        engine: session.engine || 'baileys',
        status: 'failed',
        to: message.to,
        content_type: 'sticker',
        direction: 'outgoing',
        error_message: errorMsg,
        created_at: formatDateTime(message.created_at),
        updated_at: formatDateTime(message.updated_at),
      };

      this.webhook
        .statusMessage('message.updated', payload, connector.sessionAttributes)
        .catch(() => {});
    }
  }

  /** Kirim status presence (typing/recording/online/offline/paused) */
  async sendPresence(dto: SendPresenceDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const presenceMap: Record<
      SendPresenceDto['presence'],
      'unavailable' | 'available' | 'composing' | 'recording' | 'paused'
    > = {
      typing: 'composing',
      recording: 'recording',
      online: 'available',
      offline: 'unavailable',
      paused: 'paused',
    };

    await connector.wabot.sendPresenceUpdate(presenceMap[dto.presence], jid);
    return { success: true };
  }

  /** Kirim/hapus reaksi emoji ke sebuah pesan (bisa pesan masuk atau pesan yang session sendiri kirim) */
  async sendReaction(dto: SendReactionDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    // deteksi fromMe dari riwayat: kalau message_id tercatat sebagai pesan outgoing milik kita
    const ownMessage = await this.prisma.message.findFirst({
      where: {
        session_id: dto.session_id,
        message_id: dto.message_id,
        direction: 'outgoing',
      },
      select: { id: true },
    });

    await connector.wabot.sendMessage(jid, {
      react: {
        text: dto.emoji,
        key: { remoteJid: jid, id: dto.message_id, fromMe: !!ownMessage },
      },
    });
    return { success: true };
  }

  /** Hapus/revoke pesan yang sudah dikirim (hanya berlaku untuk pesan milik sendiri) */
  async deleteMessage(dto: DeleteMessageDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    await connector.wabot.sendMessage(jid, {
      delete: { remoteJid: jid, id: dto.message_id, fromMe: true },
    });
    return { success: true };
  }

  /** Arsipkan/batalkan arsip chat */
  /**
   * Cari pesan terakhir yang kita kirim ke chat ini dari riwayat kita sendiri,
   * dibutuhkan Baileys untuk app-state-sync mutation archive/delete yang valid.
   * Kalau tidak ada (chat cuma berisi pesan masuk yang tidak kita simpan),
   * fallback ke array kosong seperti sebelumnya.
   */
  private async getLastMessages(
    sessionId: string,
    jid: string,
  ): Promise<MinimalMessage[]> {
    const last = await this.prisma.message.findFirst({
      where: {
        session_id: sessionId,
        remote_id: jid,
        message_id: { not: null },
      },
      orderBy: { created_at: 'desc' },
      select: { message_id: true, created_at: true },
    });
    if (!last?.message_id) return [];

    return [
      {
        key: { remoteJid: jid, id: last.message_id, fromMe: true },
        messageTimestamp: Math.floor(last.created_at.getTime() / 1000),
      },
    ];
  }

  async archiveChat(dto: ArchiveChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const lastMessages = await this.getLastMessages(dto.session_id, jid);
    await connector.wabot.chatModify(
      { archive: dto.archive, lastMessages },
      jid,
    );
    return { success: true };
  }

  /** Pin/unpin chat */
  async pinChat(dto: PinChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    await connector.wabot.chatModify({ pin: dto.pin }, jid);
    return { success: true };
  }

  /** Hapus chat (hanya menghapus riwayat chat, bukan akun) */
  async deleteChat(dto: DeleteChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: BaileysConnector; jid: string };

    const lastMessages = await this.getLastMessages(dto.session_id, jid);
    await connector.wabot.chatModify({ delete: true, lastMessages }, jid);
    return { success: true };
  }

  /** Ambil info kontak: foto profil dan status "about" (kalau diizinkan privasinya) */
  async getContactInfo(
    sessionId: string,
    phone: string,
    isGroup = false,
  ): Promise<ContactInfo> {
    const { connector, jid } = await this.verifyJid(sessionId, phone, isGroup);
    if (!connector) throw new NotFoundException('Session not connected');
    if (!jid) {
      return {
        phone,
        jid: null,
        exists: false,
        name: null,
        profile_picture_url: null,
        about: null,
      };
    }

    const [picResult, statusResult] = await Promise.allSettled([
      connector.wabot.profilePictureUrl(jid, 'image'),
      connector.wabot.fetchStatus(jid),
    ]);

    const profile_picture_url =
      picResult.status === 'fulfilled' ? (picResult.value ?? null) : null;

    let about: string | null = null;
    if (statusResult.status === 'fulfilled') {
      const statusEntry = statusResult.value?.[0] as
        { status?: { status?: string } } | undefined;
      about = statusEntry?.status?.status ?? null;
    }

    // Baileys tidak punya contact store, jadi nama simpanan tidak bisa diambil
    return { phone, jid, exists: true, name: null, profile_picture_url, about };
  }

  private normalizeGroup(meta: GroupMetadata): NormalizedGroup {
    return {
      id: meta.id,
      name: meta.subject,
      description: meta.desc,
      owner: meta.owner,
      participants: meta.participants.map((p: GroupParticipant) => ({
        id: p.id,
        isAdmin: !!(p.isAdmin || p.isSuperAdmin),
      })),
    };
  }

  async createGroup(
    sessionId: string,
    name: string,
    participants: string[],
  ): Promise<NormalizedGroup> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    const jids = participants.map((p) => formatPhoneToJid(p, false));
    const metadata = await connector.wabot.groupCreate(name, jids);
    return this.normalizeGroup(metadata);
  }

  async listGroups(sessionId: string): Promise<NormalizedGroup[]> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    const groups = await connector.wabot.groupFetchAllParticipating();
    return Object.values(groups).map((g) => this.normalizeGroup(g));
  }

  async getGroupInfo(
    sessionId: string,
    groupId: string,
  ): Promise<NormalizedGroup> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    const metadata = await connector.wabot.groupMetadata(groupId);
    return this.normalizeGroup(metadata);
  }

  private async updateGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<{ success: boolean }> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    const jids = participants.map((p) => formatPhoneToJid(p, false));
    await connector.wabot.groupParticipantsUpdate(groupId, jids, action);
    return { success: true };
  }

  addGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ) {
    return this.updateGroupParticipants(
      sessionId,
      groupId,
      participants,
      'add',
    );
  }

  removeGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ) {
    return this.updateGroupParticipants(
      sessionId,
      groupId,
      participants,
      'remove',
    );
  }

  promoteGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ) {
    return this.updateGroupParticipants(
      sessionId,
      groupId,
      participants,
      'promote',
    );
  }

  demoteGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
  ) {
    return this.updateGroupParticipants(
      sessionId,
      groupId,
      participants,
      'demote',
    );
  }

  async leaveGroup(
    sessionId: string,
    groupId: string,
  ): Promise<{ success: boolean }> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    await connector.wabot.groupLeave(groupId);
    return { success: true };
  }

  async getGroupInviteLink(
    sessionId: string,
    groupId: string,
  ): Promise<{ invite_link: string | null }> {
    const connector = this.getConnector(sessionId) as BaileysConnector;
    try {
      const code = await connector.wabot.groupInviteCode(groupId);
      return { invite_link: code ? `https://chat.whatsapp.com/${code}` : null };
    } catch {
      return { invite_link: null };
    }
  }
}
