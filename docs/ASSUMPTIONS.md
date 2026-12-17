# Daftar Asumsi Proyek (ASSUMPTIONS)

Dokumen ini mencatat semua keputusan terbuka pada **Bagian 21 `PROJECT_SPEC.md`** yang menggunakan nilai bawaan (_default_) sesuai instruksi pemilik proyek, beserta asumsi teknis implementasi.

## 1. Keputusan Terbuka Bagian 21 (Nilai Default Diterapkan)

| No  | Hal                                              | Keputusan / Nilai Default yang Dipakai                                                                                                                                             |
| --- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Pilihan final frontend/Android                   | **SvelteKit + Capacitor** (satu codebase dengan dua target build: `adapter-node` untuk server/web admin + API, dan `adapter-static` SPA untuk Android `/m/*`).                     |
| 2   | Target hosting                                   | **VPS + Docker Compose + Caddy** (`app`, `db` PostgreSQL 18, `caddy`, dengan volume persisten `pgdata` dan `evidence_data`).                                                       |
| 3   | `RISK_BLOCK_ON_MOCK`                             | **`true`** (memblokir transaksi jika `isMockLocation = true` dengan kode error `MOCK_LOCATION_BLOCKED`; sinyal risiko lain hanya menandai `NEEDS_REVIEW` atau `SUSPICIOUS`).       |
| 4   | Retensi foto dan data lokasi                     | **365 hari** (`EVIDENCE_RETENTION_DAYS=365`). `AuditLog` disimpan tanpa batas waktu.                                                                                               |
| 5   | Kategori yang `requiresApproval`                 | **Semua `false`** secara bawaan sampai diatur oleh `ADMIN` pada master kategori.                                                                                                   |
| 6   | Aturan eskalasi keterlambatan & kanal notifikasi | Mengikuti **Tabel 7.6** (H-1 pengingat ke peminjam, H+0 peringatan ke peminjam, H+3 notifikasi ke admin, H+7 laporan ke penanggung jawab) melalui abstraksi `NotificationService`. |
| 7   | Definisi shift & kewajiban tutup shift           | **Satu shift per hari kerja per petugas**; tutup shift wajib bagi petugas dengan mencatat alasan untuk setiap barang yang masih keluar (`ShiftItem`).                              |
| 8   | Format kolom impor CSV barang                    | Menggunakan **kolom minimal Bagian 18**: `name`, `category`, `serialNumber` (opsional), `homeLocation` (opsional), `purchasedAt` (opsional), `notes` (opsional).                   |
| 9   | Versi Android minimum                            | Mengikuti default Capacitor 7 (**Android 7.0+ / API 24+**, akan divalidasi kembali saat uji HP kelas bawah pada M6).                                                               |
| 10  | Batas waktu konfirmasi serah terima              | **24 jam** — serah terima (`Handover`) yang belum dikonfirmasi kedua pihak setelah 24 jam ditandai di dashboard admin.                                                             |
| 11  | Deteksi mock location di Capacitor               | Diverifikasi pada M2; pada API server (`POST /api/v1/evidence`), field `isMockLocation` sudah disiapkan dan diuji dengan kebijakan `RISK_BLOCK_ON_MOCK`.                           |
| 12  | Admin utama & penanggung jawab data              | Disediakan akun seed `ADMIN` awal untuk inisialisasi; pemilik proyek menetapkan personil sebelum pilot.                                                                            |
| 13  | Aturan tanggung jawab tertulis                   | Disusun pemilik pada SOP non-teknis; aplikasi menyediakan jejak bukti (`Evidence`), `Handover`, dan `AuditLog` yang tidak dapat diubah.                                            |

## 2. Asumsi Teknis Tambahan (M0)

1. **Masa berlaku token & pencabutan sesi instan (Bagian 12):**
   - Access token (JWT HS256) berlaku **15 menit** dan memuat klaim `sid` (`Session.id`). Variabel `JWT_ACCESS_SECRET` dimuat melalui `$env/dynamic/private` SvelteKit dan divalidasi wajib minimal **32 karakter**.
   - Penandatanganan _signed URL_ foto bukti (`Evidence`) dipisahkan dari kunci JWT menggunakan variabel khusus `EVIDENCE_SIGNING_SECRET` (HMAC-SHA256, wajib minimal **32 karakter**).
   - Refresh token berlaku **30 hari**, dibangkitkan sebagai token acak kriptografis 48 byte (`randomBytes(48).toString('base64url')`), disimpan sebagai hash SHA-256 (`refreshTokenHash`) di tabel `Session`, dan dirotasi setiap kali `/api/v1/auth/refresh` dipanggil. Karena refresh token bersifat _opaque_ (bukan JWT), variabel `JWT_REFRESH_SECRET` dihapus dari `.env.example` agar tidak membingungkan.
   - Setiap request terautentikasi memverifikasi status `Session` (`revokedAt IS NULL` dan `expiresAt > now()`) serta `User.isActive = true` sehingga pencabutan sesi oleh admin berlaku **segera** pada permintaan berikutnya.
