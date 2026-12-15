# RENCANA IMPLEMENTASI: Penyelesaian Milestone M5 (Fase 1.5) & Tahap 2A (Helpdesk Ala GLPI + Operasional Lapangan)

> **Status:** MENUNGGU PERSETUJUAN PEMILIK PROYEK (belum ada perubahan kode/skema yang dijalankan).
> **Acuan:** `PROJECT_SPEC.md` (Bagian 0, 5, 6, 7.5, 7.6, 11.2, 13, 14, 19 M5, 20), `docs/FITUR_TAMBAHAN_IT_SUPPORT.md` (Bagian 2.1–2.3, 2.18, 4, 5), dan `docs/AUDIT_STATUS.md` (`S-03`, `S-11`, `S-12`).

---

## 1. PEMETAAN STATUS SAAT INI & KEPUTUSAN ARSITEKTUR KUNCI

### 1.1 Apa yang Sudah Ada vs Belum Ada di Milestone M5

| Komponen M5 (`PROJECT_SPEC.md` §19)                            | Status Saat Ini di Repo                                                                                                      | Cakupan di Rencana Ini                                                                                                                                                                                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persetujuan peminjaman (`approve` / `reject`)                  | **Sudah jalan** (`/api/v1/loans/{id}/approve` & `/reject`, UI `/admin/loans`)                                                | Tambah pembatalan sebelum disetujui (`POST /api/v1/loans/{id}/cancel`, §11.2) + notifikasi.                                                                                                               |
| Checklist kelengkapan (`AccessoryTemplate` & `AccessoryCheck`) | **Sudah jalan** (backend + UI pinjam/kembali)                                                                                | Dipertahankan & disertakan di PDF Berita Acara.                                                                                                                                                           |
| Keranjang multi-barang (`items[]`)                             | **Backend sudah mendukung**, tetapi UI `/m/keranjang` belum ada & `syncManager` masih memasang 1 foto ke semua item (`S-11`) | Selesaikan dukungan multi-foto offline (`S-11`) + layar keranjang `/m/cart` + foto detail kerusakan `DAMAGE` (`S-03`).                                                                                    |
| Tiket perbaikan (`MaintenanceTicket`) & perawatan berkala      | **Tabel Prisma sudah ada**, tetapi belum ada service, endpoint, maupun layar UI                                              | Diimplementasikan penuh sesuai mesin status Bagian 5.3 (`DAMAGED`/`AVAILABLE` ↔ `IN_MAINTENANCE` → `AVAILABLE`/`RETIRED`).                                                                                |
| Berita Acara Serah Terima PDF                                  | `Handover.documentNo` (`BA-YYYYMMDD-XXXXXX`) **sudah terbit**, generator `src/lib/server/pdf/index.ts` masih stub            | Implementasi generator PDF server-side + endpoint unduh `GET /api/v1/handovers/{id}/document`.                                                                                                            |
| Notifikasi, Eskalasi Keterlambatan & Job Terjadwal             | `src/lib/server/notify/index.ts` & `jobs/index.ts` **masih stub**                                                            | Implementasi `NotificationService` (In-App Log + Telegram Bot + WhatsApp Webhook) + runner job terjadwal (keterlambatan H-1/H+0/H+3/H+7, servis berkala harian, retensi foto BR-18, pengingat SLA tiket). |
| Halaman Tinjau Risiko + Peta, Laporan & Ekspor                 | Risiko baru tampil di daftar `/admin/loans` tanpa halaman khusus/peta; `/reports/*` belum ada                                | Halaman `/admin/risk` (dengan peta pin Leaflet/OSM §13) + `/admin/reports` & ekspor `JSON / CSV / XLSX / PDF`.                                                                                            |

### 1.2 Keputusan Arsitektur Penting (Menjaga Monolith Tetap Sederhana & Anti-Bloat)

1. **Pemisahan Jelas antara `MaintenanceTicket` (Mesin Status Fisik Aset M5) dan `SupportTicket` (Helpdesk IT & Layanan Tahap 2A):**
   - `MaintenanceTicket` tetap menjadi penggerak eksklusif mesin status perangkat fisik Bagian 5.3 (`DAMAGED` / `AVAILABLE` → `IN_MAINTENANCE` → `AVAILABLE` / `RETIRED`, biaya vendor, dan jadwal servis berkala BR-22).
   - `SupportTicket` menangani alur layanan **Helpdesk ala GLPI** (`INCIDENT` & `SERVICE_REQUEST`, terkait aset maupun non-aset seperti WiFi/email/akun/printer, _Sub-Task_ teknisi, _Follow-up_ diskusi & _Private Note_, SLA respon/selesai, konfirmasi `SOLVED` → `CLOSED` + rating, _Log on Behalf_, dan _QR Lapor Cepat_).
   - Bila sebuah `SupportTicket` membutuhkan perbaikan fisik perangkat yang mengunci barang, teknisi/Admin dapat menautkan atau membuat `MaintenanceTicket` dari halaman tiket tersebut (`SupportTicket.maintenanceTicketId`) dalam satu klik tanpa mencampur mesin status `AssetStatus` dengan status diskusi helpdesk.
2. **Kepatuhan Dual-Build SvelteKit + Capacitor (`Bagian 4.4`):**
   - Seluruh layar `/m/*` tetap **100% client-side SPA** (memanggil `mobileApi` ke `/api/v1/...`, tanpa `+page.server.ts`).
   - Halaman **QR Lapor Cepat Ruangan/Aset** diletakkan di rute web `/lapor/[qrToken]` (dilayani `adapter-node` saat QR dipindai kamera HP karyawan biasa lewat browser tanpa perlu install APK), sekaligus tetap bisa dibuka dari dalam `/m/*`.
3. **Kepatuhan Transaksi, Lock `L0 -> L5`, Append-Only, & Retensi (BR-13, BR-17, BR-18):**
   - Tidak ada _hard delete_ pada `SupportTicket`, `MaintenanceTicket`, `OutageAnnouncement`, `Evidence`, maupun `AuditLog`.
   - Retensi foto (BR-18): saat umur foto melampaui `EVIDENCE_RETENTION_DAYS` (default 365 hari), job hanya menghapus **berkas JPEG fisik** di `.storage/evidence/` dan menandai metadata `Evidence.purgedAt` + `AuditLog` (`EVIDENCE_FILE_PURGED_BY_RETENTION`), bukan menghapus baris `Evidence`.
   - Urutan advisory lock di `src/lib/server/locks.ts` diperluas secara aman: `ticket` ditempatkan di **Level 3 (`L3c`, sejajar `shift_user` & `loan`, tiebreaker `32`)** sehingga transaksi tiket yang mengubah status `Asset` (`L5`) atau mengunci `Evidence` (`L4`) selalu mematuhi urutan naik `L0 -> L1 -> L2 -> L3 -> L4 -> L5`.
