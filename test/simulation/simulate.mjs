/**
 * Simulasi Wabot API yang benar-benar berjalan, tanpa HP.
 *
 *   npm run build && npm run test:simulation
 *
 * Menjalankan Postgres dan Redis sementara (folder data dan port sendiri),
 * lalu dua instance Wabot API dari dist/. Database, Redis, dan .env milik
 * projek tidak dipakai, dan semuanya dihapus saat selesai.
 *
 * Kebutuhan: internet (QR berasal dari WhatsApp), Chrome, serta initdb,
 * pg_ctl, dan redis-server di PATH (atau lewat SIM_PG_BIN / SIM_REDIS_SERVER).
 * Opsi: SIM_ENGINES=baileys,wwebjs,wppconnect dan SIM_KEEP=1 (simpan log).
 */
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const dist = path.resolve(process.env.SIM_DIST || path.join(root, 'dist'));
const windows = process.platform === 'win32';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wabot-sim-'));
const adminKey = randomBytes(32).toString('hex');
const secret = randomBytes(32).toString('hex');
const engines = (process.env.SIM_ENGINES || 'baileys,wwebjs,wppconnect').split(
  ',',
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  if (typeof detail === 'object') detail = JSON.stringify(detail);
  console.log(`${ok ? 'LOLOS' : 'GAGAL'}  ${name}${ok ? '' : `  ${detail}`}`);
}

async function until(probe, ms, step = 200) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > end) return value;
    await sleep(step);
  }
}

/** Skenario yang error dicatat gagal tanpa menghentikan skenario lain */
async function scenario(name, body) {
  try {
    await body((label, ok, detail) => check(`${name}: ${label}`, ok, detail));
  } catch (err) {
    check(`${name}: selesai tanpa error`, false, err.stack);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------- layanan

const cleanups = [];

const pgBin = (name) =>
  process.env.SIM_PG_BIN ? path.join(process.env.SIM_PG_BIN, name) : name;

async function startPostgres(port) {
  const data = path.join(work, 'pg');
  await run(pgBin('initdb'), [
    ...['-D', data, '-U', 'sim', '-A', 'trust', '-E', 'UTF8'],
    '--no-locale',
    '--no-sync',
  ]);
  fs.appendFileSync(
    path.join(data, 'postgresql.conf'),
    `\nport = ${port}\nlisten_addresses = '127.0.0.1'\n` +
      `unix_socket_directories = ''\nfsync = off\n`,
  );
  const ctl = (...args) =>
    new Promise((resolve, reject) => {
      // stdio diabaikan: postgres mewarisi pipe dan membuat execFile menunggu
      spawn(pgBin('pg_ctl'), ['-D', data, '-w', ...args], { stdio: 'ignore' })
        .on('error', reject)
        .on('exit', (code) =>
          code ? reject(new Error(`pg_ctl ${args} gagal`)) : resolve(),
        );
    });
  cleanups.push(() => ctl('stop', '-m', 'immediate'));
  await ctl('start', '-l', path.join(work, 'postgres.log'));
}

function startRedis(port) {
  const child = spawn(
    process.env.SIM_REDIS_SERVER || 'redis-server',
    ['--port', port, '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { cwd: work, stdio: 'ignore' },
  );
  child.on('error', (err) => console.error(`redis-server: ${err.message}`));
  cleanups.push(() => child.kill('SIGKILL'));
  return child;
}

async function stopChild(child, signal) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill(signal);
  await exited;
}

/** Hanya variabel sistem yang diteruskan, jadi rahasia di shell tidak ikut */
const systemEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|user|appdata|localappdata|programfiles.*|programdata|lang|puppeteer_.*|chrome_path)$/i.test(
      key,
    ),
  ),
);

