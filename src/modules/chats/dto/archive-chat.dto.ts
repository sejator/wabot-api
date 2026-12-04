import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class ArchiveChatDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsBoolean()
  archive: boolean;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
