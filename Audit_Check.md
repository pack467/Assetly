# Audit_Check — Code Review Menyeluruh ITAM

- **Tanggal audit:** 28 November 2026
- **Cakupan:** seluruh kode di repo (server SvelteKit + Prisma, aplikasi lapangan `/m/*`, Web Admin `/admin/*`, skema & migrasi DB, Docker/Caddy, test), **termasuk perubahan yang belum di-commit** di `handoverService.ts` dan `loanService.ts`.
- **Metode:** membaca seluruh kode sumber baris per baris, mencocokkan dengan `PROJECT_SPEC.md` / `docs/*`, lalu menjalankan pengecekan otomatis (svelte-check, ESLint, Prettier, Vitest + PostgreSQL lokal).

---

## 1. Ringkasan

| Tingkat    | Jumlah | Arti                                                                                      |
| ---------- | -----: | ----------------------------------------------------------------------------------------- |
| **KRITIS** |      4 | Pasti terjadi / mudah terpicu dan merusak data, membocorkan data, atau memutus fitur inti |
| **TINGGI** |      8 | Bug nyata dengan dampak besar di production, atau celah keamanan berarti                  |
| **SEDANG** |     12 | Bug pada kondisi tertentu, risiko performa, pelanggaran spesifikasi                       |
| **RENDAH** |     15 | Kasus pinggir, UX, kebersihan kode, dokumentasi                                           |

### Hasil pengecekan otomatis

