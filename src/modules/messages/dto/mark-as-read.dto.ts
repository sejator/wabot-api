import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class MarkAsReadDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  /**
   * ID pesan (message_id dari payload webhook message.incoming).
   * Wajib untuk engine baileys karena protokolnya butuh key pesan spesifik
   * untuk mengirim read receipt; diabaikan oleh wwebjs/wppconnect karena
   * keduanya menandai seluruh chat sebagai terbaca.
   */
  @IsString()
  @IsOptional()
  message_id?: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