4. **Dependensi Baru yang Ringan & Terverifikasi Node 22:**
   - **PDF Berita Acara & Laporan:** `pdfkit` (`@types/pdfkit`) — murni Node stream tanpa headless Chromium (hemat RAM di VPS 2 GB).
   - **Ekspor Excel (`.xlsx`):** pembangkit XML Spreadsheet/OpenXML ringan atau `exceljs` di sisi server (diverifikasi bebas kerentanan sebelum dipasang).
   - **Peta Risiko di Web Admin:** `leaflet` + tile OpenStreetMap sesuai `PROJECT_SPEC.md` Bagian 13 (hanya dimuat dinamis di browser pada rute `/admin/*`).
   - **Telegram & WhatsApp Gateway:** memakai `fetch` bawaan Node 22 ke Telegram Bot HTTP API dan endpoint HTTP Webhook WhatsApp generik (Fonnte/WAHA/Wablas/custom JSON webhook dengan HMAC header opsional)—tanpa SDK berat.

---

## 2. PERUBAHAN SKEMA PRISMA & CONSTRAINT SQL

Seluruh perubahan bersifat _additive_ (menambah tabel, enum, dan kolom opsional/bernilai default) sehingga **100% kompatibel mundur** dengan data M0–M4 yang sudah ada.

### 2.1 Perluasan Kecil pada Model Eksisting

1. **`Location`:**
   - `quickReportToken String? @unique` — token acak kriptografis (seperti `Asset.qrToken`, BR-23) untuk cetak **QR Lapor Cepat Ruangan/Lokasi** (mis. Ruang Meeting, Area Fotokopi) tanpa mengekspos UUID internal dan dapat dirotasi Admin bila disalahgunakan.
2. **`LoanItem`:**
   - `damageEvidenceId String?` + relasi `damageEvidence Evidence? @relation("LoanItemDamage", ...)` + partial unique index `loan_item_damage_evidence_unique` — menutup temuan audit **`S-03` (BR-09: foto detail kerusakan wajib saat `returnCondition = DAMAGED`)**.
3. **`Evidence`:**
   - Tambah nilai enum `EvidencePurpose`: `TICKET` (foto laporan/pengerjaan helpdesk).
   - `purgedAt DateTime?` dan `purgeReason String?` — mencatat penghapusan berkas fisik oleh job retensi BR-18 agar signed URL mengembalikan `410 Gone` dengan keterangan jelas bahwa berkas telah melewati masa retensi.

### 2.2 Enum & Model Baru (Tahap 2A + Job/Notifikasi M5)

