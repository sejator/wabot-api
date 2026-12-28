import { jest } from '@jest/globals';
import { DiscoveryService } from '@nestjs/core';
import { Controller, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthMiddleware } from './auth.middleware';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminKeyService } from './admin-key.service';

@Controller('send')
class SendController {}

describe('AuthMiddleware', () => {
  const KEY_A = 'key-a';
  let middleware: AuthMiddleware;

  beforeEach(() => {
    const prisma = {
      session: {
        findUnique: ({ where }: { where: { api_key: string } }) =>
          Promise.resolve(where.api_key === KEY_A ? { id: 'A' } : null),
      },
    } as unknown as PrismaService;
    const adminKey = { getKey: () => 'admin' } as AdminKeyService;
    const discovery = {
      getControllers: () => [{ metatype: SendController }],
    } as unknown as DiscoveryService;

    middleware = new AuthMiddleware(prisma, adminKey, discovery);
    middleware.onModuleInit();
  });

  const call = async (
    method: string,
    query: Record<string, unknown>,
    body?: unknown,
    key = KEY_A,
  ) => {
    const next = jest.fn();
    await middleware.use(
      {
        method,
        query,
        body,
        headers: { 'x-api-key': key },
        originalUrl: '/send/message',
        ip: '127.0.0.1',
      } as unknown as Request,
      {} as Response,
      next,
    );
    return next.mock.calls[0][0];
  };

  it('menerima request yang semua session_id-nya milik key', async () => {
    expect(await call('POST', {}, { session_id: 'A' })).toBeUndefined();
    expect(await call('GET', { session_id: 'A' })).toBeUndefined();
    expect(
      await call('POST', {}, { data: [{ session_id: 'A' }] }),
    ).toBeUndefined();
  });

  it.each<[string, string, Record<string, unknown>, unknown]>([
    [
      'body lain, data[] milik sendiri',
      'POST',
      {},
      { session_id: 'B', data: [{ session_id: 'A' }] },
    ],
    [
      'query lain, body milik sendiri',
      'GET',
      { session_id: 'B' },
      { session_id: 'A' },
    ],
    ['GET tanpa query, body milik sendiri', 'GET', {}, { session_id: 'A' }],
    ['query ganda', 'GET', { session_id: ['A', 'B'] }, undefined],
    [
      'salah satu data[] milik session lain',
      'POST',
      {},
      { data: [{ session_id: 'A' }, { session_id: 'B' }] },
    ],
    ['item data[] null', 'POST', {}, { data: [null] }],
    ['data[] kosong', 'POST', {}, { data: [] }],
    ['tanpa session_id', 'POST', {}, {}],
  ])('menolak: %s', async (_name, method, query, body) => {
    expect(await call(method, query, body)).toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('admin key tidak dibatasi session', async () => {
    expect(
      await call('POST', {}, { session_id: 'B' }, 'admin'),
    ).toBeUndefined();
  });
});
