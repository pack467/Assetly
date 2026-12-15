# SPESIFIKASI EKSPANSI: Modul Helpdesk (Ala GLPI) & Operasional IT Support Perusahaan Indonesia

> **Status Dokumen:** Rancangan Ekspansi Fitur (Fase Lanjutan di atas `PROJECT_SPEC.md`).
> **Tujuan:** Mengembangkan sistem ITAM yang semula berfokus pada peminjaman barang lapangan/seminar menjadi **All-in-One Sistem Operasional IT Support & Asset Management** yang ringkas, siap audit, dan sesuai realita kerja perusahaan di Indonesia—tanpa kerumitan antarmuka GLPI bawaan.
> **Prinsip Arsitektur:** Seluruh fitur dalam dokumen ini **wajib mematuhi aturan inti `PROJECT_SPEC.md`** (validasi & otorisasi terpusat `can(...)` di server, perubahan data + `AuditLog` dalam satu transaksi database, tanpa _hard delete_ untuk rekaman historis, pemisahan layar Android `/m/*` berbasis API klien, serta pemanfaatan sistem kamera/bukti `Evidence`).

---

## 1. RINGKASAN KEBUTUHAN LAPANGAN

Di perusahaan Indonesia (korporat, manufaktur/pabrik, ritel, rumah sakit, kampus, maupun _startup_), pekerjaan tim IT Support tidak berhenti pada pelacakan barang pinjaman. Tantangan harian di lapangan meliputi:

1. **Komplain & Permintaan Layanan IT** yang tercecer di chat pribadi WhatsApp sehingga tidak terukur SLA dan beban kerjanya.
2. **Administrasi Fisik Khas Kantor Indonesia:** Surat Jalan untuk Satpam/Security saat barang keluar servis, BAST (Berita Acara Serah Terima) untuk HRGA, Stock Opname fisik bersama Finance, hingga Berita Acara Pemusnahan (_Disposal_) barang afkir.
3. **Pengelolaan Non-Aset-Pinjaman:** Barang habis pakai (_consumables_ seperti tinta/kabel/SSD), alokasi laptop tetap karyawan (_onboarding/offboarding_), pencabutan akun saat karyawan _resign_, masa aktif lisensi/domain/kontrak ISP, serta brankas kunci darurat seperti **BitLocker Recovery Key & Password BIOS**.
4. **Kepatuhan Audit (SOP / ISO 9001 / ISO 27001) & Pembuktian KPI:** Jadwal _Preventive Maintenance_ rutin (CCTV, ruang server, backup) dengan foto bukti, serta laporan KPI bulanan otomatis ke Manajer/Direksi.

---

## 2. DAFTAR MODUL & FITUR YANG DITAMBAHKAN

### 2.1 Helpdesk Ticketing & IT Task Management (Setara Inti GLPI Assistance)

Memperluas fondasi `MaintenanceTicket` yang sudah ada menjadi sistem tiket layanan IT menyeluruh:

- **Jenis Tiket:**
  - `INCIDENT` (Gangguan/Kerusakan: WiFi mati, printer macet, laptop _blue screen_, proyektor tidak tampil).
  - `SERVICE_REQUEST` (Permintaan Layanan: instalasi software, pembuatan email/akun baru, minta akses VPN/NAS, persiapan perangkat rapat).
- **Terkait Aset maupun Non-Aset:**
  - Scan QR pada aset langsung membuka tiket dengan `assetId` dan lokasi otomatis terisi.
  - Tiket umum tanpa aset tetap didukung (mis. kendala jaringan, sistem ERP, atau email).
- **Sub-Task Teknisi & Worklog (`TicketTask`):**
  - Satu tiket dapat dipecah menjadi daftar tugas teknisi (mis. _1. Backup data user, 2. Install ulang OS, 3. Konfigurasi printer & email_).
  - Mendukung penugasan (_assignment_) ke `OFFICER`/`ADMIN` serta pencatatan durasi pengerjaan (_time spent_).