2. **Pembatasan percobaan login (Rate Limit - Bagian 12):**
   - Maksimal **5 percobaan gagal per 15 menit** per kombinasi email/IP; percobaan ke-6 mengembalikan HTTP `429` dengan kode error baku `RATE_LIMITED`.
3. **Verifikasi dua langkah (TOTP - BR-19):**
   - Akun `ADMIN` yang sudah memiliki `mfaSecret` wajib menyertakan `totpCode` 6 digit saat login. Pendaftaran/aktivasi TOTP admin dikelola pada M1.
4. **Konfigurasi CORS Ketat untuk Capacitor (Bagian 12):**
   - Origin aplikasi Android Capacitor (`https://localhost` dan `capacitor://localhost`) dikontrol melalui variabel lingkungan `CORS_ALLOWED_ORIGINS` (daftar eksplisit dipisahkan koma, termasuk penanganan preflight `OPTIONS`). Penggunaan wildcard (`*`) ditolak secara otomatis oleh server.
5. **Perpindahan Pemegang Barang Setelah Serah Terima Dikonfirmasi Dua Pihak (Pilihan a — Bagian 7.2):**
   - Setelah kedua pihak (`giver` dan `receiver`) mengonfirmasi `Handover`, pemegang barang aktif (`Loan.borrowerId`) berpindah ke pihak penerima (`receiverId`) dalam transaksi yang sama beserta pencatatan `AuditLog` (`LOAN_HOLDER_TRANSFERRED`).
   - Konsekuensinya: `currentHolder` pada info barang, daftar "Pinjaman Saya", hak pengembalian barang, `responsibleUserId` bawaan saat tutup shift (BR-12), dan proteksi penonaktifan user pemegang barang (`USER_HOLDS_ASSETS`, BR-16) otomatis mengikuti pemegang baru.
6. **Perilaku Antrean Offline pada Serah Terima (`/m/handovers`) dan Shift (`/m/shifts`) (Bagian 7.2, 7.4, 10.2, & BR-12):**
   - **Pembuatan Serah Terima (`HANDOVER_CREATE`) & Foto ber-GPS:** Mengambil koordinat GPS perangkat (`acquireGpsOnce`) untuk watermark serta metadata `Evidence`, lalu menyimpan operasi dan foto bukti ke antrean offline (`enqueueOfflineOperation`) untuk diunggah di latar belakang.
   - **Konfirmasi Serah Terima oleh Pihak Lain (`HANDOVER_CONFIRM`):** Bersifat _online-only_ karena harus memverifikasi status `Loan` aktif secara real-time, memindahkan pemegang (`Loan.borrowerId`), membatalkan handover gantung lain (`SUPERSEDED`), dan menerbitkan `documentNo` resmi. Bila ditekan saat offline, UI menampilkan pesan bahasa Indonesia yang jelas agar pengguna menyambungkan koneksi terlebih dahulu.
   - **Buka & Tutup Shift (`SHIFT_OPEN` & `SHIFT_CLOSE`) serta Jalur Darurat (Lapis 1 & Lapis 2):**
     - **Lapis 1 (Antre `SHIFT_CLOSE` Saat Masih Ada Operasi Barang Tertunda):** Barang dalam payload `SHIFT_CLOSE` dapat diidentifikasi melalui `loanItemId`, `assetId`, atau `assetCode`. Saat petugas mengantrekan `LOAN_CREATE` secara offline lalu menutup shift (`SHIFT_CLOSE`), server memproses batch berurutan berdasarkan `clientCreatedAt` sehingga `LOAN_CREATE` membuat `LoanItem` terlebih dahulu dan `SHIFT_CLOSE` mencocokkan `assetId` tersebut ke `LoanItem` yang baru dibuat. Alasan untuk barang yang ternyata sudah dikembalikan sebelum tutup shift diabaikan (bukan error). Bila saat `SHIFT_CLOSE` diproses masih ada barang keluar yang belum memiliki alasan, server menolak (`REJECTED`) dengan menyebutkan kode barang yang butuh alasan (tanpa mengisi alasan otomatis), dan layar `/m/sync` menyediakan form untuk melengkapi alasan tersebut lalu mengirim ulang.
     - **Lapis 2 (Tutup Shift Darurat oleh ADMIN):** Bila perangkat petugas mati/hilang sinyal permanen, hanya `ADMIN` yang dapat menutup shift atas nama petugas dengan mengisi `emergencyCloseReason` wajib (minimal 10 karakter) beserta alasan per barang keluar. Tindakan ini dicatat di `AuditLog` (`SHIFT_FORCE_CLOSED_BY_ADMIN`), ditampilkan pada "Catatan Shift Sebelumnya" bagi petugas berikutnya, dan mengubah `SHIFT_CLOSE` susulan dari HP petugas yang menyala kembali menjadi `CONFLICT`.
