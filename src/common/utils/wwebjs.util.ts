import type { MessageAck } from 'whatsapp-web.js';
import WWebJS from 'whatsapp-web.js';

export type statusMessageWwebjs =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

export function mapWwebjsStatusMessage(
  status: MessageAck,
): statusMessageWwebjs {
  switch (status) {
    case WWebJS.MessageAck.ACK_PENDING:
      return 'pending';
    case WWebJS.MessageAck.ACK_SERVER:
      return 'sent';
    case WWebJS.MessageAck.ACK_DEVICE:
      return 'delivered';
    case WWebJS.MessageAck.ACK_READ:
    case WWebJS.MessageAck.ACK_PLAYED:
      return 'read';
    default:
      return 'failed';
  }
}

/**
 * ID pesan serialized WWebJS (`fromMe_chatId_id`). Payload webhook
 * message.incoming hanya berisi `msg.id.id`, jadi dibangun ulang di sini.
 */
export function toSerializedMessageId(chatId: string, messageId: string) {
  return messageId.includes('_') ? messageId : `false_${chatId}_${messageId}`;
}
