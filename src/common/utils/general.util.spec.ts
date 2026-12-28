import { sanitizeForLog } from './general.util';

describe('sanitizeForLog', () => {
  it('membuang baris baru dan karakter kontrol', () => {
    expect(sanitizeForLog('dev1\r\nERROR palsu\u001b[31m')).toBe(
      'dev1 ERROR palsu [31m',
    );
  });

  it('memotong teks panjang', () => {
    expect(sanitizeForLog('x'.repeat(200))).toBe(`${'x'.repeat(100)}...`);
  });
});
