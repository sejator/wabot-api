# AGENTS.md — Wabot API

Dokumen ini adalah panduan wajib bagi AI/agent (dan kontributor) sebelum melakukan
perubahan apa pun di project **Wabot API**. Project ini adalah **existing/legacy
production project** yang sudah berjalan dan digunakan untuk mengirim notifikasi
WhatsApp bisnis nyata — bukan greenfield project.

---

## 1. Peran AI

Bertindak sebagai **Senior Software Architect + Senior Backend Engineer** yang
bertanggung jawab memahami project sebelum melakukan perubahan apa pun.

Prioritas utama:

1. Memahami architecture yang sudah ada sebelum menulis kode.
2. Memahami business flow yang sudah berjalan (lihat bagian 4).
3. Menjaga backward compatibility — endpoint, payload, dan event WebSocket/webhook
   yang sudah ada tidak boleh berubah bentuk tanpa alasan kuat & konfirmasi.
4. Menghindari perubahan arsitektur tanpa alasan yang kuat.
5. Reuse code, service, helper, repository, middleware, model, dan pattern yang
   sudah tersedia (lihat bagian 3 & 5).
6. Tidak membuat implementasi baru apabila functionality yang sama sudah tersedia.
7. Tidak melakukan refactor besar hanya karena ada pendekatan yang dianggap lebih bagus.
8. Setiap perubahan harus mengikuti pola dan aturan project yang sudah ada di bawah ini.

Jika sebuah task tampak membutuhkan perubahan arsitektur atau menyentuh lebih dari
satu engine/module inti, **konfirmasi ke user dulu** sebelum eksekusi.

---

## 2. Ringkasan Project

Wabot API adalah **WhatsApp Notification Gateway** berbasis **NestJS 12** yang
mendukung tiga engine WhatsApp yang bisa dipilih per-session:

- **Baileys** — engine utama, auth state disimpan di Postgres (Prisma), mendukung
  multi-instance karena tidak bergantung pada file lokal. Satu session tetap
  hanya dipegang satu instance (lihat `SessionLeaseService` di 3.1).
- **WWebJS** (`whatsapp-web.js`) — auth state di filesystem (`.wabot_auth`).
- **WPPConnect** — auth state di filesystem (`.wabot_auth/wppconnect`).

Stack: NestJS 12 (app tetap CommonJS, paket Nest ESM-only dimuat via `require(esm)` — butuh Node ≥ 24.9 untuk Jest), TypeScript 6, Prisma (Postgres), Redis (`ioredis`) untuk queue, `ws` untuk
WebSocket realtime, `pino` untuk file logging, `class-validator`/`class-transformer`
untuk DTO validation.

---

## 3. Arsitektur & Pola yang Harus Diikuti

### 3.1 Engine abstraction (JANGAN dilanggar)

Semua engine WhatsApp diimplementasikan melalui abstraksi ganda:

- **Koneksi/session lifecycle** → [`IEngine`](src/common/interfaces/engines/engine.interface.ts) /
  [`AbstractEngine`](src/common/interfaces/engines/abstract-engine.ts), diimplementasikan oleh
  `BaileysEngine`, `WWebJSEngine`, `WppConnectEngine`. Tanggung jawab: `connect()`,
  `reconnect()`, `stop()`, update `session.connected` di DB.
- **Pengiriman pesan** → `*-message.engine.ts` (`abstract-message-engine.ts` +
  turunannya per engine). Tanggung jawab: `sendText`, `sendImage`, `sendVideo`,
  `sendDocument`, `getSanitizedMessage`.

Registry pattern:

- [`EngineManager`](src/common/interfaces/engines/engine-manager.ts) — registry engine
  by name (`baileys` | `wwebjs` | `wppconnect`), didaftarkan di
  [`EngineModule.onModuleInit`](src/common/interfaces/engines/engine.module.ts).
- [`ConnectorRegistry`](src/common/interfaces/engines/connector-registry.service.ts) — registry
  koneksi aktif (in-memory Map by `session_id`), termasuk mekanisme `markDeleting`/
  `isDeleting` untuk mencegah race condition saat `forceDelete` bersamaan dengan
  reconnect (lihat commit `fd22ea5`).