- **Timeline Diskusi (`TicketFollowup`) & Foto Bukti (`Evidence`):**
  - Komentar dua arah antara pelapor dan IT Support.
  - Opsi **Catatan Internal (_Private Note_)** yang hanya terlihat oleh sesama tim IT (`ADMIN`/`OFFICER`).
  - Lampiran foto kondisi sebelum dan sesudah penanganan.
- **SLA & Konfirmasi Penyelesaian Dua Tahap (`SOLVED` → `CLOSED`):**
  - Target waktu respon (_Time to Respond_) dan penyelesaian (_Time to Resolve_) berdasarkan prioritas, lengkap dengan penanda _Overdue_.
  - Saat teknisi menyelesaikan tiket, status menjadi `SOLVED`. Pelapor mengonfirmasi selesai (atau tertutup otomatis setelah $N$ hari tanpa sanggahan) menjadi `CLOSED`, disertai rating kepuasan singkat (1–5) dan alasan bila dibuka kembali (_Reopen_).

### 2.2 Lapor Cepat Tanpa Ribet Login & _Log on Behalf_

Menyesuaikan kebiasaan user kantor (staf lapangan maupun level Manajer/Direksi) agar semua komplain tetap masuk ke sistem:

- **QR Lokasi / Ruangan & QR Lapor Cepat:**
  - QR yang ditempel di Ruang Meeting, area Printer/Fotokopi, atau perangkat bersama dapat di-scan kamera HP untuk membuka form lapor cepat (isi Nama/NIK/Departemen, pilih kategori kendala, lampirkan foto) dengan proteksi _rate-limit_ dan token lokasi valid.
- **Input Atas Nama User (_Log on Behalf_):**
  - Form super cepat (10 detik) bagi petugas IT untuk mencatat tiket atas nama karyawan/Direksi yang melapor via telepon atau WhatsApp langsung.

### 2.3 Pengumuman Gangguan Massal (_Broadcast Banner_) & Log _Downtime_ ISP/Server

- **Banner Status Gangguan Aktif:**
  - Saat terjadi gangguan massal (mis. internet ISP utama putus atau server ERP _down_), Admin dapat menyalakan banner pengumuman di bagian atas layar aplikasi/form tiket (contoh: _"Internet ISP Utama sedang gangguan sejak 10:15, otomatis dialihkan ke jalur backup. Estimasi normal 13:00"_). Mencegah puluhan tiket komplain duplikat.
- **Log _Downtime_ Infrastruktur & ISP:**
  - Mencatat waktu mulai, waktu pulih, total durasi mati, layanan/vendor terkait, serta ringkasan akar masalah (_post-mortem_). Menjadi bukti objektif evaluasi SLA tahunan vendor/provider internet.

### 2.4 Consumables (Barang Habis Pakai) & Sparepart IT

Pengelolaan barang yang habis terpakai dan tidak dipinjam-kembalikan seperti aset ber-QR:

- **Master Stok Habis Pakai:** Tinta/toner printer, kabel LAN/HDMI, konektor RJ45, mouse/keyboard cadangan, pasta prosesor, baterai CMOS, hingga komponen _upgrade_ (RAM/SSD).
- **Pencatatan Stok Masuk & Pengeluaran:**
  - Setiap barang keluar tercatat jelas: jumlah, tanggal, dipakai untuk menyelesaikan **Tiket** mana, dipasang ke **Aset** mana, atau diserahkan ke **User/Departemen** mana.
- **Peringatan Stok Minimum (_Low Stock Alert_):**
  - Ambang batas minimum per item (`minStock`) yang otomatis memunculkan peringatan di dashboard dan notifikasi saat stok menipis.

### 2.5 Alokasi Aset Karyawan Tetap (_Custody_), Departemen & BAST Onboarding/Offboarding

Membedakan antara **Peminjaman Sementara** (harian/acara) dengan **Inventaris Pegangan Karyawan Tetap**:

