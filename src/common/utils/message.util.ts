import { Message } from 'generated/prisma';

/**
 * Hapus field sensitif dari message sebelum dikembalikan ke API response.
 * Fungsi standalone (bukan method di satu engine tertentu) supaya endpoint
 * yang tidak tahu/tidak peduli engine mana yang dipakai suatu session
 * (mis. GET /send/messages) tidak perlu bergantung ke instance engine spesifik.
 */
export function sanitizeMessage(message: Message) {
  const { id, session_id, to, direction, status, created_at, updated_at } =
    message;
  return { id, session_id, to, direction, status, created_at, updated_at };
}