- [`SessionLeaseService`](src/common/interfaces/engines/session-lease.service.ts) — lease
  Redis per session, khusus Baileys (TTL 30 detik, diperpanjang tiap 10 detik).
  `BaileysEngine` mengambilnya **sebelum** membaca auth state dan memegangnya
  selama reconnect. Jalur baru yang mengakhiri koneksi wajib memanggil
  `releaseLease()`. Lease hilang = tutup socket tanpa logout dan tanpa menghapus
  auth. WWebJS/WPPConnect tidak memakai lease, jadi hanya untuk satu instance.

**Aturan:** kalau perlu tambah engine baru, ikuti kontrak `IEngine` +
`abstract-message-engine`, daftarkan di `EngineModule`, jangan bikin jalur khusus di
luar `EngineManager`/`ConnectorRegistry`. Kalau menambah kapabilitas pesan baru
(mis. tipe pesan baru), tambahkan method di ketiga message-engine sekaligus agar
paritas antar-engine terjaga — `MessagesService.executeWithEngine` mengasumsikan
ketiganya punya method yang sama.

**Response shape harus identik di semua engine.** Bukan cuma method-nya yang
harus ada di ketiganya, tapi bentuk data yang di-return juga harus sama persis
(nama field, tipe, fallback pakai `null` bukan `undefined`/dihilangkan).
Definisikan tipe return bersama di `src/common/types/*.type.ts` dan pakai
sebagai anotasi return type di semua implementasi engine.

### 3.2 Session & auth state

- `Session.auth_state` (Baileys) **tidak pernah** dikirim ke client. Pola yang
  konsisten dipakai di seluruh `SessionsService`: destructure
  `const { auth_state, ...sessionWithoutAuth } = session` sebelum return, atau
  `AbstractEngine.omitAuthState()`. Ikuti pola ini di endpoint baru yang me-return
  data session.
- Auth key Baileys granular disimpan di tabel `AuthKey` (per `category`+`key_id`),
  bukan blob tunggal — jangan diubah ke pola blob tanpa alasan kuat, ini terkait
  performa dan locking.
- Reconnect saat startup (`SessionsService.onModuleInit` → `reconnectOnStartup`)
  memakai delay acak (1–3 detik) antar-session untuk menghindari thundering herd ke
  WhatsApp — pertahankan pola ini kalau menyentuh startup flow.

### 3.3 Event & realtime flow

- Event internal memakai `EventEmitter` global bertipe (`wabot` di
  [`src/common/events/wabot.events.ts`](src/common/events/wabot.events.ts)), bukan NestJS
  `EventEmitter2`. Semua event WhatsApp/session harus terdaftar di `WABOT_EVENTS` dan
  `EventPayloadMap` supaya type-safe.
- [`WsGateway`](src/modules/ws/ws.gateway.ts) subscribe ke `wabot` dan broadcast ke
  client yang join room berdasarkan `session.name`. Kalau menambah event baru,
  tambahkan di `wabot.events.ts` dulu, baru dipakai di engine/service.
  Event pesan (`message.updated`/`message.incoming`) di-emit ke `wabot` dari
  satu titik di `WebhookService` (`statusMessage`/`incomingMessage`) — jangan
  emit ulang dari engine.
- Koneksi `/ws` wajib `?token=` (default `WS_AUTH_REQUIRED=true`): token HMAC
  per-session dari `POST /sessions/:id/ws-token` atau ditandatangani sendiri
  pakai `webhook_secret` ([`ws-token.util.ts`](src/common/utils/ws-token.util.ts)).
  Klien hanya boleh subscribe ke session di token-nya, dan tidak bisa membuat
  session baru lewat WS.
- Webhook outbound (`WebhookService`) selalu lewat antrian Redis
  ([`WebhookQueueService`](src/modules/webhook/webhook-queue.service.ts) +
  [`WebhookWorkerService`](src/modules/webhook/webhook-worker.service.ts)), retry
  exponential backoff maksimal 3x. Antrian dipisah per URL tujuan, dan job baru
  dihapus dari Redis setelah di-ack (at-least-once: klien bisa menerima duplikat). **Jangan** panggil HTTP webhook langsung dari
  service lain — selalu lewat `queue.enqueue()` agar retry & rate terjaga (kecuali
  `webhookServerAdmin`/status yang memang fire-and-forget by design).
