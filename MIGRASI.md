# Panduan Migrasi v1.1.0 → v2.0.0

Panduan ini untuk Anda yang sudah menjalankan wabot-api v1.1.0 dan ingin memperbarui ke v2.0.0. Versi 2 mengubah cara autentikasi, pengaturan _webhook_, dan koneksi WebSocket, sehingga klien lama **tidak bisa langsung dipakai** tanpa penyesuaian.

Perkiraan waktu henti: beberapa menit (waktu _build_ + _restart_). Session WhatsApp yang sudah terhubung **tidak perlu dipindai ulang**.

---

## Ringkasan perubahan yang memengaruhi klien

| Area             | v1.1.0                                                                                 | v2.0.0                                                                          |
| ---------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Autentikasi      | `Authorization: Bearer <PUBLIC_KEY_SERVER_ADMIN>` + IP _allowlist_                     | `X-Api-Key: <key>` (admin key atau `api_key` per-session), tanpa IP _allowlist_ |
| _Webhook_        | `webhook_incoming` + `webhook_status` per-session, ditambah `WEBHOOK_URL_ADMIN` global | Satu `webhook_url` per-session untuk semua _event_, tanpa URL global            |
| _Secret webhook_ | Bawaan `default_secret` kalau kosong                                                   | Wajib `webhook_secret`; kalau kosong, _webhook_ tidak dikirim                   |
| Balasan otomatis | Diambil dari respons _webhook_ pesan masuk (`{ success, message }`)                    | Respons _webhook_ diabaikan; balas lewat `POST /send/reply`                     |
| WebSocket `/ws`  | Cukup `?clientId=`                                                                     | Wajib `?token=`                                                                 |
| Kuota            | Hanya dicek di _webhook_ pesan masuk                                                   | Dipotong di semua `/send/*`, dikembalikan otomatis kalau gagal; habis → `403`   |
| Batas permintaan | Tidak ada                                                                              | `RATE_LIMIT_PER_MINUTE` (bawaan 100/menit), lewat batas → `429`                 |
| Node.js          | 22                                                                                     | **≥ 24**                                                                        |

---

## 1. Persiapan

1. **Cadangkan database** Postgres (tabel `sessions`, `auth_keys`, dan `messages`):

   ```bash
   pg_dump -h <host> -U <user> -d wabot_api -F c -f wabot_api_v1.dump
   ```

2. **Cadangkan folder auth** WWebJS/WPPConnect (bawaan `./.wabot_auth`) kalau Anda memakai engine tersebut.
3. Pastikan server memakai **Node.js ≥ 24** (`node -v`). Kalau memakai Docker, image sudah `node:24-slim`.
4. Catat `.env` lama Anda — beberapa variabel berganti nama (langkah 2).

---

## 2. Perbarui `.env`

Bandingkan dengan `.env.example`. Perubahannya:

| Variabel lama               | Tindakan                                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `WWEBJS_SESSION_PATH`       | Ganti nama menjadi `WABOT_SESSION_PATH` (nilai tetap sama). **Tanpa ini, session WWebJS/WPPConnect tidak ditemukan dan harus dipindai ulang.** |
| `WWEBJS_PUPPETEER_HEADLESS` | Ganti nama menjadi `WABOT_PUPPETEER_HEADLESS`.                                                                                                 |
| `WWEBJS_CACHE_PATH`         | Hapus (tidak dipakai lagi).                                                                                                                    |
| `PUBLIC_KEY_SERVER_ADMIN`   | Hapus, gantikan dengan `WABOT_API_KEY`. Boleh memakai nilai yang sama supaya klien cukup mengganti nama header.                                |
| `PRIVATE_KEY_SERVER_ADMIN`  | Hapus. Secret _webhook_ sekarang per-session (`webhook_secret`, langkah 5).                                                                    |
| `SERVER_IP_ADMIN`           | Hapus (IP _allowlist_ sudah ditiadakan).                                                                                                       |
| `WEBHOOK_URL_ADMIN`         | Hapus. URL _webhook_ sekarang per-session (`webhook_url`, langkah 5).                                                                          |

Variabel baru:

```env
# API key admin untuk header X-Api-Key. Wajib diisi: kalau kosong,
# aplikasi gagal start di production.
WABOT_API_KEY=<string acak panjang>

# Batas permintaan per menit per IP.
RATE_LIMIT_PER_MINUTE=100

# true = koneksi /ws wajib token. Isi false hanya sementara selama klien
# WebSocket lama belum diperbarui.
WS_AUTH_REQUIRED=true
```

Pastikan juga `AUTH_STATE_ENCRYPTION_KEY` terisi (32 _byte_, base64):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

> **Penting:** sejak v2, `auth_state` Baileys disimpan terenkripsi memakai key ini. Data lama yang belum terenkripsi tetap terbaca dan otomatis dienkripsi saat diperbarui. **Jangan pernah mengganti atau menghilangkan key ini setelah dipakai** — tanpa key yang sama, semua session Baileys harus dipindai ulang. Simpan key di tempat aman.

---

## 3. Deploy

### Docker