7. **Penilaian Risiko Waktu Foto Offline (`OFFLINE_CAPTURE`, `CLOCK_SKEW`, & `IMPOSSIBLE_JUMP`) (Bagian 9.2, 9.4, 9.7, & 10.2):**
   - Klien mengirimkan `uploadedAtDevice` (jam dinding HP saat foto diunggah) di samping `takenAtDevice` (jam HP saat foto diambil).
   - Penilaian risiko **tidak** membatasi durasi offline dengan `Session.lastSeenAt` (kolom `Session.lastSeenAt` tetap ada untuk pelacakan aktivitas sesi), karena saat HP kembali online setelah offline lama, pembaruan token otomatis (`/api/v1/auth/refresh`) berjalan lebih dulu sebelum unggahan foto dan akan memperbarui `lastSeenAt` ke waktu sekarang sehingga memicu _false positive_ `CLOCK_SKEW_LARGE`.
   - Aturan evaluasi waktu di `evaluateEvidenceRisk`:
     - Jika `uploadedAtDevice` konsisten dengan jam server saat diterima (`|receivedAtServer - uploadedAtDevice| <= 300 detik`), `takenAtDevice` tidak berada di masa depan (toleransi 60 detik), `takenAtDevice` tidak lebih tua dari bukti terakhir pengguna yang sama, dan lama antrean offline (`uploadedAtDevice - takenAtDevice`) berada di bawah batas wajar yang dapat dikonfigurasi (`RISK_MAX_OFFLINE_SEC`, bawaan **24 jam / 86.400 detik**), maka foto dinilai **`NORMAL`** dan diberi catatan informatif **`OFFLINE_CAPTURE`** (bila mengantre `>= 60 detik`) beserta `offlineDelaySec`-nya (bukan `CLOCK_SKEW`).
     - Jika jam HP saat unggah tidak konsisten dengan server (`> 300 detik` atau `> 3600 detik`), atau `takenAtDevice` berada di masa depan, lebih tua dari bukti sebelumnya, atau melampaui batas maksimum antrean offline 24 jam, maka foto ditandai **`CLOCK_SKEW` (`NEEDS_REVIEW`)** atau **`CLOCK_SKEW_LARGE` (`SUSPICIOUS`)** seperti semula.
     - Perhitungan kecepatan **`IMPOSSIBLE_JUMP`** menggunakan waktu pengambilan efektif (`receivedAtServer - offlineDelaySec`), sedangkan waktu resmi pengembalian barang (`LoanItem.returnedAt`) selalu menggunakan jam server.
   - **Keputusan Desain Sadar (Bagian 9.7):** Skor dan alasan risiko (`RiskLevel` / `riskReasons`) adalah **sinyal tinjauan bagi Admin, bukan bukti kriptografis mutlak**. Selisih jam saat unggah (`clockSkewSec`), selisih mentah (`rawClockSkewSec`), lama antrean offline (`offlineDelaySec`), dan penanda `OFFLINE_CAPTURE` ditampilkan secara transparan di halaman peminjaman Admin (`/admin/loans`) untuk ditinjau bersama foto ber-watermark dan riwayat aktivitas.