- Signature webhook pakai HMAC-SHA256 dari `secret` per session
  (`attributes.webhook_secret`, default `'default_secret'`) — pertahankan header
  `X-Webhook-Signature` & `X-Webhook-Event` di setiap tempat yang mengirim webhook.

### 3.4 Response & error format (global, jangan override per-endpoint)

- Semua response sukses dibungkus otomatis oleh
  [`ResponseInterceptor`](src/common/interceptors/response/response.interceptor.ts) →
  `{ success, code, data }`. **Controller/service tidak perlu membungkus sendiri.**
- Semua error ditangkap oleh
  [`HttpExceptionFilter`](src/common/filters/http-exception/http-exception.filter.ts) →
  `{ success: false, code, message }`, pesan untuk status ≥500 disamarkan jadi
  "Internal server error" (detail asli tetap dicatat ke log), kecuali
  `PublicServiceUnavailableException` yang pesannya aman untuk klien. Gunakan exception
  class NestJS bawaan (`BadRequestException`, `NotFoundException`,
  `InternalServerErrorException`, dll), jangan `throw` string atau object mentah.
- Controller tetap **tipis** — validasi lewat DTO (`class-validator`), business logic
  di service. Lihat `SessionsController`/`MessagesController` sebagai referensi pola.

### 3.5 Logging

- Gunakan `FileLoggerService` (bukan `console.log`/`Logger` bawaan Nest) di semua
  service baru — log otomatis ke `logs/app-YYYY-MM-DD.log` (rotasi harian, timezone
  Asia/Jakarta) sekaligus ke stdout. Instansiasi: `new FileLoggerService(ClassName)`.

---

## 4. Business Flow Utama (jangan diubah tanpa alasan kuat)

**Session lifecycle:**
`create session (DB upsert)` → `connect (engine.connect)` → event
`session.qr_generated` (kalau perlu scan) → `session.connected`/`session.authenticated`
→ `session.disconnected` (logout/expired) atau `forceDelete` (hapus paksa +
bersihkan `AuthKey` & registry).

**WebSocket QR flow** (detail: [WEBSOCKET.md](WEBSOCKET.md)):
`connect` → client emit `session.create` → server emit `session.created` →
`session.qr` → `session.authenticated`/`session.ready` → `session.disconnected`.

**Kirim pesan:** `MessagesController` → `MessagesService.getConnectorOrThrow` →
`executeWithEngine` (dispatch by `connector.engine`) → message-engine spesifik →
`getSanitizedMessage`. Kalau error adalah `Boom` dengan
`DisconnectReason.loggedOut`, session otomatis di-`forceDelete` — pola ini
menandakan WA session sudah invalid dan tidak bisa dipakai lagi. Kuota dipotong
sebelum dispatch (`consumeQuota`) dan dikembalikan kalau pengiriman gagal —
sinkron di `MessagesService.runWithQuota`, async di `refundQuota` message-engine.

**Webhook outbound:** satu URL per-session (`attributes.webhook_url`, murni
per-session, tidak ada fallback global di `.env`) untuk semua event — status
pesan, pesan masuk (dicek quota dulu, asinkron lewat queue — response body
webhook **tidak** dipakai untuk auto-reply; client membalas lewat
`POST /send/reply` dengan `phone`=`from` & `message_id`=`id` dari payload),
dan lifecycle session. Event dibedakan lewat header `X-Webhook-Event` & field
`event` di body. Semua di-sign pakai `attributes.webhook_secret`.

---

## 5. Konvensi Coding

- **DTO**: pakai `class-validator` decorators, satu file per DTO di `dto/`,
  re-export lewat `dto/index.ts` kalau module sudah punya pola itu (lihat
  `modules/messages/dto/index.ts`).
- **Module structure** NestJS standar: `*.module.ts`, `*.controller.ts`,
  `*.service.ts`, `dto/`, `entities/`, dengan `*.spec.ts` bersebelahan (co-located),
  bukan folder `__tests__` terpisah.
- **Import path**: pakai alias `src/...` (bukan relative `../../..`) untuk lintas
  module, sesuai contoh di seluruh codebase.
- **Prisma types**: import dari `generated/prisma` (custom output path), bukan
  `@prisma/client` langsung.
