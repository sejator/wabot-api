import { Request, Response, NextFunction, RequestHandler } from 'express';
import { AdminKeyService } from './admin-key.service';

/**
 * Basic Auth untuk /docs, password = admin API key. Dipasang lewat app.use()
 * di main.ts (bukan AppModule.configure()) karena route Swagger di-mount
 * langsung ke Express, di luar jalur middleware Nest.
 */
export function createSwaggerAuthMiddleware(
  adminKey: AdminKeyService,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.headers['authorization'];

    if (typeof authHeader === 'string' && authHeader.startsWith('Basic ')) {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString(
        'utf8',
      );
      const separatorIndex = decoded.indexOf(':');
      const password =
        separatorIndex >= 0 ? decoded.slice(separatorIndex + 1) : '';

      if (password === adminKey.getKey()) {
        next();
        return;
      }
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="API Docs"');
    res.status(401).send('Unauthorized');
  };
}
