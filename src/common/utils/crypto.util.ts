import * as crypto from 'crypto';

/**
 * Enkripsi at-rest untuk auth_state/auth_keys menggunakan AES-256-GCM.
 *
 * - Kunci diambil dari AUTH_STATE_ENCRYPTION_KEY (base64, harus 32 bytes).
 * - Kalau key tidak diset/tidak valid, data disimpan plaintext seperti sebelumnya
 *   (backward compatible untuk deployment yang belum set key).
 * - Data lama yang masih plaintext tetap bisa dibaca (dideteksi lewat marker).
 */

const ALGORITHM = 'aes-256-gcm';
const ENC_MARKER = '__wabot_enc__';

interface EncryptedEnvelope {
  __wabot_enc__: true;
  iv: string;
  tag: string;
  data: string;
}

/**
 * Error khusus untuk kegagalan dekripsi auth_state (key hilang/invalid/data corrupt).
 * Dipisahkan dari Error biasa supaya caller (reconnectOnStartup) bisa membedakan
 * "auth state tidak bisa dibaca karena masalah konfigurasi" dari "sesi WA memang
 * sudah invalid/logout" — keduanya butuh penanganan yang sangat berbeda:
 * yang pertama TIDAK BOLEH menghapus auth_state, yang kedua boleh.
 */
export class AuthStateDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthStateDecryptionError';
  }
}

let warnedMissingKey = false;

function getKey(): Buffer | null {
  const raw = process.env.AUTH_STATE_ENCRYPTION_KEY;
  if (!raw) return null;

  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[ENC_MARKER] === true
  );
}

export function encryptForStorage(value: unknown): unknown {
  const key = getKey();
  if (!key) {
    if (!warnedMissingKey) {
      console.warn(
        'AUTH_STATE_ENCRYPTION_KEY tidak diset/tidak valid (harus 32 bytes base64) — auth state disimpan plaintext.',
      );
      warnedMissingKey = true;
    }
    return value;
  }

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(value), 'utf8')),
    cipher.final(),
  ]);

  const envelope: EncryptedEnvelope = {
    __wabot_enc__: true,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  };

  return envelope;
}

/**
 * Generate token acak (hex) untuk keperluan API key/webhook secret.
 */
export function generateRandomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Generate API key acak untuk autentikasi endpoint /send/* per-session.
 */
export function generateApiKey(): string {
  return generateRandomToken();
}

/**
 * Generate secret acak untuk signature HMAC webhook per-session.
 */
export function generateWebhookSecret(): string {
  return generateRandomToken();
}

export function decryptFromStorage(value: unknown): unknown {
  if (!isEncryptedEnvelope(value)) return value;

  const key = getKey();
  if (!key) {
    throw new AuthStateDecryptionError(
      'Data auth state terenkripsi ditemukan tapi AUTH_STATE_ENCRYPTION_KEY tidak diset/tidak valid.',
    );
  }

  try {
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      key,
      Buffer.from(value.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'));

    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(value.data, 'base64')),
      decipher.final(),
    ]);

    return JSON.parse(decrypted.toString('utf8')) as unknown;
  } catch (err) {
    // key salah/berbeda dari saat enkripsi, atau data corrupt — bukan berarti sesi WA invalid
    throw new AuthStateDecryptionError(
      `Gagal mendekripsi auth state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
