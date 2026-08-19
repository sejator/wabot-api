import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class PinChatDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsBoolean()
  pin: boolean;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