- **Struktur Departemen/Divisi & Profil Karyawan:** Menambahkan master `Department`, NIK/ID Karyawan, serta jabatan pada `User`.
- **Alokasi Tetap (_Asset Assignment / Custody_):** Penyerahan laptop/PC/HP kantor untuk dipakai tetap oleh karyawan selama bekerja.
- **Cetak BAST Digital (PDF):** Generate otomatis dokumen **Berita Acara Serah Terima (BAST)** penyerahan maupun penarikan kembali aset lengkap dengan rincian spesifikasi, kelengkapan, kondisi fisik, foto bukti, dan kolom tanda tangan.
- **Checklist _IT Clearance_ (Saat _Resign_ / Mutasi):** Satu halaman pemeriksaan untuk memastikan seluruh aset fisik yang dipegang karyawan sudah kembali sebelum surat _clearance_ HRD disetujui.

### 2.6 Matriks Akses Akun Karyawan (_User Access & Account Registry_)

Mencegah celah keamanan akibat akun karyawan _resign_ yang lupa dinonaktifkan:

- Mencatat daftar akun/hak akses yang dimiliki tiap karyawan: **Email perusahaan, akun ERP (SAP/Accurate/Odoo), akses Folder Server/NAS, VPN, WiFi MAC Binding, ID Mesin Absensi/Akses Pintu, hingga lisensi SaaS**.
- Terintegrasi otomatis ke dalam **Checklist _IT Clearance_** bersama aset fisik saat karyawan _resign_ atau pindah divisi.

### 2.7 Spesifikasi Komponen Hardware, Garansi & Vendor (CMDB Ringan)

