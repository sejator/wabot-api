import { IsNotEmpty, IsString } from 'class-validator';

export class LeaveGroupDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsString()
  @IsNotEmpty()
  group_id: string;
}
