import { Injectable, NotFoundException } from '@nestjs/common';
import { AbstractMessageEngine } from './abstract-message-engine';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  buildVCard,
  delay,
  formatDateTime,
  stringifyError,
} from 'src/common/utils/general.util';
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
import type { GroupChat, GroupParticipant } from 'whatsapp-web.js';
import { NormalizedGroup } from 'src/common/types/group.type';
import { ContactInfo } from 'src/common/types/contact.type';
import { Message } from 'generated/prisma';
import mime from 'mime';
import { ConnectorRegistry } from '../engines/connector-registry.service';
import { WWebJSConnector } from 'src/common/types/session.type';
import { MessagePayload } from 'src/common/types/wabot-event.types';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import { downloadMedia } from 'src/common/utils/media.util';
import { formatPhoneToJid } from 'src/common/utils/baileys.util';
import { toSerializedMessageId } from 'src/common/utils/wwebjs.util';
import type { Client as WWebJSClient } from 'whatsapp-web.js';
import WWebJS from 'whatsapp-web.js';
const { MessageMedia } = WWebJS;

@Injectable()
export class WWebJSMessageEngine extends AbstractMessageEngine {
  constructor(
    readonly prisma: PrismaService,
    readonly webhook: WebhookService,
    connectorRegistry: ConnectorRegistry<WWebJSConnector>,
  ) {
    super(prisma, connectorRegistry, 'WWebJSMessageEngine');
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
  ): Promise<{ connector: WWebJSConnector | null; jid: string | null }> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    if (!connector) return { connector: null, jid: null };

    try {
      if (!connector) return { connector: null, jid: null };

      const formatJid = formatPhoneToJid(phone, isGroup);
      if (isGroup) return { connector, jid: formatJid };

      // ini masih bermasalah kalo nomor gak terdaftar
      // const isRegistered = await connector.wabot.isRegisteredUser(formatJid);
      // if (isRegistered) return { connector, jid: formatJid };

      return Promise.resolve({ connector, jid: formatJid });
    } catch (err) {
      this.logger.error(`VerifyJid error: ${stringifyError(err)}`);
    }

