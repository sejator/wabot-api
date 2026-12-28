import { Injectable, NotFoundException } from '@nestjs/common';
import { AbstractMessageEngine } from './abstract-message-engine';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatPhoneToJid } from 'src/common/utils/baileys.util';
import {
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
import type { GroupMetadata } from '@wppconnect-team/wppconnect';
import { NormalizedGroup } from 'src/common/types/group.type';
import { ContactInfo } from 'src/common/types/contact.type';
import { Message } from 'generated/prisma';
import { ConnectorRegistry } from '../engines/connector-registry.service';
import { WppConnectConnector } from 'src/common/types/session.type';
import { MessagePayload } from 'src/common/types/wabot-event.types';
import { WebhookService } from 'src/modules/webhook/webhook.service';
import { downloadMedia, toDataUri } from 'src/common/utils/media.util';
import { isString } from 'class-validator';
import { Whatsapp } from '@wppconnect-team/wppconnect';

@Injectable()
export class WppConnectMessageEngine extends AbstractMessageEngine {
  constructor(
    readonly prisma: PrismaService,
    readonly webhook: WebhookService,
    connectorRegistry: ConnectorRegistry<WppConnectConnector>,
  ) {
    super(prisma, connectorRegistry, 'WppConnectMessageEngine');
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
  ): Promise<{ connector: WppConnectConnector | null; jid: string | null }> {
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    if (!connector) return { connector: null, jid: null };

    const formatJid = formatPhoneToJid(phone, isGroup);
    if (isGroup) return { connector, jid: formatJid };

    const check = await connector.wabot.checkNumberStatus(formatJid);
    return { connector, jid: check?.numberExists ? formatJid : null };
  }

  /**
   * Tandai chat sebagai sudah dibaca. WPPConnect menandai di level chat,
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
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.sendSeen(jid);
    return { success: true };
  }

  private async sendTyping(
    wabot: Whatsapp,
    jid: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    type?: 'text' | 'image' | 'video' | 'document',
  ) {
    await wabot.startTyping(jid);
    await delay(500);
    await wabot.setOnlinePresence(true);
    await delay(1000);
    await wabot.stopTyping(jid);
  }

  /**
   * Mengirim pesan teks.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendText(dto: TextMessageInput) {
    const { connector, jid } = (await this.resolveTextTarget(dto)) as {
      connector: WppConnectConnector | null;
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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');
      const result = await wabot.sendText(
        jid,
        dto.message,
        dto.message_id ? { quotedMsg: dto.message_id } : undefined,
      );
      if (dto.message_id) await wabot.sendSeen(jid).catch(() => {});

      const remoteId = isString(result.chatId)
        ? result.chatId
        : result.chatId._serialized;

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: remoteId,
          content_type: 'text',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.image, 'image');
      await this.sendTyping(wabot, jid, 'image');

      const result = await wabot.sendImageFromBase64(
        jid,
        toDataUri(media),
        media.filename,
        dto.caption ?? '',
      );

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'image',
          status: 'sent',
        },
      });
      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.video, 'video');
      await this.sendTyping(wabot, jid, 'video');
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const send = await wabot.sendFile(
        jid,
        toDataUri(media),
        'video',
        dto.caption ?? '',
      );

      const result = send as { ack: number; id: string; sendMsgResult: any };
      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'video',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    connector: WppConnectConnector,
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
          filename += '.txt';
        }
      }

      const media = await downloadMedia(dto.document);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const send = await wabot.sendFile(
        jid,
        toDataUri(media),
        filename,
        dto.caption ?? '',
      );

      const result = send as { ack: number; id: string; sendMsgResult: any };
      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'document',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    )) as { connector: WppConnectConnector; jid: string };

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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');

      const result = (await wabot.sendLocation(
        jid,
        String(dto.latitude),
        String(dto.longitude),
        dto.name ?? '',
      )) as { id: string };

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'location',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
   * Mengirim kartu kontak.
   * @param dto Data pesan
   * @returns Pesan yang berhasil dikirim
   */
  async sendContact(dto: CreateContactMessageDto) {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WppConnectConnector; jid: string };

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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      await this.sendTyping(wabot, jid, 'text');

      const contactJid = formatPhoneToJid(dto.contactPhone, false);
      const result = (await wabot.sendContactVcard(
        jid,
        contactJid,
        dto.contactName,
      )) as { id: string };

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'contact',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    )) as { connector: WppConnectConnector; jid: string };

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
    connector: WppConnectConnector,
  ): Promise<void> {
    const { sessionAttributes, wabot } = connector;
    const messageDelay = (sessionAttributes?.message_delay ?? 0) * 1000;

    try {
      if (messageDelay > 0) await delay(messageDelay);

      const media = await downloadMedia(dto.sticker, 'image');
      const result = (await wabot.sendImageAsSticker(
        jid,
        toDataUri(media),
      )) as {
        id: string;
      };

      const message = await this.prisma.message.update({
        where: { id: messageId },
        data: {
          message_id: result.id,
          remote_id: result.id,
          content_type: 'sticker',
          status: 'sent',
        },
      });

      const payload: MessagePayload = {
        id: message.id,
        session_id: connector.sessionId,
        name: connector.sessionName,
        engine: connector.engine || 'wppconnect',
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
        engine: session.engine || 'wppconnect',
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
    )) as { connector: WppConnectConnector; jid: string };

    if (dto.presence === 'online') {
      await connector.wabot.setOnlinePresence(true);
      return { success: true };
    }
    if (dto.presence === 'offline') {
      await connector.wabot.setOnlinePresence(false);
      return { success: true };
    }

    // ChatState: Typing = 0, Recording = 1, Paused = 2
    const stateMap: Record<'typing' | 'recording' | 'paused', 0 | 1 | 2> = {
      typing: 0,
      recording: 1,
      paused: 2,
    };
    await connector.wabot.setChatState(jid, stateMap[dto.presence]);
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
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.sendReactionToMessage(
      dto.message_id,
      dto.emoji || false,
    );
    return { success: true };
  }

  /** Hapus/revoke pesan yang sudah dikirim */
  async deleteMessage(dto: DeleteMessageDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.deleteMessage(jid, dto.message_id);
    return { success: true };
  }

  /** Arsipkan/batalkan arsip chat */
  async archiveChat(dto: ArchiveChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.archiveChat(jid, dto.archive);
    return { success: true };
  }

  /** Pin/unpin chat */
  async pinChat(dto: PinChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.pinChat(jid, dto.pin);
    return { success: true };
  }

  /** Hapus chat (hanya menghapus riwayat chat, bukan akun) */
  async deleteChat(dto: DeleteChatDto): Promise<{ success: boolean }> {
    const { connector, jid } = (await this.requireConnectorAndJid(
      dto.session_id,
      dto.phone,
      dto.isGroup,
    )) as { connector: WppConnectConnector; jid: string };

    await connector.wabot.deleteChat(jid);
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

    const [contactResult, picResult, statusResult] = await Promise.allSettled([
      connector.wabot.getContact(jid),
      connector.wabot.getProfilePicFromServer(jid),
      connector.wabot.getStatus(jid),
    ]);

    const contact =
      contactResult.status === 'fulfilled' ? contactResult.value : null;
    const profile_picture_url =
      picResult.status === 'fulfilled' ? (picResult.value?.eurl ?? null) : null;
    const about =
      statusResult.status === 'fulfilled'
        ? (statusResult.value?.status ?? null)
        : null;

    return {
      phone,
      jid,
      exists: true,
      name: contact?.pushname || contact?.name || null,
      profile_picture_url,
      about,
    };
  }

  private normalizeGroup(meta: GroupMetadata): NormalizedGroup {
    return {
      id: meta.id._serialized,
      name: meta.subject,
      description: meta.desc,
      owner: meta.owner?._serialized,
      participants: meta.participants.map((p) => ({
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
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    const jids = participants.map((p) => formatPhoneToJid(p, false));
    const result = (await connector.wabot.createGroup(name, jids)) as {
      gid: { _serialized: string };
    };
    return this.getGroupInfo(sessionId, result.gid._serialized);
  }

  async listGroups(sessionId: string): Promise<NormalizedGroup[]> {
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    const chats = await connector.wabot.listChats({ onlyGroups: true });
    return chats.map((c) => this.normalizeGroup(c.groupMetadata));
  }

  async getGroupInfo(
    sessionId: string,
    groupId: string,
  ): Promise<NormalizedGroup> {
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    const chat = await connector.wabot.getChatById(groupId);
    return this.normalizeGroup(chat.groupMetadata);
  }

  private async updateGroupParticipants(
    sessionId: string,
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<{ success: boolean }> {
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    const jids = participants.map((p) => formatPhoneToJid(p, false));

    if (action === 'add') await connector.wabot.addParticipant(groupId, jids);
    else if (action === 'remove')
      await connector.wabot.removeParticipant(groupId, jids);
    else if (action === 'promote')
      await connector.wabot.promoteParticipant(groupId, jids);
    else await connector.wabot.demoteParticipant(groupId, jids);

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
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    await connector.wabot.leaveGroup(groupId);
    return { success: true };
  }

  async getGroupInviteLink(
    sessionId: string,
    groupId: string,
  ): Promise<{ invite_link: string | null }> {
    const connector = this.getConnector(sessionId) as WppConnectConnector;
    try {
      const link = await connector.wabot.getGroupInviteLink(groupId);
      return { invite_link: link };
    } catch {
      return { invite_link: null };
    }
  }
}
