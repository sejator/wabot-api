import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import type { Server, WebSocket } from 'ws';
import { wabot, WABOT_EVENTS } from 'src/common/events/wabot.events';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import {
  WebhookEvent,
  WebhookPayload,
  MessagePayload,
  SessionPayload,
} from 'src/common/types/wabot-event.types';
import { Request } from 'express';
import { EngineType, SessionAttributes } from 'src/common/types/session.type';
import { decodeWsToken, verifyWsToken } from 'src/common/utils/ws-token.util';
import { SessionsService } from '../sessions/sessions.service';
import { CreateSessionDto } from '../sessions/dto/create-session.dto';
import { formatDateTime } from 'src/common/utils/general.util';

/** Event yang dikirim server ke klien WS */
type WsServerEvent = WebhookEvent | 'session.subscribed';

interface WsClient {
  socket: WebSocket;
  sessions: Set<string>;
  isAlive: boolean;
  /** null = mode lama tanpa token */
  allowedSession: string | null;
  sessionId: string;
  expiryTimer?: NodeJS.Timeout;
  windowStart: number;
  messageCount: number;
}

@WebSocketGateway({
  path: '/ws',
  cors: { origin: '*' },
})
export class WsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly clients = new Map<string, WsClient>();

  private readonly logger = new FileLoggerService(WsGateway.name);
  private readonly HEARTBEAT_INTERVAL = 30000; // 30 detik
  /** Batas pesan masuk per koneksi dalam satu jendela waktu */
  private readonly MESSAGE_LIMIT = 20;
  private readonly MESSAGE_WINDOW = 10000; // 10 detik

  constructor(private readonly sessions: SessionsService) {
    this.registerGlobalListeners();
    this.startHeartbeat();
  }

  async handleConnection(client: WebSocket, req: Request) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const authRequired = process.env.WS_AUTH_REQUIRED !== 'false';

    const auth = authRequired
      ? await this.authenticate(
          url.searchParams.get('token'),
          url.searchParams.get('clientId'),
        )
      : await this.sessions
          .find(url.searchParams.get('clientId') || '')
          .then((session) => ({ session, exp: null }))
          .catch(() => null);

    if (!auth?.session) {
      client.close(1008, 'Unauthorized');
      return;
    }
    const device = auth.session;

    // key unik per koneksi, biar beberapa tab untuk session yang sama tidak saling timpa
    const clientId = `${device.name}#${this.generateClientId()}`;
    client.id = clientId;

    this.clients.set(clientId, {
      socket: client,
      sessions: new Set(),
      isAlive: true,
      // mode auth: klien hanya boleh subscribe ke session miliknya
      allowedSession: authRequired ? device.name : null,
      sessionId: device.id,
      expiryTimer:
        auth.exp === null
          ? undefined
          : setTimeout(
              () => this.closeClient(clientId, 'Token expired'),
              auth.exp * 1000 - Date.now(),
            ),
      windowStart: Date.now(),
      messageCount: 0,
    });

    this.logger.log(`Client connected: ${clientId}`);

    client.on('pong', () => {
      const clientData = this.clients.get(clientId);
      if (clientData) clientData.isAlive = true;
    });

    client.on('message', (raw: string) => {
      if (!this.allowMessage(clientId)) return;
      if (raw === 'ping' || raw === 'pong') return;

      try {
        const parsed = JSON.parse(raw) as {
          event: WebhookEvent | 'session.subscribe';
          data?: Record<string, any>;
        };

        if (parsed.event === 'session.subscribe') {
          void this.handleSubscribe(client, parsed.data ?? {});
        }

        if (parsed.event === 'session.created') {
          void this.handleCreateSession(client, parsed.data ?? {});
        }

        if (parsed.event === 'session.connected') {
          if (device && device.connected) {
            const payload: SessionPayload = {
              session_id: device.id,
              name: device.name,
              engine: device.engine || 'baileys',
              status: 'connected',
              timestamp: formatDateTime(new Date()),
            };

            this.sendToClient(client, 'session.connected', payload);
          }
        }
      } catch (err) {
        this.logger.error(`Invalid message from ${clientId}: ${err}`);
      }
    });
  }

  handleDisconnect(client: WebSocket) {
    const clientId = client.id;
    if (clientId) {
      this.removeClient(clientId);
      this.logger.log(`Client disconnected: ${clientId}`);
    }
  }

  private removeClient(clientId: string) {
    clearTimeout(this.clients.get(clientId)?.expiryTimer);
    this.clients.delete(clientId);
  }

  /** Langsung dihapus dari daftar, supaya tidak menerima event selagi close handshake */
  private closeClient(clientId: string, reason: string) {
    const clientData = this.clients.get(clientId);
    if (!clientData) return;

    this.removeClient(clientId);
    this.logger.log(`Koneksi ${clientId} ditutup: ${reason}`);
    clientData.socket.close(1008, reason);
  }

  /** Batasi laju pesan; klien diberi tahu sekali per jendela waktu */
  private allowMessage(clientId: string): boolean {
    const clientData = this.clients.get(clientId);
    if (!clientData) return false;

    const now = Date.now();
    if (now - clientData.windowStart >= this.MESSAGE_WINDOW) {
      clientData.windowStart = now;
      clientData.messageCount = 0;
    }

    clientData.messageCount++;
    if (clientData.messageCount <= this.MESSAGE_LIMIT) return true;

    if (clientData.messageCount === this.MESSAGE_LIMIT + 1) {
      this.logger.warn(`Laju pesan ${clientId} melewati batas`);
      this.sendToClient(clientData.socket, 'session.error', {
        message: 'Terlalu banyak pesan, coba lagi nanti',
      });
    }
    return false;
  }

  /** Terima event session tanpa memicu connect ke WhatsApp */
  private async handleSubscribe(client: WebSocket, data: Record<string, any>) {
    const clientData = this.clients.get(client.id);
    if (!clientData) return;

    const name: unknown = data.name ?? clientData.allowedSession;
    if (typeof name !== 'string' || !name) {
      return this.sendToClient(client, 'session.error', {
        message: 'Missing session name',
      });
    }

    if (clientData.allowedSession && clientData.allowedSession !== name) {
      return this.sendToClient(client, 'session.error', {
        message: 'Session tidak sesuai token',
      });
    }

    const session = await this.sessions.find(name).catch(() => null);
    if (!session) {
      return this.sendToClient(client, 'session.error', {
        message: 'Session not found',
      });
    }

    clientData.sessions.add(session.name);
    this.sendToClient(client, 'session.subscribed', {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'unknown',
      status: 'subscribed',
      connected: session.connected,
      timestamp: new Date(),
    });
  }

  private async handleCreateSession(
    client: WebSocket,
    data: CreateSessionDto | Record<string, any>,
  ) {
    const clientId = client.id;
    const { name, engine } = data as CreateSessionDto;

    if (!name) {
      return this.sendToClient(client, 'session.error', {
        message: 'Missing session name',
      });
    }

    const listEngine: EngineType[] = ['baileys', 'wwebjs'];
    if (engine && !listEngine.includes(engine)) {
      return this.sendToClient(client, 'session.error', {
        message: 'Invalid engine type',
      });
    }

    const clientData = this.clients.get(clientId);
    if (!clientData) return;

    if (clientData.allowedSession && clientData.allowedSession !== name) {
      return this.sendToClient(client, 'session.error', {
        message: 'Session tidak sesuai token',
      });
    }

    let session: {
      id: string;
      name: string;
      engine: string | null;
    };
    try {
      session = await this.sessions.find(name);
    } catch {
      // mode auth: session dibuat lewat REST (admin), bukan dari WebSocket
      if (clientData.allowedSession) {
        return this.sendToClient(client, 'session.error', {
          message: 'Session not found',
        });
      }
      session = await this.sessions.create({ name, engine });
    }

    clientData.sessions.add(session.name);

    this.broadcastToSession(session.name, 'session.created', {
      session_id: session.id,
      name: session.name,
      engine: session.engine || 'unknown',
      status: 'created',
      timestamp: new Date(),
    });

    // CONNECT ENGINE
    try {
      const connect = await this.sessions.connect(session.id);

      if (connect?.connected) {
        this.broadcastToSession(session.name, 'session.connected', {
          session_id: session.id,
          name: session.name,
          engine: session.engine || 'unknown',
          status: 'connected',
          timestamp: new Date(),
        });
      }
    } catch (error) {
      this.logger.error(`Failed to connect session ${session.id}: ${error}`);

      this.broadcastToSession(session.name, 'session.error', {
        session_id: session.id,
        name,
        engine,
        status: 'error',
        timestamp: new Date(),
        message: 'Failed to connect session',
      });
    }
  }

  private sendToClient(
    client: WebSocket,
    event: WsServerEvent,
    data: Record<string, any>,
  ) {
    try {
      client.send(JSON.stringify({ event, data }));
    } catch (err) {
      this.logger.error(`Failed to send event ${event}: ${err}`);
    }
  }

  private broadcastToSession(
    sessionName: string,
    event: WebhookEvent,
    payload: Record<string, any>,
  ) {
    for (const [, { socket, sessions }] of this.clients.entries()) {
      if (sessions.has(sessionName)) {
        this.sendToClient(socket, event, payload);
      }
    }
  }

  private registerGlobalListeners() {
    WABOT_EVENTS.forEach((event) => {
      wabot.on(event, (payload: WebhookPayload) => {
        this.broadcastEvent(event, payload);
      });
    });

    wabot.on('session.access_revoked', ({ session_id }) => {
      for (const [clientId, clientData] of this.clients.entries()) {
        if (clientData.allowedSession && clientData.sessionId === session_id) {
          this.closeClient(clientId, 'Session access revoked');
        }
      }
    });
  }

  private broadcastEvent(event: WebhookEvent, payload: WebhookPayload) {
    const sessionName =
      (payload as SessionPayload).name || (payload as MessagePayload).name;

    if (!sessionName) return;

    for (const [clientId, { socket, sessions }] of this.clients.entries()) {
      if (sessions.has(sessionName)) {
        this.sendToClient(socket, event, payload);
        this.logger.log(`Event ${event} sent to ${clientId}`);
      }
    }
  }

  private startHeartbeat() {
    setInterval(() => {
      for (const [clientId, clientData] of this.clients.entries()) {
        if (!clientData.isAlive) {
          this.logger.log(`Terminating inactive client: ${clientId}`);
          clientData.socket.terminate();
          this.removeClient(clientId);
          continue;
        }

        clientData.isAlive = false;

        try {
          clientData.socket.ping();
        } catch (err) {
          this.logger.error(`Ping failed for ${clientId}: ${err}`);
        }
      }
    }, this.HEARTBEAT_INTERVAL);
  }

  /** Verifikasi token (?token=), return session & masa berlakunya kalau valid */
  private async authenticate(token: string | null, clientId: string | null) {
    const claims = token ? decodeWsToken(token) : null;
    if (!token || !claims || (clientId && clientId !== claims.name)) {
      this.logger.warn('Koneksi WebSocket ditolak: token tidak valid');
      return null;
    }

    const session = await this.sessions.find(claims.name).catch(() => null);
    const secret = (session?.attributes as SessionAttributes | null)
      ?.webhook_secret;

    if (!session || !secret || !verifyWsToken(token, secret)) {
      this.logger.warn(
        `Koneksi WebSocket ditolak untuk session ${claims.name}: token tidak valid/kedaluwarsa`,
      );
      return null;
    }

    return { session, exp: claims.exp };
  }

  private generateClientId(): string {
    return Math.random().toString(36).substring(2, 15);
  }
}
