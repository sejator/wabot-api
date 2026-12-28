import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
} from 'class-validator';
import { MEDIA_URL_OPTIONS } from 'src/common/utils/media.util';

export class CreateStickerMessageDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsUrl(MEDIA_URL_OPTIONS)
  @IsNotEmpty()
  sticker: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