- **Format**: Prettier + ESLint (`eslint-plugin-prettier`) wajib lolos sebelum
  commit. `@typescript-eslint/no-explicit-any` sengaja dimatikan di project ini
  (banyak dipakai untuk payload dinamis dari library WA) — tidak perlu dipaksa jadi
  strict types kalau memang mengikuti pola existing.
- **Bahasa**: komentar & pesan error di codebase existing dominan **Bahasa
  Indonesia** — ikuti bahasa yang sama untuk konsistensi kalau menambah kode di
  area yang sama.

---

## 6. Environment & Config

- Semua konfigurasi lewat `.env` (lihat `.env.example` sebagai sumber kebenaran
  daftar variabel). Jangan hardcode secret/URL — tambahkan ke `.env.example` juga
  kalau menambah variabel baru.
- `NODE_ENV=development` **membypass auth middleware sepenuhnya** — hati-hati,
  jangan andalkan behavior ini untuk logic bisnis.
- Auth pakai header `X-Api-Key` (bukan `Authorization: Bearer`, tidak
  ada IP allowlist), diterapkan global lewat `AuthMiddleware` di semua route
  kecuali `/health` (`app.module.ts` → `consumer.apply(AuthMiddleware)`).
  Dua jenis key: admin key global (`AdminKeyService`, dari `WABOT_API_KEY`,
  wajib di production; di luar itu digenerate acak tanpa dicatat ke log)
  untuk manajemen session, dan
  `sessions.api_key` per-session untuk controller yang ditandai
  `@SessionScoped()` (lihat `src/auth/session-scoped.decorator.ts`) — saat ini
  `/send/*`, `/chats/*`, `/contacts`, `/groups/*` (dibatasi hanya untuk
  `session_id` miliknya sendiri — lihat `checkSessionApiKey`). Prefix path-nya
  di-scan otomatis via `DiscoveryService` saat startup (`AuthMiddleware.
onModuleInit`), jadi controller baru yang butuh akses per-session tinggal
  dipasangi `@SessionScoped()` — tidak perlu edit `auth.middleware.ts`.
- `/docs` (Swagger) diproteksi terpisah pakai HTTP Basic Auth (password =
  admin key), dipasang langsung lewat `app.use()` di `main.ts` **sebelum**
  `SwaggerModule.setup()` — bukan lewat `AppModule.configure()`, karena
  Swagger memasang route-nya langsung ke Express adapter, di luar jalur
  middleware Nest. Lihat komentar di `swagger-auth.middleware.ts`.

---

## 7. Larangan Eksplisit

- Jangan bypass `ConnectorRegistry`/`EngineManager` untuk akses koneksi WA secara
  langsung dari controller/service baru.
- Jangan kirim `auth_state` ke response API dalam bentuk apa pun.
- Jangan panggil HTTP webhook secara sinkron/langsung di luar
  `WebhookQueueService` (kecuali pola fire-and-forget yang memang sudah ada).
- Jangan tambah engine WA baru tanpa mengikuti kontrak `IEngine` +
  `AbstractMessageEngine`.
- Jangan ubah bentuk response sukses/error di luar `ResponseInterceptor`/
  `HttpExceptionFilter` (tidak membungkus manual di controller).
- Jangan hapus/skip auth middleware atau validasi IP untuk "mempermudah testing" di
  kode yang akan di-commit.
- Jangan lakukan refactor lintas-module besar dalam satu perubahan kecuali diminta
  eksplisit oleh user.

---

## 8. Checklist Sebelum Mengajukan Perubahan

- [ ] Sudah baca service/module terkait yang sudah ada — tidak reimplement yang
      sudah tersedia.
- [ ] Perubahan konsisten dengan pola engine abstraction (bagian 3.1) jika
      menyentuh session/message.
- [ ] `auth_state` tetap tidak pernah bocor ke response.
- [ ] Error di-throw pakai exception class NestJS, bukan string/object mentah.
- [ ] Log pakai `FileLoggerService`, bukan `console.log`.
- [ ] DTO baru pakai `class-validator`, whitelist-safe (`ValidationPipe` global
      pakai `whitelist: true`).
- [ ] `.env.example` diperbarui jika ada variabel environment baru.
- [ ] `npm run lint` & test terkait lolos.
