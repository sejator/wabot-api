# Panduan Deploy dengan Docker

Panduan ini menjelaskan cara menjalankan Wabot API di server memakai Docker Compose, mulai dari instalasi sampai pemeliharaan.

## Daftar isi

- [Pilih cara deploy](#pilih-cara-deploy)
- [Prasyarat](#prasyarat)
- [Cara A: PostgreSQL dan Redis di luar Compose](#cara-a-postgresql-dan-redis-di-luar-compose)
- [Cara B: semua dalam satu Compose](#cara-b-semua-dalam-satu-compose)
- [Variabel lingkungan](#variabel-lingkungan)
- [Verifikasi](#verifikasi)
- [Menghubungkan nomor WhatsApp pertama](#menghubungkan-nomor-whatsapp-pertama)
- [Reverse proxy dan HTTPS](#reverse-proxy-dan-https)
- [Operasi harian](#operasi-harian)
- [Cadangan dan pemulihan](#cadangan-dan-pemulihan)
- [Memperbarui aplikasi](#memperbarui-aplikasi)
- [Kembali ke versi sebelumnya](#kembali-ke-versi-sebelumnya)
- [Pemecahan masalah](#pemecahan-masalah)

## Pilih cara deploy

| Cara | File Compose              | PostgreSQL dan Redis    |
| ---- | ------------------------- | ----------------------- |
| A    | `docker-compose.yml`      | Di luar Compose         |
| B    | `docker-compose.full.yml` | Ikut dijalankan Compose |

- **Cara A** hanya menjalankan aplikasi. Pakai cara ini jika PostgreSQL dan Redis sudah tersedia di host, server lain, atau layanan terkelola.
- **Cara B** cocok untuk server baru yang belum memiliki database.

Jalankan salah satu saja. Keduanya memakai nama container `wabot-api`, sehingga tidak bisa aktif bersamaan.

## Prasyarat

- Server Linux x86-64 (`amd64`). Chrome untuk engine WWebJS dan WPPConnect tidak tersedia untuk Linux ARM.
- Docker Engine dengan plugin Compose v2. Periksa dengan `docker compose version`.
- Ruang disk kosong minimal 5 GB untuk _build_ image.
- RAM yang cukup. Engine Baileys tidak memakai browser, sedangkan setiap session WWebJS atau WPPConnect menjalankan satu Chrome sendiri.
- Akses internet keluar ke WhatsApp dan ke URL media yang dikirim.
- Domain dan sertifikat HTTPS jika API diakses dari luar server.

Ambil kode aplikasi:

```bash
git clone https://github.com/sejator/wabot-api.git
cd wabot-api
```

## Cara A: PostgreSQL dan Redis di luar Compose

### Dengan skrip otomatis (Ubuntu/Debian)

`wabot-init.sh` memasang Docker, PostgreSQL, dan Redis di host jika belum ada, membuat network `wabot_network`, lalu mengisi `.env`.

```bash
bash wabot-init.sh
docker compose up -d --build
```

Perhatikan hal berikut sebelum menjalankannya:

- Skrip mengubah konfigurasi PostgreSQL dan Redis di host, lalu me-_restart_ keduanya. Cadangannya disimpan di `/etc/docker-config-backup`.
- Setiap kali dijalankan, skrip mengganti password Redis dan menulis ulang alamat database di `.env`. Jangan jalankan ulang di server yang sudah aktif tanpa rencana.
- Jawab `y` saat ditanya pembuatan database. Jika dijawab `n`, isi sendiri `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`, dan `DATABASE_URL` di `.env`.
- Jika Docker baru saja dipasang, keluar lalu masuk kembali ke server agar grup `docker` berlaku.

### Secara manual

1. Buat network. Compose tidak membuatnya otomatis.

   ```bash
   docker network create wabot_network
   ```

2. Siapkan `.env`.

   ```bash
   cp .env.example .env
   chmod 600 .env
   openssl rand -hex 32      # untuk WABOT_API_KEY
   openssl rand -base64 32   # untuk AUTH_STATE_ENCRYPTION_KEY
   ```

3. Isi alamat PostgreSQL dan Redis. Jangan memakai `localhost`, karena di dalam container alamat itu berarti container itu sendiri.

   ```env
   DATABASE_HOST=<alamat PostgreSQL>
   DATABASE_URL="postgresql://<user>:<password>@<alamat PostgreSQL>:5432/<database>?schema=public"
   REDIS_URL=redis://:<password>@<alamat Redis>:6379
   ```

   Jika PostgreSQL dan Redis berada di host yang sama, pakai alamat _gateway_ network:

   ```bash
   docker network inspect wabot_network \
     -f '{{(index .IPAM.Config 0).Gateway}} {{(index .IPAM.Config 0).Subnet}}'
   ```

   Lalu sesuaikan layanan di host:
   - PostgreSQL: tambahkan alamat _gateway_ ke `listen_addresses`, dan izinkan _subnet_ di `pg_hba.conf`.
   - Redis: tambahkan alamat _gateway_ ke `bind`, lalu isi `requirepass`.
   - Firewall: izinkan port 5432 dan 6379 hanya dari _subnet_ tersebut. Jangan membuka keduanya ke internet.

4. Aktifkan AOF di Redis (`appendonly yes`) agar antrean _webhook_ tetap ada setelah Redis di-_restart_.

5. Jalankan aplikasi.

   ```bash
   docker compose up -d --build
   ```

## Cara B: semua dalam satu Compose

1. Siapkan `.env`.

   ```bash
   cp .env.example .env
   chmod 600 .env
   openssl rand -hex 32      # untuk WABOT_API_KEY
   openssl rand -base64 32   # untuk AUTH_STATE_ENCRYPTION_KEY
   openssl rand -hex 24      # untuk DATABASE_PASSWORD
   openssl rand -hex 24      # untuk REDIS_PASSWORD
   ```

2. Isi `WABOT_API_KEY`, `AUTH_STATE_ENCRYPTION_KEY`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`, dan `REDIS_PASSWORD`. `DATABASE_URL` dan `REDIS_URL` diatur otomatis oleh Compose, jadi nilainya di `.env` diabaikan.

3. Jalankan semua layanan.

   ```bash
   docker compose -f docker-compose.full.yml up -d --build
   ```

PostgreSQL dan Redis hanya bisa diakses dari dalam network Compose. Datanya disimpan di volume `wabot-api-full_postgres_data` dan `wabot-api-full_redis_data`.

> **Penting:** `docker compose -f docker-compose.full.yml down -v` menghapus volume beserta seluruh isi database. Untuk menghentikan layanan, pakai `down` tanpa `-v`.

Password PostgreSQL hanya diterapkan saat volume pertama kali dibuat. Mengganti `DATABASE_PASSWORD` di `.env` setelahnya tidak mengubah password di database.

## Variabel lingkungan

Daftar lengkap dan nilai contohnya ada di [`.env.example`](../.env.example).

**Wajib diisi**

- `WABOT_API_KEY`: admin key untuk header `X-Api-Key`. Aplikasi gagal start di production jika kosong. Nilai contoh `xxx` tetap diterima aplikasi, jadi pastikan sudah diganti.
- `AUTH_STATE_ENCRYPTION_KEY`: kunci enkripsi data login Baileys, 32 _byte_ dalam base64. Jangan diganti setelah dipakai, karena semua session Baileys harus dipindai ulang.
- `DATABASE_URL` dan `REDIS_URL`: alamat koneksi untuk cara A.
- `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`, dan `REDIS_PASSWORD`: wajib untuk cara B. Pakai huruf dan angka saja, karena nilainya disisipkan ke dalam URL.

**Umum**

- `NODE_ENV`: biarkan `production`. Nilai `development` **mematikan autentikasi API**.
- `PORT`: port aplikasi di container dan di host. Bawaan `3000`.
- `APP_URL`: alamat publik aplikasi, dipakai di header `User-Agent` _webhook_.
- `WABOT_SESSION_PATH`: folder host untuk data login WWebJS dan WPPConnect. Di dalam container selalu `/app/.wabot_auth`.
- `RATE_LIMIT_PER_MINUTE`: batas permintaan per menit per IP. Bawaan `100`. Lihat [catatan reverse proxy](#reverse-proxy-dan-https).
- `WS_AUTH_REQUIRED`: biarkan `true`. Koneksi `/ws` wajib memakai token.

**Session dan media**

- `DELAY_RESTART`: jeda sebelum session disambungkan kembali saat start, dalam detik. Bawaan `10`.
- `QRCODE_TIME_OUT`: masa berlaku kode QR dalam detik. Bawaan `60`.
- `QRCODE_MAX_RETRY`: jumlah pembuatan ulang kode QR. Bawaan `1`.
- `WABOT_PUPPETEER_HEADLESS`: biarkan `true`. Container tidak memiliki layar.
- `MEDIA_MAX_SIZE_MB`: ukuran media maksimal. Bawaan `64`. File dimuat ke memori saat dikirim.
- `MEDIA_DOWNLOAD_TIMEOUT`: batas waktu unduhan media dalam detik. Bawaan `60`.
- `MEDIA_ALLOWED_HOSTS`: host internal yang boleh menjadi sumber media, dipisah koma.

Setelah mengubah `.env`, terapkan dengan `docker compose up -d`. Perintah `docker compose restart` tidak membaca ulang `.env`.

## Verifikasi

Perintah pada bagian ini dan seterusnya ditulis untuk cara A. Untuk cara B, tambahkan `-f docker-compose.full.yml` setelah `docker compose`, atau jalankan sekali di terminal:

```bash
export COMPOSE_FILE=docker-compose.full.yml
```

Periksa status dan kesehatan aplikasi:

```bash
docker compose ps
curl http://127.0.0.1:3000/health
```

Respons yang diharapkan:

```json
{
  "success": true,
  "code": 200,
  "data": {
    "status": "ok",
    "db": true,
    "redis": true,
    "timestamp": "2026-12-28T09:14:28.208Z"
  }
}
```

`/health` tetap membalas `200` saat database atau Redis terputus, dengan `status` bernilai `degraded`. Karena itu, sistem pemantauan perlu memeriksa isi `status`, bukan hanya kode HTTP.

Pastikan juga admin key berfungsi:

```bash
curl -H "X-Api-Key: <WABOT_API_KEY>" http://127.0.0.1:3000/sessions
```

## Menghubungkan nomor WhatsApp pertama

1. Buat session. Simpan `data.id` dan `data.api_key` dari respons, karena `api_key` hanya ditampilkan sekali.

   ```bash
   curl -X POST http://127.0.0.1:3000/sessions \
     -H "X-Api-Key: <WABOT_API_KEY>" \
     -H "Content-Type: application/json" \
     -d '{"name":"toko-utama","engine":"baileys"}'
   ```

   Nilai `engine`: `baileys`, `wwebjs`, atau `wppconnect`.

2. Minta kode QR.

   ```bash
   curl -X POST http://127.0.0.1:3000/sessions/<id>/connect \
     -H "X-Api-Key: <WABOT_API_KEY>"
   ```

3. Buka nilai `data.qrCodeUrl` (gambar dalam bentuk _data URL_) di browser. Pindai dengan WhatsApp di ponsel sebelum `data.timeout` detik habis.

4. Periksa status session.

   ```bash
   curl -H "X-Api-Key: <WABOT_API_KEY>" \
     http://127.0.0.1:3000/sessions/<id>/status
   ```

5. Kirim pesan uji memakai `api_key` session.

   ```bash
   curl -X POST http://127.0.0.1:3000/send/message \
     -H "X-Api-Key: <api_key session>" \
     -H "Content-Type: application/json" \
     -d '{"session_id":"<id>","phone":"6281234567890","message":"Uji dari Wabot API"}'
   ```

Daftar _endpoint_ lengkap tersedia di `/docs` (Swagger, password-nya admin key) dan di [koleksi Postman](Wabot%20API.postman_collection.json). Panduan WebSocket ada di [WEBSOCKET.md](../WEBSOCKET.md).

## Reverse proxy dan HTTPS

Compose hanya membuka port di `127.0.0.1`, sehingga API tidak bisa diakses langsung dari internet. Pasang reverse proxy di host untuk HTTPS dan WebSocket.

Contoh Nginx, `/etc/nginx/sites-available/wabot-api`:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name wabot.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # WebSocket /ws
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # menunggu kode QR bisa memakan waktu lebih dari 60 detik
        proxy_read_timeout 180s;
    }
}
```

Aktifkan, lalu pasang sertifikat:

```bash
sudo ln -s /etc/nginx/sites-available/wabot-api /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d wabot.example.com
```

Setelah itu, WebSocket diakses lewat `wss://wabot.example.com/ws?token=<token>`.

Catatan:

- Aplikasi tidak membaca `X-Forwarded-For`. Di balik reverse proxy, semua klien dianggap memiliki satu IP, sehingga **berbagi satu batas** `RATE_LIMIT_PER_MINUTE`. Naikkan nilainya sesuai total lalu lintas, dan terapkan batas per klien di proxy (`limit_req` pada Nginx) jika diperlukan.
- Token WebSocket ada di URL, sehingga ikut tercatat di log akses proxy. Batasi akses ke log tersebut.

## Operasi harian

```bash
docker compose logs -f --tail 100 wabot-api   # log langsung
docker compose restart wabot-api              # memulai ulang aplikasi
docker compose stop wabot-api                 # menghentikan aplikasi
docker compose up -d                          # menjalankan kembali
docker stats wabot-api                        # pemakaian CPU dan RAM
```

- Log harian tersimpan di folder `logs/` pada host, dengan nama `app-YYYY-MM-DD.log`.
- Log container memakai _driver_ bawaan Docker yang tidak membatasi ukuran. Atur `max-size` dan `max-file` di `/etc/docker/daemon.json` agar disk tidak penuh.
- `docker compose stop` mengirim SIGTERM, sehingga kepemilikan session Baileys langsung dilepas. Setelah _crash_ atau SIGKILL, session baru tersambung lagi dalam sekitar 40 detik.
- Jangan menambah replika tanpa membaca [Kepemilikan session Baileys](../MIGRASI.md#65-kepemilikan-session-baileys). WWebJS dan WPPConnect hanya mendukung satu instance.

## Cadangan dan pemulihan

Yang perlu dicadangkan:

- **Database PostgreSQL:** session, data login Baileys, dan riwayat pesan.
- **File `.env`:** terutama `AUTH_STATE_ENCRYPTION_KEY`. Tanpa kunci ini, data login Baileys di cadangan database tidak bisa dibaca. Simpan terpisah dari cadangan database.
- **Folder `.wabot_auth`:** hanya jika memakai WWebJS atau WPPConnect.

### Mencadangkan

Cara A, dari komputer yang memiliki `pg_dump`:

```bash
pg_dump -h <host> -U <user> -d wabot_api -F c -f wabot_api.dump
```

Cara B:

```bash
docker compose -f docker-compose.full.yml exec -T postgres \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F c' > wabot_api.dump
```

Hentikan aplikasi sebelum menyalin `.wabot_auth`, agar profil Chrome tidak berubah saat disalin:

```bash
docker compose stop wabot-api
sudo tar czf wabot_auth.tar.gz .wabot_auth
docker compose up -d
```

### Memulihkan

Pemulihan menimpa isi database yang ada. Cadangkan dulu kondisi saat ini, lalu hentikan aplikasi:

```bash
docker compose stop wabot-api
```

Cara A:

```bash
pg_restore -h <host> -U <user> -d wabot_api --clean --if-exists wabot_api.dump
```

Cara B:

```bash
docker compose -f docker-compose.full.yml exec -T postgres \
  sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' \
  < wabot_api.dump
```

Pastikan `.env` berisi `AUTH_STATE_ENCRYPTION_KEY` yang sama dengan saat cadangan dibuat, lalu jalankan `docker compose up -d`.

## Memperbarui aplikasi

1. Cadangkan database dan `.env`.
2. Baca perubahan versi. Untuk pembaruan dari v1.1.0, ikuti [MIGRASI.md](../MIGRASI.md).
3. Catat versi yang sedang berjalan dengan `git rev-parse --short HEAD`.
4. Ambil versi baru, bandingkan `.env` dengan `.env.example`, lalu _build_ ulang.

   ```bash
   git pull
   docker compose up -d --build
   ```

5. Lakukan [verifikasi](#verifikasi).

Migrasi database berjalan otomatis setiap container start. Jika migrasi gagal, aplikasi tidak dijalankan dan penyebabnya tercatat di `docker compose logs wabot-api`. Session yang sudah terhubung tidak perlu dipindai ulang.

Folder `logs/` baru dipasang ke host sejak panduan ini dibuat. Jika container lama belum memakainya, salin lognya sebelum memperbarui:

```bash
docker cp wabot-api:/app/logs ./logs-lama
```

Bersihkan image lama setelah versi baru terbukti berjalan:

```bash
docker image prune
```

## Kembali ke versi sebelumnya

```bash
git checkout <versi sebelumnya>
docker compose up -d --build
```

- Migrasi database tidak dibatalkan otomatis. Pulihkan database dari cadangan hanya jika versi lama tidak berjalan dengan skema baru.
- Pengembalian ke v1.1.0 memiliki syarat tambahan. Baca [MIGRASI.md](../MIGRASI.md#kembali-ke-v110-rollback).
- _Webhook_ yang masih mengantre di versi baru bisa jadi tidak terbaca oleh versi lama. Tunggu antrean selesai diproses sebelum berpindah.

## Pemecahan masalah

**`network wabot_network declared as external, but could not be found`**
Buat network dengan `docker network create wabot_network`, lalu ulangi.

**`P1001: Can't reach database server`**
Container tidak bisa menjangkau PostgreSQL. Pastikan alamat di `DATABASE_URL` bukan `localhost`. Periksa juga `listen_addresses`, `pg_hba.conf`, dan firewall.

**`P1000: Authentication failed`**
User atau password salah. Pada cara B, penyebab yang umum adalah `DATABASE_PASSWORD` diganti setelah volume dibuat.

**`WABOT_API_KEY wajib diset di production`**
Isi `WABOT_API_KEY` di `.env`, lalu jalankan `docker compose up -d`.

**`/health` menampilkan `"redis": false`**
Periksa alamat dan password di `REDIS_URL`. Selama Redis tidak tersedia, permintaan `connect` untuk Baileys dibalas `503`.

**Log berisi `AUTH_STATE_ENCRYPTION_KEY tidak diset`**
Nilainya kosong atau bukan 32 _byte_ base64. Buat dengan `openssl rand -base64 32`.

**`409` saat `connect` atau `reconnect`**
Session masih dipegang instance lain, misalnya container lama yang mati mendadak. Coba lagi setelah 30 detik.

**WWebJS atau WPPConnect lama menampilkan kode QR**
Setiap session menjalankan satu Chrome. Jika banyak session dihubungkan bersamaan, halaman WhatsApp Web lambat dimuat dan permintaan bisa melewati 60 detik. Hubungkan session satu per satu, atau tambah CPU dan RAM. Periksa pemakaiannya dengan `docker stats wabot-api`.

**WWebJS atau WPPConnect gagal membuka browser karena profil sedang dipakai**
Kunci profil Chrome tertinggal dari container dengan hostname berbeda, umumnya setelah berpindah dari versi Compose lama. Hentikan aplikasi, hapus kuncinya, lalu jalankan lagi. Data login tidak ikut terhapus.

```bash
docker compose stop wabot-api
sudo find .wabot_auth -name 'Singleton*' -delete
docker compose up -d
```

**`429 Too Many Requests` padahal setiap klien jarang mengirim**
Semua klien berbagi satu batas di balik reverse proxy. Lihat [catatan reverse proxy](#reverse-proxy-dan-https).

**WebSocket gagal tersambung lewat domain**
Pastikan header `Upgrade` dan `Connection` diteruskan oleh proxy. Jika koneksi ditutup dengan kode `1008`, token salah, kedaluwarsa, atau batas 20 koneksi per session terlampaui.

**Port sudah dipakai**
Ganti `PORT` di `.env`, jalankan `docker compose up -d`, lalu sesuaikan alamat di reverse proxy.