- **Profil Teknis Aset IT:** CPU, kapasitas & tipe RAM, tipe & ukuran Storage (SSD/NVMe/HDD), OS & edisi, Hostname, IP/MAC Address, serta ID Remote Support (RustDesk/AnyDesk).
- **Histori Perubahan/Upgrade Komponen:** Mencatat riwayat perubahan spesifikasi pada aset (mis. _Upgrade RAM 8GB → 16GB menggunakan stok sparepart pada Tiket #104_).
- **Informasi Pembelian & Garansi:** Nama vendor/toko, tanggal mulai & berakhir garansi (_Warranty Expiry_), kontak layanan purnajual, serta pengingat sebelum masa garansi habis.

### 2.8 Brankas Kredensial Teknis Per-Aset (BitLocker, BIOS & Local Admin — Terenkripsi)

Penyelamat utama IT Support saat laptop pengguna terkunci _BitLocker Recovery_ atau _BIOS Password_:

- Menyimpan data sensitif perangkat: **48-digit BitLocker Recovery Key, Password BIOS/UEFI, Password Local Admin, atau PIN Admin Printer/Perangkat**.
- **Keamanan Ketat:**
  - Wajib dienkripsi di database (_encryption-at-rest_ menggunakan AES-256-GCM dengan kunci lingkungan terpisah `ASSET_VAULT_KEY`).
  - Nilai tidak pernah dikirim dalam respons API daftar/detail aset biasa.
  - Hanya dapat dilihat melalui endpoint khusus (_reveal_) oleh peran yang diizinkan di `can(...)`, dan **setiap tindakan membuka kunci wajib menulis `AuditLog` (`ASSET_SECRET_VIEWED`)**.

### 2.9 Pelacakan Servis Vendor / Klaim Garansi (RMA) & **Surat Jalan Satpam (PDF)**

- **Pelacakan Servis Eksternal:** Nama vendor/Service Center, nomor RMA/tanda terima servis, foto nota tanda terima, tanggal kirim, estimasi selesai, rincian biaya, hasil perbaikan, dan tanggal batas garansi servis.
- **Cetak Surat Jalan Barang Keluar/Masuk (PDF):** Dokumen resmi untuk pemeriksaan **Satpam/Security gedung atau pabrik** saat perangkat IT dibawa keluar area kantor menuju tempat servis, lengkap dengan identitas pembawa, daftar nomor seri barang, tujuan, dan kolom tanda tangan (IT, Pembawa, Security).

### 2.10 Manajemen Lisensi Software, Langganan & Kontrak Vendor (_Expiry Tracking_)

- **Lisensi Software & Kuota _Seat_:** Pencatatan lisensi Windows, Microsoft 365, Antivirus, Adobe, Zoom, dll. beserta jumlah _seat_ total vs terpakai (terhubung ke `Asset` atau `User`).
- **Kontrak & Layanan Kritikal Kantor:** Masa berlaku **Domain perusahaan, Sertifikat SSL, Cloud/VPS/Hosting, Kontrak ISP Internet, Sewa Mesin Fotokopi/Printer, dan Kontrak Maintenance Vendor**.
- **Pengingat Perpanjangan Bertingkat:** Notifikasi otomatis pada **H-30, H-14, H-7, dan H-0** sebelum jatuh tempo agar layanan kantor tidak tiba-tiba mati atau kena denda keterlambatan.

### 2.11 Checklist _Preventive Maintenance_ (PM) Terjadwal + Bukti Foto

Mendukung standar operasional rutin dan kepatuhan audit (SOP internal maupun ISO 9001/27001):

- **Jadwal & Template Checklist Rutin** ( Harian / Mingguan / Bulanan / Kuartalan ):
  - Pengecekan **CCTV & NVR** (jumlah kamera aktif, status _recording_, kapasitas HDD, jumlah hari rekaman tersimpan).
  - Pengecekan **Ruang Server, Suhu AC & UPS** (indikator baterai, beban daya, suhu ruangan).
  - Verifikasi **Backup Sistem/NAS** (apakah backup berjalan sukses & uji buka sampel).
  - Pembersihan fisik PC, laptop, proyektor, dan printer berkala.
- Teknisi mengerjakan daftar periksa lewat HP Android disertai **foto bukti kamera (`Evidence`)** di lokasi.

### 2.12 Stock Opname Fisik Berkala via Scan QR (Rekonsiliasi Finance & GA)

- **Sesi Audit / Stock Opname:** Admin membuka sesi opname untuk lokasi, lantai, cabang, atau PT tertentu.
- **Scan Massal di Lapangan:** Petugas berkeliling memindai QR barang menggunakan aplikasi Android (tetap mendukung kondisi sinyal lemah).
- **Rekonsiliasi Otomatis:** Sistem langsung mengelompokkan hasil menjadi:
  1. **Sesuai (Matched):** Barang ditemukan di lokasi dan status yang tepat.
  2. **Salah Lokasi (Misplaced):** Barang ditemukan di ruangan/cabang berbeda dari data master.
  3. **Belum Terscan (Missing/Unaccounted):** Barang tercatat di lokasi tersebut tetapi belum terpindai.
  4. **Perubahan Kondisi:** Barang ditemukan dalam keadaan rusak/label pudar.
- **Berita Acara Stock Opname (PDF/Excel):** Ekspor laporan resmi hasil opname untuk ditandatangani bersama tim Finance/Accounting dan GA.

### 2.13 Multi-Entitas (Multi-PT) / Multi-Cabang & Mutasi Aset Antar-Lokasi

- **Pemisahan Kepemilikan Entitas (`CompanyEntity` / PT):** Menandai aset milik PT mana dalam grup perusahaan (Holding/Anak Perusahaan) agar tidak tercampur saat audit pajak dan pembukuan Finance.
- **Hierarki Lokasi (`Site` / Cabang → Gedung/Lantai → Ruangan):** Memudahkan pemantauan aset lintas Kantor Pusat (HO), Pabrik, Gudang, atau Cabang.
- **Mutasi Aset Antar-Cabang (`AssetTransfer`):** Alur perpindahan lokasi tetap barang antar-cabang lengkap dengan catatan kurir/ekspedisi, nomor resi pengiriman, foto kondisi sebelum dikirim, dan konfirmasi penerimaan beserta foto saat barang tiba di lokasi tujuan.

### 2.14 Sinkronisasi Data Finance, Penyusutan, Rekomendasi Pengadaan (PR) & _Disposal_

- **Atribut Akuntansi & Pembelian:** Nomor Kode Aktiva Tetap versi Finance (`financeAssetCode`), nomor PO/Invoice, harga perolehan, umur manfaat ekonomis (default _Golongan 1 Pajak Indonesia = 4 tahun_ untuk perangkat komputer), serta kalkulasi nilai buku indikatif (_straight-line depreciation_).
- **Deteksi _Lemon Asset_ & Rekomendasi Pengadaan (_Purchase Request_ Teknis):**
  - Menandai aset yang sudah melewati batas umur pakai atau memiliki frekuensi kerusakan/total biaya servis tinggi.
  - Cetak **Lembar Rekomendasi Teknis IT (PDF)** yang otomatis menyertakan riwayat kerusakan aset lama sebagai lampiran pengajuan pembelian unit baru ke Finance/Direksi.
- **Berita Acara Penghapusan / Pemusnahan Aset (_Disposal PDF_):**
  - Alur resmi untuk aset berstatus `RETIRED` (dijual lelang, didonasikan, atau dimusnahkan) lengkap dengan alasan teknis, nilai buku terakhir, foto bukti akhir, dan persetujuan berjenjang (IT, GA, Finance, Direksi).

### 2.15 Kalender Booking, Paket Perangkat Event/Meeting & Request _IT Standby_

- **Bundling Paket Acara (`AssetBundle`):** Pengelompokan beberapa barang ke dalam satu paket siap pakai (mis. _Paket Seminar A_ = Laptop + Proyektor + Pointer + Mic + Kabel HDMI) untuk reservasi terjadwal anti-bentrok.
- **Opsi Permintaan _IT Standby Setup_:** Peminjam dapat mencentang permintaan bantuan instalasi teknisi (mis. 30 menit sebelum rapat Direksi dimulai), yang otomatis membuat `TicketTask` terjadwal bagi petugas IT.

### 2.16 Manajemen IP Address & Perangkat Infrastruktur (IPAM Ringan)

- **Registrasi Subnet/VLAN & IP Statik:** Daftar alokasi IP statik kantor agar tidak terjadi konflik IP (_IP conflict_), lengkap dengan pencarian cepat IP kosong.
- **Pemetaan Perangkat Infrastruktur:** Pendataan spesifik untuk Router, Managed Switch (catatan port utama), Access Point WiFi (SSID/lokasi), Kamera CCTV (terhubung ke NVR & nomor channel), Mesin Absensi Fingerprint, PABX, dan Printer Jaringan.

### 2.17 Knowledge Base (KB) — Panduan Mandiri User & SOP Internal IT

- **Artikel Publik (_Self-Service_ Karyawan):** Panduan singkat bergambar untuk masalah umum (cara tambah printer jaringan, koneksi VPN, pengaturan email di HP) yang ditampilkan sebelum user membuat tiket baru.
- **Dokumentasi Internal IT:** Hanya terlihat oleh `ADMIN`/`OFFICER`, berisi SOP penanganan gangguan, topologi jaringan ringkas, standar instalasi laptop baru, dan kontak eskalasi vendor.

### 2.18 Integrasi Notifikasi WhatsApp & Telegram

Mengimplementasikan kanal `NotificationService` yang paling efektif dibaca di Indonesia:

- **Grup/Bot Telegram IT & WhatsApp Gateway (Webhook API):**
  - Peringatan instan ke tim IT saat masuk tiket berprioritas _Tinggi/Urgent_ atau laporan dari QR Ruangan.
  - Pengingat SLA tiket yang hampir lewat, pinjaman barang jatuh tempo, stok _consumables_ menipis, serta pengingat H-30/H-7 lisensi, domain, SSL, atau kontrak ISP yang akan habis.
  - Pemberitahuan status tiket ke pelapor (_Tiket Diterima / Sedang Dikerjakan / Selesai_).

### 2.19 Laporan KPI Bulanan IT Support Otomatis

Membantu tim IT menyajikan bukti kinerja yang terukur kepada Manajer/Direksi setiap akhir bulan (ekspor PDF & Excel):

- Jumlah tiket masuk vs selesai, rata-rata waktu respon pertama, rata-rata waktu penyelesaian (_MTTR_), dan persentase pencapaian SLA.
- **Top 5 Kategori Masalah & Departemen Terbanyak** (dasar pengambilan keputusan perbaikan infrastruktur atau pelatihan user).
- Ringkasan pelaksanaan _Preventive Maintenance_, pemakaian _consumables_/sparepart, biaya servis vendor, serta daftar garansi/kontrak yang akan jatuh tempo bulan berikutnya.

### 2.20 _Self-Health_ Sistem ITAM: Auto-Backup, Optimasi Storage Foto & Peringatan Disk

Menjaga keandalan server ITAM itu sendiri dalam pemakaian jangka panjang:

- **Pemantauan Kapasitas Penyimpanan (_Disk Space Alert_):** Menampilkan pemakaian ruang disk database dan folder foto bukti (`.storage/evidence` / bucket S3) di dashboard Admin beserta peringatan dini bila sisa kapasitas menipis.
- **Kompresi Terukur & Kebijakan Retensi Foto:** Menjaga ukuran berkas foto bukti tetap hemat ruang tanpa merusak keterbacaan watermark.
- **Backup Terjadwal Otomatis (Database + Foto) & Ekspor Master Excel:** Skrip backup harian terenkripsi ke lokasi terpisah (NAS / S3 / Cloud) disertai panduan uji _restore_, serta fitur unduh seluruh master aset/inventaris ke Excel/CSV kapan saja sebagai cadangan darurat.

---

## 3. BATAS CAKUPAN (ANTI OVER-ENGINEERING)

Agar aplikasi tetap cepat, mudah dipelihara satu codebase, dan ramah dipakai di HP kelas menengah-bawah, hal-hal berikut **sengaja tidak dimasukkan** ke dalam sistem ini:

1. **Monitoring Trafik Jaringan _Real-Time_ (SNMP / Grafik Bandwidth per Detik):** Gunakan alat khusus seperti Zabbix, MikroTik Dude, atau Uptime Kuma; sistem ITAM cukup menyimpan data aset perangkat, IP statik, dan log _downtime_ insiden.
2. **Streaming Remote Desktop di Dalam Browser:** Cukup simpan ID RustDesk/AnyDesk pada profil aset dan sediakan tombol _deep-link_ untuk meluncurkan aplikasinya.
3. **Pembukuan Jurnal Akuntansi Penuh (General Ledger):** Sistem hanya menghitung nilai buku/penyusutan indikatif aset IT dan mengekspor laporan rekonsiliasi Excel/PDF untuk tim Finance.

---

## 4. IKHTISAR MODEL DATA TAMBAHAN (RANCANGAN PRISMA)

Tabel-tabel baru dirancang modular agar tidak merusak tabel MVP (`User`, `Asset`, `Loan`, `LoanItem`, `Handover`, `Shift`, `Evidence`, `AuditLog`, `SyncOperation`) yang sudah berjalan:

| Kelompok Modul                | Model Baru / Perluasan Model                                                                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Organisasi & Multi-PT**     | `CompanyEntity` (PT), `Site` (Cabang), `Department`; perluasan relasi opsional pada `User`, `Location`, dan `Asset`.                                                                                                                                 |
| **Helpdesk, Task & Gangguan** | `SupportTicket` (atau perluasan terstruktur bersama `MaintenanceTicket`), `TicketCategory`, `TicketTask` (sub-task & _worklog_), `TicketFollowup` (komentar publik & _private note_), `SlaPolicy`, `OutageAnnouncement` (_banner_ & log _downtime_). |
| **CMDB, Vault & RMA**         | `AssetSpec` (CPU/RAM/Storage/OS/IP/MAC/RemoteID), `AssetSecretVault` (terenkripsi AES-256-GCM), `Vendor`, perluasan RMA & nomor `gatePassNo` (Surat Jalan) pada `MaintenanceTicket`.                                                                 |
| **Custody, Akun & Mutasi**    | `AssetAssignment` (alokasi tetap karyawan + nomor BAST), `EmployeeAccountAccess` (daftar akun aktif karyawan), `AssetTransfer` (mutasi ekspedisi antar-cabang).                                                                                      |
| **Consumables & Lisensi**     | `ConsumableItem`, `ConsumableTransaction` (`IN` / `OUT` terhubung ke tiket/aset/user), `LicenseContract` (software/domain/SSL/ISP), `LicenseSeatAssignment`.                                                                                         |
| **PM, Opname & Booking**      | `PmTemplate`, `PmSchedule`, `PmExecution` (+ foto `Evidence`), `StockOpnameSession`, `StockOpnameScan`, `AssetBundle`, `AssetReservation`.                                                                                                           |
| **Finance, Disposal & KB**    | Kolom referensi Finance & depresiasi pada `Asset`, `PurchaseRecommendation` (PR teknis), `AssetDisposal` (Berita Acara Afkir), `KnowledgeArticle`.                                                                                                   |

---

## 5. ROADMAP TAHAPAN IMPLEMENTASI

Pengerjaan dilakukan bertahap setelah fondasi MVP stabil dan lulus audit keamanan (`Audit_Check.md`):

### Tahap 2A — Inti Helpdesk & Komunikasi Lapangan (Prioritas Tertinggi)

- Modul **Helpdesk Ticketing** (`INCIDENT` & `SERVICE_REQUEST`), **Sub-Task Teknisi**, diskusi + _Private Note_, foto bukti pengerjaan, dan SLA + alur `SOLVED` → `CLOSED`.
- **QR Lapor Cepat (Ruangan/Aset)** & input cepat _Log on Behalf_.
- **Banner Pengumuman Gangguan Massal** & Log _Downtime_ ISP/Server.
- Integrasi kanal notifikasi **Telegram Bot / WhatsApp Webhook**.

### Tahap 2B — Operasional Harian IT Support & Keamanan Teknis

- Master **Departemen**, **Vendor**, dan **Profil Spesifikasi Hardware & Garansi (CMDB Ringan)**.
- **Brankas Kredensial Perangkat Terenkripsi** (BitLocker Key, BIOS Password, Local Admin) + pencatatan `AuditLog` wajib saat dibuka.
- Pelacakan **Servis Vendor (RMA)** & cetak **PDF Surat Jalan Satpam**.
- Modul **Consumables & Sparepart IT** (stok masuk/keluar & _Low Stock Alert_).
- **IPAM Ringan** (daftar IP statik & perangkat infrastruktur CCTV/Switch/AP/Fingerprint).

### Tahap 2C — Siklus Karyawan, Lisensi & Kepatuhan Rutin

- **Alokasi Aset Karyawan Tetap (_Custody_)** & cetak **PDF BAST**.
- **Matriks Akses Akun Karyawan** & halaman terpadu **Checklist _IT Clearance_** (_onboarding/offboarding_).
- **Manajemen Lisensi Software, Domain, SSL & Kontrak Vendor** beserta pengingat kadaluarsa bertingkat (H-30/H-14/H-7).
- **Jadwal & Checklist _Preventive Maintenance_ (PM)** dengan foto bukti kamera.
- **Knowledge Base** (panduan mandiri karyawan & SOP internal IT).

### Tahap 2D — Audit Finance, Multi-Cabang, Event & Analitik Manajemen

- **Stock Opname Fisik via Scan QR** & Berita Acara Rekonsiliasi Finance/GA.
- **Multi-PT (`CompanyEntity`), Multi-Cabang (`Site`)**, dan **Mutasi Aset Antar-Cabang**.
- **Sinkronisasi Kode Aktiva/Penyusutan Finance**, **Rekomendasi Pengadaan (PR Teknis)**, dan **Berita Acara _Disposal_ PDF**.
- **Kalender Booking Paket Acara/Meeting** + opsi permintaan _IT Standby_.
- **Laporan KPI Bulanan IT Support Otomatis** (PDF/Excel) & **Auto-Backup + _Disk Space Alert_**.