```prisma
enum SupportTicketType {
  INCIDENT         // Gangguan / kerusakan
  SERVICE_REQUEST  // Permintaan layanan IT
}

enum SupportTicketStatus {
  NEW              // Baru masuk (belum ditugaskan / belum direspon)
  IN_PROGRESS      // Sedang dikerjakan teknisi
  ON_HOLD          // Menunggu user / vendor / sparepart (opsional jeda info)
  SOLVED           // Teknisi menyatakan selesai, menunggu konfirmasi pelapor
  CLOSED           // Dikonfirmasi selesai oleh pelapor atau auto-close
  CANCELLED        // Dibatalkan (bukan hard delete - BR-17)
}

enum SupportTicketSource {
  WEB_PORTAL
  MOBILE_APP
  QUICK_QR         // Lapor cepat via scan QR ruangan/aset tanpa login penuh
  ON_BEHALF        // Dicatat petugas IT atas nama user (telepon/WA)
}

enum TicketTaskStatus {
  TODO
  IN_PROGRESS
  DONE
  SKIPPED
}

enum OutageSeverity {
  INFO
  DEGRADED
  MAJOR_OUTAGE
}

enum OutageStatus {
  ACTIVE           // Tampil di Broadcast Banner bila showBanner = true
  RESOLVED         // Gangguan pulih, tersimpan sebagai log downtime historis
}

enum NotificationChannel {
  IN_APP
  TELEGRAM
  WHATSAPP
}

enum NotificationDeliveryStatus {
  PENDING
  SENT
  FAILED
  SKIPPED
}

model TicketCategory {
  id                  String            @id @default(uuid())
  name                String            @unique
  defaultType         SupportTicketType @default(INCIDENT)
  responseSlaMinutes  Int               @default(60)   // Target respon pertama (mis. 60 menit)
  resolveSlaMinutes   Int               @default(480)  // Target selesai (mis. 8 jam)
  isActive            Boolean           @default(true)
  createdAt           DateTime          @default(now())

  tickets SupportTicket[]
}

model SupportTicket {
  id                  String              @id @default(uuid())
  code                String              @unique // mis. TKT-202612-0001
  type                SupportTicketType   @default(INCIDENT)
  status              SupportTicketStatus @default(NEW)
  source              SupportTicketSource @default(MOBILE_APP)
  priority            Int                 @default(2) // 1 Urgent/Tinggi, 2 Normal, 3 Rendah
  categoryId          String
  title               String
  description         String

  // Pelapor: user terautentikasi ATAU identitas pelapor QR Cepat
  requesterId         String?
  guestReporterName   String?
  guestReporterNik    String?
  guestReporterContact String?            // No WA / ext telepon pelapor QR cepat

  createdById         String?             // Diisi petugas bila source = ON_BEHALF
  assignedToId        String?             // Teknisi PIC (OFFICER / ADMIN)

  // Konteks aset & lokasi (opsional untuk tiket non-aset seperti WiFi/email)
  assetId             String?
  locationId          String?
  maintenanceTicketId String?             @unique // Tautan bila memicu perbaikan fisik aset (M5)

  // Pengukuran SLA & Siklus Penyelesaian
  firstRespondDueAt   DateTime
  firstRespondedAt    DateTime?
  resolveDueAt        DateTime
  solvedAt            DateTime?
  solutionSummary     String?
  closedAt            DateTime?
  satisfactionRating  Int?                // 1..5 saat konfirmasi selesai
  satisfactionComment String?
  reopenCount         Int                 @default(0)
  clientOpId          String?             @unique // Idempotensi pembuatan tiket dari HP

  createdAt           DateTime            @default(now())
  updatedAt           DateTime            @updatedAt

  category          TicketCategory     @relation(fields: [categoryId], references: [id])
  requester         User?              @relation("SupportTicketRequester", fields: [requesterId], references: [id])
  createdBy         User?              @relation("SupportTicketCreator", fields: [createdById], references: [id])
  assignedTo        User?              @relation("SupportTicketAssignee", fields: [assignedToId], references: [id])
  asset             Asset?             @relation(fields: [assetId], references: [id])
  location          Location?          @relation(fields: [locationId], references: [id])
  maintenanceTicket MaintenanceTicket? @relation(fields: [maintenanceTicketId], references: [id])
  tasks             TicketTask[]
  followups         TicketFollowup[]
  evidences         SupportTicketEvidence[]

  @@index([status, priority, resolveDueAt])
  @@index([requesterId, status])
  @@index([assignedToId, status])
  @@index([assetId])
  @@index([locationId])
}

model TicketTask {
  id             String           @id @default(uuid())
  ticketId       String
  title          String
  description    String?
  status         TicketTaskStatus @default(TODO)
  assigneeId     String?
  spentMinutes   Int              @default(0) // Worklog durasi pengerjaan teknisi
  sortOrder      Int              @default(0)
  completedAt    DateTime?
  createdById    String
  createdAt      DateTime         @default(now())
  updatedAt      DateTime         @updatedAt

  ticket    SupportTicket @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  assignee  User?         @relation("TicketTaskAssignee", fields: [assigneeId], references: [id])
  createdBy User          @relation("TicketTaskCreator", fields: [createdById], references: [id])

  @@index([ticketId, sortOrder])
  @@index([assigneeId, status])
}

model TicketFollowup {
  id         String   @id @default(uuid())
  ticketId   String
  authorId   String?
  authorName String   // Menyimpan nama penulis (mendukung tindak lanjut sistem/pelapor)
  body       String
  isPrivate  Boolean  @default(false) // true = hanya terlihat oleh ADMIN & OFFICER
  evidenceId String?
  createdAt  DateTime @default(now())

  ticket   SupportTicket @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  author   User?         @relation(fields: [authorId], references: [id])
  evidence Evidence?     @relation(fields: [evidenceId], references: [id])

  @@index([ticketId, createdAt])
}

model SupportTicketEvidence {
  id         String   @id @default(uuid())
  ticketId   String
  evidenceId String   @unique
  caption    String?
  createdAt  DateTime @default(now())

  ticket   SupportTicket @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  evidence Evidence      @relation(fields: [evidenceId], references: [id])

  @@index([ticketId])
}

model OutageAnnouncement {
  id              String         @id @default(uuid())
  title           String
  message         String
  serviceName     String         // mis. "Internet ISP Utama (Biznet)", "Server ERP"
  vendorName      String?
  severity        OutageSeverity @default(MAJOR_OUTAGE)
  status          OutageStatus   @default(ACTIVE)
  showBanner      Boolean        @default(true)
  startedAt       DateTime       @default(now())
  estimatedUpAt   DateTime?
  resolvedAt      DateTime?
  downtimeMinutes Int?           // Dihitung otomatis saat resolvedAt diisi
  rootCauseNote   String?        // Catatan post-mortem internal/evaluasi SLA vendor
  createdById     String
  resolvedById    String?
  createdAt       DateTime       @default(now())
  updatedAt       DateTime       @updatedAt

  createdBy  User  @relation("OutageCreatedBy", fields: [createdById], references: [id])
  resolvedBy User? @relation("OutageResolvedBy", fields: [resolvedById], references: [id])

  @@index([status, showBanner, startedAt])
}

model NotificationDelivery {
  id             String                     @id @default(uuid())
  dedupeKey      String                     @unique // Anti-spam idempoten (mis. "LOAN_OVERDUE_D0:<loanItemId>:2026-12-16")
  eventType      String                     // mis. "LOAN_DUE_H_MINUS_1", "TICKET_URGENT_CREATED", "TICKET_SLA_WARNING"
  channel        NotificationChannel
  recipientUserId String?
  destination    String?                    // Chat ID Telegram / Nomor WA tujuan (disamarkan di DTO non-admin)
  subject        String?
  body           String
  status         NotificationDeliveryStatus @default(PENDING)
  errorMessage   String?
  attempts       Int                        @default(0)
  sentAt         DateTime?
  createdAt      DateTime                   @default(now())

  recipientUser User? @relation(fields: [recipientUserId], references: [id])

  @@index([recipientUserId, createdAt])
  @@index([status, createdAt])
}

model ScheduledJobRun {
  id          String    @id @default(uuid())
  jobName     String    // "OVERDUE_ESCALATION" | "PERIODIC_MAINTENANCE" | "EVIDENCE_RETENTION" | "TICKET_SLA_CHECK"
  startedAt   DateTime  @default(now())
  finishedAt  DateTime?
  ok          Boolean   @default(true)
  summary     Json?
  errorText   String?

  @@index([jobName, startedAt])
}
```

### 2.3 Constraint SQL Tambahan di Migrasi

1. `CREATE UNIQUE INDEX "loan_item_damage_evidence_unique" ON "LoanItem" ("damageEvidenceId") WHERE "damageEvidenceId" IS NOT NULL;` (menjamin foto detail kerusakan sekali pakai di level PostgreSQL).
2. `CREATE UNIQUE INDEX "ticket_followup_evidence_unique" ON "TicketFollowup" ("evidenceId") WHERE "evidenceId" IS NOT NULL;`.
3. `ALTER TABLE "SupportTicket" ADD CONSTRAINT "support_ticket_rating_range" CHECK ("satisfactionRating" IS NULL OR ("satisfactionRating" BETWEEN 1 AND 5));`.
4. Perbarui `verifyEvidenceNotReferencedInDb` di `src/lib/server/services/evidenceService.ts` agar ikut memeriksa `LoanItem.damageEvidenceId`, `SupportTicketEvidence.evidenceId`, dan `TicketFollowup.evidenceId`.

