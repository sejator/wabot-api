# Dokumentasi Alur WebSocket untuk Scan QR Code WhatsApp

## 0. Autentikasi (wajib)

Koneksi ke `/ws` wajib membawa token per-session:

```
wss://<host>/ws?token=<TOKEN>&clientId=<nama-session>
```

- `clientId` opsional; kalau diisi harus sama dengan nama session di token.
- Token salah/kedaluwarsa → koneksi ditutup dengan code `1008 Unauthorized`.
- Klien hanya menerima event milik session di token-nya. Session harus sudah
  dibuat lewat REST (`POST /sessions`); `session.created` dari klien hanya
  subscribe + connect, tidak membuat session baru.
- Koneksi yang sudah terbuka ditutup dengan code `1008` saat:
  - token habis masa berlakunya (`Token expired`);
  - `webhook_secret` diganti atau session dihapus paksa
    (`Session access revoked`).
- Setelah ditutup, minta token baru, sambungkan ulang, lalu subscribe lagi.
- Maksimal 20 pesan per 10 detik per koneksi. Kelebihannya diabaikan dan
  dibalas satu `session.error`.
- Maksimal 20 koneksi aktif per session. Kelebihannya ditutup dengan code
  `1008` (`Too many connections`).
- Mode lama tanpa token bisa diaktifkan sementara dengan
  `WS_AUTH_REQUIRED=false` (tidak disarankan di production).

### Cara mendapatkan token

**A. Lewat API (admin key):**

```
POST /sessions/:id/ws-token
X-Api-Key: <admin key>
{ "ttl": 3600 }   // opsional, detik, 60–86400, default 3600
```

Response `data`: `{ session_id, name, token, expires_at }` (`expires_at` = unix detik).

**B. Ditandatangani sendiri** pakai `webhook_secret` session (tanpa request ke wabot-api):

```
token = base64url(JSON {"name": <nama session>, "exp": <unix detik>}) + "." +
        hex(HMAC-SHA256(webhook_secret, <bagian pertama>))
```

`exp` maksimal 24 jam dari sekarang, dan nama session maksimal 255 karakter. Contoh PHP:

```php
$claims = rtrim(strtr(base64_encode(json_encode([
    'name' => $sessionName,
    'exp'  => time() + 3600,
])), '+/', '-_'), '=');
$token = $claims . '.' . hash_hmac('sha256', $claims, $webhookSecret);
```

### Subscribe tanpa connect

Untuk menerima event tanpa memulai koneksi ke WhatsApp, kirim:

```json
{ "event": "session.subscribe", "data": { "name": "<nama-session>" } }
```

`data` opsional jika memakai token. Balasannya `session.subscribed`:

```json
{
  "event": "session.subscribed",
  "data": {
    "session_id": "<uuid>",
    "name": "<nama-session>",
    "engine": "baileys",
    "status": "subscribed",
    "connected": true,
    "timestamp": "2026-12-28T08:00:00.000Z"
  }
}
```

Gunakan `session.created` hanya untuk memulai koneksi atau scan QR.

### Kegagalan membuka session

Jika koneksi yang dimulai lewat `POST /sessions/:id/open` gagal, server mengirim
satu `session.error` lewat WebSocket dan webhook:

```json
{
  "event": "session.error",
  "data": {
    "session_id": "<uuid>",
    "name": "<nama-session>",
    "engine": "baileys",
    "status": "error",
    "message": "Gagal memulai koneksi session",
    "timestamp": "2025-11-11 15:34:34"
  }
}
```

`message` tidak memuat detail internal; penyebabnya ada di log server. Untuk
engine `wwebjs`, pesan yang sama juga dipakai saat `connect` atau `reconnect`
gagal.

### Event pesan realtime

Selain event session, klien juga menerima `message.incoming` (pesan masuk) dan
`message.updated` (status pesan keluar: sent/delivered/read/failed) dengan
payload yang sama dengan webhook.

---

## 1. connect — client terhubung ke server

- Halaman Scan QR di buka otomatis memicu event `connect`.

---

## 2. session.create (emit dari client) — minta backend buat session baru

- Tujuan: meminta server membuat session baru untuk device.
- Payload (format): JSON dengan properti:
  - key: string — device key unik
  - name: string — nama perangkat/session
  - engine: string — engine/driver yang digunakan (mis. "baileys")

Payload contoh (copy-paste):

```json
{
  "key": "device123",
  "name": "My Device",
  "engine": "baileys"
}
```

Catatan:

- Server akan membuat instance session (mis. Baileys), menyimpan kredensial di memori/berkas.
- Setelah dibuat, client akan otomatis bergabung ke room sesuai `key` (deviceKey).

---

## 3. session.created (emit dari server) — konfirmasi session berhasil dibuat

- Dikirim oleh server sebagai konfirmasi pembuatan session.

Payload contoh:

```json
{
  "key": "device123",
  "message": "Session created"
}
```

---

## 4. session.qr (emit dari server) — backend kirim QR code

- Dikirim ketika server menghasilkan QR code untuk login WhatsApp.
- Payload:
  - key: string — device key
  - qr: string — data URI gambar PNG base64 (atau plain base64)
  - timeout: number — waktu kedaluwarsa QR dalam detik

Payload contoh (copy-paste):

```json
{
  "key": "device123",
  "qr": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
  "timeout": 300
}
```

Tips:

- Tampilkan `qr` langsung di elemen <img src="..."> atau decode base64 untuk ditampilkan.
- Gunakan `timeout` untuk menampilkan countdown atau men-trigger refresh QR.

---

## 5. session.ready (emit dari server) — device sudah terkoneksi ke WhatsApp

- Menandakan device sudah tersambung dan siap menerima/perintah.

Payload contoh:

```json
{
  "key": "device123"
}
```

---

## 6. session.authenticated (emit dari server) — session sudah autentik

- Menandakan proses autentikasi berhasil (kredensial tersimpan).

Payload contoh:

```json
{
  "key": "device123"
}
```

---

## 7. session.disconnected (emit dari server) — device terputus atau QR code expired

- Dikirim saat koneksi terputus atau sesi logout/QR expired.

Payload contoh:

```json
{
  "key": "device123",
  "reason": "user logged out"
}
```

Contoh alasan lain: `"qr expired"`, `"connection lost"`, `"session revoked"`.

---

## Contoh alur singkat (urutan event)

1. Client terhubung → server memicu `connect`.
2. Client emit `session.create` dengan payload pembuatan session.
3. Server emit `session.created`.
4. Server emit `session.qr` (tampilkan QR ke user).
5. Setelah scan → server emit `session.authenticated` dan/atau `session.ready`.
6. Jika terputus atau gagal → server emit `session.disconnected`.

---

## Catatan implementasi singkat

- Gunakan room/namespace berdasarkan `key` supaya pesan hanya diterima client pemilik device.
- Pastikan handling timeout untuk QR dan pembersihan sesi yang tidak terpakai.
- Simpan kredensial secara aman (filesystem terenkripsi atau store aman) sesuai kebutuhan.

---

Dokumentasi ini disusun agar payload JSON dapat langsung disalin dan digunakan di client/server Halaman Scan QR di buka Anda.
