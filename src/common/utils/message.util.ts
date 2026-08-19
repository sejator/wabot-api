import { Message } from 'generated/prisma';

/** Hapus field sensitif dari message sebelum dikembalikan ke API response */
export function sanitizeMessage(message: Message) {
  const { id, session_id, to, direction, status, created_at, updated_at } =
    message;
  return { id, session_id, to, direction, status, created_at, updated_at };
}
