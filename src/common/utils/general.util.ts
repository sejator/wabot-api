import { promises as fs } from 'fs';
import { join } from 'path';

/**
 * Mengonversi nilai string atau Date menjadi objek Date yang valid.
 *
 * - Mengembalikan null jika nilai tidak diberikan, null, atau tidak dapat di-parse menjadi tanggal yang valid.
 * - Jika input sudah merupakan objek Date, akan mengembalikannya apa adanya.
 *
 * @param value - Nilai yang akan dikonversi (string | Date | null | undefined).
 * @returns Date jika nilai valid, atau null jika tidak valid/undefined/null.
 *
 * @example
 * toDate('2025-10-21') // -> Date object
 * toDate(new Date())   // -> same Date object
 * toDate('invalid')    // -> null
 */
export function toDate(value?: string | Date | null): Date | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value;

  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Membaca versi aplikasi dari berkas package.json di direktori kerja saat ini (process.cwd()).
 *
 * Fungsi ini adalah utilitas internal yang mencoba membaca dan mem-parse package.json.
 * Jika terjadi kesalahan (mis. berkas tidak ditemukan atau JSON tidak valid), fungsi
 * akan mengembalikan undefined.
 *
 * @internal
 * @returns Promise yang menyelesaikan ke string versi jika berhasil, atau undefined jika gagal.
 *
 * @example
 * // Jika package.json berisi { "version": "1.2.3" }
 * await readPackageJsonVersion() // -> "1.2.3"
 */
async function readPackageJsonVersion(): Promise<string | undefined> {
  try {
    const packageJsonPath = join(process.cwd(), 'package.json');
    const packageJsonContent = await fs.readFile(packageJsonPath, 'utf8');
    const packageData = JSON.parse(packageJsonContent) as { version?: string };
    return packageData.version;
  } catch {
    return undefined;
  }
}

/**
 * Mendapatkan versi aplikasi saat ini dari package.json.
 *
 * Fungsi ini menggunakan readPackageJsonVersion() dan mengembalikan nilai default "0.0.0"
 * jika versi tidak ditemukan atau terjadi kesalahan saat membaca package.json.
 *
 * @returns Promise yang menyelesaikan ke string versi aplikasi (mis. "1.2.3" atau "0.0.0").
 *
 * @example
 * await getAppVersion() // -> "1.2.3" atau "0.0.0" jika tidak tersedia
 */
export async function getAppVersion(): Promise<string> {
  return (await readPackageJsonVersion()) || '0.0.0';
}

/**
 * Menunda eksekusi selama jumlah milidetik yang diberikan.
 *
 * @param ms - Jumlah milidetik untuk menunggu.
 * @returns Promise<void> yang selesai setelah jeda berakhir.
 *
 * @example
 * await delay(1000) // menunggu 1 detik
 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mengubah objek error menjadi string yang dapat dibaca.
 * @param err - Objek error yang akan diubah.
 * @returns String yang mewakili error.
 */
export function stringifyError(err: unknown): string {
  if (!err) return 'Unknown error';

  if (typeof err === 'string') return err;

  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }

  if (typeof err === 'object' && err !== null) {
    const maybeMessage = (err as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) {
      return maybeMessage;
    }

    try {
      return JSON.stringify(err);
    } catch {
      return 'Unserializable error object';
    }
  }

  if (
    typeof err === 'number' ||
    typeof err === 'boolean' ||
    typeof err === 'bigint' ||
    typeof err === 'symbol'
  ) {
    return String(err);
  }

  return 'Unknown error format';
}

/**
 * Menyiapkan teks dari luar untuk dicatat ke log: karakter kontrol dan format
 * (termasuk baris baru) diganti spasi, lalu dipotong.
 * @param value Teks yang akan dicatat
 * @param maxLength Panjang maksimal hasil
 */
export function sanitizeForLog(value: string, maxLength = 100): string {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}...` : clean;
}

/**
 * Menghapus entitas HTML dari teks.
 * @param text Teks yang mungkin mengandung entitas HTML
 * @returns Teks tanpa entitas HTML
 */
export function removeHtmlEntities(text: string | null | undefined): string {
  // Jika text adalah null, undefined, atau string kosong, kembalikan string kosong
  if (!text) {
    return '';
  }

  // Menghapus semua entitas HTML (nama, angka, dan hex)
  return text.replace(/&[#a-zA-Z0-9]+;/g, '');
}

/**
 * Memformat objek Date menjadi string dengan format "YYYY-MM-DD HH:MM:SS".
 * @param date Objek Date yang akan diformat
 * @returns String yang mewakili tanggal dan waktu dalam format "YYYY-MM-DD HH:MM:SS"
 */
/**
 * Membangun string vCard 3.0 sederhana (nama + nomor telepon) untuk pesan kontak.
 * @param name Nama kontak
 * @param phone Nomor telepon kontak
 */
export function buildVCard(name: string, phone: string): string {
  const digits = phone.replace(/[^\d]/g, '');
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${name}`,
    `TEL;type=CELL;type=VOICE;waid=${digits}:${phone}`,
    'END:VCARD',
  ].join('\n');
}

export function formatDateTime(date?: Date | null): string | null {
  if (!date) return null;
  const pad = (n: number) => (n < 10 ? '0' + n : n);
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const HH = pad(date.getHours());
  const ii = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}-${mm}-${dd} ${HH}:${ii}:${ss}`;
}
