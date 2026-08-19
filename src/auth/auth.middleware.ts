import {
  Injectable,
  NestMiddleware,
  UnauthorizedException,
} from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminKeyService } from './admin-key.service';

/** Auth via header X-Api-Key: admin key global, atau api_key per-session untuk endpoint session-scoped */
const SESSION_SCOPED_PATH_PREFIXES = [
  '/send',
  '/chats',
  '/contacts',
  '/groups',
];

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new FileLoggerService(AuthMiddleware.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly adminKey: AdminKeyService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (process.env.NODE_ENV === 'development') {
        this.logger.log(
          `Bypassing auth validation in development mode for IP: ${req.ip}`,
        );
        return next();
      }

      const token = req.headers['x-api-key'];
      if (typeof token !== 'string' || !token) {
        this.logger.warn(`Missing X-Api-Key header from IP: ${req.ip}`);
        throw new UnauthorizedException('Access denied');
      }

      if (token === this.adminKey.getKey()) {
        return next();
      }

      // originalUrl, bukan req.path (relatif terhadap mount point)
      const pathname = req.originalUrl.split('?')[0];
      if (SESSION_SCOPED_PATH_PREFIXES.some((p) => pathname.startsWith(p))) {
        const authorized = await this.checkSessionApiKey(req, token);
        if (authorized) return next();
      }

      this.logger.warn(`Invalid API key attempt from IP: ${req.ip}`);
      throw new UnauthorizedException('Access denied');
    } catch (err) {
      next(err);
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

    const sessionIds = Array.isArray(body?.data)
      ? body.data.map((item) => item.session_id)
      : [body?.session_id ?? (req.query.session_id as string | undefined)];

    // fail closed: array kosong bukan "authorized"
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
