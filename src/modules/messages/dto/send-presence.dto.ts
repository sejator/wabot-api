import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';

export type PresenceType =
  | 'typing'
  | 'recording'
  | 'online'
  | 'offline'
  | 'paused';

export class SendPresenceDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsIn(['typing', 'recording', 'online', 'offline', 'paused'])
  presence: PresenceType;

  @IsBoolean()
  @IsOptional()
  isGroup?: boolean;
}
