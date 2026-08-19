import { Injectable, OnModuleInit } from '@nestjs/common';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { generateRandomToken } from 'src/common/utils/crypto.util';

/** API key admin. Kalau WABOT_API_KEY tidak diset, digenerate acak + dicatat ke log saat startup. */
@Injectable()
export class AdminKeyService implements OnModuleInit {
  private readonly logger = new FileLoggerService(AdminKeyService.name);
  private key: string;

  onModuleInit() {
    const configured = process.env.WABOT_API_KEY;
    if (configured) {
      this.key = configured;
      return;
    }

    this.key = generateRandomToken();
    this.logger.warn(
      `WABOT_API_KEY tidak diset — API key admin di-generate otomatis: ${this.key}`,
    );
    this.logger.warn(
      'Key ini hanya berlaku sampai proses restart. Set WABOT_API_KEY di .env untuk key permanen.',
    );
  }

  getKey(): string {
    return this.key;
  }
}
