# Panduan Deploy dan Pembaruan (DEPLOY)

## 1. Prasyarat Server (VPS) atau Mini PC Host Docker

- OS: Linux (Ubuntu 22.04/24.04 LTS disarankan untuk VPS/Mini PC, minimal 2 GB RAM) atau Windows/macOS dengan Docker Desktop.
- Terpasang: Docker Engine (`>= 24`) dan Docker Compose plugin (`docker compose`).
- Untuk deploy publik di VPS: domain (mis. `aset.example.com`) sudah diarahkan (A record) ke IP publik VPS, dan port `80` serta `443` terbuka di firewall.

## 2. Arsitektur Kontainer & Isolasi Jaringan

Stack `docker-compose.yml` terdiri dari tiga layanan:

1. **`caddy` (`caddy:2.9-alpine`)**: Satu-satunya layanan yang membuka port keluar (`80` dan `443`), meneruskan trafik ke `app:3000`.
2. **`app` (`node:22-alpine`)**: Aplikasi SvelteKit (`@sveltejs/adapter-node`). Tidak mempublikasikan port ke jaringan luar; otomatis menjalankan `npx prisma migrate deploy` saat kontainer menyala.
3. **`db` (`postgres:18-alpine`)**: Database PostgreSQL 18. Tidak mempublikasikan port ke jaringan luar; hanya dapat diakses oleh `app` melalui jaringan internal Docker.

Volume persisten yang menjaga data tetap aman saat kontainer dibuat ulang (`--force-recreate`) atau diperbarui:

- `pgdata`: Menyimpan data database PostgreSQL 18 (`/var/lib/postgresql/data/pgdata`).
- `evidence_data`: Menyimpan berkas foto bukti privat (`/app/.storage/evidence`).
- `caddy_data` & `caddy_config`: Menyimpan sertifikat TLS dan state Caddy.

### 2.1 Batasan Single-Instance (`replicas: 1`) & Kontainer Non-Root (`USER node`)

1. **Wajib Single-Instance (`replicas: 1`, `R-15`):** Layanan `app` menyimpan _state_ pembatas percobaan login & QR Lapor Cepat (`src/lib/server/auth/rateLimit.ts`), _grace cache_ 10 detik rotasi cookie refresh paralel (`src/lib/server/auth/service.ts`), serta penjadwal job latar belakang (`JOBS_ENABLED=true`) di memori proses Node.js. Oleh karena itu, jalankan `app` sebagai **satu instance tunggal (`replicas: 1`)**. Bila kelak hendak diskalakan horizontal (`>1` replika), _rate limiter_ dan _refresh grace cache_ wajib dipindahkan ke penyimpanan bersama (Redis/PostgreSQL) serta `JOBS_ENABLED=true` hanya boleh aktif pada satu instance.
2. **Proses Non-Root & Kepemilikan Volume (`R-12`):** Stage `runner` pada `Dockerfile` memangkas `devDependencies` (`npm prune --omit=dev` dengan tetap mempertahankan CLI `prisma` untuk `prisma migrate deploy`) dan berjalan sebagai pengguna non-root **`USER node`**. Bila Anda melakukan _upgrade_ dari instalasi lama yang sebelumnya membuat volume `evidence_data` sebagai `root`, sesuaikan kepemilikan folder volume satu kali sebelum menyalakan kontainer baru:
   ```bash
   docker compose run --rm -u root --no-deps app chown -R node:node /app/.storage
   ```

## 3. Langkah Deploy Awal

1. Salin repositori ke server dan buat berkas `.env` dari `.env.example` (berkas `.env` dikecualikan oleh `.gitignore` dan `.dockerignore` sehingga tidak pernah masuk ke repo maupun ke dalam image Docker):
   ```bash
   cp .env.example .env
   ```
