import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class DeleteMessageDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsNotEmpty()
  message_id: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
