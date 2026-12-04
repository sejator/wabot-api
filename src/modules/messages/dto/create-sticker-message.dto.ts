import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
} from 'class-validator';

export class CreateStickerMessageDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsUrl()
  @IsNotEmpty()
  sticker: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
