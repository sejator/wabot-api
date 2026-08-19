import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class SendReactionDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsNotEmpty()
  message_id: string;

  /** Emoji reaksi, string kosong untuk hapus reaksi */
  @IsString()
  emoji: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
