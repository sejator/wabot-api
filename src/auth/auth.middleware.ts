import {
  Injectable,
  NestMiddleware,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Endpoint /send/* menerima 2 jenis token:
 * - Token admin global (PUBLIC_KEY_SERVER_ADMIN) + IP harus di allowlist, seperti route lain.
 * - API key milik session tersebut (sessions.api_key), tanpa perlu IP allowlist,
 *   tapi harus cocok dengan session_id yang dikirim di body request.
 */
const SESSION_SCOPED_PATH_PREFIX = '/send';

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new FileLoggerService(AuthMiddleware.name);

  constructor(private readonly prisma: PrismaService) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (process.env.NODE_ENV === 'development') {
        this.logger.log(
          `Bypassing auth validation in development mode for IP: ${req.ip}`,
        );
        return next();
      }

      const authHeader = req.headers['authorization'];
      if (typeof authHeader !== 'string') {
        this.logger.warn(`Missing authorization header from IP: ${req.ip}`);
        throw new UnauthorizedException('Access denied');
      }

      const [type, token] = authHeader.split(' ');
      if (type !== 'Bearer' || !token) {
        this.logger.warn(`Invalid auth format from IP: ${req.ip}`);
        throw new UnauthorizedException('Access denied');
      }

      const validToken =
        process.env.PUBLIC_KEY_SERVER_ADMIN || 'acakTokendeFault';

      if (token === validToken) {
        this.checkAdminIpAllowlist(req);
        return next();
      }

      // req.path/req.url relatif terhadap mount point saat forRoutes('*'),
      // jadi harus pakai originalUrl untuk tahu path asli yang diminta.
      const pathname = req.originalUrl.split('?')[0];
      if (pathname.startsWith(SESSION_SCOPED_PATH_PREFIX)) {
        const authorized = await this.checkSessionApiKey(req, token);
        if (authorized) return next();
      }

      this.logger.warn(`Invalid token attempt from IP: ${req.ip}`);
      throw new UnauthorizedException('Access denied');
    } catch (err) {
      next(err);
    }
  }

  private checkAdminIpAllowlist(req: Request): void {
    const allowedIps = (process.env.SERVER_IP_ADMIN || '127.0.0.1,localhost')
      .split(',')
      .map((ip) => ip.trim());

    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress;

    if (!allowedIps.includes(clientIp ?? '')) {
      this.logger.warn(`Blocked unauthorized IP: ${clientIp}`);
      throw new ForbiddenException('Access denied');
    }
  }

  private async checkSessionApiKey(
    req: Request,
    token: string,
  ): Promise<boolean> {
    const session = await this.prisma.session.findUnique({
      where: { api_key: token },
    });
    if (!session) return false;

    const body = req.body as
      | { session_id?: string; data?: { session_id?: string }[] }
      | undefined;

    // endpoint /send/message-multiple membungkus payload di dalam `data[]`;
    // endpoint GET (mis. /send/messages) mengirim session_id lewat query string
    const sessionIds = Array.isArray(body?.data)
      ? body.data.map((item) => item.session_id)
      : [body?.session_id ?? (req.query.session_id as string | undefined)];

    // fail closed: array kosong tidak boleh dianggap "authorized" (vacuous truth pada .every())
    const authorized =
      sessionIds.length > 0 && sessionIds.every((id) => id === session.id);
    if (!authorized) {
      this.logger.warn(
        `Session API key untuk ${session.id} dipakai untuk session_id lain: ${sessionIds.join(', ')}`,
      );
    }

    return authorized;
  }
}
