import { DiscoveryService } from '@nestjs/core';
import { AuthMiddleware } from './auth.middleware';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminKeyService } from './admin-key.service';

describe('AuthMiddleware', () => {
  it('should be defined', () => {
    const prisma = {} as PrismaService;
    const adminKey = {} as AdminKeyService;
    const discovery = {
      getControllers: () => [],
    } as unknown as DiscoveryService;
    expect(new AuthMiddleware(prisma, adminKey, discovery)).toBeDefined();
  });
});