---

## 3. KEBIJAKAN OTORISASI TERPUSAT `can(user, action, resource)` & DTO PRIVASI

Seluruh endpoint baru **wajib** memanggil `assertCan(...)` di server (`src/lib/server/policy/index.ts`, BR-03) dan menyaring respons lewat `src/lib/server/dto/index.ts`:

| Action `can(...)`                                                   |                         `ADMIN`                         |                                       `OFFICER` (Petugas / IT Support)                                        |                                            `BORROWER` (Karyawan / Peminjam)                                            |
| ------------------------------------------------------------------- | :-----------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------: |
| `maintenance:create` _(dulu `ticket:create`)_                       |                           Ya                            |                                         Ya (melapor kerusakan barang)                                         |                                                         Tidak                                                          |
| `maintenance:manage` _(dulu `ticket:manage`)_                       | Ya (mulai, vendor, biaya, selesai `REPAIRED`/`RETIRED`) |                                                     Tidak                                                     |                                                         Tidak                                                          |
| `maintenance:read`                                                  |                       Ya (semua)                        |                                       Ya (semua tiket perbaikan barang)                                       |                                                         Tidak                                                          |
| `handover:document`                                                 |                      Ya (semua BA)                      |                                            Ya (BA yang ia tangani)                                            |                      Hanya bila ia `giver`, `receiver`, atau `borrower` pada `Handover` tersebut                       |
| `helpdesk:category_manage`                                          |                           Ya                            |                                        Tidak (GET daftar aktif: semua)                                        |                                            Tidak (GET daftar aktif: semua)                                             |
| `helpdesk:create`                                                   |              Ya (termasuk _Log on Behalf_)              |                                         Ya (termasuk _Log on Behalf_)                                         |                                          Ya (hanya `requesterId === user.id`)                                          |
| `helpdesk:read`                                                     |                       Ya (semua)                        |                                           Ya (semua tiket helpdesk)                                           |                                    Hanya tiket miliknya (`requesterId === user.id`)                                    |
| `helpdesk:work`                                                     |                           Ya                            | Ya (klaim/assign, ubah status `IN_PROGRESS`/`ON_HOLD`/`SOLVED`, kelola `TicketTask`, tulis `isPrivate: true`) |                                                         Tidak                                                          |
| `helpdesk:confirm_close`                                            |                           Ya                            |                                   Tidak (kecuali ia sendiri `requesterId`)                                    | Hanya pemilik tiket (`requesterId === user.id`: konfirmasi `SOLVED -> CLOSED` + rating atau _Reopen_ ke `IN_PROGRESS`) |
| `outage:read_banner`                                                |                           Ya                            |                                                      Ya                                                       |                   Ya (+ publik di halaman `/lapor/[qrToken]` tanpa detail `rootCauseNote` internal)                    |
| `outage:manage`                                                     |    Ya (buat/matikan banner & _resolve_ log downtime)    |                               Tidak (bisa baca daftar downtime di panel tiket)                                |                                                         Tidak                                                          |
| `job:trigger` / `notification:manage` / `report:read` / `risk:read` |                           Ya                            |                                                     Tidak                                                     |                                                         Tidak                                                          |

**Aturan Penyaringan DTO (`src/lib/server/dto/index.ts`):**

- Untuk `BORROWER`, semua baris `TicketFollowup` dengan `isPrivate === true` **wajib dibuang di server** sebelum meninggalkan service/DTO, `rootCauseNote` internal pada `OutageAnnouncement` disembunyikan, dan `email` pengguna lain tetap dihapus oleh `mapParticipantSummaryDto`.

---

## 4. RANCANGAN ENDPOINT API (`/api/v1/*`)

### 4.1 Penyelesaian M5 (Perbaikan Aset, Keranjang/Pembatalan, Berita Acara PDF, Job, Laporan)

