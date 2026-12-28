import {
  IsNotEmpty,
  IsString,
  IsUrl,
  IsOptional,
  IsBoolean,
} from 'class-validator';
import { MEDIA_URL_OPTIONS } from 'src/common/utils/media.util';

export class CreateDocumentMessageDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsUrl(MEDIA_URL_OPTIONS)
  @IsNotEmpty()
  document: string;

  @IsString()
  @IsOptional()
  filename?: string;

  @IsString()
  @IsOptional()
  caption?: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
