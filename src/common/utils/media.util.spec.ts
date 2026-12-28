import 'reflect-metadata';
import axios from 'axios';
import { createServer, RequestListener, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { downloadMedia, isPublicAddress, toDataUri } from './media.util';
import { CreateDocumentMessageDto } from 'src/modules/messages/dto';

describe('media.util', () => {
  const env = { ...process.env };
  let server: Server;
  let port: number;
  let hits: string[];

  const handler: RequestListener = (req, res) => {
    hits.push(req.url ?? '');
    const redirect = (to: string) => res.writeHead(302, { location: to }).end();
    switch (req.url) {
      case '/a%20b.png':
        return res.writeHead(200, { 'content-type': 'image/png' }).end('isi');
      case '/generik.jpg':
        return res
          .writeHead(200, { 'content-type': 'application/octet-stream' })
          .end('isi');
      case '/besar':
        return res.end(Buffer.alloc(2 * 1024 * 1024));
      case '/lambat':
        res.write('x');
        return;
      case '/ke-ip':
        return redirect(`http://127.0.0.2:${port}/rahasia`);
      case '/ke-dns':
        return redirect(`http://localhost:${port}/rahasia`);
      case '/ke-file':
        return redirect('file:///etc/passwd');
      default:
        return res.end('rahasia');
    }
  };

  beforeAll(async () => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
    process.env = env;
  });

  beforeEach(() => {
    hits = [];
    process.env.MEDIA_ALLOWED_HOSTS = '127.0.0.1';
    process.env.MEDIA_MAX_SIZE_MB = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT = '0.3';
  });

  const get = (path: string, kind?: 'image') =>
    downloadMedia(`http://127.0.0.1:${port}${path}`, kind);

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.31.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fd00::1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'bukan-ip',
  ])('alamat non-publik: %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])(
    'alamat publik: %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );

  it('mengunduh dari host yang diizinkan', async () => {
    const media = await get('/a%20b.png');

    expect(media).toEqual({
      buffer: Buffer.from('isi'),
      mimetype: 'image/png',
      filename: 'a b.png',
    });
    expect(toDataUri(media)).toBe('data:image/png;base64,aXNp');
  });

  it('mengunduh lewat nama host yang diizinkan (jalur DNS)', async () => {
    process.env.MEDIA_ALLOWED_HOSTS = 'contoh.id, LOCALHOST';

    const media = await downloadMedia(`http://localhost:${port}/a%20b.png`);
    expect(media.buffer.toString()).toBe('isi');
  });

  it('memakai ekstensi URL kalau Content-Type generik', async () => {
    expect((await get('/generik.jpg', 'image')).mimetype).toBe('image/jpeg');
  });

  it.each([
    ['IP privat', () => `http://127.0.0.2:${port}/`],
    ['IPv6 loopback', () => `http://[::1]:${port}/`],
    ['IPv4 bentuk desimal', () => `http://2130706434:${port}/`],
    ['nama yang mengarah ke IP privat', () => `http://localhost:${port}/`],
  ])('menolak %s tanpa mengirim request', async (_name, url) => {
    await expect(downloadMedia(url())).rejects.toThrow('tidak diizinkan');
    expect(hits).toEqual([]);
  });

  it('tidak memakai ulang koneksi keep-alive milik request lain', async () => {
    const url = `http://localhost:${port}/webhook`;
    await axios.get(url);
    hits = [];

    await expect(downloadMedia(url)).rejects.toThrow('tidak diizinkan');
    expect(hits).toEqual([]);
  });

  it.each(['/ke-ip', '/ke-dns', '/ke-file'])(
    'menolak redirect %s',
    async (path) => {
      await expect(get(path)).rejects.toThrow('Gagal mengunduh media');
      expect(hits).toEqual([path]);
    },
  );

  it('menolak file melebihi batas ukuran', async () => {
    await expect(get('/besar')).rejects.toThrow('maxContentLength');
  });

  it('menghentikan unduhan yang tidak kunjung selesai', async () => {
    await expect(get('/lambat')).rejects.toThrow('batas waktu 0.3 detik');
  });

  it.each([
    ['https://contoh.com/a.pdf', true],
    ['http://contoh.com/a.pdf', true],
    ['contoh.com/a.pdf', false],
    ['package.json', false],
    ['a.bc/../.env', false],
    ['ftp://contoh.com/a.pdf', false],
    ['file:///etc/passwd', false],
  ])('DTO %s valid: %s', async (document, valid) => {
    const dto = plainToInstance(CreateDocumentMessageDto, {
      session_id: 's1',
      phone: '08123',
      document,
    });
    expect((await validate(dto)).length === 0).toBe(valid);
  });
});