| Metode     | Endpoint                                    | Otorisasi `can(...)`  | Fungsi & Aturan Transaksional                                                                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`     | `/api/v1/loans/{id}/cancel`                 | `loan:cancel`         | Membatalkan peminjaman yang masih `PENDING_APPROVAL`, mengembalikan `Asset.status -> AVAILABLE`, mengisi `LoanItem.returnedAt = now`, + `AuditLog` (`LOAN_CANCELLED`).                                                                                                                                        |
| `GET`      | `/api/v1/handovers/{id}/document`           | `handover:document`   | Menghasilkan stream `application/pdf` **Berita Acara Serah Terima** (hanya untuk `Handover` yang sudah terkonfirmasi dua pihak & memiliki `documentNo` `BA-*`), lengkap dengan foto bukti tertanam, lokasi, kondisi, checklist kelengkapan, dan waktu konfirmasi kedua pihak (Bagian 13).                     |
| `GET`      | `/api/v1/maintenance-tickets`               | `maintenance:read`    | Daftar tiket perbaikan & perawatan berkala dengan filter `status`, `kind`, `assetId`, paginasi.                                                                                                                                                                                                               |
| `POST`     | `/api/v1/maintenance-tickets`               | `maintenance:create`  | Membuka tiket `OPEN` (`REPAIR` atau `PERIODIC`), opsional menautkan `sourceLoanItemId` / `supportTicketId` + `AuditLog` (`MAINTENANCE_TICKET_OPENED`).                                                                                                                                                        |
| `POST`     | `/api/v1/maintenance-tickets/{id}/start`    | `maintenance:manage`  | Memulai pengerjaan (`OPEN -> IN_PROGRESS`), mencatat `handler` (`INTERNAL`/`VENDOR`), `vendorName`, `sentToVendorAt`, `expectedDoneAt`, serta mengklaim `Asset.status` (`DAMAGED` atau `AVAILABLE` → `IN_MAINTENANCE`) secara atomik; menolak dengan `409` bila barang masih `BORROWED` (BR-22) + `AuditLog`. |
| `POST`     | `/api/v1/maintenance-tickets/{id}/complete` | `maintenance:manage`  | Menyelesaikan tiket (`IN_PROGRESS -> DONE`), mencatat `cost`, `result`, `outcome` (`REPAIRED` → `Asset.status = AVAILABLE`; `RETIRED` → `Asset.status = RETIRED`), memperbarui `lastMaintenanceAt` & `nextMaintenanceAt` + `AuditLog`.                                                                        |
| `GET`      | `/api/v1/risk/evidences`                    | `risk:read`           | Daftar bukti foto berisiko (`NEEDS_REVIEW` / `SUSPICIOUS` / semua ber-koordinat) dengan filter level risiko, alasan, rentang tanggal, user, lokasi + signed URL & koordinat pin peta.                                                                                                                         |
| `GET`      | `/api/v1/reports/{kind}`                    | `report:read`         | `kind` ∈ `loans` \| `overdue` \| `risk` \| `maintenance` \| `shifts` \| `outages` \| `tickets`. Mendukung `?from=&to=&locationId=&categoryId=&format=json\|csv\|xlsx\|pdf`.                                                                                                                                   |
| `GET/POST` | `/api/v1/admin/jobs`                        | `job:trigger`         | `GET`: riwayat eksekusi `ScheduledJobRun` & status scheduler; `POST`: pemicu manual terautentikasi Admin untuk uji/jalankan segera (`OVERDUE_ESCALATION`, `PERIODIC_MAINTENANCE`, `EVIDENCE_RETENTION`, `TICKET_SLA_CHECK`).                                                                                  |
| `GET/POST` | `/api/v1/admin/notifications`               | `notification:manage` | `GET`: log pengiriman `NotificationDelivery` (filter gagal/terkirim); `POST /test`: uji kirim pesan tes ke Telegram / WhatsApp Webhook.                                                                                                                                                                       |

### 4.2 Tahap 2A (Helpdesk Ala GLPI, Sub-Task, Follow-up, QR Lapor Cepat, Banner Gangguan)

| Metode           | Endpoint                                           | Otorisasi `can(...)`                        | Fungsi & Aturan Transaksional                                                                                                                                                                                                                                                                         |
| ---------------- | -------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST`       | `/api/v1/ticket-categories`                        | `asset:read` / `helpdesk:category_manage`   | Daftar kategori tiket helpdesk beserta target SLA; `POST` & `PATCH /{id}` khusus `ADMIN`.                                                                                                                                                                                                             |
| `GET`            | `/api/v1/support-tickets`                          | `helpdesk:read`                             | Daftar tiket helpdesk (otomatis terfilter hanya milik sendiri untuk `BORROWER`), filter `status`, `type`, `priority`, `assignedToId`, `overdueSlaOnly`, `search`.                                                                                                                                     |
| `POST`           | `/api/v1/support-tickets`                          | `helpdesk:create`                           | Buat tiket `INCIDENT` / `SERVICE_REQUEST` (mendukung `requesterId` lain bila `ADMIN`/`OFFICER` melakukan _Log on Behalf_, menghitung `firstRespondDueAt` & `resolveDueAt` dari `TicketCategory`, melampirkan `evidenceId` opsional, mengirim notifikasi instan bila prioritas _Urgent_ + `AuditLog`). |
| `GET`            | `/api/v1/support-tickets/{id}`                     | `helpdesk:read`                             | Detail tiket lengkap dengan indikator sisa waktu SLA, `tasks[]`, `followups[]` (tanpa _private note_ bagi `BORROWER`), lampiran foto signed URL, dan tautan `maintenanceTicket`.                                                                                                                      |
| `PATCH`          | `/api/v1/support-tickets/{id}`                     | `helpdesk:work`                             | Assign teknisi (`assignedToId`), ubah prioritas/status (`IN_PROGRESS`, `ON_HOLD`, `SOLVED` + `solutionSummary`, `CANCELLED`), mengisi `firstRespondedAt` otomatis saat respon pertama teknisi, atau menautkan ke `MaintenanceTicket`.                                                                 |
| `POST`           | `/api/v1/support-tickets/{id}/confirm`             | `helpdesk:confirm_close`                    | Pelapor mengonfirmasi tiket `SOLVED`: `action = 'CLOSE'` (+ `satisfactionRating` 1–5 & komentar) mengubah ke `CLOSED`; `action = 'REOPEN'` (+ alasan wajib) mengembalikan ke `IN_PROGRESS` dan menaikkan `reopenCount`.                                                                               |
| `POST/PATCH`     | `/api/v1/support-tickets/{id}/tasks` (`/{taskId}`) | `helpdesk:work`                             | Tambah/ubah _Sub-Task_ teknisi (`TODO` / `IN_PROGRESS` / `DONE` / `SKIPPED`), PIC teknisi, dan _worklog_ `spentMinutes` (+ `AuditLog`).                                                                                                                                                               |
| `POST`           | `/api/v1/support-tickets/{id}/followups`           | `helpdesk:read` + cek `isPrivate`           | Tambah komentar diskusi atau lampiran foto tindak lanjut; `isPrivate: true` ditolak (`403`) bila pemanggil adalah `BORROWER`; komentar pertama dari teknisi otomatis mengisi `firstRespondedAt`.                                                                                                      |
| `POST`           | `/api/v1/locations/{id}/quick-qr`                  | `master:manage`                             | Menerbitkan / merotasi `Location.quickReportToken` dan mengembalikan SVG QR Ruangan siap cetak (+ `AuditLog`).                                                                                                                                                                                        |
| `GET`            | `/api/v1/quick-report/{token}`                     | Publik (_rate-limited_ per IP)              | Mengambil info ringkas titik QR (`Location` berdasarkan `quickReportToken` atau `Asset` berdasarkan `qrToken`), daftar `TicketCategory` aktif, dan `OutageAnnouncement` aktif (agar user langsung melihat bila sedang ada gangguan massal sebelum melapor).                                           |
| `POST`           | `/api/v1/quick-report/{token}`                     | Publik (_rate-limited_ ketat per IP+token)  | Mengirim laporan cepat tanpa login (wajib `guestReporterName`, `guestReporterNik`/`guestReporterContact`, `categoryId`, `title`, `description`, foto JPEG kamera opsional maks 5 MB), otomatis membuat `SupportTicket` (`source = QUICK_QR`) dan mengirim alert Telegram/WA ke tim IT.                |
| `GET`            | `/api/v1/outages/active`                           | Publik / semua                              | Daftar banner gangguan aktif (`status = ACTIVE`, `showBanner = true`) untuk ditampilkan di bagian atas `/m/*`, `/admin/*`, dan `/lapor/[token]`.                                                                                                                                                      |
| `GET/POST/PATCH` | `/api/v1/outages` (`/{id}`)                        | `outage:manage` (GET list: `helpdesk:work`) | Kelola pengumuman gangguan massal & log _downtime_ ISP/Server; saat diubah ke `RESOLVED`, sistem otomatis menghitung `downtimeMinutes` dan mencatat `rootCauseNote` + `AuditLog`.                                                                                                                     |

