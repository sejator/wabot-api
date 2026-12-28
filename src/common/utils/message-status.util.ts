import { Message } from 'generated/prisma';
import { PrismaService } from 'src/prisma/prisma.service';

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

/**
 * Majukan status pesan berdasarkan ack dari WhatsApp. Syaratnya dicek di
 * `where`, jadi aman walau ack datang bersamaan atau tidak berurutan.
 * Return pesan terbaru, atau null kalau ack duplikat, mundur, atau pesannya
 * tidak ada di DB.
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
  const { count } = await prisma.message.updateMany({
    where: { ...where, status: { in: replaceable } },
    data: {
      status,
      ...(status === 'delivered' && { delivered_at: new Date() }),
      ...(status === 'read' && { read_at: new Date() }),
    },
  });
  if (count === 0) return null;

  return prisma.message.findFirst({ where });
}
