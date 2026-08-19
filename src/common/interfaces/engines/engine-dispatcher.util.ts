import { InternalServerErrorException } from '@nestjs/common';
import { Connector } from 'src/common/types/session.type';

/** Jalankan handler sesuai engine yang dipakai connector session */
export function dispatchByEngine<TResult>(
  connector: Connector,
  handlers: {
    baileys: () => Promise<TResult>;
    wwebjs: () => Promise<TResult>;
    wppconnect: () => Promise<TResult>;
  },
): Promise<TResult> {
  switch (connector.engine) {
    case 'baileys':
      return handlers.baileys();
    case 'wwebjs':
      return handlers.wwebjs();
    case 'wppconnect':
      return handlers.wppconnect();
    default:
      throw new InternalServerErrorException('Engine tidak dikenali');
  }
}
