import { PrismaService } from 'src/prisma/prisma.service';
import { SessionAttributes } from 'src/common/types/session.type';

/**
 * Kurangi kuota session 1 secara atomik.
 * Return attributes terbaru, atau null kalau kuota sudah habis.
 */
export async function decrementQuota(
  prisma: PrismaService,
  sessionId: string,
): Promise<SessionAttributes | null> {
  const updated = await prisma.$queryRaw<{ attributes: SessionAttributes }[]>`
    UPDATE sessions
    SET attributes = jsonb_set(
      attributes,
      '{quota}',
      to_jsonb((attributes->>'quota')::int - 1)
    )
    WHERE id = ${sessionId}
      AND (attributes->>'quota')::int > 0
    RETURNING attributes
  `;

  return updated[0]?.attributes ?? null;
}

/**
 * Kembalikan 1 kuota secara atomik (dipakai saat pengiriman gagal).
 * No-op kalau quota unlimited (null/tidak diset). Return attributes terbaru
 * atau null kalau tidak ada yang di-update.
 */
export async function incrementQuota(
  prisma: PrismaService,
  sessionId: string,
): Promise<SessionAttributes | null> {
  const updated = await prisma.$queryRaw<{ attributes: SessionAttributes }[]>`
    UPDATE sessions
    SET attributes = jsonb_set(
      attributes,
      '{quota}',
      to_jsonb((attributes->>'quota')::int + 1)
    )
    WHERE id = ${sessionId}
      AND jsonb_typeof(attributes->'quota') = 'number'
    RETURNING attributes
  `;

  return updated[0]?.attributes ?? null;
}
