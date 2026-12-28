import {
  Injectable,
  NestMiddleware,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService } from '@nestjs/core';
import { Request, Response, NextFunction } from 'express';
import { FileLoggerService } from 'src/common/logger/file-logger/file-logger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminKeyService } from './admin-key.service';
import { SessionScoped } from './session-scoped.decorator';

/**
 * Auth via header X-Api-Key: admin key global, atau api_key per-session
 * untuk controller yang di-tandai @SessionScoped(). Daftar prefix path-nya
 * di-scan otomatis saat startup (lihat onModuleInit), jadi tidak perlu edit
 * file ini tiap tambah module session-scoped baru — cukup pasang decorator.
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware, OnModuleInit {
  private readonly logger = new FileLoggerService(AuthMiddleware.name);
  private sessionScopedPrefixes: string[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly adminKey: AdminKeyService,
    private readonly discovery: DiscoveryService,
  ) {}

  onModuleInit(): void {
    const controllers = this.discovery.getControllers({
      metadataKey: SessionScoped.KEY,
    });

    this.sessionScopedPrefixes = controllers
      .map((wrapper) =>
        wrapper.metatype
          ? (Reflect.getMetadata(PATH_METADATA, wrapper.metatype) as
              string | string[] | undefined)
          : undefined,
      )
      .map((path) => (Array.isArray(path) ? path[0] : path))
      .filter((path): path is string => !!path)
      .map((path) => `/${path.replace(/^\/+/, '')}`);

    this.logger.log(
      `Session-scoped path prefixes: ${this.sessionScopedPrefixes.join(', ')}`,
    );
  }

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
      if (this.sessionScopedPrefixes.some((p) => pathname.startsWith(p))) {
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

    const sessionIds = this.collectSessionIds(req);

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

  /**
   * Kumpulkan semua session_id di request (query, body, body.data[]), bukan
   * hanya satu sumber, supaya nilai yang dipakai controller pasti ikut dicek.
   */
  private collectSessionIds(req: Request): unknown[] {
    const body = req.body as
      { session_id?: unknown; data?: unknown } | undefined;
    const ids: unknown[] = [];

    // controller GET membaca query, jadi query wajib ada (undefined = ditolak)
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (isRead || req.query.session_id !== undefined) {
      ids.push(req.query.session_id);
    }
    if (body?.session_id !== undefined) ids.push(body.session_id);
    if (Array.isArray(body?.data)) {
      for (const item of body.data as ({ session_id?: unknown } | null)[]) {
        ids.push(item?.session_id);
      }
    }

    return ids;
  }
}