    return { connector, jid: null };
  }

  /**
   * Tandai chat sebagai sudah dibaca. WWebJS menandai di level chat,
   * messageId tidak dipakai.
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
    )) as { connector: WWebJSConnector; jid: string };

    const chat = await connector.wabot.getChatById(jid);
    await chat.sendSeen();
    return { success: true };
  }

  private async sendTyping(
    wabot: WWebJSClient,
    jid: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    type?: 'text' | 'image' | 'video' | 'document',
  ) {
    const chat = await wabot.getChatById(jid);
    await chat.sendStateTyping();
    await delay(2000);
    await chat.clearState();
  }

  /**
   * Mengirim pesan teks.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendText(dto: TextMessageInput) {
    const { connector, jid } = (await this.resolveTextTarget(dto)) as {
      connector: WWebJSConnector | null;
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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(client, jid, 'text');
      const sent = await client.sendMessage(
        jid,
        dto.message,
        dto.message_id
          ? { quotedMessageId: toSerializedMessageId(jid, dto.message_id) }
          : undefined,
      );
      if (dto.message_id) await client.sendSeen(jid).catch(() => {});

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'text',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const file = await downloadMedia(dto.image, 'image');
      const media = new MessageMedia(
        file.mimetype,
        file.buffer.toString('base64'),
        file.filename,
      );

      await this.sendTyping(client, jid, 'image');
      const sent = await client.sendMessage(jid, media, {
        caption: dto.caption ?? '',
      });

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'image',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const file = await downloadMedia(dto.video, 'video');
      const media = new MessageMedia(
        'video/mp4',
        file.buffer.toString('base64'),
        'video.mp4',
      );

      await this.sendTyping(client, jid, 'video');
      const sent = await client.sendMessage(jid, media, {
        caption: dto.caption ?? '',
        sendMediaAsDocument: true,
      });

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'video',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      let filename = dto.filename ?? 'document.pdf';
      if (!filename.includes('.')) filename += '.pdf';
      const mimetype = mime.getType(filename) ?? 'application/pdf';

      const file = await downloadMedia(dto.document);
      const media = new MessageMedia(
        mimetype,
        file.buffer.toString('base64'),
        filename,
      );

      await this.sendTyping(client, jid, 'document');
      const sent = await client.sendMessage(jid, media, {
        caption: dto.caption ?? '',
        sendMediaAsDocument: true,
      });

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'document',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    )) as { connector: WWebJSConnector; jid: string };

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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(client, jid, 'text');
      const location = new WWebJS.Location(dto.latitude, dto.longitude, {
        name: dto.name,
        address: dto.address,
      });
      const sent = await client.sendMessage(jid, location);

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'location',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    )) as { connector: WWebJSConnector; jid: string };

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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(client, jid, 'text');
      const vcard = buildVCard(dto.contactName, dto.contactPhone);
      const sent = await client.sendMessage(jid, vcard, {
        parseVCards: true,
      });

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'contact',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    )) as { connector: WWebJSConnector; jid: string };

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
    connector: WWebJSConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot: client } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const file = await downloadMedia(dto.sticker, 'image');
      const media = new MessageMedia(
        file.mimetype,
        file.buffer.toString('base64'),
        file.filename,
      );
      const sent = await client.sendMessage(jid, media, {
        sendMediaAsSticker: true,
      });

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: sent.id.id,
          remote_id: sent.id._serialized,
          content_type: 'sticker',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wwebjs',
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
        engine: session.engine || 'wwebjs',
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
    )) as { connector: WWebJSConnector; jid: string };

    if (dto.presence === 'online') {
      await connector.wabot.sendPresenceAvailable();
      return { success: true };
    }
    if (dto.presence === 'offline') {
      await connector.wabot.sendPresenceUnavailable();
      return { success: true };
    }

    const chat = await connector.wabot.getChatById(jid);
    if (dto.presence === 'typing') await chat.sendStateTyping();
    else if (dto.presence === 'recording') await chat.sendStateRecording();
    else await chat.clearState();

    return { success: true };
  }

  /**
   * Kirim/hapus reaksi emoji ke sebuah pesan. message_id harus berupa ID
   * pesan dari payload webhook (message.incoming/message.updated).
   */
  async sendReaction(dto: SendReactionDto): Promise<{ success: boolean }> {
    const { connector } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WWebJSConnector; jid: string };

    const msg = await connector.wabot.getMessageById(dto.message_id);
    if (!msg) throw new NotFoundException('Pesan tidak ditemukan');

    await msg.react(dto.emoji);
    return { success: true };
  }

  /** Hapus/revoke pesan yang sudah dikirim */
  async deleteMessage(dto: DeleteMessageDto): Promise<{ success: boolean }> {
    const { connector } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WWebJSConnector; jid: string };

    const msg = await connector.wabot.getMessageById(dto.message_id);
    if (!msg) throw new NotFoundException('Pesan tidak ditemukan');

    await msg.delete(true);
    return { success: true };
  }

  /** Arsipkan/batalkan arsip chat */
  async archiveChat(dto: ArchiveChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WWebJSConnector; jid: string };

    const chat = await connector.wabot.getChatById(jid);
    if (dto.archive) await chat.archive();
    else await chat.unarchive();
    return { success: true };
  }

  /** Pin/unpin chat */
  async pinChat(dto: PinChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WWebJSConnector; jid: string };

    const chat = await connector.wabot.getChatById(jid);
    if (dto.pin) await chat.pin();
    else await chat.unpin();
    return { success: true };
  }

  /** Hapus chat (hanya menghapus riwayat chat, bukan akun) */
  async deleteChat(dto: DeleteChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WWebJSConnector; jid: string };

    const chat = await connector.wabot.getChatById(jid);
    await chat.delete();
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

    const contact = await connector.wabot.getContactById(jid);

    const [picResult, aboutResult] = await Promise.allSettled([
      contact.getProfilePicUrl(),
      contact.getAbout(),
    ]);

    const profile_picture_url =
      picResult.status === 'fulfilled' ? (picResult.value ?? null) : null;
    const about =
      aboutResult.status === 'fulfilled' ? (aboutResult.value ?? null) : null;

    return {
      phone,
      jid,
      exists: true,
      name: contact.pushname || contact.name || null,
      profile_picture_url,
      about,
    };
  }

  private normalizeGroup(chat: GroupChat): NormalizedGroup {
    return {
      id: chat.id._serialized,
      name: chat.name,
      description: chat.description,
      owner: chat.owner?._serialized,
      participants: (chat.participants || []).map((p: GroupParticipant) => ({
        id: p.id._serialized,
        isAdmin: p.isAdmin || p.isSuperAdmin,
      })),
    };
  }

  async createGroup(
    sessionId: string,
    name: string,
    participants: string[],
  ): Promise<NormalizedGroup> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const jids = participants.map((p) => formatPhoneToJid(p, false));
    const result = await connector.wabot.createGroup(name, jids);
    if (typeof result === 'string') {
      throw new Error(`Gagal membuat grup: ${result}`);
    }
    return this.getGroupInfo(sessionId, result.gid._serialized);
  }

  async listGroups(sessionId: string): Promise<NormalizedGroup[]> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const chats = await connector.wabot.getChats();
    return chats
      .filter((c) => c.isGroup)
      .map((c) => this.normalizeGroup(c as GroupChat));
  }

  async getGroupInfo(
    sessionId: string,
    groupId: string,
  ): Promise<NormalizedGroup> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const chat = await connector.wabot.getChatById(groupId);
    return this.normalizeGroup(chat as GroupChat);
  }

  private async updateGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<{ success: boolean }> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const chat = (await connector.wabot.getChatById(groupId)) as GroupChat;
    const jids = participants.map((p) => formatPhoneToJid(p, false));

    if (action === 'add') await chat.addParticipants(jids);
    else if (action === 'remove') await chat.removeParticipants(jids);
    else if (action === 'promote') await chat.promoteParticipants(jids);
    else await chat.demoteParticipants(jids);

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
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const chat = (await connector.wabot.getChatById(groupId)) as GroupChat;
    await chat.leave();
    return { success: true };
  }

  async getGroupInviteLink(
    sessionId: string,
    groupId: string,
  ): Promise<{ invite_link: string | null }> {
    const connector = this.getConnector(sessionId) as WWebJSConnector;
    const chat = (await connector.wabot.getChatById(groupId)) as GroupChat;
    try {
      const code = await chat.getInviteCode();
      return { invite_link: `https://chat.whatsapp.com/${code}` };
    } catch {
      return { invite_link: null };
    }
  }
}