2. Isi variabel wajib pada `.env`:
   - `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` (**wajib diisi**; `docker-compose.yml` menggunakan validasi `${VAR:?pesan}` tanpa nilai bawaan `"postgres"` dan akan menolak menyala bila salah satu kosong).
   - `JWT_ACCESS_SECRET` (wajib, minimal 32 karakter acak).
   - `EVIDENCE_SIGNING_SECRET` (wajib, minimal 32 karakter acak, terpisah dari kunci JWT).
   - `CORS_ALLOWED_ORIGINS` (daftar origin terpisah koma tanpa wildcard `*`, mis. `https://localhost,capacitor://localhost`).
   - `ADDRESS_HEADER=x-forwarded-for` dan `XFF_DEPTH=1` (kedalaman proxy terpercaya di depan `app`; bawaan `1` untuk Caddy saja, naikkan ke `2` bila ada Cloudflare/Nginx/ALB tambahan di depan Caddy).
   - `CADDY_SITE_ADDRESS` (opsional: biarkan kosong atau `:80` untuk akses lokal di mesin yang sama via `http://localhost`, atau isi sesuai opsi HTTPS di Bagian 6).
   - **Variabel Operasional M5, Helpdesk Tahap 2A, & Pilot M6:**
     - `PUBLIC_BASE_URL`: URL dasar server (mis. `https://itam.kantor.co.id`) yang digunakan saat mencetak stiker **QR Lapor Cepat Ruangan** (`/lapor/<token>`).
     - `PUBLIC_API_BASE_URL`: URL dasar server API yang disematkan ke build SPA Android Capacitor (`npm run build:mobile`).
     - `JOBS_ENABLED=true` dan `TICKET_AUTO_CLOSE_DAYS=3`: Mengaktifkan _scheduler_ latar belakang untuk evaluasi keterlambatan pinjaman (tiap jam), tiket servis berkala (harian), retensi berkas foto `EVIDENCE_RETENTION_DAYS=365` (harian), serta peringatan SLA & penutupan otomatis tiket `SOLVED` lewat 3 hari (tiap 15 menit).
     - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_IT_GROUP_CHAT_ID`: Opsional untuk mengirim notifikasi instan tiket _Urgent_, laporan _QR Lapor Cepat_, peringatan SLA, dan eskalasi keterlambatan ke grup Telegram tim IT.
     - `WHATSAPP_WEBHOOK_URL`, `WHATSAPP_WEBHOOK_SECRET` (tanda tangan HMAC-SHA256 `X-ITAM-Signature`), & `IT_ESCALATION_SUPERVISOR_CONTACT`: Opsional untuk pengiriman pesan ke WhatsApp Gateway HTTP JSON (WAHA / Fonnte / Wablas) dan eskalasi H+7 ke penanggung jawab.
     - `MIN_APP_VERSION` (mis. `0.1.0`) & `SENTRY_DSN`: Opsional untuk menolak aplikasi Android versi usang (`426 APP_UPDATE_REQUIRED`) serta pemantauan galat produksi.
3. Bangun dan jalankan seluruh stack:
   ```bash
   docker compose up -d --build
   ```
   _(Saat `app` menyala, migrasi Prisma `20261123000001_init` dan `20261123000002_extra_constraints` — termasuk unique partial index `one_active_loan_per_asset`, trigger `audit_log_no_update`, dan CHECK koordinat `evidence_lat_range`/`evidence_lng_range` — dijalankan secara otomatis)._
4. Periksa status kontainer dan kesehatan layanan:
   ```bash
   docker compose ps
   curl http://localhost/api/v1/health
   ```
5. Jalankan _seed_ akun Admin awal dan data master dasar (tanpa menyimpan password di berkas mana pun):
   ```bash
   docker compose exec -T app npm run db:seed
   ```
   - Perintah di atas otomatis membuat akun `admin@itam.local` dengan _password_ acak satu kali (_Generated One-Time Admin Password_) dan _TOTP Base32 Secret_ yang dicetak satu kali ke terminal.
   - Catat _password_ dan daftarkan _TOTP Base32 Secret_ ke aplikasi autentikator (Google Authenticator / Aegis / 2FAS), lalu masuk ke `/admin`.
   - Untuk membuat akun uji `OFFICER` atau `BORROWER`, masuk ke `/admin/users` sebagai Admin lalu tambahkan pengguna baru dari antarmuka web.

## 4. Alur Pembaruan Aplikasi (Tanpa Jendela Terkunci MFA Admin)

> **Penting:** Jangan langsung menjalankan `docker compose up -d --build app` sebelum memverifikasi pra-cek data dan menjalankan pendaftaran TOTP Admin melalui `docker compose run --rm`. Sejak Batch C, login `ADMIN` bersifat _fail-closed_ (wajib memiliki `mfaSecret`), sehingga mengganti kontainer `app` sebelum mendaftarkan TOTP akan mengunci Admin yang belum memiliki TOTP.

Jalankan urutan pembaruan berikut secara berurutan:

### Langkah 1 — Backup Database & Volume Foto Bukti

```bash
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > backup_$(date +%F_%H%M%S).dump
docker run --rm -v itam_evidence_data:/data -v "$(pwd)":/backup alpine tar czf /backup/evidence_$(date +%F_%H%M%S).tar.gz -C /data .
```

### Langkah 2 — Pra-cek Data Duplikat Sebelum Migrasi Indeks Unik Parsial

Pastikan ketiga kueri berikut mengembalikan **0 baris** sebelum menjalankan migrasi:

```bash
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
-- 1. Cek duplikat LoanItem aktif pada satu Asset
SELECT "assetId", COUNT(*) FROM "LoanItem" WHERE "returnedAt" IS NULL GROUP BY "assetId" HAVING COUNT(*) > 1;
-- 2. Cek duplikat pemakaian checkoutEvidenceId / returnEvidenceId
SELECT "checkoutEvidenceId", COUNT(*) FROM "LoanItem" WHERE "checkoutEvidenceId" IS NOT NULL GROUP BY "checkoutEvidenceId" HAVING COUNT(*) > 1;
SELECT "returnEvidenceId", COUNT(*) FROM "LoanItem" WHERE "returnEvidenceId" IS NOT NULL GROUP BY "returnEvidenceId" HAVING COUNT(*) > 1;
-- 3. Cek duplikat Shift berstatus OPEN per petugas
SELECT "userId", COUNT(*) FROM "Shift" WHERE "status" = 'OPEN' GROUP BY "userId" HAVING COUNT(*) > 1;
SQL
```

### Langkah 3 — Tarik Kode & Bangun Image Baru (Kontainer Lama Tetap Jalan)

```bash
git pull origin main
docker compose build app
```

### Langkah 4 — Jalankan Migrasi Database Memakai Image Baru

```bash
docker compose run --rm --no-deps app npx prisma migrate deploy
```

### Langkah 5 — Bootstrap TOTP untuk Akun ADMIN yang Belum Punya `mfaSecret`

```bash
docker compose run --rm --no-deps app node scripts/enroll-admin-totp.mjs --all-missing
```

- Skrip `scripts/enroll-admin-totp.mjs` disalin ke stage `runner` pada `Dockerfile` dan hanya memakai dependensi produksi (`@prisma/client`, `otpauth`, `qrcode`), tanpa `devDependencies`.
- Bila ada akun `ADMIN` aktif yang belum memiliki `mfaSecret`, skrip mencetak **Base32 Secret**, **OTPAuth URI**, dan **QR ASCII** satu kali **hanya ke terminal (stdout)** — rahasia TOTP tidak pernah ditulis ke `AuditLog` maupun log aplikasi Pino.
- Pindai QR/secret tersebut ke aplikasi autentikator Admin sebelum lanjut ke Langkah 6.

### Langkah 6 — Aktifkan Kontainer Baru & Verifikasi Kesehatan

```bash
docker compose up -d app caddy
curl -fsS http://localhost/api/v1/health
```

## 5. Backup, Verifikasi Checksum, dan Uji Restore (`scripts/backup-restore.mjs`)

Sesuai `PROJECT_SPEC.md` Bagian 15, 16, dan 19 (M6), repositori menyediakan skrip lintas-platform `scripts/backup-restore.mjs` (tanpa dependensi eksternal tambahan) yang membungkus _dump_ database PostgreSQL (`db.dump`), arsip foto bukti privat `.storage/evidence` (`evidence.tar.gz`), serta manifes integritas `manifest.json` dan `SHA256SUMS`.

> **Aturan Penyimpanan Backup:** Selalu salin folder hasil backup (`.backups/itam-backup-*`) ke **lokasi terpisah di luar server utama** (mis. NAS kantor, Object Storage S3/R2 terenkripsi, atau komputer admin) dan jalankan uji restore sebelum memulai _Pilot_.

### 5.1 Membuat Backup Lengkap & Memverifikasi Checksum SHA-256

- **Pada lingkungan Docker Compose (VPS / Mini PC):**
  ```bash
  node scripts/backup-restore.mjs backup --docker --out ./backups/itam-$(date +%F_%H%M%S)
  node scripts/backup-restore.mjs verify --bundle ./backups/itam-YYYY-MM-DD_HHMMSS
  ```
- **Pada host dengan `pg_dump` lokal (Linux / Windows):**
  ```bash
  npm run backup
  npm run backup:verify -- --bundle .backups/itam-backup-YYYY-MM-DDTHH-MM-SS-SSSZ
  ```

_(Alternatif perintah manual langsung via Docker CLI tetap didukung: `docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl' > db.dump`.)_

