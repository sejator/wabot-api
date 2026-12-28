import { jest } from '@jest/globals';
import type { WASocket } from 'baileys';
import { destroyAllListeners } from './baileys.util';

describe('destroyAllListeners', () => {
  const makeSock = (state: { isClosed: boolean; isClosing: boolean }) => {
    const removeAllListeners = jest.fn();
    // tiru Baileys: close() tidak pernah selesai kalau socket sudah tertutup
    const close = jest.fn(() =>
      state.isClosed ? new Promise<void>(() => {}) : Promise.resolve(),
    );
    const sock = {
      ev: { removeAllListeners },
      ws: { ...state, close },
    } as unknown as WASocket;
    return { sock, close, removeAllListeners };
  };

  it('tidak menggantung kalau socket sudah ditutup server', async () => {
    const { sock, close, removeAllListeners } = makeSock({
      isClosed: true,
      isClosing: false,
    });

    await destroyAllListeners(sock);

    expect(removeAllListeners).toHaveBeenCalledWith('connection.update');
    expect(close).not.toHaveBeenCalled();
  });

  it('menutup socket yang masih terbuka', async () => {
    const { sock, close } = makeSock({ isClosed: false, isClosing: false });

    await destroyAllListeners(sock);

    expect(close).toHaveBeenCalledTimes(1);
  });
});
