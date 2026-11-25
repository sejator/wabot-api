import { IsNotEmpty, IsString } from 'class-validator';
import { CreateMessageDto } from './create-message.dto';

/**
 * Balas pesan masuk (pengganti auto-reply dari response webhook).
 * `phone` boleh berupa JID dari payload webhook (field `from`), termasuk @lid.
 */
export class ReplyMessageDto extends CreateMessageDto {
  /** ID pesan yang dibalas — field `id` dari payload webhook message.incoming */
  @IsString()
  @IsNotEmpty()
  message_id: string;
}

/** Input sendText di message-engine: teks biasa, atau reply kalau message_id ada */
export type TextMessageInput = CreateMessageDto & { message_id?: string };
