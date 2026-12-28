import { jest } from '@jest/globals';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { AdminKeyService } from './admin-key.service';

describe('AdminKeyService', () => {
  const originalEnv = process.env;
  let warn: jest.SpiedFunction<FileLoggerService['warn']>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.WABOT_API_KEY;
    warn = jest
      .spyOn(FileLoggerService.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    warn.mockRestore();
  });

  it('memakai WABOT_API_KEY kalau diset', () => {
    process.env.NODE_ENV = 'production';
    process.env.WABOT_API_KEY = 'rahasia';

    expect(new AdminKeyService().getKey()).toBe('rahasia');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '  '])(
    'gagal di production kalau WABOT_API_KEY kosong (%p)',
    (value) => {
      process.env.NODE_ENV = 'production';
      if (value !== undefined) process.env.WABOT_API_KEY = value;

      expect(() => new AdminKeyService()).toThrow('WABOT_API_KEY');
    },
  );

  it('generate key di luar production tanpa mencatat nilainya', () => {
    process.env.NODE_ENV = 'development';

    const key = new AdminKeyService().getKey();

    expect(key).toBeTruthy();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
  });
});
