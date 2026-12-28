import { sanitizeMessage } from 'src/common/utils/message.util';

export type SanitizedMessage = ReturnType<typeof sanitizeMessage>;

/** Hasil per item kirim massal, urutannya sama dengan request */
export type MultipleMessageResult =
  | ({ success: true } & SanitizedMessage)
  | {
      success: false;
      session_id: string;
      phone: string;
      code: number;
      message: string;
    };
