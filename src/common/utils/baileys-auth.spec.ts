import { jest } from '@jest/globals';
import type { PrismaService } from 'src/prisma/prisma.service';
import { useBaileysAuthState } from './baileys-auth';

type AsyncFn = (...args: any[]) => Promise<any>;

describe('useBaileysAuthState', () => {
  const update = jest.fn<AsyncFn>().mockResolvedValue({});
  const $transaction = jest.fn<AsyncFn>().mockResolvedValue(undefined);
  const prisma = {
    session: {
      findUnique: jest.fn<AsyncFn>().mockResolvedValue({ auth_state: null }),
      update,
    },
    authKey: { findMany: jest.fn<AsyncFn>().mockResolvedValue([]) },
    $transaction,
  } as unknown as PrismaService;
  const keys = { 'pre-key': { '1': { public: 'a', private: 'b' } } } as never;

  beforeEach(() => jest.clearAllMocks());

  it.each([
    [true, 1],
    [false, 0],
  ])('pemilik lease = %s: kunci ditulis %i kali', async (owner, times) => {
    const { state, saveCreds } = await useBaileysAuthState(
      prisma,
      's1',
      undefined,
      () => Promise.resolve(owner),
    );

    await state.keys.set(keys);
    expect($transaction).toHaveBeenCalledTimes(times);
    expect(update).toHaveBeenCalledTimes(times);

    await saveCreds();
    expect(update).toHaveBeenCalledTimes(times * 2);
  });
});
