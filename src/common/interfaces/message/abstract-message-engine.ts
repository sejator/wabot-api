import { NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { Message } from 'generated/prisma';
import { Connector } from 'src/common/types/session.type';
import { ConnectorRegistry } from '../engines/connector-registry.service';
import { sanitizeMessage } from 'src/common/utils/message.util';
import { incrementQuota } from 'src/common/utils/quota.util';

/** Batas tunggu satu pesan (di luar message_delay) sebelum antrean dilanjutkan */
const SEND_TIMEOUT_MS = 60_000;

export abstract class AbstractMessageEngine {
  protected readonly logger: FileLoggerService;

  /** Ekor antrean kirim per session (in-memory) */
  private readonly sendQueues = new Map<string, Promise<void>>();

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
  abstract sendSticker(dto: any): Promise<Message>;

  /** Kirim status presence (typing/recording/online/offline/paused) */
  abstract sendPresence(dto: any): Promise<{ success: boolean }>;

  /** Kirim/hapus reaksi emoji ke sebuah pesan */
  abstract sendReaction(dto: any): Promise<{ success: boolean }>;

  /** Hapus/revoke pesan yang sudah dikirim */
  abstract deleteMessage(dto: any): Promise<{ success: boolean }>;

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
   * Target JID untuk sendText. Kalau reply (ada message_id) dan phone sudah
   * berupa JID dari payload webhook, pakai apa adanya (bisa @lid).
   */
  protected async resolveTextTarget(dto: {
    session_id: string;
    phone: string;
    isGroup?: boolean;
    message_id?: string;
  }): Promise<{ connector: Connector | null; jid: string | null }> {
    if (dto.message_id && dto.phone.includes('@')) {
      return {
        connector: this.connectorRegistry.get(dto.session_id),
        jid: dto.phone,
      };
    }
    return this.verifyJid(dto.session_id, dto.phone, dto.isGroup);
  }

  /**
   * Antrekan pengiriman supaya pesan satu session keluar berurutan dan
   * message_delay menjadi jeda antar-pesan. Antar-session tetap paralel.
   */
  protected enqueueSend<T extends Connector>(
    connector: T,
    send: (connector: T) => Promise<void>,
  ): void {
    const { sessionId } = connector;
    const previous = this.sendQueues.get(sessionId) ?? Promise.resolve();

    const tail = previous.then(() => {
      // Session bisa reconnect selama pesan mengantre, pakai koneksi terbaru
      const latest = this.connectorRegistry.get(sessionId);
      const active =
        latest?.engine === connector.engine ? (latest as T) : connector;
      return this.runWithTimeout(active, send);
    });

    this.sendQueues.set(sessionId, tail);
    void tail.then(() => {
      if (this.sendQueues.get(sessionId) === tail) {
        this.sendQueues.delete(sessionId);
      }
    });
  }

  /** Tunggu pengiriman selesai; yang macet dilewati agar antrean tidak tertahan */
  private async runWithTimeout<T extends Connector>(
    connector: T,
    send: (connector: T) => Promise<void>,
  ): Promise<void> {
    const delayMs = (connector.sessionAttributes?.message_delay ?? 0) * 1000;
    let timer: NodeJS.Timeout | undefined;

    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          `Pengiriman session ${connector.sessionId} belum selesai, antrean dilanjutkan`,
        );
        resolve();
      }, delayMs + SEND_TIMEOUT_MS);
    });

    try {
      await Promise.race([send(connector), timeout]);
    } catch (err) {
      this.logger.error(
        `Gagal memproses antrean session ${connector.sessionId}: ${(err as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Verifikasi JID, lempar NotFoundException kalau session/nomor tidak valid */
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
   * Kembalikan 1 kuota saat pengiriman async gagal (kuota sudah dipotong di
   * MessagesService sebelum dispatch). Best-effort, tidak melempar error.
   */
  protected async refundQuota(sessionId: string): Promise<void> {
    try {
      const attributes = await incrementQuota(this.prisma, sessionId);
      const connector = this.connectorRegistry.get(sessionId);
      if (attributes && connector) connector.sessionAttributes = attributes;
    } catch (err) {
      this.logger.error(
        `Gagal refund kuota session ${sessionId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Hapus field sensitif dari message sebelum dikembalikan ke API response
   */
  protected sanitizeMessage(message: Message) {
    return sanitizeMessage(message);
  }
}