| Alat                            | Hasil                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check` (svelte-check)  | ✅ 0 error, 0 warning (520 file)                                                                                                                                                                        |
| `eslint .`                      | ✅ 0 masalah                                                                                                                                                                                            |
| `prettier --check src`          | ❌ 5 file tidak sesuai format: `hooks.server.ts`, `offlineQueue.ts`, `auth/service.ts`, `handoverService.ts`, `loanService.ts`                                                                          |
| `vitest run` (PostgreSQL lokal) | ❌ **98 lulus, 1 gagal** — `tests/m2a.spec.ts:1016` _"Mencegah pengembalian ganda pada permintaan returnLoanItem paralel"_: kedua request paralel **berhasil** (seharusnya hanya satu). Lihat **K-01**. |

### Urutan perbaikan yang disarankan

1. **K-01** — buang/rapikan perubahan yang belum di-commit (regresi yang terbukti dari test yang gagal).
2. **K-02, K-03, K-04** — sebelum pilot / production.
3. **T-01 s.d. T-08** — sebelum pilot.
4. Sisanya bertahap, terutama sebelum skala pengguna bertambah.

---

## 2. Temuan KRITIS

### K-01 — Perubahan yang belum di-commit membatalkan perbaikan sebelumnya (regresi)

**Lokasi:** working tree `src/lib/server/services/loanService.ts` & `handoverService.ts` (lihat `git diff`)

Perubahan lokal ini menghapus beberapa perbaikan yang sudah masuk di commit sebelumnya:

| Bagian                                                                                  | Sebelum (HEAD)                                                                     | Sesudah (working tree)                                                  | Akibat                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `returnLoanItem` [loanService.ts:515](src/lib/server/services/loanService.ts#L515)      | Klaim atomik `updateMany({ where: { id, returnedAt: null } })` + cek `count === 0` | `update({ where: { id } })` tanpa syarat                                | **Pengembalian ganda.** Dua request paralel (dua HP, klik ganda, online + antrean offline) sama-sama sukses: audit log dobel, `LOAN_COMPLETED` dobel, data pengembalian pertama tertimpa. Status barang bisa "membalik", mis. `DAMAGED` → `AVAILABLE`. **Terbukti oleh test yang gagal.** |
| `assertEvidenceNotUsed` [loanService.ts:55](src/lib/server/services/loanService.ts#L55) | Mengecek `SHIFT_CLOSED` **dan** `SHIFT_FORCE_CLOSED_BY_ADMIN`                      | Hanya `SHIFT_CLOSED`                                                    | Foto yang sudah dipakai untuk tutup shift darurat oleh Admin bisa dipakai lagi untuk serah terima                                                                                                                                                                                         |
| `listHandovers` (unconfirmedOnly) & `getDashboardSummary`                               | Memfilter `loan: { status: 'ACTIVE' }`                                             | Filter dihapus                                                          | Serah terima milik pinjaman yang sudah selesai/dibatalkan tampil **selamanya** sebagai "belum dikonfirmasi" di dashboard Admin. Tombol konfirmasi untuk data itu selalu gagal (409).                                                                                                      |
| Validasi evidence                                                                       | Satu helper di `evidenceService.ts`                                                | Disalin manual ke 3 tempat; `evidenceService.ts:252` & `:350` tetap ada | Ada **dua** implementasi `assertEvidenceNotUsed` yang berbeda perilaku (shift memakai versi evidenceService, pinjam/serah terima memakai versi loanService). Perbaikan di satu tempat tidak ikut ke tempat lain.                                                                          |
| Format                                                                                  | Sesuai Prettier                                                                    | Indentasi rusak                                                         | `npm run format:check` gagal                                                                                                                                                                                                                                                              |

**Perbaikan:** `git checkout -- src/lib/server/services/loanService.ts src/lib/server/services/handoverService.ts` (kembali ke HEAD). Kalau ada maksud tertentu dari perubahan itu, terapkan ulang di atas HEAD **tanpa** menghapus klaim atomik, filter `ACTIVE`, dan aksi `SHIFT_FORCE_CLOSED_BY_ADMIN`. Pakai satu helper `validateAndAssertEvidenceUnused` saja.

---

### K-02 — BORROWER bisa melihat SEMUA serah terima milik orang lain (kebocoran data)

**Lokasi:** [handoverService.ts:613-629](src/lib/server/services/handoverService.ts#L613-L629) (bug ini juga sudah ada di HEAD)

```ts
const roleFilter = { OR: [{ giverId }, { receiverId }, { loan: { borrowerId } }] };   // pembatas BORROWER
const where = {
  ...roleFilter,
  ...(params.unconfirmedOnly ? { documentNo: null, OR: [...] } : {})               // kunci OR yang sama -> MENIMPA roleFilter
};
```

**Skenario:** BORROWER memanggil `GET /api/v1/handovers?unconfirmedOnly=true` dengan token miliknya sendiri. Filter peran hilang karena kunci `OR` tertimpa.

**Dampak:** BORROWER mendapat seluruh serah terima yang belum dikonfirmasi di sistem, termasuk **nama & email** pemberi, penerima, dan peminjam, daftar barang, serta objek `evidence` lengkap (**koordinat GPS**, lokasi) dan signed URL foto. Ini melanggar BR-03 / Bagian 3.2.

**Perbaikan:** gabungkan dengan `AND`:

```ts
const where: Prisma.HandoverWhereInput = {
	AND: [roleFilter, loanIdFilter, unconfirmedFilter].filter(Boolean)
};
```

Tambahkan juga test API untuk BORROWER + `unconfirmedOnly=true`.

---

### K-03 — Unggah foto bukti gagal (HTTP 413) karena batas body default 512 KB, lalu operasi offline ditandai REJECTED permanen

**Lokasi:** [Dockerfile:13-16](Dockerfile#L13-L16), [docker-compose.yml:5-8](docker-compose.yml#L5-L8), [syncManager.ts:292-313](src/lib/client/syncManager.ts#L292-L313)

- `@sveltejs/adapter-node` menolak body di atas `BODY_SIZE_LIMIT`, yang bawaannya **512 KB**. Variabel ini tidak diatur di Dockerfile, compose, maupun `.env.example`.
- Aplikasi lapangan mengirim foto sebagai **base64 di dalam JSON** (`syncManager.ts:265`). JPEG 1280 px kualitas 0,82 umumnya 150–450 KB, dan base64 menambah ±37 %. Foto di atas ±370 KB (scene detail, cahaya redup/noise) akan melebihi 512 KB.
- Server menolak dengan **413**. `syncManager` menganggap semua 4xx selain 401/429 sebagai **REJECTED permanen** ("Foto bukti ditolak oleh server"). Pengguna harus mengulang transaksi dari awal, dan foto aslinya sudah tidak bisa dikirim ulang dari antrean.
- Jalur multipart yang dirancang menerima sampai 5 MB juga mustahil berjalan.

**Kenapa test tidak menangkap ini:** test memanggil service langsung, bukan lewat server adapter-node.

**Perbaikan:**

1. Tambahkan `BODY_SIZE_LIMIT=8M` (atau 10M) di Dockerfile/compose dan `.env.example`.
2. Di `syncManager`, perlakukan 413 (dan 5xx) sebagai _retryable_, bukan REJECTED.
3. Pertimbangkan unggah multipart (biner) agar tidak terkena overhead base64.

---

### K-04 — Admin mengubah barang BORROWED / PENDING_APPROVAL menjadi AVAILABLE membuat barang "terkunci" permanen

**Lokasi:** [assetService.ts:613](src/lib/server/services/assetService.ts#L613), [assetService.ts:662](src/lib/server/services/assetService.ts#L662), [enums.ts:35-36](src/lib/shared/enums.ts#L35-L36), UI [admin/assets/+page.svelte:761-763](src/routes/admin/assets/+page.svelte#L761-L763)

- Tabel transisi mengizinkan `BORROWED → AVAILABLE` dan `PENDING_APPROVAL → AVAILABLE`. Endpoint `POST /assets/{id}/status` menerima `AVAILABLE`, dan UI Admin menawarkan opsi "Tersedia Kembali" untuk **semua** barang selain RETIRED.
- `changeAssetSpecialStatus` hanya menutup `LoanItem` aktif untuk kasus `BORROWED → LOST`. Untuk `→ AVAILABLE`, `LoanItem` tetap aktif (`returnedAt = NULL`) dan `Loan` tetap `ACTIVE` / `PENDING_APPROVAL`.

**Skenario lanjutan:**

1. Barang tampil "Tersedia". Saat dipinjam, unique index `one_active_loan_per_asset` menolak, sehingga **selalu** muncul `ALREADY_BORROWED_CONFLICT`.
2. Pengembalian pinjaman lama juga ditolak (`AVAILABLE → AVAILABLE` bukan transisi sah), sehingga `INVALID_STATUS_TRANSITION`.
3. Menyatakan LOST pun tidak menutup item, karena status awalnya sudah `AVAILABLE`. Barang **tidak bisa dipulihkan** tanpa edit manual di database.
4. Untuk PENDING_APPROVAL: Admin lalu menekan Setujui/Tolak, dan keduanya gagal karena barang tidak lagi PENDING_APPROVAL. Pinjaman menggantung selamanya.

**Perbaikan:** larang `AVAILABLE` dari `BORROWED`/`PENDING_APPROVAL` di endpoint status khusus. Kalau memang perlu, tutup `LoanItem` + selesaikan/batalkan `Loan` dalam transaksi yang sama, seperti kasus LOST. Sesuaikan juga pilihan dropdown di UI berdasarkan status saat ini.

---

## 3. Temuan TINGGI

### T-01 — Sinkronisasi offline `LOAN_RETURN` bisa mengembalikan pinjaman orang lain

**Lokasi:** [syncService.ts:65-88](src/lib/server/services/syncService.ts#L65-L88), [m/assets/[code]/+page.svelte:470](src/routes/m/assets/[code]/+page.svelte#L470), [offlineQueue.ts:596](src/lib/client/offlineQueue.ts#L596)

Bila payload tidak membawa `loanItemId` (kasus layar barang dimuat dari cache daftar barang offline, di mana `activeLoanItem: null`), server mencari "LoanItem aktif apa pun" untuk `assetId` tersebut.

**Skenario:** Petugas A mengembalikan barang X saat offline (masuk antrean). Sementara itu Petugas B memproses pengembalian X secara online, lalu C meminjam X. Ketika HP A tersinkron, server menemukan LoanItem aktif milik **C** dan menandainya dikembalikan dengan foto A. Pinjaman C tertutup padahal barang ada di tangan C. Seharusnya hasilnya `CONFLICT` (Bagian 10.3).

**Perbaikan:** selalu simpan `loanItemId` (atau `loanId` + `clientCreatedAt`) di payload offline. Di server, tolak (`CONFLICT`) bila LoanItem aktif yang ditemukan dibuat **setelah** `clientCreatedAt` operasi, atau bila pinjamannya berbeda dari yang dilihat klien.

---

### T-02 — Deteksi lokasi palsu (BR-07) tidak pernah aktif

**Lokasi:** [m/assets/[code]/+page.svelte:396](src/routes/m/assets/[code]/+page.svelte#L396), [:488](src/routes/m/assets/[code]/+page.svelte#L488), [m/handovers/+page.svelte:342](src/routes/m/handovers/+page.svelte#L342)

`isMockLocation: false` di-hardcode di semua form. Aplikasi memakai `navigator.geolocation` (tidak punya penanda mock), dan `@capacitor/geolocation` terdaftar di dependencies tetapi tidak pernah di-import. Akibatnya `RISK_BLOCK_ON_MOCK`, risiko `MOCK_LOCATION`, dan test M2 "mock location → SUSPICIOUS" hanya berlaku untuk klien API buatan sendiri, **tidak pernah** untuk aplikasi lapangan.

Bagian 9.3 spesifikasi meminta keterbatasan ini dicatat di `docs/DEVIATIONS.md`, dan belum dilakukan.

**Perbaikan:** gunakan plugin native yang meneruskan `Location.isMock()` / `isFromMockProvider()` dan kirim nilainya. Bila belum bisa, catat di DEVIATIONS dan tampilkan di laporan bahwa sinyal mock tidak tersedia.

---

### T-03 — Rate limit login & IP audit salah di belakang Caddy (bisa dipakai untuk mengunci akun orang lain)

**Lokasi:** [auth/service.ts:26](src/lib/server/auth/service.ts#L26), [auth/rateLimit.ts](src/lib/server/auth/rateLimit.ts), [docker-compose.yml:5-8](docker-compose.yml#L5-L8)

- `ADDRESS_HEADER` / `XFF_DEPTH` tidak diatur, sehingga `event.getClientAddress()` selalu mengembalikan IP **container Caddy**.
- Kunci rate limit `email:ip` menjadi efektif hanya `email`. Siapa pun cukup mencoba 5 password salah untuk email korban (mis. akun Admin), lalu korban **tidak bisa login 15 menit**. Ini bisa diulang terus (DoS tertarget).
- Semua `AuditLog.ip` berisi IP yang sama, sehingga jejak forensik tidak berguna.
- Rate limit disimpan di memori proses: hilang saat restart dan tidak berlaku lintas instance. Request paralel juga bisa melewati batas 5, karena pengecekan dan pencatatan tidak atomik.

**Perbaikan:**

1. Set `ADDRESS_HEADER=x-forwarded-for` dan `XFF_DEPTH=1` di service `app`.
2. Gunakan kombinasi limit per-IP (longgar) dan per-akun dengan backoff progresif, bukan lockout keras.
3. Bila nanti lebih dari 1 instance, pindahkan state ke DB/Redis.

---

### T-04 — Ganti password tidak mencabut sesi yang sedang aktif

**Lokasi:** [userService.ts:261-278](src/lib/server/services/userService.ts#L261-L278)

Sesi hanya dicabut bila `isActive === false`. Bila password direset karena akun bocor atau HP hilang, refresh token lama (berlaku 30 hari) **tetap berfungsi**. Hal yang sama berlaku untuk `regenerateTotp`.

**Perbaikan:** saat `password` atau `regenerateTotp` diubah, jalankan `session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } })` dan bersihkan grace cache cookie.

---

### T-05 — Impor CSV ukuran sedang/besar gagal karena timeout transaksi Prisma (5 detik)

**Lokasi:** [assetService.ts:1069-1126](src/lib/server/services/assetService.ts#L1069-L1126), [assetService.ts:31-60](src/lib/server/services/assetService.ts#L31-L60)

Mode `commit` membuat semua baris dalam **satu** `prisma.$transaction(async ...)` tanpa opsi, sehingga berlaku `timeout` bawaan **5000 ms**. Per baris ada ±5–7 query: advisory lock, `findMany` 200 baris, `count`, loop `findUnique`, `create`, dan audit log. Beberapa ratus baris dengan mudah melewati 5 detik. Hasilnya `Transaction already closed` lalu **HTTP 500**, dan seluruh impor batal.

**Perbaikan:** naikkan `timeout`/`maxWait` atau proses per batch (mis. 50 baris per transaksi). Hitung nomor kode **sekali** di awal lalu increment di memori (masih di bawah advisory lock), jangan query ulang per baris.

---

### T-06 — Mengubah status khusus (LOST/RETIRED/AVAILABLE) menimpa catatan barang

**Lokasi:** [assetService.ts:632-636](src/lib/server/services/assetService.ts#L632-L636)

`data: { status, notes: trimmedNote, ... }`: alasan perubahan status **menimpa** `Asset.notes` (mis. "Kondisi baik lengkap dengan charger"). Catatan asli hilang permanen dari master barang. Audit log hanya menyimpan catatan baru, bukan yang lama.

**Perbaikan:** jangan ubah `notes`. Alasan sudah tercatat di `AuditLog.after.note`. Bila perlu ditampilkan, buat kolom terpisah (mis. `statusNote`).

---

### T-07 — Body JSON tidak valid menghasilkan 500 + log error, bukan 400

**Lokasi:** semua handler `await event.request.json()` (mis. [loans/+server.ts:33](src/routes/api/v1/loans/+server.ts#L33)), [errors.ts:91](src/lib/shared/errors.ts#L91)

`SyntaxError` dari `request.json()` bukan `AppError`/`ZodError`, sehingga jatuh ke cabang `INTERNAL_ERROR` 500 dan `logger.error`. Body kosong, terpotong (koneksi HP putus di tengah unggah), atau `Content-Type` salah akan tampil sebagai "Terjadi kesalahan pada server". Monitoring/Sentry juga penuh alarm palsu.

**Perbaikan:** di `toErrorResponse`, tangani `err instanceof SyntaxError` sebagai `VALIDATION_ERROR` 400. Bisa juga buat helper `readJsonBody(event)`.

---

### T-08 — Penyimpanan token di APK Capacitor berisiko jatuh ke `sessionStorage` (perlu diverifikasi di perangkat)

**Lokasi:** [tokenStorage.ts:71-85](src/lib/client/tokenStorage.ts#L71-L85)

Tidak ada satu pun `import` dari `@capacitor/preferences`, `@capacitor/camera`, `@capacitor/geolocation`, maupun `@capacitor/network` di `src/`. Kode bergantung pada `window.Capacitor.Plugins.Preferences`, dan sejak Capacitor 3 plugin seharusnya didaftarkan lewat import paket JS. Bila objek itu tidak tersedia, token jatuh ke **`sessionStorage`** WebView. Saat aplikasi ditutup paksa atau di-kill sistem, token hilang dan petugas harus login ulang, sementara antrean offline memerlukan identitas pengguna. Ini juga melanggar Bagian 12 ("token di penyimpanan aman perangkat").

Folder `android/` belum ada di repo, jadi alur APK ini belum pernah diuji end-to-end.

**Perbaikan:** `import { Preferences } from '@capacitor/preferences'` secara eksplisit (atau secure storage plugin), lalu uji di APK nyata: tutup paksa app → buka lagi → masih login & antrean utuh.

---

## 4. Temuan SEDANG

### S-01 — Aturan "satu foto sekali pakai" hanya dijaga kode (race) + query JSON di AuditLog tanpa indeks

**Lokasi:** [evidenceService.ts:252-292](src/lib/server/services/evidenceService.ts#L252-L292), [loanService.ts:41-79](src/lib/server/services/loanService.ts#L41-L79)

- Tidak ada constraint DB pada `Handover.evidenceId` / `LoanItem.returnEvidenceId`. Dua request paralel dengan evidence yang sama sama-sama lolos `findFirst` (READ COMMITTED), lalu keduanya tersimpan.
- Pengecekan pemakaian di tutup shift dilakukan dengan mencari `AuditLog.after->>'evidenceId'` (JSON path) **tanpa indeks**, dan tabel AuditLog terus tumbuh (append-only). Query ini dijalankan di **setiap** pinjam, kembali, dan serah terima, sehingga makin lama makin lambat.

**Perbaikan:** tambahkan unique partial index untuk `returnEvidenceId` dan `Handover.evidenceId`. Simpan evidence tutup shift di kolom sendiri (mis. `Shift.closeEvidenceId` + unique) alih-alih mencari di AuditLog. Minimal tambahkan indeks `AuditLog(action)`.

### S-02 — `createLoan` tidak memvalidasi `borrowerId` sehingga 500 / peminjam nonaktif / "poison pill" di `/sync`

**Lokasi:** [loanService.ts:92](src/lib/server/services/loanService.ts#L92), [loanService.ts:298](src/lib/server/services/loanService.ts#L298), [syncService.ts:393](src/lib/server/services/syncService.ts#L393)

- ADMIN/OFFICER bisa mengirim `borrowerId` sembarang. ID yang tidak ada menimbulkan pelanggaran FK (P2003) dan **500**. User **nonaktif** pun bisa dijadikan peminjam (melanggar semangat BR-16).
- Di `/sync`, error non-AppError dilempar ulang sehingga **seluruh batch 500**. Klien menganggapnya error sementara dan mencoba ulang selamanya: operasi macet dan memblokir antrean FIFO di belakangnya. Hal yang sama terjadi untuk `responsibleUserId` tidak valid saat tutup shift (lihat S-08).

**Perbaikan:** validasi borrower ada dan aktif → `VALIDATION_ERROR`. Di `processSingleSyncOperationWithLock`, petakan `PrismaClientKnownRequestError` (P2003/P2025) menjadi `REJECTED` agar tidak meracuni antrean.

### S-03 — BR-09: "foto detail kerusakan wajib" tidak ditegakkan

**Lokasi:** [schemas/loan.ts:65](src/lib/shared/schemas/loan.ts#L65), `returnLoanItem` di loanService

`damageEvidenceId` diterima schema tetapi **tidak pernah divalidasi, disimpan, atau diwajibkan**. UI juga tidak menyediakan foto detail. Barang rusak bisa dikembalikan hanya dengan satu foto umum.

**Perbaikan:** wajibkan `damageEvidenceId` (purpose `DAMAGE`, milik aktor, belum terpakai) bila `returnCondition = DAMAGED`. Simpan di kolom/relasi, dan tambah langkah foto di UI.

### S-04 — Pesan "menunggu persetujuan Admin" tidak pernah muncul di aplikasi lapangan

**Lokasi:** [m/assets/[code]/+page.svelte:408-413](src/routes/m/assets/[code]/+page.svelte#L408-L413) vs [syncService.ts:52-56](src/lib/server/services/syncService.ts#L52-L56)

UI membaca `resultData.loan.status`, padahal server mengembalikan `{ loanId, status, recoveredReplay }`. Untuk kategori `requiresApproval` (mis. Laptop di seed), peminjam melihat "Peminjaman berhasil dicatat" padahal statusnya **PENDING_APPROVAL**, lalu membawa barang sebelum disetujui.

**Perbaikan:** baca `resultData.status`.

### S-05 — Privasi: data peminjam lain terekspos ke BORROWER

**Lokasi:** [assetService.ts:182-226](src/lib/server/services/assetService.ts#L182-L226), [assetService.ts:150-171](src/lib/server/services/assetService.ts#L150-L171), `HANDOVER_INCLUDE` [handoverService.ts:18-42](src/lib/server/services/handoverService.ts#L18-L42)

- `GET /api/v1/assets/{id}` (boleh untuk semua role) mengembalikan 10 riwayat `loanItems` beserta **nama + email** peminjam dan isi `Loan`.
- `GET /api/v1/assets` mengembalikan `qrToken` ke semua role. BR-23 menjadikan QR sebagai token acak; dengan ini peminjam bisa "memindai" tanpa memegang label fisik. Dampaknya kecil karena pencarian manual memang tersedia, tetapi tidak perlu dibuka.
- Data handover yang terlihat oleh BORROWER memuat email pihak lain, padahal commit #8 bertujuan menyembunyikan email dari BORROWER.

**Perbaikan:** potong field sesuai role (DTO per role). Riwayat pinjam dan email hanya untuk ADMIN/OFFICER.

### S-06 — Mekanisme paksa-update (`MIN_APP_VERSION`) tidak efektif

**Lokasi:** [hooks.server.ts:66-78](src/hooks.server.ts#L66-L78), [api.ts](src/lib/client/api.ts)

Klien tidak pernah mengirim header `X-App-Version`, sedangkan server hanya memblokir bila header **ada**. APK lama tetap bisa mengirim data. Selain itu, bila nanti header dikirim, respons 426 akan dianggap REJECTED permanen oleh `syncManager` (4xx), sehingga operasi antrean hilang alih-alih menunggu update.

**Perbaikan:** kirim `X-App-Version` dari `mobileApi`. Tolak juga request mobile tanpa header bila `MIN_APP_VERSION` diatur. Perlakukan 426 sebagai "tahan antrean + minta update".

### S-07 — Risiko foto offline: false positive `CLOCK_SKEW_LARGE`

**Lokasi:** [risk/index.ts:173-175](src/lib/server/risk/index.ts#L173-L175)

Syarat `takenAtDevice` tidak boleh lebih tua dari bukti terakhir milik pengguna. Skenario nyata: foto A diambil offline (antre), lalu sinyal kembali dan petugas langsung melakukan transaksi B (foto B terunggah lebih dulu atau bersamaan). Saat A tersinkron, A lebih tua dari B sehingga dianggap tidak valid dan ditandai `CLOCK_SKEW_LARGE` (**SUSPICIOUS**) untuk petugas yang jujur.

**Perbaikan:** bandingkan dengan bukti yang **diterima sebelum** foto ini _diambil_ (berdasarkan `receivedAtServer < takenAtDevice + toleransi`), atau perbolehkan urutan mundur selama masih dalam jendela offline yang sah.

### S-08 — Tutup shift: daftar barang keluar dihitung di luar transaksi; `responsibleUserId` tidak divalidasi

**Lokasi:** [shiftService.ts:335](src/lib/server/services/shiftService.ts#L335) vs [:405](src/lib/server/services/shiftService.ts#L405), [:442](src/lib/server/services/shiftService.ts#L442)

- `getActiveOutstandingLoanItems` dipanggil **sebelum** transaksi. Pinjaman baru yang dibuat di antaranya tidak masuk `ShiftItem`, dan barang yang baru dikembalikan tetap tercatat "masih keluar".
- `responsibleUserId` dari klien langsung di-insert. ID tidak valid memicu FK error, lalu 500 (dan poison pill di `/sync`, lihat S-02).

**Perbaikan:** hitung ulang daftar di dalam transaksi (setelah klaim OPEN → CLOSED). Validasi `responsibleUserId` ada dan aktif.

### S-09 — Race pada data unik menghasilkan 500; nomor seri tidak unik di DB

**Lokasi:** [categoryService.ts:39-53](src/lib/server/services/categoryService.ts#L39-L53), [locationService.ts:45-61](src/lib/server/services/locationService.ts#L45-L61), [userService.ts:99-122](src/lib/server/services/userService.ts#L99-L122), [assetService.ts:376-390](src/lib/server/services/assetService.ts#L376-L390)

Pola "cek dulu lalu create" tanpa menangkap `P2002`. Dua admin yang menyimpan nama/email sama secara bersamaan menghasilkan satu sukses dan satu **500**. `serialNumber` hanya dicek di aplikasi (case-insensitive) tanpa unique index, sehingga duplikat tetap bisa lolos lewat race. Pengecekan `Asset.code` juga case-sensitive di DB: kode manual huruf kecil dari skrip lain bisa bentrok secara visual.

**Perbaikan:** tangkap `P2002` menjadi `VALIDATION_ERROR`. Tambah unique index `lower(serialNumber)` (partial, `WHERE serialNumber IS NOT NULL`).

### S-10 — Batas 100 data tanpa paginasi

**Lokasi:** [handoverService.ts:641-654](src/lib/server/services/handoverService.ts#L641-L654), [admin/users/+page.svelte:46](src/routes/admin/users/+page.svelte#L46)

- Kandidat penerima serah terima hanya 100 user pertama (urut nama). User ke-101 dan seterusnya **tidak bisa dipilih** sebagai penerima.
- Halaman Admin "User & Sesi" memuat `pageSize=100` tanpa navigasi halaman, sehingga user di atas 100 tidak terlihat dan tidak bisa dikelola dari UI.

**Perbaikan:** endpoint pencarian penerima (`?search=`) dan paginasi di halaman user.

### S-11 — Keranjang multi-barang offline: satu foto dipasang ke semua item lalu ditolak server (bug laten)

**Lokasi:** [syncManager.ts:168-181](src/lib/client/syncManager.ts#L168-L181) vs [loanService.ts:150-156](src/lib/server/services/loanService.ts#L150-L156)

`attachEvidenceIdToPayload` mengisi `checkoutEvidenceId` yang sama ke setiap item, padahal server menolak satu evidence untuk beberapa item (`DUPLICATE_OPERATION`). Saat ini UI hanya mengirim 1 item, tetapi fitur keranjang (M5) akan langsung gagal.

**Perbaikan:** dukung satu `pendingEvidence` per item, atau izinkan satu foto per Loan secara eksplisit di server. Putuskan salah satu dan selaraskan keduanya.

### S-12 — Job terjadwal, notifikasi, PDF berita acara, dan retensi foto belum ada

**Lokasi:** [jobs/index.ts](src/lib/server/jobs/index.ts), [notify/index.ts](src/lib/server/notify/index.ts), [pdf/index.ts](src/lib/server/pdf/index.ts) (hanya `export {}`)

Ini bagian dari M5, tetapi berdampak langsung ke production:

- **BR-18 retensi:** foto tidak pernah dihapus, sehingga volume `evidence_data` tumbuh tanpa batas. `EVIDENCE_RETENTION_DAYS` di `.env.example` tidak dipakai.
- **Bagian 7.6/14:** tidak ada pengingat keterlambatan atau eskalasi.
- Tidak ada tiket perbaikan, padahal barang `DAMAGED` hanya bisa diubah Admin langsung ke AVAILABLE/LOST/RETIRED. Status `IN_MAINTENANCE` tidak pernah bisa dicapai.
- `SENTRY_DSN` belum terhubung ke apa pun.

Pastikan stakeholder tahu fitur ini belum ada sebelum pilot.

---

## 5. Temuan RENDAH

| ID   | Lokasi                                                                                                                                                 | Masalah & Dampak                                                                                                                                                                                                                          | Saran                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| R-01 | [m/+layout.svelte:176](src/routes/m/+layout.svelte#L176)                                                                                               | Sinkron otomatis hanya jalan bila `pendingCount > 0`. Item yang tertinggal di status `SYNCING` (app di-kill saat sinkron) tidak dilanjutkan otomatis sampai pengguna menekan sinkron manual.                                              | Gunakan `pendingCount + syncingCount > 0`.                                                 |
| R-02 | [m/scan/+page.svelte:35](src/routes/m/scan/+page.svelte#L35)                                                                                           | Cache offline hanya 50 barang terbaru. Barang lain tidak bisa ditemukan saat offline.                                                                                                                                                     | Cache bertahap / endpoint ringkas khusus offline.                                          |
| R-03 | [m/scan/+page.svelte:94-100](src/routes/m/scan/+page.svelte#L94-L100)                                                                                  | QR yang tidak dikenal discan ulang tiap 450 ms, sehingga 2 request API setiap kali (banjir request dan pesan error berkedip). `BarcodeDetector` juga tidak tersedia di iOS/sebagian WebView.                                              | Abaikan nilai sama yang baru gagal; fallback pustaka QR (mis. `jsQR`).                     |
| R-04 | [loanService.ts:135-138](src/lib/server/services/loanService.ts#L135-L138), [m/assets/[code]:379](src/routes/m/assets/[code]/+page.svelte#L379)        | `expectedReturnAt` boleh di masa lalu (langsung "terlambat"). Bila input tanggal dikosongkan, `new Date('').toISOString()` melempar `RangeError` dan pengguna melihat pesan "Invalid time value".                                         | Validasi > sekarang di server & klien.                                                     |
| R-05 | [auditService.ts:28-31](src/lib/server/services/auditService.ts#L28-L31)                                                                               | Filter `to=2026-11-28` menjadi `lte 00:00`, sehingga log pada hari itu tidak ikut.                                                                                                                                                        | Bila hanya tanggal, pakai `lt` hari berikutnya.                                            |
| R-06 | [syncManager.ts:263-336](src/lib/client/syncManager.ts#L263-L336)                                                                                      | Bila unggah foto sukses di server tetapi respons hilang (sinyal putus), retry membuat Evidence & file **baru**. Hasilnya foto yatim menumpuk.                                                                                             | Kirim `clientOpId`/hash foto ke `/evidence` untuk idempotensi.                             |
| R-07 | [auth/service.ts:30-51](src/lib/server/auth/service.ts#L30-L51)                                                                                        | Kode TOTP bisa dipakai ulang selama window (±30–60 dtk). Email tak terdaftar langsung ditolak tanpa argon2, sehingga ada perbedaan waktu respons yang bisa dipakai untuk enumerasi akun.                                                  | Simpan langkah TOTP terakhir; jalankan verify dummy saat user tidak ada.                   |
| R-08 | [cors.ts:41](src/lib/server/cors.ts#L41)                                                                                                               | `CORS_ALLOWED_ORIGINS` dipars ulang di setiap request. Nilai wildcard memicu **500 di semua request** saat runtime, bukan gagal saat start.                                                                                               | Parse sekali saat modul dimuat (fail-fast).                                                |
| R-09 | [loanService.ts:924-931](src/lib/server/services/loanService.ts#L924-L931), [loanService.ts:845-852](src/lib/server/services/loanService.ts#L845-L852) | OFFICER hanya melihat pinjaman yang ia buat/pinjam (`handledByOfficer` tak pernah diisi), padahal boleh memproses pengembalian/serah terima pinjaman siapa pun. Daftar "Pinjaman aktif" di layar serah terima petugas jadi tidak lengkap. | Definisikan "ditangani" (mis. pernah jadi giver/receiver handover) dan terapkan konsisten. |
| R-10 | [handoverService.ts:487](src/lib/server/services/handoverService.ts#L487)                                                                              | Konfirmasi dengan `evidenceId` baru **mengganti** evidence lama, sehingga foto lama dianggap "belum terpakai" dan bisa dipakai di transaksi lain.                                                                                         | Jangan timpa; simpan foto kedua di relasi terpisah.                                        |
| R-11 | [shiftService.ts:108-152](src/lib/server/services/shiftService.ts#L108-L152)                                                                           | BR-12 menyebut "LoanItem aktif milik shift/petugas terkait", tetapi implementasi menampilkan **semua** barang keluar di seluruh sistem. Petugas harus mengisi alasan untuk pinjaman yang bukan urusannya.                                 | Putuskan definisi dan catat di `docs/ASSUMPTIONS.md`.                                      |
| R-12 | [Dockerfile:18](Dockerfile#L18), [docker-compose.yml:23-25](docker-compose.yml#L23-L25)                                                                | Image runtime membawa seluruh `node_modules` (termasuk devDependencies) dan berjalan sebagai **root**. Image `postgres:18` mengubah layout PGDATA bawaan; pastikan upgrade image tidak "kehilangan" data lama.                            | `npm prune --omit=dev` (pertahankan `prisma`), `USER node`; uji restart/upgrade volume.    |
| R-13 | 5 file (lihat Bagian 1), [evidenceService.ts:252](src/lib/server/services/evidenceService.ts#L252)                                                     | `format:check` gagal, jadi CI akan merah. Ada kode validasi evidence yang terduplikasi (lihat K-01).                                                                                                                                      | `npm run format`; satu helper saja.                                                        |
| R-14 | [docs/DEPLOY.md:82](docs/DEPLOY.md#L82)                                                                                                                | Nama cookie di dokumentasi (`itam_access`/`itam_refresh`) beda dengan kode (`itam_access_token`/`itam_refresh_token`).                                                                                                                    | Samakan.                                                                                   |
| R-15 | [auth/service.ts:196-266](src/lib/server/auth/service.ts#L196-L266), rateLimit                                                                         | Rate limit & grace refresh cookie disimpan di memori proses. Bila suatu saat jalan >1 instance/replica, perilakunya tidak konsisten (refresh paralel bisa saling menggagalkan).                                                           | Dokumentasikan "single instance" atau pindah ke store bersama.                             |

---

## 6. Checklist konfigurasi sebelum production

| #   | Item                                                                                                                                                              | Status saat ini                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1   | `BODY_SIZE_LIMIT` (mis. `8M`) di service `app`                                                                                                                    | ❌ belum ada (K-03)                                                |
| 2   | `ADDRESS_HEADER=x-forwarded-for`, `XFF_DEPTH=1`                                                                                                                   | ❌ belum ada (T-03)                                                |
| 3   | HTTPS aktif (`CADDY_SITE_ADDRESS` bukan `:80`). Tanpa HTTPS: cookie `Secure` admin ditolak browser di IP LAN, kamera/GPS browser mati, APK diblokir mixed content | ⚠️ bawaan `:80`; opsi ada di `docs/DEPLOY.md` §6                   |
| 4   | `JWT_ACCESS_SECRET` & `EVIDENCE_SIGNING_SECRET` ≥ 32 karakter, berbeda satu sama lain                                                                             | ⚠️ wajib diisi manual (aplikasi 500 bila kosong)                   |
| 5   | `CORS_ALLOWED_ORIGINS` berisi origin APK + domain server                                                                                                          | ⚠️ cek per lingkungan                                              |
| 6   | Backup `pg_dump` **dan** volume `evidence_data` ke lokasi lain + uji restore                                                                                      | ⚠️ baru ada perintah DB di DEPLOY.md; backup foto belum dijelaskan |
| 7   | Rotasi/penyimpanan log container (pino ke stdout)                                                                                                                 | ⚠️ belum diatur                                                    |
| 8   | Seed admin: catat password & TOTP secret yang dicetak sekali di konsol                                                                                            | ⚠️ prosedur manual                                                 |

---

## 7. Hal yang sudah baik (tidak perlu diubah)

- Password argon2id. Refresh token opaque di-hash dan dirotasi **atomik** (`updateMany` + cek `count`). Sesi diverifikasi ke DB di setiap request, sehingga pencabutan langsung berlaku.
- Proteksi CSRF berbasis `Origin` untuk sesi cookie, CORS tanpa wildcard, dan refresh lintas-origin tidak membaca cookie.
- Unique partial index `one_active_loan_per_asset` dan trigger AuditLog append-only teruji di DB asli.
- Klaim atomik di `createLoan`, `approveLoan`, `rejectLoan`, `closeShift`, dan `changeAssetSpecialStatus`. Advisory lock di `openShift`, `confirmHandover`, `updateUser` (penjaga admin terakhir), pembangkitan kode aset, dan sinkronisasi per `clientOpId`.
- Signed URL foto dengan HMAC + `timingSafeEqual`, validasi magic bytes JPEG, dan berkas di luar folder publik.
- Antrean offline FIFO dengan backoff, isolasi per user, dan tidak menghapus data sebelum server ACCEPTED.
- Type check dan lint bersih. Cakupan test integrasi cukup luas (99 test).