8. **Keputusan Arsitektur M5 & Tahap 2A (`docs/PLAN_M5_2A.md`):**
   - **Kompatibilitas Mundur Action `can(...)`:** Nama action kebijakan yang sudah ada sejak M0 (`ticket:create` dan `ticket:manage`) **dipertahankan utuh** agar seluruh kontrak dan pengujian M0 tetap berlaku 100%, sedangkan `maintenance:create` dan `maintenance:manage` ditambahkan sebagai alias setara di `src/lib/server/policy/index.ts`, didampingi action baru `maintenance:read`, `handover:document`, `helpdesk:*`, `outage:read_banner`, `outage:read` (`ADMIN` & `OFFICER` untuk membaca daftar & log _downtime_ di `GET /api/v1/outages`), `outage:manage` (`ADMIN`), `job:trigger`, dan `notification:manage`.
   - **Pemisahan `MaintenanceTicket` & `SupportTicket`:** `MaintenanceTicket` mengelola mesin status fisik barang (`AssetStatus` Bagian 5.3), sedangkan `SupportTicket` mengelola layanan Helpdesk IT (`INCIDENT` & `SERVICE_REQUEST`, terkait aset maupun non-aset) dan keduanya dapat ditautkan melalui `SupportTicket.maintenanceTicketId`.
   - **Auto-Close & Kanal Notifikasi:** Batas auto-close tiket berstatus `SOLVED` ditetapkan **3 hari** (`TICKET_AUTO_CLOSE_DAYS=3`); kanal notifikasi mendukung **Telegram Bot API langsung** dan **WhatsApp HTTP Webhook JSON generik**.
9. **Ruang Lingkup Barang Keluar pada Penutupan Shift (`BR-12` & `R-11`):**
   - Pada ruang layanan/gudang IT bersama, tanggung jawab pengawasan fisik barang keluar berpindah lintas petugas antar-shift (bukan hanya barang yang dicatat keluar oleh satu petugas). Oleh karena itu, `getActiveOutstandingLoanItems` di `src/lib/server/services/shiftService.ts` secara sadar menampilkan **seluruh `LoanItem` aktif yang belum dikembalikan di seluruh sistem** (`returnedAt IS NULL`, `Loan.status = 'ACTIVE'`, dan `Asset.status NOT IN ('LOST', 'RETIRED')`) saat penutupan shift (`BR-12`).
   - Untuk meringankan pengisian oleh petugas, setiap baris otomatis mengisi penanggung jawab bawaan (`defaultResponsibleUserId`) dengan pemegang sah terkini (`Loan.borrowerId`, termasuk hasil perpindahan serah terima dua pihak), sehingga petugas cukup memverifikasi dan mencatat keterangan serah jaga bagi petugas shift berikutnya.

## 3. Keputusan Tahap 2B yang disetujui

- K1 — Department opsional pada User dan Asset, satu pemasok dan profil utama. Harga IDR, PO, remoteId dan kontak vendor khusus ADMIN. Relasi departemen-lokasi, multi-PT dan custody ditunda ke 2C.
- K2 (2B-2) — Vault web ADMIN, satu nilai aktif per aset dan jenis (BITLOCKER_RECOVERY_KEY, BIOS_UEFI_PASSWORD, LOCAL_ADMIN), TOTP baru dan kode alasan tiap tulis/buka.
- K3 (2B-3) — Satu aset dan satu perjalanan per tiket, OUT/IN terpisah SJ-YYYY-NNNNNN, tiga tanda tangan basah. COMPANY_NAME opsional, default IT Asset Management (ITAM). REPAIRED perlu serial dan IN. RETIRED boleh tanpa IN dengan hasil eksplisit bila barang tidak kembali.
- K4 (2B-4) — Saldo bulat per SKU. ADMIN master/IN/reverse, OFFICER boleh OUT, rendah saat saldo ≤ minimum termasuk nol. Semua mutasi 2B online.
- K5 — Satu pengingat per tanggal akhir garansi pada H-30 hingga H-0 Asia/Jakarta, IN_APP per ADMIN aktif serta Telegram dan WhatsApp tim sesuai konfigurasi.
- K6 (2B-4) — IPv4 global /8–/30 tanpa overlap atau IP ganda antar-cabang, VLAN 1–4094 sebagai metadata. ADMIN mengelola dan OFFICER membaca termasuk /m/ipam. IPv6 ditunda.

Pada 2B-1, `department:lookup` dan `cmdb:read` untuk ADMIN dan OFFICER. Master, pembelian dan mutasi memakai `master:manage`. Aksi lama tetap berlaku.

### Operasional 2B-1