---

## 5. RANCANGAN LAYAR WEB ADMIN (`/admin/*`), ANDROID (`/m/*`), DAN QR PUBLIK

### 5.1 Web Admin (`/admin/*`)

1. **Komponen Global Banner Gangguan di `/admin/+layout.svelte`:** Menampilkan bar peringatan aktif di atas halaman bila ada `OutageAnnouncement` berstatus `ACTIVE` + navigasi baru yang tertata rapi.
2. **`/admin/helpdesk` & `/admin/helpdesk/[id]` (Tahap 2A):**
   - Antrean tiket Helpdesk dengan badge SLA (_Aman / Hampir Lewat / Overdue_), filter jenis (`INCIDENT` / `SERVICE_REQUEST`), prioritas, teknisi PIC, serta tombol cepat **"+ Catat Tiket Atas Nama User (_Log on Behalf_)"**.
   - Halaman detail tiket: panel diskusi _Follow-up_ (tab _Balasan Publik_ vs _Catatan Internal IT_), daftar checklist _Sub-Task_ & total menit _worklog_, foto bukti _before/after_, serta tombol **"Buat Tiket Perbaikan Fisik Aset"** bila aset harus masuk status `IN_MAINTENANCE`.
3. **`/admin/maintenance` (M5):**
   - Daftar & form pengerjaan `MaintenanceTicket` (`REPAIR` dari pengembalian rusak maupun `PERIODIC` dari jadwal servis berkala), pencatatan pengiriman ke vendor (`vendorName`, `sentToVendorAt`, `expectedDoneAt`), penyelesaian (`cost`, `result`, pilihan hasil `REPAIRED` → barang `AVAILABLE` atau `RETIRED` → barang `RETIRED`).
4. **`/admin/outages` (Tahap 2A):**
   - Saklar cepat nyala/mati _Broadcast Banner_ gangguan massal + tabel riwayat _Log Downtime ISP/Server_ (total durasi mati per vendor/layanan dan catatan _post-mortem_).
5. **`/admin/risk` (M5):**
   - Halaman khusus **Tinjau Risiko & Peta Bukti**: peta interaktif Leaflet + OpenStreetMap dengan lingkaran radius lokasi resmi & pin posisi foto bukti, perbandingan jam HP vs jam server (`clockSkewSec` & `offlineDelaySec`), filter `SUSPICIOUS` / `NEEDS_REVIEW`, dan pratinjau foto ber-watermark.
6. **`/admin/reports` (M5):**
   - Pusat laporan & unduh ekspor (`CSV`, `XLSX`, `PDF`) untuk: Peminjaman, Keterlambatan, Perbaikan & Biaya, Laporan Shift, Daftar Risiko, Log Downtime, dan Rekap SLA Helpdesk, ditambah panel ringkas status Job Terjadwal & Log Notifikasi Telegram/WA.
7. **Tambahan pada Halaman Eksisting:**
   - `/admin/locations`: tombol **"Cetak QR Lapor Cepat Ruangan"** (beserta opsi rotasi token).
   - `/admin/loans` & `/m/handovers`: tombol **"Unduh Berita Acara PDF (`BA-*`)"** pada serah terima yang telah dikonfirmasi dua pihak.

### 5.2 Aplikasi Lapangan Android (`/m/*` — Murni Client API / SPA)

1. **Banner Gangguan Massal di `/m/+layout.svelte`:** Tampil otomatis di atas semua layar lapangan saat ada gangguan aktif (disimpan juga di cache sesi terakhir).
2. **Keranjang Pinjam Multi-Barang `/m/cart` + Perbaikan `S-11` & `S-03` (M5):**
   - Petugas/peminjam dapat memindai beberapa barang `AVAILABLE` ke keranjang, memotret bukti masing-masing item (`pendingEvidences[]` terindeks per item di `syncManager.ts` sehingga patuh aturan 1 foto per `LoanItem`), lalu mengirim 1 form peminjaman untuk seluruh keranjang (mendukung offline queue).
   - Pada form pengembalian `/m/assets/[code]` saat kondisi dipilih **`DAMAGED`**, wajib mengambil **foto kedua khusus detail kerusakan (`purpose = DAMAGE`)** sehingga aturan **BR-09 (`S-03`)** terpenuhi penuh.
   - Saat barang berstatus `IN_MAINTENANCE` di-scan di `/m/assets/[code]`, layar menampilkan keterangan _"Sedang dalam perbaikan"_ beserta estimasi selesai (`expectedDoneAt`) tanpa tombol Pinjam (Bagian 7.5).
3. **Tab / Menu Tiket Helpdesk `/m/tickets` & `/m/tickets/[id]` (Tahap 2A):**
   - **Untuk `BORROWER`:** Tombol **"Lapor Kendala / Minta Bantuan IT"** (bisa langsung dari tombol _"Lapor Kerusakan"_ di layar scan barang `/m/assets/[code]` sehingga kode barang & lokasi otomatis terisi, atau tiket umum tanpa barang), memantau balasan tim IT, dan menekan **"Konfirmasi Selesai + Rating"** (atau _"Masih Bermasalah / Buka Kembali"_) saat status `SOLVED`.
   - **Untuk `OFFICER` / `ADMIN`:** Melihat daftar tiket yang ditugaskan di HP, mencentang _Sub-Task_ teknisi di lapangan, memotret foto hasil pengerjaan dengan kamera ber-watermark (`EvidencePurpose.TICKET`), membalas _Follow-up_ / _Private Note_, mencatat _Log on Behalf_, dan menandai tiket `SOLVED`.

### 5.3 Halaman Web Lapor Cepat QR (`/lapor/[token]` — Tahap 2A)

