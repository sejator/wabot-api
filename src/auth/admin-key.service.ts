import { Injectable } from '@nestjs/common';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { generateRandomToken } from 'src/common/utils/crypto.util';

/**
 * API key admin. Wajib diset di production; di luar itu key acak digenerate
 * tanpa dicatat ke log.
 */
@Injectable()
export class AdminKeyService {
  private readonly logger = new FileLoggerService(AdminKeyService.name);
  private readonly key: string;

  // Di constructor, bukan onModuleInit, supaya startup gagal sebelum module
  // lain sempat menyambungkan session.
  constructor() {
    const configured = process.env.WABOT_API_KEY;
    if (configured?.trim()) {
      this.key = configured;
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error('WABOT_API_KEY wajib diset di production');
    }

    this.key = generateRandomToken();
    this.logger.warn(
      'WABOT_API_KEY tidak diset, API key admin digenerate acak dan tidak ditampilkan. Set WABOT_API_KEY di .env untuk memakai endpoint admin.',
    );
  }

  getKey(): string {
    return this.key;
  }
}