- Master departemen dan vendor, penautan pengguna, profil serta riwayat aset, filter dan pengingat garansi tersedia di Web Admin. Profil teknis staf di HP diminta saat online dengan `view=technical`, tanpa masuk cache scan/sync. Tanggal beli lama tetap kompatibel. Modul 2B-2 sampai 2B-4 belum diimplementasikan.
- Terapkan `npx.cmd prisma migrate deploy`, jalankan `npx.cmd prisma generate`, lalu jalankan server dengan `npm.cmd run dev` untuk pengembangan. Gunakan variabel notifikasi yang sudah ada. Scheduler mengikuti `JOBS_ENABLED`, dimulai pada permintaan pertama melalui hook server, memeriksa garansi saat mulai dan setiap 24 jam. Pemicu manual tersedia di dashboard. Periksa histori lewat `GET /api/v1/admin/jobs?jobName=WARRANTY_EXPIRY` dan hasil kanal lewat `GET /api/v1/admin/notifications?eventType=WARRANTY_EXPIRY`.
- Klaim pengiriman berlaku 60 detik. Worker memeriksa antrean setiap 15 menit dengan maksimal tiga percobaan dan jeda 15 lalu 30 menit. Setelah proses mati di tengah pengiriman, penyedia mungkin telah menerima pesan sebelum status tersimpan. Periksa penyedia bila klaim terakhir kedaluwarsa. Kanal tanpa konfigurasi berstatus SKIPPED.
- Jalankan `npx.cmd vitest run tests/stage2b1.spec.ts` untuk regresi terfokus. Pengiriman eksternal memakai adapter tiruan saat pengujian.

### Operasional 2B-2

- Hanya ADMIN aktif via sesi Web Admin. Aksi baru `asset_secret:metadata`, `asset_secret:write`, dan `asset_secret:reveal` menggunakan validasi ulang di transaksi. Kunci L2 user → L3 asset_secret (36). Tidak ada rute mobile atau sinkronisasi kredensial.
- Kirim JSON `reasonCode` dan `totpCode` enam digit baru untuk PUT dan POST reveal. Daftar alasan tetap adalah `DEVICE_SETUP`, `ACCOUNT_RECOVERY`, `MAINTENANCE`, `SECURITY_INCIDENT`, dan `CREDENTIAL_CHANGE`. Batas per 15 menit adalah 5 kegagalan per akun dan 20 per IP termasuk permintaan yang masih berjalan, mengikuti deployment satu instance. Penolakan dicatat tanpa isi permintaan. Audit sukses hanya berisi metadata.
- PUT juga menerima `expectedRevision` (0 untuk baru) dan `secretValue` (string atau pasangan username dan password). POST reveal mengembalikan satu `secretValue` setelah commit. Tampilan dibersihkan saat kehilangan fokus, berpindah halaman atau setelah 30 detik.
- Kunci runtime `ASSET_VAULT_MASTER_KEY` dibuat dari 32 byte acak kriptografis dalam Base64, versi awal 1. Cadangkan tiap versi di luar DB dan Git. Untuk rotasi hentikan penulis, verifikasi backup, gunakan kunci lama dan baru di proses batch, lanjutkan batch yang terputus, verifikasi dengan kunci baru saja, lalu aktifkan app. Ikuti [DEPLOY §8](DEPLOY.md#8-brankas-aset-2b-2) sebelum aktivasi.
- Jalankan `npx.cmd vitest run tests/stage2b2.spec.ts` untuk pengujian skema PostgreSQL terisolasi, rollback audit, rotasi, DTO dan penghapusan nilai di UI. Tahap 2B-3 dan 2B-4 tetap di luar cakupan.

## 2B-3 — RMA dan surat jalan

- K3 memakai tahun WIB saat terbit dan sequence global dengan celah yang diizinkan. Kop `COMPANY_NAME` kosong memakai **IT Asset Management (ITAM)**. Salinan vendor saat start dan identitas aset saat terbit disimpan pada surat. Cetak ulang memakai versi template semula.
- Foto MAINTENANCE privat sejak unggah melalui jalur kamera BR-04. Satu nota per tiket, tidak dapat dilepas untuk dipakai kembali. Retensi BR-18 tetap berlaku. Tiket lama tanpa vendor master tetap memakai penyelesaian lama.
- Uji dengan `npx.cmd vitest run tests/stage2b3.spec.ts`. Di /admin/maintenance mulai servis vendor, terbitkan OUT, catat kepulangan lewat IN, lengkapi biaya dan hasil, lalu selesaikan. Afkir tanpa IN membutuhkan alasan eksplisit.
