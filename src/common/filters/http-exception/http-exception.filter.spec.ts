import { jest } from '@jest/globals';
import {
  type ArgumentsHost,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PublicServiceUnavailableException } from 'src/common/exceptions/public-service-unavailable.exception';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  it('should be defined', () => {
    expect(new HttpExceptionFilter()).toBeDefined();
  });

  it.each([
    [
      '503 biasa disamarkan',
      new ServiceUnavailableException('Redis tidak tersedia'),
      'Internal server error',
    ],
    [
      '503 publik tidak disamarkan',
      new PublicServiceUnavailableException(),
      'Layanan sedang tidak tersedia, coba lagi nanti',
    ],
  ])('%s', (_, exception, message) => {
    const json = jest.fn();
    const response = {
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
      json,
    };
    new HttpExceptionFilter().catch(exception, {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost);
    expect(json).toHaveBeenCalledWith({ success: false, code: 503, message });
  });
});
