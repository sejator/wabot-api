import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateSessionDto } from './create-session.dto';
import { UpdateSessionDto } from './update-session.dto';

describe.each([
  ['CreateSessionDto', CreateSessionDto],
  ['UpdateSessionDto', UpdateSessionDto],
])('%s webhook_secret', (_name, Dto) => {
  const errorsFor = (attributes?: Record<string, unknown>) =>
    validate(
      plainToInstance(Dto as typeof CreateSessionDto, {
        name: 'dev1',
        engine: 'baileys',
        attributes,
      }),
    );

  it.each(['', 'x'.repeat(31)])('menolak "%s"', async (webhook_secret) => {
    const [error] = await errorsFor({ webhook_secret });
    expect(error.children?.[0].constraints).toEqual({
      minLength: 'webhook_secret minimal 32 karakter',
    });
  });

  it('menerima 32 karakter atau tidak dikirim', async () => {
    expect(await errorsFor({ webhook_secret: 'x'.repeat(32) })).toEqual([]);
    expect(await errorsFor({ quota: 1 })).toEqual([]);
    expect(await errorsFor()).toEqual([]);
  });
});
