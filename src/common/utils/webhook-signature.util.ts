import * as crypto from 'crypto';

/** Bangun body JSON + signature HMAC SHA256 untuk payload webhook */
export function signWebhookPayload(
  payload: unknown,
  secret: string,
): { body: string; signature: string } {
  const body = JSON.stringify({ data: payload });
  const signature = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');

  return { body, signature };
}

/** Header standar untuk semua request webhook keluar */
export function buildWebhookHeaders(
  event: string,
  signature: string,
): Record<string, string> {
  return {
    'User-Agent': `SendNotif/1.0 (+${process.env.APP_URL || ''})`,
    'X-Webhook-Event': event,
    'X-Webhook-Signature': signature,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}