```bash
git fetch --tags && git checkout v2.0.0
docker compose up -d --build
```

Migrasi database dijalankan otomatis oleh `docker-entrypoint.sh`. Panduan lengkapnya ada di [docs/DEPLOY-DOCKER.md](docs/DEPLOY-DOCKER.md). Kalau Anda memakai volume auth WWebJS, sesuaikan juga nama variabel di `docker-compose.yml` (`WABOT_SESSION_PATH`).

### Tanpa Docker

```bash
git fetch --tags && git checkout v2.0.0
npm ci
npx prisma generate
npx prisma migrate deploy
npm run build
# restart proses (pm2/systemd), misalnya:
pm2 restart wabot-api
```

Migrasi yang dijalankan:

- Kolom `sessions.api_key` (unik) + indeks `messages(session_id, message_id)`.
- Tabel baru `failed_webhooks` (_webhook_ yang gagal permanen).

---

## 4. Buat `api_key` untuk session lama

`api_key` per-session hanya dibuat otomatis untuk session **baru**. Session dari v1.1.0 memiliki `api_key` kosong, sehingga hanya bisa diakses dengan admin key.

Kalau klien Anda perlu key per-session (disarankan — key ini hanya bisa mengakses session miliknya sendiri), isi lewat SQL:

```sql
UPDATE sessions
SET api_key = encode(gen_random_bytes(24), 'hex')
WHERE api_key IS NULL;

-- lihat hasilnya, lalu bagikan ke pemilik masing-masing session
SELECT id, name, api_key FROM sessions;
```

> `gen_random_bytes` membutuhkan ekstensi `pgcrypto` (`CREATE EXTENSION IF NOT EXISTS pgcrypto;`). API tidak menampilkan `api_key` session lama, jadi ambil dari database.

---

## 5. Pindahkan pengaturan _webhook_

_Field_ `webhook_incoming` dan `webhook_status` tidak dibaca lagi. Setiap session kini memakai **satu** `webhook_url` untuk semua _event_ (status pesan, pesan masuk, dan siklus session). Jenis _event_ dibedakan lewat header `X-Webhook-Event` dan _field_ `event` di body.

Untuk setiap session, kirim:

```http
PUT /sessions/{id}
X-Api-Key: <admin key>
Content-Type: application/json

{
  "attributes": {
    "webhook_url": "https://aplikasi-anda.com/webhook/wabot",
    "webhook_secret": "<secret yang dipakai aplikasi Anda untuk verifikasi>"
  }
}
```

Atau sekaligus lewat SQL (memakai `webhook_status`, lalu `webhook_incoming`, sebagai URL baru):

```sql
UPDATE sessions
SET attributes = jsonb_set(
  attributes,
  '{webhook_url}',
  to_jsonb(COALESCE(attributes->>'webhook_status', attributes->>'webhook_incoming'))
)
WHERE attributes->>'webhook_url' IS NULL
  AND COALESCE(attributes->>'webhook_status', attributes->>'webhook_incoming') IS NOT NULL;
```

Catatan:

- Kalau sebelumnya Anda memakai `WEBHOOK_URL_ADMIN` (_dashboard_ admin menerima semua _event_), isi URL itu sebagai `webhook_url` setiap session.
- **`webhook_secret` wajib ada.** Session tanpa secret tidak akan mengirim _webhook_ (tercatat di log). Session yang dulu bergantung pada `default_secret` harus diisi secret baru, dan aplikasi penerima harus memakai secret yang sama.
- **`webhook_secret` minimal 32 karakter** saat dikirim lewat `POST /sessions` atau `PUT /sessions/{id}`; yang lebih pendek (termasuk _string_ kosong) ditolak dengan `400`. Secret lama yang lebih pendek tetap berfungsi selama _field_ ini tidak dikirim ulang.
- Tanda tangan (_signature_) tetap HMAC-SHA256 dari isi mentah (_raw body_) `{"data": <payload>}` di header `X-Webhook-Signature`. Verifikasi terhadap _raw body_ yang diterima, **bukan** hasil `json_encode` ulang.
- _Webhook_ yang gagal 3 kali masuk ke `GET /webhooks/failed` dan bisa dikirim ulang dengan `POST /webhooks/failed/{id}/retry`.
- Setelah dipindahkan, _field_ lama bisa dibiarkan (diabaikan) atau dihapus.

---

## 6. Perbarui aplikasi klien

### 6.1 Header autentikasi

```diff
- Authorization: Bearer <PUBLIC_KEY_SERVER_ADMIN>
+ X-Api-Key: <WABOT_API_KEY atau api_key session>
```

| Key                         | Bisa mengakses                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------ |
| Admin key (`WABOT_API_KEY`) | Semua _endpoint_, termasuk `/sessions/*` dan `/webhooks/*`.                          |
| `api_key` session           | `/send/*`, `/chats/*`, `/contacts`, `/groups/*` — hanya untuk `session_id` miliknya. |

Swagger `/docs` memakai HTTP Basic Auth, kata sandinya admin key.

### 6.2 Balasan otomatis (chatbot)

