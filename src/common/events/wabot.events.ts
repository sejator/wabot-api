import { EventEmitter } from 'events';
import {
  WebhookEvent,
  MessagePayload,
  SessionPayload,
} from 'src/common/types/wabot-event.types';

/** Event internal: tidak masuk WABOT_EVENTS, jadi tidak dikirim ke klien/webhook */
type InternalEventPayloadMap = {
  /** webhook_secret diganti atau session dihapus paksa */
  'session.access_revoked': { session_id: string };
};

type EventPayloadMap = InternalEventPayloadMap & {
  'session.created': SessionPayload;
  'session.connected': SessionPayload;
  'session.disconnected': SessionPayload;
  'session.qr_timeout': SessionPayload;
  'session.qr_generated': SessionPayload;
  'session.synchronized': SessionPayload;
  'session.restarted': SessionPayload;
  'session.updated': SessionPayload;
  'session.deleted': SessionPayload;
  'session.error': SessionPayload;
  'message.updated': MessagePayload;
  'message.incoming': MessagePayload;
};

export interface TypedWabot {
  on<E extends keyof EventPayloadMap>(
    event: E,
    listener: (payload: EventPayloadMap[E]) => void,
  ): this;
  once<E extends keyof EventPayloadMap>(
    event: E,
    listener: (payload: EventPayloadMap[E]) => void,
  ): this;
  off<E extends keyof EventPayloadMap>(
    event: E,
    listener: (payload: EventPayloadMap[E]) => void,
  ): this;
  emit<E extends keyof EventPayloadMap>(
    event: E,
    payload: EventPayloadMap[E],
  ): boolean;
}

/**
 * Global event emitter untuk wabot — gunakan ini di mana saja dalam proses
 */
export const wabot = new EventEmitter() as unknown as TypedWabot;

/**
 * Daftar event yang akan didaftarkan oleh Gateway.
 * Pastikan ini berisi semua event yang kamu expect.
 */
export const WABOT_EVENTS: WebhookEvent[] = [
  'session.created',
  'session.connected',
  'session.disconnected',
  'session.qr_timeout',
  'session.qr_generated',
  'session.synchronized',
  'session.restarted',
  'session.updated',
  'session.deleted',
  'session.error',
  'message.updated',
  'message.incoming',
];