- Diakses langsung dari kamera HP karyawan saat memindai stiker QR di Ruang Meeting / Printer / Aset tanpa harus login akun terlebih dahulu:
  1. Menampilkan **Banner Gangguan Aktif** paling atas (bila WiFi/ISP memang sedang gangguan massal, user langsung tahu tanpa perlu kirim tiket duplikat).
  2. Menampilkan nama Ruangan atau nama Aset yang dipindai.
  3. Form singkat: Nama Pelapor, NIK/Divisi, Kontak WA/Ext, Kategori Masalah, Deskripsi singkat, dan foto kamera opsional → terbit nomor tiket `TKT-...` untuk referensi pelapor.

---

## 6. NOTIFIKASI (TELEGRAM & WHATSAPP) DAN JOB TERJADWAL

### 6.1 Variabel Lingkungan Baru di `.env.example` (Tanpa Nilai Rahasia)

```dotenv
# Scheduler internal di dalam proses server Node (set false bila dipicu cron eksternal)
JOBS_ENABLED=true
TICKET_AUTO_CLOSE_DAYS=3

# Kanal Notifikasi Telegram Bot (opsional; bila kosong pengiriman ditandai SKIPPED tanpa error)
TELEGRAM_BOT_TOKEN=
TELEGRAM_IT_GROUP_CHAT_ID=

# Kanal Notifikasi WhatsApp Gateway HTTP Webhook generik (opsional)
WHATSAPP_WEBHOOK_URL=
WHATSAPP_WEBHOOK_SECRET=
IT_ESCALATION_SUPERVISOR_CONTACT=
```

### 6.2 Rincian 4 Job Terjadwal (`src/lib/server/jobs/`)

Seluruh job bersifat **idempoten**, mencatat `ScheduledJobRun`, memakai kunci global `lockGlobalGuard` agar tidak berjalan ganda, dan menggunakan `NotificationDelivery.dedupeKey` agar satu kejadian tidak pernah mengirim spam berulang:

1. **`runOverdueEscalationJob` (Tiap Jam — Bagian 7.6 & 14):**
   - Mengevaluasi `LoanItem` aktif (`returnedAt IS NULL`, `loan.status = 'ACTIVE'`):
     - **H-1 (24 jam sebelum jatuh tempo):** pengingat ke peminjam.
     - **H+0 (lewat `expectedReturnAt`):** peringatan keterlambatan ke peminjam.
     - **H+3 hari:** eskalasi ke grup IT / `ADMIN`.
     - **H+7 hari:** laporan eskalasi ke kontak penanggung jawab/atasan (`IT_ESCALATION_SUPERVISOR_CONTACT` + `ADMIN`).
2. **`runPeriodicMaintenanceJob` (Harian — Bagian 14 & BR-22):**
   - Mencari `Asset` non-`RETIRED`/`LOST` yang `nextMaintenanceAt <= now()` dan belum memiliki `MaintenanceTicket` aktif (`OPEN` / `IN_PROGRESS`), lalu membuka tiket `MaintenanceTicket` (`kind = PERIODIC`, `status = OPEN`) + `AuditLog`. Sesuai **BR-22**, bila aset sedang `BORROWED`, status aset **tidak** ditarik paksa dan tetap menunggu dikembalikan sebelum tiket dimulai.
3. **`runEvidenceRetentionJob` (Harian — Bagian 14 & BR-18):**
   - Mencari `Evidence` dengan `purgedAt IS NULL` dan `receivedAtServer < now() - EVIDENCE_RETENTION_DAYS`, menghapus berkas JPEG di `.storage/evidence/`, mengisi `purgedAt` & `purgeReason = 'RETENTION_EXPIRED'`, serta menulis `AuditLog` (`EVIDENCE_FILE_PURGED_BY_RETENTION`) tanpa menghapus baris `Evidence`.
4. **`runTicketSlaAndAutoCloseJob` (Tiap 15 Menit — Tahap 2A):**
   - Mengirim peringatan ke Telegram/WA Grup IT untuk `SupportTicket` aktif yang sisa waktu SLA respon/penyelesaiannya `< 15 menit` atau baru melewati batas _Overdue_ (1 kali per ambang lewat `dedupeKey`).
   - Menutup otomatis (`SOLVED -> CLOSED`) tiket yang sudah diselesaikan teknisi lebih dari `TICKET_AUTO_CLOSE_DAYS` (default 3 hari) tanpa sanggahan pelapor + `AuditLog` (`SUPPORT_TICKET_AUTO_CLOSED`).

---

## 7. PEMBAGIAN MILESTONE KECIL, KRITERIA PENERIMAAN & TEST (`tests/*.spec.ts`)

Sesuai instruksi, setelah rencana ini disetujui, implementasi akan dikerjakan **per milestone kecil berurutan**—masing-masing wajib lulus `check`, `eslint`, `format:check`, dan `vitest` sebelum lanjut ke milestone berikutnya:

### Milestone `M5-A`: Skema Database Terpadu, Kebijakan `can(...)`, Perbaikan `S-03`/`S-11`, Keranjang & Tiket Perbaikan Aset

- **Cakupan:** Migrasi Prisma + SQL constraints baru; perluasan `locks.ts` (`L3c ticket`) & `policy/index.ts`; penegakan foto detail kerusakan `DAMAGE` (`S-03` / BR-09); dukungan multi-foto offline `pendingEvidences[]` (`S-11`) + layar `/m/cart` + `POST /loans/{id}/cancel`; service + API + UI `/admin/maintenance` untuk `MaintenanceTicket` (`REPAIR` & `PERIODIC`) dan tampilan info `IN_MAINTENANCE` di `/m/assets/[code]`.
- **Kriteria Penerimaan & Test (`tests/m5a.spec.ts`):**
  - Pengembalian `DAMAGED` tanpa `damageEvidenceId` ber-purpose `DAMAGE` ditolak `400`; dengan foto `DAMAGE` tersimpan unik di DB.
  - Keranjang multi-barang offline mengunggah foto terpisah untuk tiap item dan `ACCEPTED` di `/sync`.
  - Seluruh transisi mesin status `AssetStatus` Bagian 5.3 ditegakkan (`DAMAGED`/`AVAILABLE` → `IN_MAINTENANCE` → `AVAILABLE`/`RETIRED`); memulai perbaikan pada barang yang masih `BORROWED` ditolak `409` (BR-22); non-admin ditolak memulai/menyelesaikan tiket (`403`).

