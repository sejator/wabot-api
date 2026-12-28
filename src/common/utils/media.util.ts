import axios from 'axios';
import mime from 'mime';
import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { BlockList, isIP } from 'node:net';

/** Opsi @IsUrl() untuk field media: wajib http(s), tanpa path lokal */
export const MEDIA_URL_OPTIONS = {
  protocols: ['http', 'https'],
  require_protocol: true,
};

const DEFAULT_MAX_SIZE_MB = 64;
const DEFAULT_TIMEOUT_SECONDS = 60;
const FALLBACK_MIMETYPE = 'application/octet-stream';

// Agent sendiri tanpa keep-alive: agent global bisa memakai ulang koneksi milik
// request lain (mis. webhook ke host internal) sehingga safeLookup terlewati.
const httpAgent = new HttpAgent({ keepAlive: false });
const httpsAgent = new HttpsAgent({ keepAlive: false });

export interface DownloadedMedia {
  buffer: Buffer;
  mimetype: string;
  filename: string;
}

// alamat IPv4 yang bukan internet publik (privat, loopback, link-local, dll)
const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(net, prefix, 'ipv4');
}

// IPv6 publik hanya 2000::/3, dikurangi rentang khusus & tunnel (Teredo, 6to4)
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
blockedV6.addSubnet('2001::', 23, 'ipv6');
blockedV6.addSubnet('2001:db8::', 32, 'ipv6');
blockedV6.addSubnet('2002::', 16, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) {
    return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  }
  return false;
}

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Host internal yang sengaja diizinkan lewat MEDIA_ALLOWED_HOSTS */
function isAllowedHost(hostname: string): boolean {
  return (process.env.MEDIA_ALLOWED_HOSTS || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
    .includes(hostname.toLowerCase());
}

/** IP literal tidak melewati DNS lookup, jadi dicek dari URL-nya */
function assertSafeUrl(rawUrl: string): void {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('URL media harus http atau https');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && !isAllowedHost(hostname) && !isPublicAddress(hostname))
    throw new Error('Host media tidak diizinkan');
}

/**
 * Dipakai axios saat membuka koneksi, jadi IP yang dicek sama dengan IP yang
 * dihubungi (aman dari DNS rebinding).
 */
async function safeLookup(
  hostname: string,
): Promise<{ address: string; family: 4 | 6 }[]> {
  const addresses = await lookup(hostname, { all: true });
  if (
    !isAllowedHost(hostname) &&
    !addresses.every(({ address }) => isPublicAddress(address))
  ) {
    throw new Error('Host media tidak diizinkan');
  }
  return addresses as { address: string; family: 4 | 6 }[];
}

/** Utamakan mimetype yang sesuai jenis media, header server kadang generik */
function pickMimetype(
  contentType: unknown,
  pathname: string,
  kind?: 'image' | 'video',
): string {
  const header =
    typeof contentType === 'string'
      ? contentType.split(';')[0].trim().toLowerCase()
      : '';
  const candidates = [header, mime.getType(pathname)].filter(
    (type): type is string => !!type && type !== FALLBACK_MIMETYPE,
  );

  return (
    (kind && candidates.find((type) => type.startsWith(`${kind}/`))) ||
    candidates[0] ||
    FALLBACK_MIMETYPE
  );
}

function filenameFromPath(pathname: string): string {
  const name = pathname.split('/').pop() || 'file';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Unduh media dari URL klien. Semua engine wajib lewat sini, jangan
 * meneruskan URL ke library WA (bisa mengakses jaringan internal/file lokal).
 */
export async function downloadMedia(
  url: string,
  kind?: 'image' | 'video',
): Promise<DownloadedMedia> {
  const maxSizeMb = positiveEnv('MEDIA_MAX_SIZE_MB', DEFAULT_MAX_SIZE_MB);
  const timeout = positiveEnv(
    'MEDIA_DOWNLOAD_TIMEOUT',
    DEFAULT_TIMEOUT_SECONDS,
  );
  // batas total, termasuk server yang mengirim data sangat lambat
  const signal = AbortSignal.timeout(timeout * 1000);

  try {
    assertSafeUrl(url);
    const response = await axios.get<Buffer>(url, {
      responseType: 'arraybuffer',
      headers: { 'User-Agent': 'Mozilla/5.0' },
      maxContentLength: maxSizeMb * 1024 * 1024,
      maxRedirects: 5,
      signal,
      proxy: false, // lewat proxy, IP tujuan tidak bisa dicek
      httpAgent,
      httpsAgent,
      lookup: safeLookup,
      beforeRedirect: (options: Record<string, any>) =>
        assertSafeUrl(options.href as string),
    });

    const { pathname } = new URL(url);
    return {
      buffer: Buffer.from(response.data),
      mimetype: pickMimetype(response.headers['content-type'], pathname, kind),
      filename: filenameFromPath(pathname),
    };
  } catch (err) {
    const reason = signal.aborted
      ? `melebihi batas waktu ${timeout} detik`
      : (err as Error).message;
    throw new Error(`Gagal mengunduh media: ${reason}`, { cause: err });
  }
}

export function toDataUri({ buffer, mimetype }: DownloadedMedia): string {
  return `data:${mimetype};base64,${buffer.toString('base64')}`;
}