### 5.2 Prosedur Uji Restore ke Database Terpisah (Wajib Sebelum Pilot & Berkala)

Skrip `restore` otomatis memverifikasi kecocokan `SHA256SUMS` pada `db.dump` serta `evidence.tar.gz` **sebelum** menyentuh database maupun folder foto target, dan mewajibkan flag pengaman `--confirm-overwrite`:

```bash
# Uji restore ke database verifikasi terpisah (itam_restore_test) & folder foto uji terpisah:
node scripts/backup-restore.mjs restore \
  --bundle ./backups/itam-YYYY-MM-DD_HHMMSS \
  --target-db-url "postgresql://USER:PASS@127.0.0.1:5432/itam_restore_test?schema=public" \
  --evidence-dir ./backups/restored-evidence-test \
  --create-db \
  --confirm-overwrite

# Atau pada Docker Compose produksi saat pemulihan bencana:
node scripts/backup-restore.mjs restore \
  --docker \
  --bundle ./backups/itam-YYYY-MM-DD_HHMMSS \
  --confirm-overwrite
```

Verifikasi otomatis end-to-end (termasuk pembuktian bahwa _partial unique index_ `one_active_loan_per_asset` dan _trigger_ `AuditLog` _append-only_ tetap aktif pasca-restore) juga dapat dijalankan kapan saja melalui `npx vitest run tests/m6.spec.ts`.

---

## 6. Akses HTTPS untuk Jaringan Lokal (Cookie `Secure` & Efek ke APK Android)

### Mengapa HTTPS Wajib untuk Akses Selain `http://localhost`?

