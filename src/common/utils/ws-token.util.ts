import * as crypto from 'crypto';

/** Batas masa berlaku token WebSocket (detik) */
export const WS_TOKEN_MAX_TTL = 24 * 60 * 60;
export const WS_TOKEN_DEFAULT_TTL = 60 * 60;
/** Batas panjang nama session di dalam token */
export const WS_TOKEN_MAX_NAME = 255;

export interface WsTokenClaims {
  /** nama session (sama dengan clientId WebSocket) */
  name: string;
  /** unix timestamp (detik) */
  exp: number;
}

const sign = (data: string, secret: string) =>
  crypto.createHmac('sha256', secret).update(data).digest('hex');

/**
 * Token WebSocket: `base64url(JSON {name, exp}).hex(HMAC-SHA256(secret, bagian-pertama))`,
 * secret = attributes.webhook_secret session.
 */
export function signWsToken(
  name: string,
  secret: string,
  ttlSeconds = WS_TOKEN_DEFAULT_TTL,
): { token: string; expires_at: number } {
  const ttl = Math.min(Math.max(ttlSeconds, 1), WS_TOKEN_MAX_TTL);
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const claims = Buffer.from(JSON.stringify({ name, exp })).toString(
    'base64url',
  );
  return { token: `${claims}.${sign(claims, secret)}`, expires_at: exp };
}

/**
 * Baca klaim tanpa verifikasi signature — hanya untuk mencari session &
 * secret-nya. Format dan masa berlaku dicek di sini supaya token yang pasti
 * ditolak tidak memicu query DB.
 */
export function decodeWsToken(token: string): WsTokenClaims | null {
  const [claims, signature] = token.split('.');
  if (!claims || !/^[0-9a-f]{64}$/i.test(signature ?? '')) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(claims, 'base64url').toString('utf8'),
    ) as Partial<WsTokenClaims>;
    if (typeof parsed.name !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (!parsed.name || parsed.name.length > WS_TOKEN_MAX_NAME) return null;

    const now = Math.floor(Date.now() / 1000);
    if (parsed.exp <= now || parsed.exp - now > WS_TOKEN_MAX_TTL) return null;

    return { name: parsed.name, exp: parsed.exp };
  } catch {
    return null;
  }
}

/** Verifikasi signature + masa berlaku. Return klaim kalau valid, null kalau tidak. */
export function verifyWsToken(
  token: string,
  secret: string,
): WsTokenClaims | null {
  const [claims, signature] = token.split('.');
  if (!claims || !signature) return null;

  const expected = Buffer.from(sign(claims, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  ) {
    return null;
  }

  return decodeWsToken(token);
}