async function startApp(name, { databaseUrl, redisPort, preload, env }) {
  const port = await freePort();
  const cwd = path.join(work, name);
  fs.mkdirSync(cwd);
  fs.copyFileSync(
    path.join(root, 'package.json'),
    path.join(cwd, 'package.json'),
  );
  const log = fs.openSync(path.join(work, `${name}.log`), 'a');
  const child = spawn(
    process.execPath,
    [...(preload ? ['--require', preload] : []), path.join(dist, 'main.js')],
    {
      cwd,
      stdio: ['ignore', log, log],
      env: {
        ...systemEnv,
        // bukan development, karena mode itu melewati autentikasi
        NODE_ENV: 'production',
        APP_URL: `http://127.0.0.1:${port}`,
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        WABOT_API_KEY: adminKey,
        AUTH_STATE_ENCRYPTION_KEY: Buffer.from(adminKey.slice(0, 32)).toString(
          'base64',
        ),
        WABOT_SESSION_PATH: path.join(cwd, 'auth'),
        WABOT_PUPPETEER_HEADLESS: 'true',
        WS_AUTH_REQUIRED: 'true',
        RATE_LIMIT_PER_MINUTE: '100000',
        DELAY_RESTART: '1',
        QRCODE_TERMINAL: 'false',
        QRCODE_TIME_OUT: '60',
        QRCODE_MAX_RETRY: '1',
        ...env,
      },
    },
  );
  cleanups.push(async () => {
    if (child.exitCode !== null) return;
    // sekalian Chrome yang mungkin tertinggal
    if (windows) {
      await run('taskkill', ['/PID', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGTERM');
      await until(() => child.exitCode !== null, 10_000);
      child.kill('SIGKILL');
    }
  });

  const api = async (method, url, body, key = adminKey) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const json = await res.json();
    return { status: res.status, data: json.data, message: json.message };
  };

  const ready = await until(async () => {
    if (child.exitCode !== null) throw new Error(`instance ${name} berhenti`);
    return fetch(`http://127.0.0.1:${port}/health`).then(
      (res) => res.ok,
      () => false,
    );
  }, 60_000);
  if (!ready) throw new Error(`instance ${name} tidak siap`);
  return { name, port, api };
}

/** Penerima webhook; memeriksa signature dan bisa pura-pura gagal */
async function startReceiver() {
  const received = [];
  /** session_id -> sisa jawaban 500 */
  const failures = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const { data } = JSON.parse(raw);
      const left = failures.get(data.session_id) ?? 0;
      if (left > 0) failures.set(data.session_id, left - 1);
      received.push({
        event: req.headers['x-webhook-event'],
        sessionId: data.session_id,
        signed:
          req.headers['x-webhook-signature'] ===
          createHmac('sha256', secret).update(raw).digest('hex'),
        failed: left > 0,
      });
      res.writeHead(left > 0 ? 500 : 200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/webhook`,
    failNext: (id, times) => failures.set(id, times),
    find: (id, event) =>
      received.filter((w) => w.sessionId === id && w.event === event),
  };
}

/** Jumlah proses Chrome milik satu session */
async function countBrowsers(sessionId) {
  const { stdout } = windows
    ? await run('powershell', [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "Name like \'chrom%\'" | ' +
          'ForEach-Object CommandLine',
      ])
    : await run('ps', ['-eo', 'args'], { maxBuffer: 1e7 });
  return stdout
    .split('\n')
    .filter((line) => /chrom/i.test(line) && line.includes(sessionId)).length;
}

// ---------------------------------------------------------------- skenario

async function main() {
  if (!fs.existsSync(path.join(dist, 'main.js'))) {
    throw new Error('dist/ belum ada, jalankan: npm run build');
  }

  const [pgPort, redisPort] = [await freePort(), await freePort()];
  const databaseUrl = `postgresql://sim@127.0.0.1:${pgPort}/postgres?schema=public&connection_limit=20`;
  let redisServer = startRedis(redisPort);
  await startPostgres(pgPort);

  // disalin ke folder sementara supaya Prisma tidak menemukan .env projek
  fs.cpSync(path.join(root, 'prisma'), path.join(work, 'prisma'), {
    recursive: true,
    filter: (file) => !path.basename(file).startsWith('.env'),
  });
  await run(
    process.execPath,
    [
      path.join(root, 'node_modules/prisma/build/index.js'),
      ...['migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
    ],
    { cwd: work, env: { ...systemEnv, DATABASE_URL: databaseUrl } },
  );

  const { PrismaClient } = require(path.join(root, 'generated/prisma'));
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  cleanups.push(() => prisma.$disconnect());
  const Redis = require('ioredis').default;
  const redis = new Redis(redisPort, '127.0.0.1', { protocol: 2 });
  redis.on('error', () => {});
  cleanups.push(() => redis.disconnect());

  const receiver = await startReceiver();
  const blockLog = path.join(work, 'blocked.log');
  fs.writeFileSync(blockLog, '');
  const shared = { databaseUrl, redisPort };
  const [a, b] = await Promise.all([
    startApp('a', shared),
    startApp('b', {
      ...shared,
      preload: path.join(here, 'block-whatsapp.cjs'),
      env: { SIM_BLOCK_LOG: blockLog },
    }),
  ]);
  console.log(`Instance A dan B siap, log di ${work}\n`);

  const createSession = async (name, engine, attributes = {}) => {
    const res = await a.api('POST', '/sessions', {
      name,
      engine,
      attributes: {
        webhook_url: receiver.url,
        webhook_secret: secret,
        ...attributes,
      },
    });
    if (res.status !== 201) throw new Error(`create ${name}: ${res.message}`);
    return res.data;
  };
  const leaseOwner = (id) => redis.get(`wa:session-lease:${id}`);
  /** `connected` dari setiap endpoint yang mengembalikannya */
  const connectedOn = async (app, { id, name, engine }) => ({
    list: (await app.api('GET', '/sessions')).data.find((s) => s.id === id)
      .connected,
    find: (await app.api('GET', `/sessions?name=${name}`)).data.connected,
    status: (await app.api('GET', `/sessions/${id}/status`)).data.connected,
    update: (await app.api('PUT', `/sessions/${id}`, {})).data.connected,
    create: (await app.api('POST', '/sessions', { name, engine })).data
      .connected,
  });
  const all = (values, expected) =>
    Object.values(values).every((value) => value === expected);

  await scenario('Autentikasi', async (ok) => {
    const res = await a.api('GET', '/sessions', undefined, 'salah');
    ok('key salah ditolak 401', res.status === 401, res.status);
  });

  const deleteWhileQr = (engine) =>
    scenario(`DELETE saat menunggu QR [${engine}]`, async (ok) => {
      const session = await createSession(`qr-${engine}`, engine);
      const { id } = session;

      const events = [];
      const token = (await a.api('POST', `/sessions/${id}/ws-token`, {})).data
        .token;
      const WebSocket = require('ws');
      const ws = new WebSocket(`ws://127.0.0.1:${a.port}/ws?token=${token}`);
      ws.on('message', (raw) => events.push(JSON.parse(String(raw)).event));
      cleanups.push(() => ws.terminate());
      await new Promise((resolve, reject) =>
        ws.once('open', resolve).once('error', reject),
      );
      await sleep(500);
      ws.send(JSON.stringify({ event: 'session.subscribe' }));

      const connect = await a.api('POST', `/sessions/${id}/connect`);
      ok(
        'connect menghasilkan QR',
        connect.data?.status === 'qr_generated',
        JSON.stringify(connect).slice(0, 300),
      );
      ok(
        '/qr 200 sebelum dihentikan',
        (await a.api('GET', `/sessions/${id}/qr`)).status === 200,
      );
      const active = () =>
        engine === 'baileys' ? leaseOwner(id) : countBrowsers(id);
      ok('koneksi aktif sebelum dihentikan', await active());

      const stopped = await a.api('DELETE', `/sessions/${id}`);
      ok('DELETE 200', stopped.status === 200, JSON.stringify(stopped));
      const qr = await until(
        async () => (await a.api('GET', `/sessions/${id}/qr`)).status === 404,
        2000,
      );
      ok('/qr 404 setelah dihentikan', qr);
      ok(
        engine === 'baileys' ? 'lease dilepas' : 'browser ditutup',
        await until(async () => !(await active()), 10_000, 1000),
      );

      const event = 'session.disconnected';
      const hooks = await until(() => {
        const found = receiver.find(id, event);
        return found.length > 0 && found;
      }, 5000);
      ok(
        'webhook session.disconnected bertanda tangan sah',
        hooks?.[0]?.signed,
      );
      ok('WebSocket session.disconnected', events.includes(event), events);

      const count = receiver.find(id, 'session.qr_generated').length;
      await sleep(12_000);
      ok(
        'tidak hidup lagi setelah 12 detik',
        !(await active()) &&
          receiver.find(id, 'session.qr_generated').length === count,
      );
    });

  const opening = (engine) =>
    scenario(`open tanpa menunggu QR [${engine}]`, async (ok) => {
      const { id, name } = await createSession(`open-${engine}`, engine);
      const open = () => a.api('POST', `/sessions/${id}/open`);
      const pending = (res) =>
        res.status === 202 &&
        JSON.stringify(res.data) ===
          JSON.stringify({ session_id: id, name, status: 'pending' });
      const qrCount = () => receiver.find(id, 'session.qr_generated').length;

      const first = await Promise.all([open(), open()]);
      ok('dua open bersamaan dibalas 202', first.every(pending), first);
      ok('dibalas sebelum QR siap', qrCount() === 0);
      ok('QR dikirim lewat webhook', await until(qrCount, 60_000));

      const qr = () => a.api('GET', `/sessions/${id}/qr`);
      const before = await qr();
      const again = await open();
      ok('open saat QR tampil dibalas 202', pending(again), again);
      await sleep(5000);
      const after = await qr();
      ok(
        'QR tidak diganti',
        before.status === 200 &&
          before.data.qrCodeUrl === after.data?.qrCodeUrl &&
          qrCount() === 1,
        `${before.status} ${after.status} qr=${qrCount()}`,
      );
      ok(
        'tidak ada session.error',
        receiver.find(id, 'session.error').length === 0,
      );
      if (engine === 'baileys') {
        const other = await b.api('POST', `/sessions/${id}/open`);
        ok('open lewat instance lain 409', other.status === 409, other);
      }
      await a.api('DELETE', `/sessions/${id}`);
    });

  const reconnecting = () =>
    scenario('Reconnect Baileys dan dua instance', async (ok) => {
      const session = await createSession('reconnect', 'baileys');
      const { id } = session;
      const attempts = () =>
        fs.readFileSync(blockLog, 'utf8').split('\n').length - 1;

      const connect = await b.api('POST', `/sessions/${id}/connect`);
      ok(
        'koneksi B terputus lalu reconnect',
        connect.data?.status === 'disconnected',
        JSON.stringify(connect),
      );
      ok(
        'B mencoba lagi sendiri',
        await until(() => attempts() >= 2, 20_000),
        attempts(),
      );
      ok('lease tetap dipegang selama reconnect', await leaseOwner(id));

      // seolah-olah pernah login
      await prisma.session.update({ where: { id }, data: { connected: true } });
      const own = await connectedOn(b, session);
      ok('B: connected false di semua endpoint', all(own, false), own);
      const other = await connectedOn(a, session);
      ok('A: ikut DB karena dipegang B', all(other, true), other);
      const [qrB, qrA] = await Promise.all([
        b.api('GET', `/sessions/${id}/qr`),
        a.api('GET', `/sessions/${id}/qr`),
      ]);
      ok('/qr di B 404, di A 400', qrB.status === 404 && qrA.status === 400);

      const refused = await a.api('DELETE', `/sessions/${id}`);
      const row = await prisma.session.findUnique({ where: { id } });
      ok('DELETE lewat A ditolak 409', refused.status === 409, refused.status);
      ok('data tidak berubah setelah 409', row.connected);

      receiver.failNext(id, 2);
      const stopped = await b.api('DELETE', `/sessions/${id}`);
      ok('DELETE lewat B 200', stopped.status === 200, stopped.message);
      ok('lease dilepas', !(await leaseOwner(id)));
      const after = await prisma.session.findUnique({ where: { id } });
      ok(
        'connected dan auth_state dibersihkan',
        !after.connected && after.auth_state === null,
      );

      const before = attempts();
      const hooks = await until(() => {
        const found = receiver.find(id, 'session.disconnected');
        return found.some((w) => !w.failed) && found;
      }, 15_000);
      ok(
        'webhook yang dijawab 500 dua kali dikirim ulang sampai berhasil',
        hooks && hooks.length === 3 && hooks.every((w) => w.signed),
        JSON.stringify(hooks),
      );
      await sleep(20_000);
      ok(
        'tidak ada percobaan reconnect lagi',
        attempts() === before && !(await leaseOwner(id)),
        `${before} -> ${attempts()}`,
      );
    });

  const stale = (engine) =>
    scenario(`Sisa 440 [${engine}]`, async (ok) => {
      const session = await createSession(`stale-${engine}`, engine);
      const { id } = session;
      await prisma.session.update({
        where: { id },
        data: { connected: true, auth_state: { palsu: true } },
      });
      await prisma.authKey.create({
        data: { session_id: id, category: 'session', key_id: '1', value: {} },
      });

      const values = await connectedOn(a, session);
      ok('connected false di semua endpoint', all(values, false), values);
      const stopped = await a.api('DELETE', `/sessions/${id}`);
      ok('DELETE 200', stopped.status === 200, stopped.message);
      const row = await prisma.session.findUnique({ where: { id } });
      const keys = await prisma.authKey.count({ where: { session_id: id } });
      ok(
        'auth dibersihkan, data session tetap ada',
        row && !row.connected && row.auth_state === null && keys === 0,
        JSON.stringify({ row, keys }),
      );
      ok('lease dilepas', !(await leaseOwner(id)));
    });

  const quota = () =>
    scenario('Kuota paralel (DB-003)', async (ok) => {
      // pengiriman pesan butuh login, jadi service dari dist dipakai langsung
      const { SessionsService } = require(
        path.join(dist, 'modules/sessions/sessions.service.js'),
      );
      const service = new SessionsService(prisma, { get: () => null });

      const { id } = await createSession('kuota', 'baileys', { quota: 500 });
      const [consumed, updates] = await Promise.all([
        Promise.all(
          Array.from({ length: 200 }, () => service.consumeQuota(id)),
        ),
        Promise.all(
          Array.from({ length: 40 }, (_, i) =>
            (i % 2 ? a : b).api('PUT', `/sessions/${id}`, {
              attributes: { message_delay: i + 1 },
            }),
          ),
        ),
      ]);
      const { attributes } = await prisma.session.findUnique({ where: { id } });
      ok(
        '200 potongan dan 40 update tidak saling menimpa',
        consumed.every(Boolean) &&
          updates.every((res) => res.status === 200) &&
          attributes.quota === 300 &&
          attributes.webhook_url === receiver.url &&
          attributes.webhook_secret === secret &&
          attributes.message_delay >= 1,
        `quota=${attributes.quota}`,
      );

      await a.api('POST', '/sessions', {
        name: 'kuota',
        engine: 'baileys',
        attributes: { message_delay: 99 },
      });
      const merged = await prisma.session.findUnique({ where: { id } });
      ok(
        'POST sebagian tidak menghapus atribut lain',
        merged.attributes.message_delay === 99 &&
          merged.attributes.quota === 300 &&
          merged.attributes.webhook_url === receiver.url &&
          merged.attributes.webhook_secret === secret,
        merged.attributes,
      );
      await a.api('PUT', `/sessions/${id}`, { attributes: { quota: null } });
      const unlimited = await prisma.session.findUnique({ where: { id } });
      ok(
        'quota null disimpan sebagai tanpa batas',
        unlimited.attributes.quota === null,
        unlimited.attributes,
      );

      const small = await createSession('kuota-habis', 'baileys', {
        quota: 50,
      });
      const settled = await Promise.allSettled(
        Array.from({ length: 100 }, () => service.consumeQuota(small.id)),
      );
      const success = settled.filter((r) => r.status === 'fulfilled').length;
      const row = await prisma.session.findUnique({ where: { id: small.id } });
      ok(
        'kuota 50 hanya terpakai 50 kali',
        success === 50 && row.attributes.quota === 0,
        `berhasil=${success} quota=${row.attributes.quota}`,
      );
    });

  await quota();
  await Promise.all([
    ...engines.map(deleteWhileQr),
    reconnecting(),
    stale('baileys'),
    stale('wwebjs'),
  ]);
  // terpisah, supaya browser yang dibuka bersamaan tidak terlalu banyak
  await Promise.all(engines.map(opening));

  // terakhir dan sendirian, karena mematikan Redis untuk semua skenario
  if (engines.includes('baileys')) {
    await scenario('Redis mati saat menunggu QR [baileys]', async (ok) => {
      const { id } = await createSession('redis-mati', 'baileys');
      const connect = await a.api('POST', `/sessions/${id}/connect`);
      ok(
        'connect menghasilkan QR',
        connect.data?.status === 'qr_generated',
        JSON.stringify(connect).slice(0, 300),
      );
      await stopChild(redisServer, 'SIGKILL');
      await sleep(500);

      const stopped = await a.api('DELETE', `/sessions/${id}`);
      ok('DELETE 200', stopped.status === 200, JSON.stringify(stopped));

      const open = await a.api('POST', `/sessions/${id}/open`);
      ok(
        'open 503 dengan pesan untuk klien',
        open.status === 503 && open.message?.startsWith('Layanan'),
        open,
      );

      // koneksi yang masih hidup akan mengambil lagi lease tiap 10 detik
      redisServer = startRedis(redisPort);
      ok(
        'Redis hidup lagi',
        await until(
          () => redis.status === 'ready' && redis.ping().catch(() => false),
          15_000,
        ),
      );
      await sleep(13_000);
      ok('lease tidak diambil lagi', (await leaseOwner(id)) === null);
    });
  }
}

let fatal;
const interrupted = new Promise((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => reject(new Error(`dihentikan ${signal}`)));
  }
});
// logger aplikasi menulis ke cwd/logs
process.chdir(work);
try {
  await Promise.race([main(), interrupted]);
} catch (err) {
  fatal = err;
  console.error(err);
}

for (const cleanup of cleanups.reverse()) {
  try {
    await cleanup();
  } catch (err) {
    console.error(`Pembersihan: ${err.message}`);
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(
  `\n${results.length - failed} lolos, ${failed} gagal${fatal ? ', berhenti karena error' : ''}`,
);
process.chdir(root);
if (process.env.SIM_KEEP || failed || fatal) {
  console.log(`Log disimpan di ${work}`);
} else {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10 });
}
process.exit(failed || fatal ? 1 : 0);