Di v1.1.0, wabot-api mengirim balasan dari respons _webhook_ pesan masuk (`{ "success": true, "message": "..." }`). Di v2.0.0, _webhook_ pesan masuk dikirim **asinkron** lewat antrean dan responsnya **diabaikan**.

Ubah aplikasi Anda: balas `200` secepatnya, lalu kirim balasan terpisah:

```http
POST /send/reply
X-Api-Key: <api_key session>
Content-Type: application/json

{
  "session_id": "<id session>",
  "phone": "<from dari payload message.incoming>",
  "message_id": "<id dari payload message.incoming>",
  "message": "Terima kasih, pesan Anda sudah kami terima."
}
```

### 6.3 Penanganan kuota dan batas permintaan

- Setiap `/send/*` memotong kuota session (`attributes.quota`, `null` = tanpa batas). Kuota habis → `403` dengan pesan `Kuota pengiriman pesan sudah habis`. Kalau pengiriman gagal, kuota dikembalikan otomatis.
- Lebih dari `RATE_LIMIT_PER_MINUTE` permintaan per menit → `429`. Tambahkan jeda/percobaan ulang di klien yang mengirim massal.
- Kalau Anda mengelola kuota dari aplikasi lain, **jangan** menimpa `quota` setiap ada _event_ status pesan — wabot-api sudah memotong dan mengembalikannya sendiri, dan penimpaan bisa menghapus potongan yang sedang berjalan.

### 6.4 WebSocket `/ws`

Koneksi sekarang wajib token:

```text
wss://<host>/ws?token=<TOKEN>&clientId=<nama session>
```

- Token dibuat lewat `POST /sessions/{id}/ws-token` (admin key) atau ditandatangani sendiri memakai `webhook_secret`. Detail format dan contoh PHP ada di [WEBSOCKET.md](WEBSOCKET.md).
- Token salah/kedaluwarsa → koneksi ditutup dengan kode `1008`. Minta token baru lalu sambungkan ulang.
- Maksimal 20 koneksi aktif per session; kelebihannya ditutup dengan kode `1008`.
- Session harus sudah dibuat lewat `POST /sessions`; _event_ `session.created` dari klien tidak lagi membuat session baru.
- _Event_ baru: `message.incoming` dan `message.updated` (_payload_ sama dengan _webhook_).

Selama klien WebSocket belum diperbarui, Anda bisa sementara mengisi `WS_AUTH_REQUIRED=false`.

### 6.5 Kepemilikan session Baileys

Satu session Baileys hanya dipegang satu instance. Penandanya disimpan di Redis selama 30 detik dan diperpanjang otomatis.

- Permintaan `connect`, `reconnect`, `DELETE /sessions/{id}`, dan `DELETE /sessions/{id}/force` dibalas `409` kalau session dipegang instance lain. Coba lagi setelah beberapa detik.
- Permintaan yang sama dibalas `503` kalau Redis tidak tersedia. Session yang sudah tersambung tetap berjalan.
- Hentikan aplikasi dengan `SIGTERM` atau `SIGINT` (bawaan Docker, pm2, dan systemd) supaya penanda langsung dilepas. Setelah _crash_ atau `SIGKILL`, session tersambung lagi dalam sekitar 40 detik.
- Kalau menjalankan lebih dari satu instance, arahkan permintaan `/send/*` dan endpoint per-session lain ke instance pemegang session. Instance lain membalas `404`. WWebJS dan WPPConnect hanya mendukung satu instance.

---

## 7. Verifikasi setelah deploy

- [ ] `GET /health` → `200`.
- [ ] Aplikasi berhasil start. Tanpa `WABOT_API_KEY`, aplikasi gagal start di production.
- [ ] Log saat start tidak berisi `AUTH_STATE_ENCRYPTION_KEY tidak diset`.
- [ ] `GET /sessions` dengan admin key menampilkan semua session lama dengan `connected: true` (tunggu beberapa detik setelah start — session disambungkan ulang bertahap).
- [ ] Kirim pesan uji: `POST /send/message` dengan `api_key` session → berhasil, kuota berkurang 1.
- [ ] _Webhook_ `message.updated` dan `message.incoming` diterima aplikasi Anda dengan _signature_ valid.
- [ ] Balasan chatbot lewat `POST /send/reply` terkirim.
- [ ] `GET /webhooks/failed` kosong (atau periksa isinya).
- [ ] Halaman pindai kode QR tersambung ke `/ws` dengan token.

---

## Kembali ke v1.1.0 (rollback)

1. Hentikan wabot-api.
2. `git checkout v1.1.0`, kembalikan `.env` lama, lalu _build_ dan jalankan ulang dengan Node.js versi sebelumnya.
3. Kolom/tabel baru dari migrasi tidak mengganggu v1.1.0, jadi tidak perlu di-_rollback_.
4. **Perhatian:** `auth_state` Baileys yang sudah terenkripsi di v2 **tidak bisa dibaca v1.1.0**. Kalau ingin kembali tanpa memindai ulang, pulihkan database dari cadangan langkah 1 (perubahan setelah cadangan, termasuk riwayat pesan, ikut hilang).
