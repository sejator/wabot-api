import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CreateContactMessageDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  /** Nomor tujuan pesan dikirim */
  @IsString()
  @IsNotEmpty()
  phone: string;

  /** Nama kontak yang dibagikan */
  @IsString()
  @IsNotEmpty()
  contactName: string;

  /** Nomor telepon kontak yang dibagikan */
  @IsString()
  @IsNotEmpty()
  contactPhone: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
