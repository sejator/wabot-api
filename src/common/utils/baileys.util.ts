import { BufferJSON, proto, WAMessage } from 'baileys';
import type { BaileysEventMap, WASocket } from 'baileys';
import type Redis from 'ioredis';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';

const logger = new FileLoggerService('BaileysUtil');

/**
 * Format nomor telepon menjadi JID WhatsApp.
 *
 * Aturan format:
 * - Jika isGroup = true: jika string sudah mengandung "@g.us" dikembalikan apa adanya, jika tidak tambahkan "@g.us".
 * - Jika isGroup = false:
 *   - Hapus semua karakter non-digit.
 *   - Jika nomor diawali dengan "0", ganti "0" dengan defaultCountryCode.
 *   - Jika nomor sudah diawali dengan kode negara (defaultCountryCode), gunakan sebagaimana adanya.
 *   - Tambahkan suffix "@s.whatsapp.net" untuk hasil akhir.
 *
 * @param phone - Nomor telepon atau identifier grup.
 * @param defaultCountryCode - Kode negara default yang digunakan saat nomor dimulai dengan "0" (default: "62").
 * @param isGroup - Jika true, format akan menghasilkan JID grup (menggunakan "@g.us"). Default: false.
 * @returns JID WhatsApp yang sudah diformat (mis. "6281234567890@s.whatsapp.net" atau "12345@g.us").
 *
 * @example
 * formatPhoneToJid('08123456789') // -> "628123456789@s.whatsapp.net"
 * formatPhoneToJid('628123456789') // -> "628123456789@s.whatsapp.net"
 * formatPhoneToJid('12345', '62', true) // -> "12345@g.us"
 */
export function formatPhoneToJid(
  phone: string,
  isGroup = false,
  defaultCountryCode = '62',
): string {
  if (isGroup) {
    return phone.includes('@g.us') ? phone : `${phone}@g.us`;
  }
  const cleaned = phone.replace(/\D/g, '');
  if (cleaned.startsWith('0')) {
    return `${defaultCountryCode}${cleaned.slice(1)}@s.whatsapp.net`;
  } else if (cleaned.startsWith(defaultCountryCode)) {
    return `${cleaned}@s.whatsapp.net`;
  } else {
    return `${cleaned}@s.whatsapp.net`;
  }
}

/**
 * Ekstrak informasi pesan dari respon Baileys.
 * @param res - Respon pesan dari Baileys.
 * @returns Kunci pesan (message key) jika ditemukan, atau undefined jika tidak ada.
 */
export function extractMessageBaileys(
  res: WAMessage | undefined,
): proto.IMessageKey | undefined {
  if (!res) return undefined;
  if (res?.key?.id) return res.key;

  const messages = res.message;
  if (!messages) return undefined;

  // older shape: res.message?.conversation
  if (messages?.conversation && res.key) return res.key;
  // older shape: res.message?.extendedTextMessage?.text
  if (messages?.extendedTextMessage?.text && res.key) return res.key;
  // older shape: res.message?.imageMessage?.caption
  if (messages?.imageMessage?.caption && res.key) return res.key;
  // older shape: res.message?.videoMessage?.caption
  if (messages?.videoMessage?.caption && res.key) return res.key;
  // older shape: res.message?.documentMessage?.caption
  if (messages?.documentMessage?.caption && res.key) return res.key;
}

/**
 * Tentukan tipe pesan berdasarkan remoteJid.
 * @param remoteJid - JID tujuan pesan.
 * @returns Tipe pesan: 'individu', 'group', 'broadcast', 'newsletter', atau 'unknown'.
 */
export function getMessageType(
  remoteJid: string,
): 'individu' | 'group' | 'broadcast' | 'newsletter' | 'unknown' {
  if (remoteJid.endsWith('@s.whatsapp.net')) {
    return 'individu';
  }

  if (remoteJid.includes('@g.us')) {
    return 'group';
  }

  if (remoteJid.includes('@broadcast') || remoteJid.includes('@status')) {
    return 'broadcast';
  }

  if (remoteJid.includes('@newsletter')) {
    return 'newsletter';
  }

  return 'unknown';
}

export type statusMessageBaileys =
  'pending' | 'sent' | 'delivered' | 'read' | 'failed';

export function mapBaileysStatusMessage(
  status: proto.WebMessageInfo.Status,
): statusMessageBaileys {
  switch (status) {
    case proto.WebMessageInfo.Status.PENDING:
      return 'pending';
    case proto.WebMessageInfo.Status.SERVER_ACK:
      return 'sent';
    case proto.WebMessageInfo.Status.DELIVERY_ACK:
      return 'delivered';
    case proto.WebMessageInfo.Status.READ:
    case proto.WebMessageInfo.Status.PLAYED:
      return 'read';
    default:
      return 'failed';
  }
}

/** Lepas semua listener tanpa menutup socket */
export function removeAllListeners(sock: WASocket) {
  if (!sock?.ev) return;

  // daftar event yang ingin dihapus
  const events: (keyof BaileysEventMap)[] = [
    'connection.update',
    'creds.update',
    'messaging-history.set',
    'chats.upsert',
    'chats.update',
    'chats.delete',
    'presence.update',
    'contacts.upsert',
    'contacts.update',
    'messages.delete',
    'messages.update',
    'messages.media-update',
    'messages.upsert',
    'messages.reaction',
    'message-receipt.update',
    'groups.upsert',
    'groups.update',
    'group-participants.update',
    'group.join-request',
    'blocklist.set',
    'blocklist.update',
    'call',
    'labels.edit',
    'labels.association',
    'newsletter.reaction',
    'newsletter.view',
    'newsletter-participants.update',
    'newsletter-settings.update',
  ];

  for (const ev of events) {
    try {
      sock.ev.removeAllListeners(ev);
    } catch (err) {
      logger.warn(`Gagal menghapus listener untuk ${ev}: ${String(err)}`);
    }
  }
}

/**
 * Bersihkan semua listener dan tutup socket Baileys dengan aman (tanpa logout).
 * @param sock - Instance WASocket yang akan dibersihkan.
 */
export async function destroyAllListeners(sock: WASocket) {
  if (!sock?.ev) return;
  removeAllListeners(sock);

  // close() menunggu event "close"; kalau socket sudah tertutup, ia menggantung selamanya
  if (sock.ws.isClosed || sock.ws.isClosing) return;

  try {
    await sock.ws.close();
  } catch (err) {
    logger.warn(`Gagal menutup WebSocket: ${String(err)}`);
  }
}

const INCOMING_CACHE_TTL_SECONDS = 24 * 60 * 60;
const incomingCacheKey = (sessionId: string, messageId: string) =>
  `wa:incoming:${sessionId}:${messageId}`;

/** Cache pesan masuk Baileys di Redis (24 jam), dipakai sebagai `quoted` saat /send/reply */
export async function cacheIncomingMessage(
  redis: Redis,
  sessionId: string,
  msg: WAMessage,
): Promise<void> {
  if (!msg.key.id) return;
  await redis.set(
    incomingCacheKey(sessionId, msg.key.id),
    JSON.stringify(msg, BufferJSON.replacer),
    'EX',
    INCOMING_CACHE_TTL_SECONDS,
  );
}

/** Ambil pesan masuk dari cache, null kalau sudah expire/tidak ada */
export async function getCachedIncomingMessage(
  redis: Redis,
  sessionId: string,
  messageId: string,
): Promise<WAMessage | null> {
  const raw = await redis.get(incomingCacheKey(sessionId, messageId));
  return raw ? (JSON.parse(raw, BufferJSON.reviver) as WAMessage) : null;
}
