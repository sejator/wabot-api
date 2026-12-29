import { ServiceUnavailableException } from '@nestjs/common';

/** 503 yang pesannya aman dibaca klien, jadi tidak disamarkan HttpExceptionFilter */
export class PublicServiceUnavailableException extends ServiceUnavailableException {
  constructor(message = 'Layanan sedang tidak tersedia, coba lagi nanti') {
    super(message);
  }
}
