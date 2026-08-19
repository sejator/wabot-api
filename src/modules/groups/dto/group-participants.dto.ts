import { ArrayNotEmpty, IsArray, IsNotEmpty, IsString } from 'class-validator';

export class GroupParticipantsDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  group_id: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  participants: string[];
}