1. **Cookie Web Admin (`Secure: true`):** Pada container produksi (`NODE_ENV=production`), cookie sesi `itam_access_token` dan `itam_refresh_token` selalu dikirim dengan atribut `Secure`. Browser mengizinkan cookie `Secure` pada `http://localhost` (di mesin yang sama), tetapi **menolak menyimpan cookie `Secure` pada `http://<IP-LAN>`** (mis. `http://192.168.1.50/admin`), sehingga login web admin dari perangkat lain di LAN tidak akan bertahan tanpa HTTPS.
2. **Keamanan APK Android & Kamera/GPS Browser:** Android 9+ secara bawaan menolak trafik HTTP biasa (_cleartext traffic_) dari dalam APK, dan WebView Capacitor berjalan di origin `https://localhost` (sehingga memanggil `http://<IP-LAN>` dari WebView HTTPS akan diblokir sebagai _Mixed Content_).

Berikut adalah **3 opsi penyediaan HTTPS** untuk server di jaringan lokal (mis. satu mini PC rumahan):

---

### Opsi 1: Domain Resmi + Let's Encrypt (DNS-01 Challenge / Split-DNS)

- **Cara Kerja:** Menggunakan domain/subdomain milik sendiri (mis. `itam.domainanda.id`). Di jaringan rumah yang tidak memiliki IP publik statis atau port 80/443 tertutup ISP (CGNAT), Caddy memvalidasi kepemilikan domain lewat **DNS-01 Challenge** (API Cloudflare/Porkbun/dll.) untuk mendapatkan sertifikat Let's Encrypt resmi, sementara router lokal atau DNS menunjuk `itam.domainanda.id` ke IP LAN mini PC (mis. `192.168.1.50`).
- **Kelebihan:**
  - Sertifikat TLS dipercaya secara bawaan oleh **semua browser dan semua HP Android** tanpa perlu memasang sertifikat CA manual di perangkat pengguna.
  - Tetap bekerja penuh di Wi-Fi lokal dengan kecepatan LAN meskipun internet rumah sedang putus (selama DNS lokal/hosts meresolusi ke IP LAN).
- **Kekurangan:**
  - Memerlukan kepemilikan domain berbayar (Rp100–200 ribu/tahun) dan token API DNS provider, serta build custom image Caddy dengan plugin DNS (`xcaddy`) atau pemakaian `acme.sh` / Certbot DNS.
- **Efek ke APK Android:**
  - **Kepercayaan Sertifikat:** Langsung dipercaya oleh OS Android dan WebView Capacitor tanpa konfigurasi khusus (`network_security_config.xml` tidak perlu diubah).
  - **CORS & Base URL:** `PUBLIC_API_BASE_URL=https://itam.domainanda.id`, dan `CORS_ALLOWED_ORIGINS=https://localhost,capacitor://localhost,https://itam.domainanda.id`.

---

### Opsi 2: Tailscale HTTPS (`tailscale cert` / MagicDNS `.ts.net`)

- **Cara Kerja:** Memasang Tailscale (gratis untuk penggunaan personal/tim kecil) di mini PC dan perangkat pengakses. Tailscale menyediakan nama domain unik `https://<nama-minipc>.<tailnet>.ts.net` beserta sertifikat TLS resmi dari **Let's Encrypt** melalui `tailscale cert` atau `tailscale serve`.
- **Kelebihan:**
  - **Gratis** (tidak perlu membeli domain) dan menggunakan sertifikat **Let's Encrypt asli** yang langsung dipercaya oleh browser maupun OS Android.
  - Tidak perlu membuka port (_port forwarding_) di router rumah dan tetap bisa diakses dari luar jaringan Wi-Fi rumah (mis. lewat data seluler 4G/5G) secara terenkripsi.
- **Kekurangan:**
  - Setiap HP atau laptop yang ingin mengakses server wajib memasang dan menyalakan aplikasi **Tailscale** yang tergabung dalam _tailnet_ (atau dibagikan via _Node Sharing_).
- **Efek ke APK Android:**
  - **Kepercayaan Sertifikat:** Karena sertifikat `.ts.net` diterbitkan oleh Let's Encrypt publik, APK Android langsung mempercayainya tanpa perlu memasang Root CA di HP dan tanpa mengubah `network_security_config.xml`.
  - **CORS & Base URL:** `PUBLIC_API_BASE_URL=https://<nama-minipc>.<tailnet>.ts.net`, dan `CORS_ALLOWED_ORIGINS=https://localhost,capacitor://localhost,https://<nama-minipc>.<tailnet>.ts.net`.

---

### Opsi 3: CA Internal Caddy (`tls internal` pada IP LAN)

- **Cara Kerja:** Mengatur `Caddyfile` untuk melayani `https://192.168.x.x` dengan direktif `tls internal`. Caddy otomatis membangkitkan Root CA lokal (`pki/authorities/local/root.crt` di volume `caddy_data`) dan menandatangani sertifikat TLS untuk IP LAN mini PC.
- **Kelebihan:**
  - **100% mandiri (_offline-ready_)**: tidak memerlukan domain, tidak memerlukan akun pihak ketiga, dan tidak perlu memasang aplikasi VPN/Tailscale di HP.
- **Kekurangan:**
  - Browser dan HP akan menampilkan peringatan sertifikat tidak dikenal sampai berkas `root.crt` dari Caddy diunduh dan dipasang secara manual ke setiap perangkat.
