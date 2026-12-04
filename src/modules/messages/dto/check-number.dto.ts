import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CheckNumberDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
