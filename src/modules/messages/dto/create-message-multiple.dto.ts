import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreateMessageDto } from './create-message.dto';

export const MAX_MULTIPLE_MESSAGES = 100;

export class CreateMessageMultipleDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'data minimal berisi 1 pesan' })
  @ArrayMaxSize(MAX_MULTIPLE_MESSAGES, {
    message: `data maksimal berisi ${MAX_MULTIPLE_MESSAGES} pesan`,
  })
  @ValidateNested({ each: true })
  @Type(() => CreateMessageDto)
  data: CreateMessageDto[];
}