### Milestone `M5-B`: `NotificationService` (Telegram/WA), 4 Job Terjadwal (Keterlambatan, Servis Berkala, Retensi BR-18), PDF Berita Acara, Peta Risiko & Ekspor Laporan

- **Cakupan:** Implementasi `src/lib/server/notify/` (adapter Telegram Bot, WhatsApp Webhook, In-App + `NotificationDelivery` idempoten); 3 job M5 di `src/lib/server/jobs/` + `/api/v1/admin/jobs`; generator PDF Berita Acara `GET /api/v1/handovers/{id}/document`; halaman `/admin/risk` dengan peta Leaflet; halaman `/admin/reports` + endpoint ekspor `JSON/CSV/XLSX/PDF`.
- **Kriteria Penerimaan & Test (`tests/m5b.spec.ts`):**
  - `GET /api/v1/handovers/{id}/document` menghasilkan berkas PDF valid (`%PDF-1.`) yang memuat `documentNo`, pihak pemberi/penerima, barang, checklist, dan menolak `BORROWER` asing (`403`) maupun handover yang belum lengkap konfirmasinya (`409`).
  - Job eskalasi keterlambatan mengirim tepat 1 notifikasi per tahap (H-1, H+0, H+3, H+7) tanpa duplikasi saat dijalankan ulang (_idempoten_).
  - Job servis berkala membuka tiket `PERIODIC` untuk aset jatuh tempo tanpa mengganggu aset yang sedang `BORROWED` (BR-22).
  - Job retensi menghapus berkas fisik JPEG yang melampaui `EVIDENCE_RETENTION_DAYS`, mengisi `purgedAt`, dan menulis `AuditLog` tanpa menghapus rekaman `Evidence`.
  - Endpoint `/api/v1/reports/*` mengembalikan format `json`, `csv`, `xlsx`, dan `pdf` yang valid serta menolak non-Admin (`403`).

### Milestone `2A-1`: Inti Helpdesk Ala GLPI (`SupportTicket`, Kategori & SLA, `TicketTask`, `TicketFollowup` + _Private Note_, Konfirmasi `SOLVED` → `CLOSED`, _Log on Behalf_)

- **Cakupan:** Service `supportTicketService.ts`, DTO redaksi `isPrivate`, endpoint `/api/v1/ticket-categories` & `/api/v1/support-tickets/*`, job `runTicketSlaAndAutoCloseJob`, layar Web Admin `/admin/helpdesk` (+ detail), dan layar HP `/m/tickets` (+ integrasi tombol _"Lapor Kerusakan"_ dari layar scan aset).
- **Kriteria Penerimaan & Test (`tests/stage2a1.spec.ts`):**
  - Perhitungan tenggat SLA (`firstRespondDueAt`, `resolveDueAt`) sesuai kategori, pengisian otomatis `firstRespondedAt` saat teknisi pertama kali merespon/mengambil tiket, dan deteksi _Overdue SLA_.
  - `BORROWER` hanya dapat membaca tiket miliknya sendiri, **tidak pernah** menerima `TicketFollowup` ber-`isPrivate: true` di respons JSON mana pun (uji _deny-by-default_), tidak bisa menulis _private note_ (`403`), serta dapat mengonfirmasi `SOLVED -> CLOSED` (+ rating 1–5) atau melakukan _Reopen_ ke `IN_PROGRESS`.
  - `OFFICER`/`ADMIN` dapat membuat tiket _Log on Behalf_, memecah _Sub-Task_ & _worklog_ menit pengerjaan, menautkan tiket ke `MaintenanceTicket`, dan memicu notifikasi Telegram/WA untuk tiket prioritas _Urgent_.

### Milestone `2A-2`: QR Lapor Cepat Ruangan/Aset (`/lapor/[token]`) & Banner Gangguan Massal + Log _Downtime_ ISP/Server

- **Cakupan:** Penerbitan & cetak QR Ruangan (`Location.quickReportToken`) di `/admin/locations`; endpoint publik ber-_rate-limit_ `/api/v1/quick-report/{token}` + halaman `/lapor/[token]`; service + API + UI `/admin/outages` untuk _Broadcast Banner_ gangguan massal & perhitungan otomatis `downtimeMinutes` ISP/Server; pemasangan komponen banner aktif di `/admin/+layout.svelte`, `/m/+layout.svelte`, dan `/lapor/[token]`.
- **Kriteria Penerimaan & Test (`tests/stage2a2.spec.ts`):**
  - Scan token QR Ruangan maupun `Asset.qrToken` yang sah dapat membuat `SupportTicket` (`source = QUICK_QR`), token tidak dikenal ditolak `404`, rotasi token QR ruangan membatalkan token lama, dan banjir request dari satu IP ditahan dengan `429 RATE_LIMITED`.
  - Menyalakan `OutageAnnouncement` langsung memunculkan data banner di `/api/v1/outages/active` (tanpa membocorkan `rootCauseNote` internal ke publik/`BORROWER`), dan menyelesaikannya (`RESOLVED`) menghitung `downtimeMinutes` secara akurat + menulis `AuditLog`.

---

## 8. PERTANYAAN KONFIRMASI SEBELUM EKSEKUSI KODE

Rencana di atas sudah siap dieksekusi bertahap (`M5-A` → `M5-B` → `2A-1` → `2A-2`). Sebelum saya mulai menulis kode pada **`M5-A`**, mohon konfirmasi apakah Anda setuju dengan 3 nilai bawaan berikut (atau ingin menyesuaikannya):

1. **Pemisahan `SupportTicket` (Helpdesk IT) & `MaintenanceTicket` (Perbaikan Fisik Aset)** yang saling tertaut (`maintenanceTicketId`) sebagaimana dijelaskan di Bagian 1.2.
2. **Batas Auto-Close Tiket `SOLVED`:** bawaan **3 hari** (`TICKET_AUTO_CLOSE_DAYS=3`) bila pelapor tidak menekan konfirmasi maupun sanggahan.
3. **Kanal WhatsApp:** menggunakan adapter **HTTP Webhook JSON generik** (`WHATSAPP_WEBHOOK_URL` + header signature `WHATSAPP_WEBHOOK_SECRET`, kompatibel dengan layanan WA gateway populer di Indonesia seperti WAHA / Fonnte / Wablas) berdampingan dengan **Telegram Bot API** langsung.
