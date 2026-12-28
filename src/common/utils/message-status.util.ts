import { Message } from 'generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';
import { delay } from './general.util';

export type MessageStatus =
  'pending' | 'sent' | 'delivered' | 'read' | 'failed';

/** Status lama yang boleh ditimpa oleh tiap status baru (hanya maju) */
const REPLACEABLE_STATUSES: Record<MessageStatus, MessageStatus[]> = {
  pending: [],
  sent: ['pending', 'failed'],
  delivered: ['pending', 'sent', 'failed'],
  read: ['pending', 'sent', 'delivered', 'failed'],
  failed: ['pending', 'sent'],
};

/** Jeda percobaan ulang saat ack tiba sebelum message_id tersimpan */
const MISSING_MESSAGE_RETRY_MS = [500, 1500, 3000];

/**
 * Majukan status pesan berdasarkan ack dari WhatsApp. Syaratnya dicek di
 * `where`, jadi aman walau ack datang bersamaan atau tidak berurutan.
 * Return pesan terbaru, atau null kalau ack duplikat, mundur, atau pesannya
 * tidak ada di DB. Pesan yang belum ditemukan dicoba lagi beberapa kali.
 */
export async function advanceMessageStatus(
  prisma: PrismaService,
  sessionId: string,
  messageId: string,
  status: MessageStatus,
): Promise<Message | null> {
  const replaceable = REPLACEABLE_STATUSES[status];
  if (replaceable.length === 0) return null;

  const where = { session_id: sessionId, message_id: messageId };
  const ackAt = new Date();

  for (let attempt = 0; ; attempt++) {
    const { count } = await prisma.message.updateMany({
      where: { ...where, status: { in: replaceable } },
      data: {
        status,
        ...(status === 'delivered' && { delivered_at: ackAt }),
        ...(status === 'read' && { read_at: ackAt }),
      },
    });
    if (count > 0) return prisma.message.findFirst({ where });

    if (attempt >= MISSING_MESSAGE_RETRY_MS.length) return null;
    // sudah tersimpan: ack duplikat atau mundur
    if (await prisma.message.findFirst({ where, select: { id: true } })) {
      return null;
    }
    await delay(MISSING_MESSAGE_RETRY_MS[attempt]);
  }
}
