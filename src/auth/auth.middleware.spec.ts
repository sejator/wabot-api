import { AuthMiddleware } from './auth.middleware';
import { PrismaService } from 'src/prisma/prisma.service';

describe('AuthMiddleware', () => {
  it('should be defined', () => {
    const prisma = {} as PrismaService;
    expect(new AuthMiddleware(prisma)).toBeDefined();
  });
});
