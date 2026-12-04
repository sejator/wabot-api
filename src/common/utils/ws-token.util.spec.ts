import {
  decodeWsToken,
  signWsToken,
  verifyWsToken,
  WS_TOKEN_MAX_TTL,
} from './ws-token.util';
import * as crypto from 'crypto';

describe('ws-token util', () => {
  const secret = 'sec';

  it('sign → verify valid', () => {
    const { token, expires_at } = signWsToken('dev1', secret, 120);
    expect(verifyWsToken(token, secret)).toEqual({
      name: 'dev1',
      exp: expires_at,
    });
  });

  it('ditolak kalau secret beda', () => {
    const { token } = signWsToken('dev1', secret);
    expect(verifyWsToken(token, 'lain')).toBeNull();
  });

  it('ditolak kalau klaim diubah', () => {
    const { token } = signWsToken('dev1', secret);
    const [, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ name: 'dev2', exp: 9999999999 }),
    ).toString('base64url');
    expect(verifyWsToken(`${forged}.${sig}`, secret)).toBeNull();
  });

  it('ditolak kalau kedaluwarsa atau exp melebihi batas', () => {
    const make = (exp: number) => {
      const claims = Buffer.from(
        JSON.stringify({ name: 'dev1', exp }),
      ).toString('base64url');
      const sig = crypto
        .createHmac('sha256', secret)
        .update(claims)
        .digest('hex');
      return `${claims}.${sig}`;
    };
    const now = Math.floor(Date.now() / 1000);
    expect(verifyWsToken(make(now - 1), secret)).toBeNull();
    expect(verifyWsToken(make(now + WS_TOKEN_MAX_TTL + 60), secret)).toBeNull();
  });

  it('decode token rusak → null', () => {
    expect(decodeWsToken('bukan-token')).toBeNull();
    expect(verifyWsToken('a.b', secret)).toBeNull();
  });
});