- **Efek ke APK Android:**
  - **Kepercayaan Sertifikat (Penting):** Sejak Android 7.0 (API 24+), aplikasi/APK secara bawaan **mengabaikan sertifikat CA yang dipasang pengguna (_User CA_)** dan hanya mempercayai _System CA_. Agar APK Capacitor mempercayai `root.crt` milik Caddy:
    1. Berkas `root.crt` Caddy harus dipasang di HP Android (_Settings -> Security -> Encryption & credentials -> Install a certificate -> CA certificate_), **DAN**
    2. Proyek Android Capacitor wajib menyertakan `android/app/src/main/res/xml/network_security_config.xml` yang mengizinkan `<certificates src="user" />` (atau melakukan _pinning_ langsung file `root.crt` di `res/raw/caddy_root_ca.crt`), lalu mereferensikannya lewat `android:networkSecurityConfig="@xml/network_security_config"` pada `AndroidManifest.xml`.
  - **CORS & Base URL:** `PUBLIC_API_BASE_URL=https://192.168.x.x`, dan `CORS_ALLOWED_ORIGINS=https://localhost,capacitor://localhost,https://192.168.x.x`.

---

### Ringkasan Perbandingan & Rekomendasi untuk Satu Mini PC Rumahan

| Kriteria                                       | Opsi 1 (Domain + Let's Encrypt) | Opsi 2 (Tailscale `.ts.net`)              | Opsi 3 (CA Internal Caddy)                      |
| :--------------------------------------------- | :------------------------------ | :---------------------------------------- | :---------------------------------------------- |
| **Biaya & Prasyarat**                          | Butuh domain berbayar + DNS API | Gratis, pasang aplikasi Tailscale         | Gratis, tanpa akun/aplikasi luar                |
| **Pasang CA Manual di HP?**                    | Tidak perlu                     | Tidak perlu                               | **Wajib** pasang `root.crt` di HP               |
| **Ubah `network_security_config.xml` di APK?** | Tidak perlu                     | Tidak perlu                               | **Wajib** izinkan User CA / sematkan `root.crt` |
| **Jalan Saat Internet Rumah Mati Total?**      | Ya (dengan DNS lokal)           | Hanya bila _direct peer_ sudah tersambung | **Ya (100% LAN murni)**                         |

#### Rekomendasi untuk Satu Mini PC Rumahan:

1. **Jika semua perangkat berada di Wi-Fi rumah yang sama dan Anda tidak ingin memasang aplikasi tambahan (Tailscale) atau membeli domain:** Pilih **Opsi 3 (CA Internal Caddy `tls internal`)** dengan menyematkan sertifikat `root.crt` Caddy ke dalam `network_security_config.xml` saat mem-build APK Android pada Tahap 4C (sehingga APK langsung mempercayai mini PC, sedangkan di laptop admin cukup memasang `root.crt` sekali).
2. **Jika Anda ingin sertifikat resmi Let's Encrypt tanpa pusing memasang `root.crt` dan sekaligus bisa mengakses mini PC dari luar rumah (4G/5G):** Pilih **Opsi 2 (Tailscale HTTPS)**.

---

## 7. Build APK Android (Capacitor), Pemantauan Kesehatan, & Checklist Pilot (M6)

### 7.1 Membangun Target Statis Mobile (`build-mobile`) untuk Capacitor Android

Aplikasi Android hanya memuat bundel SPA statis (`adapter-static`, `ssr = false`) yang berkomunikasi ke server API melalui `PUBLIC_API_BASE_URL`:

```bash
# 1. Bangun bundel SPA mobile dengan menunjuk ke URL HTTPS server ITAM:
PUBLIC_API_BASE_URL=https://itam.domainanda.id npm run build:mobile

# 2. Sinkronkan hasil build-mobile ke proyek Android Capacitor lalu buka di Android Studio:
npx cap sync android
npx cap open android
```

Pastikan pada `.env` server, variabel `CORS_ALLOWED_ORIGINS` memuat `https://localhost,capacitor://localhost` beserta domain HTTPS server Anda.

### 7.2 Pemantauan Kesehatan Layanan (Uptime Kuma & Sentry)

- **Uptime Kuma:** Arahkan monitor HTTP(s) ke `GET https://itam.domainanda.id/api/v1/health` (interval 60 detik, ekspektasi status `200` dengan body JSON `{"status":"ok","db":"ok"}`).
- **Log Terstruktur & Audit Job:** Pantau riwayat eksekusi job latar belakang serta status pengiriman notifikasi Telegram/WhatsApp langsung dari menu Web Admin **`/admin/reports`** (panel _Status Job Terjadwal & Uji Kirim Notifikasi_).

### 7.3 Daftar Periksa Pelaksanaan Pilot 2 Minggu (`PROJECT_SPEC.md` §19 M6)

1. Daftarkan **10–20 barang** prioritas tinggi di `/admin/assets`, cetak dan tempel stiker QR barang serta stiker **QR Lapor Cepat Ruangan** di `/admin/locations`.
2. Siapkan **3–5 akun petugas (`OFFICER`)** dan peminjam percontohan di `/admin/users`, serta minimal 2 kategori tiket SLA di `/admin/helpdesk`.
3. Lakukan 1 kali siklus `backup` + uji `restore` ke database terpisah sesuai Bagian 5.2.
4. Uji aplikasi lapangan di HP Android (termasuk kelas menengah-bawah): scan QR → foto kamera ber-watermark → mode pesawat (antrean `/m/sync`) → online kembali → konfirmasi serah terima & unduh PDF Berita Acara.
5. Bagikan lembar cetak 1 halaman `docs/SOP_PENGGUNA.md` kepada petugas dan peminjam sebelum hari pertama pilot.

## 8. Brankas aset 2B-2

### Aktivasi dan pencadangan

1. Tetapkan penjaga kunci dan siapkan penyimpanan rahasia terenkripsi yang terpisah dari PostgreSQL, host backup DB, Git, CI dan log. Simpan setiap versi serta pemetaan versi ke cadangan yang memerlukannya. Tanpa kunci yang cocok, data cadangan tidak dapat didekripsi.
2. Buat **32 byte acak** per versi menggunakan generator kriptografis. Contoh untuk host Linux tepercaya, dengan direktori privat di luar repo dan tanpa menampilkan kunci ke terminal. Gunakan nama berkas baru untuk setiap versi.

   ```bash
   (umask 077; set -C; openssl rand -base64 32 > /secure/itam-vault-v1.key)
   ```

   Impor hasil ke pengelola rahasia. Gunakan hanya nilai Base64 standar 44 karakter termasuk padding, tanpa baris baru atau spasi. Masukkan secara privat sebagai `ASSET_VAULT_MASTER_KEY` dan tetapkan `ASSET_VAULT_KEY_VERSION=1` pada lingkungan runtime app. Batasi izin .env hanya untuk pemilik. Jangan gunakan kunci JWT atau tanda tangan foto. Jangan lewatkan kunci sebagai argumen CLI, salin ke .env.example atau cetak konfigurasi Compose. Kontainer db hanya menerima pengaturan PostgreSQL.

3. Terapkan migrasi melalui prosedur §4. Uji pemulihan §5.2 di DB terisolasi dengan kunci cadangan dan jalankan `node scripts/rotate-vault.mjs --verify` dalam lingkungan yang sudah berisi DATABASE_URL, kunci dan versi dari backup tersebut. Untuk Node 22 lokal gunakan `node --env-file=.env scripts/rotate-vault.mjs --verify`. Uji pemulihan data sintetis terlebih dahulu. Verifikasi nol baris hanya memeriksa format kunci. Aktifkan akses setelah hasil sesuai dan petugas menyimpan salinan pemulihan.
4. Gunakan HTTPS melalui Caddy dengan header proxy terpercaya seperti §6. Akses HTTP produksi ditolak kecuali localhost atau loopback. Nonaktifkan pencatatan body, tangkapan layar otomatis, perekaman sesi, tracing payload dan cache pada rute brankas di semua proxy/APM. Pastikan jam server sinkron. Buka **Barang & QR → Brankas** sebagai ADMIN. Bila kunci kosong atau salah format, operasi brankas mengembalikan 503. Jangan membuat kunci pengganti untuk memulihkan data lama.

### Rotasi terencana, contoh versi 1 ke 2

1. Hentikan app dan semua penulis, pertahankan DB aktif. Cadangkan dan verifikasi DB serta simpan kunci lama terpisah. Jalankan verifikasi awal dengan versi lama. Buat kunci baru independen sesuai langkah di atas.
2. Sediakan hanya untuk proses rotasi `ASSET_VAULT_MASTER_KEY` berisi kunci **baru**, `ASSET_VAULT_KEY_VERSION=2`, `ASSET_VAULT_KEY_V1` berisi kunci **lama**, dan DATABASE_URL. Untuk versi lain gunakan sufiks V diikuti nomor versi asal. Jangan masukkan kunci lama ke konfigurasi tetap app. Jalankan `node scripts/rotate-vault.mjs --rotate` di lingkungan privat itu. Pada Compose, injeksikan variabel lewat pengelola rahasia dan jalankan `docker compose run --rm --no-deps -e ASSET_VAULT_MASTER_KEY -e ASSET_VAULT_KEY_VERSION -e ASSET_VAULT_KEY_V1 app node scripts/rotate-vault.mjs --rotate`.
3. Skrip memverifikasi semua tag dahulu, lalu mengenkripsi ulang per 50 baris dengan IV baru, mempertahankan revisi dan waktu edit pengguna. Setiap batch menulis audit jumlah. Jika terputus, biarkan layanan berhenti dan jalankan kembali dengan pasangan kunci yang sama. Baris versi tujuan dilewati saat menulis dan tetap diverifikasi. Jika verifikasi gagal, periksa versi, kunci dan integritas data. Bila perlu pulihkan backup pra-rotasi dan versi lama sebagai pasangan.
4. Cocokkan jumlah hasil verifikasi dengan jumlah baris. Lepas kunci lama dari proses dan jalankan `--verify` dengan hanya kunci baru dan versi 2. Setelah sukses, pasang keduanya di app, aktifkan kembali dan uji akses serta audit. Simpan backup baru. Pertahankan versi lama di tempat terpisah selama masih ada backup lama yang bergantung padanya.

Acuan kriptografi tersedia di [Node.js Crypto](https://nodejs.org/docs/latest-v22.x/api/crypto.html) dan [OWASP Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).

## Surat Jalan Satpam (2B-3)

Jalankan `npx.cmd prisma migrate deploy` lalu `npx.cmd prisma generate` sebelum menjalankan versi baru. Atur `COMPANY_NAME` di lingkungan server dan mulai ulang aplikasi. Jika kosong, kop memakai **IT Asset Management (ITAM)**. Perubahan hanya berlaku pada surat baru. Pertahankan sequence `gate_pass_seq` saat pemulihan DB. Nomor global enam digit tidak direset tiap tahun dan perlu ditinjau sebelum mencapai 999999. Kamera nota memerlukan HTTPS atau localhost.

## Persediaan dan IPAM (2B-4)

1. Cadangkan DB dan uji pemulihan di lingkungan terisolasi. Setelah proyeksi DTO aman terpasang, terapkan `20261217140000_stage_2b4_stock_ipam` dengan `npx.cmd prisma migrate deploy`. Jalankan `npx.cmd prisma generate`, bangun server dan SPA, lalu mulai ulang. PostgreSQL menggunakan GiST inet_ops bawaan, indeks parsial dan trigger. Jangan gunakan db push sebagai pengganti migrasi.
2. Masukkan SKU melalui /admin/consumables lalu catat stok awal lewat IN. Periksa saldo terhadap jumlah masuk dikurangi jumlah keluar. Jurnal tidak bisa diedit, dihapus atau dikosongkan. Buat subnet di /admin/ipam dan pilih IP kosong dari subnet aktif. Jika muncul konflik 409, perbarui saran.
3. Dengan `JOBS_ENABLED=true`, worker memeriksa LOW_STOCK saat startup dan tiap 15 menit bersama antrean garansi. Lease berlaku 60 detik, maksimal tiga percobaan dengan jeda 15 dan 30 menit. IN_APP ditujukan ke ADMIN aktif. Gunakan konfigurasi Telegram dan webhook WhatsApp yang ada. Kanal tanpa konfigurasi dilewati. Kegagalan kirim tidak membatalkan stok. Setelah gangguan provider, periksa kemungkinan pengiriman ganda sebelum tindak lanjut manual.
4. Gunakan widget /admin atau POST /api/v1/admin/jobs dengan `{"jobName":"LOW_STOCK"}`. Pantau GET /api/v1/admin/jobs?jobName=LOW_STOCK dan GET /api/v1/admin/notifications?eventType=LOW_STOCK. Pemicu memproses antrean yang sudah jatuh tempo. Uji kanal dengan tujuan uji sebelum memakai tujuan produksi.
5. Uji akses OFFICER di /m/consumables dan /m/ipam, termasuk retry saat sinyal putus. Bila perlu hentikan mutasi dan scheduler, pertahankan jurnal serta histori IP, lalu perbaiki maju tanpa menghapus migrasi.

## Custody Karyawan & BAST PDF (2C-1)

1. Sebelum menerapkan migrasi, jalankan backup penuh (`pg_dump` + arsip `.storage/evidence/`) dan pastikan klien aplikasi Android mendukung pembacaan `AssetStatus.ASSIGNED` (batasi lewat `MIN_APP_VERSION` bila perlu). Terapkan `20261217184500_stage_2c1_enums` dan `20261217184600_stage_2c1_custody` melalui `npx.cmd prisma migrate deploy`, jalankan `npx.cmd prisma generate`, lalu bangun ulang target web dan mobile SPA.
2. Pertahankan sequence PostgreSQL `bast_issue_seq` dan `bast_return_seq` saat pemulihan database. Kop dokumen BAST A4 mengikuti `COMPANY_NAME` (bawaan **IT Asset Management (ITAM)**) dan dibekukan dalam `CustodyDocument.snapshot` yang immutable saat diterbitkan (`BAST-S-YYYY-NNNNNN` dan `BAST-K-YYYY-NNNNNN`).
3. Lengkapi NIK perusahaan (`employeeCode`), jabatan (`jobTitle`), dan departemen aktif di `/admin/employees/[id]` sebelum menyerahkan aset tetap di `/admin/custody`. Pengambilan foto kamera ber-watermark memerlukan HTTPS atau localhost.
4. Job harian `EVIDENCE_RETENTION` menerapkan klaim retensi dua fase (`purgePendingAt` → hapus berkas JPEG → finalisasi `purgedAt` & pembersihan lokasi presisi sesuai `BR-18`). Cetak ulang BAST setelah foto lewat masa retensi tetap sah dan otomatis menampilkan keterangan penghapusan retensi tanpa menyimpan arsip PDF berfoto permanen.

## Lisensi dan pengingat LICENSE_EXPIRY (2C-2)

1. Cadangkan database, verifikasi pemulihan dan pastikan koneksi database memakai UTC untuk waktu peristiwa, termasuk saat menjalankan SQL langsung. Tanggal mulai dan akhir adalah kolom DATE. Terapkan `20261217210000_stage_2c2_licenses` dengan `npx.cmd prisma migrate deploy` lalu `npx.cmd prisma generate`. Bangun ulang aplikasi dan mulai ulang proses server. Pertahankan indeks parsial, trigger kuota dan perlindungan histori. Hentikan penulis lama sebelum memberi seat agar guard penonaktifan sudah aktif.
2. K4 berlaku juga untuk impor, log dan dukungan operator. Gunakan kode inventaris, nama layanan yang aman untuk kanal IT, serta nomor PO, invoice atau kontrak. Dilarang memasukkan product key, activation code, private key SSL/SSH, kata sandi dan token. Jangan mencatat payload mentah. Tidak ada endpoint reveal atau kunci enkripsi lisensi.
3. Dengan `JOBS_ENABLED=true`, server memindai kontrak aktif saat startup dan pergantian hari Asia/Jakarta. H-30 untuk 30–15 hari tersisa, H-14 untuk 14–8, H-7 untuk 7–1 dan H-0 tepat hari terakhir. Periode terlewat tidak ditumpuk. Kontrak perpetual, nonaktif, lewat waktu dan di luar 30 hari dilewati. Periksa jumlah tiap tingkat di `/admin` lalu filter di `/admin/licenses`. Untuk memindai segera setelah input, pilih Pengingat lisensi di `/admin/reports` atau POST `/api/v1/admin/jobs` dengan `{"jobName":"LICENSE_EXPIRY"}` sebagai ADMIN aktif.
4. Satu IN_APP per ADMIN aktif dan satu per tujuan tim Telegram serta WhatsApp menggunakan konfigurasi kanal 2B. Periksa `TELEGRAM_BOT_TOKEN`, `TELEGRAM_IT_GROUP_CHAT_ID`, `WHATSAPP_WEBHOOK_URL`, `IT_ESCALATION_SUPERVISOR_CONTACT` dan bila dipakai `WHATSAPP_WEBHOOK_SECRET`. Kanal kosong atau tujuan berubah menjadi SKIPPED. Pesan mencantumkan kode, nama, tingkat dan tanggal WIB. Batasi ke grup IT yang ditunjuk.
5. Antrean diperiksa setiap 15 menit dan saat job dijalankan. Klaim berlaku 60 detik dengan maksimum tiga percobaan. Kegagalan sementara menunggu setidaknya 15 lalu 30 menit. Periksa `NotificationDelivery`, `ScheduledJobRun`, `LICENSE_REMINDER_QUEUED` serta `LICENSE_DELIVERY_RETRY/SKIPPED/SENT/FAILED`. Saat perpanjangan, versi atau periode lama dilewati. Klaim ketiga yang habis berakhir FAILED dengan alasan audit CLAIM_EXPIRED. Cocokkan dengan catatan provider sebelum menindaklanjuti secara manual. Crash setelah provider menerima pesan dapat menyebabkan duplikasi pada retry. Jangan menghapus histori atau mengatur ulang SENT.

## IT Clearance dan bukti HRD (2C-3)

1. Cadangkan PostgreSQL dan uji pemulihan pada DB terpisah. Pastikan waktu peristiwa UTC dan `COMPANY_NAME` sesuai kop resmi. Terapkan migrasi `20261217234500_stage_2c3_clearance` dengan `npx.cmd prisma migrate deploy` lalu `npx.cmd prisma generate`. Pertahankan trigger deferred, trigger histori, indeks parsial, dan sequence `clearance_doc_seq`. Hindari db push.
2. Ganti seluruh proses aplikasi sebelum membuka kasus pertama. Penulis versi lama tidak memeriksa blokir clearance. Uji akun ADMIN kedua serta proses grant, revoke, mutasi, resign dan unduh di lingkungan uji. Jalankan `npx.cmd vitest run tests/stage2c3.spec.ts` dengan akses untuk membuat skema PostgreSQL terisolasi.
3. Lindungi endpoint, log dan salinan PDF sebagai data personal. Jangan catat body atau kata kunci pencarian karyawan di reverse proxy. Unduh melalui sesi ADMIN yang masih berlaku. Pastikan cache perantara menghormati private, no-store. Pantau audit CLEARANCE_OPENED, CLEARANCE_CANCELLED, CLEARANCE_FINALIZED, CLEARANCE_DOCUMENT_ISSUED dan CLEARANCE_DOCUMENT_DOWNLOADED.
4. Nomor CLR memakai tahun WIB dan urutan global enam digit. Celah setelah rollback sah. Jangan reset saat pergantian tahun atau pemulihan. Pantau sebelum 999999. Saat insiden, hentikan perubahan kasus dan pemberian tanggungan baru, pertahankan blokir OPEN dan jalur penyelesaian, jangan hapus histori atau menurunkan versi ke penulis yang tidak memiliki guard.
