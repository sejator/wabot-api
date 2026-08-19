import { DiscoveryService } from '@nestjs/core';

/**
 * Tandai controller sebagai session-scoped: bisa diakses pakai api_key
 * per-session (bukan cuma admin key). AuthMiddleware men-scan controller
 * berdecorator ini saat startup untuk membangun daftar prefix path secara
 * otomatis — tidak perlu edit auth.middleware.ts tiap tambah module baru.
 */
export const SessionScoped = DiscoveryService.createDecorator();
