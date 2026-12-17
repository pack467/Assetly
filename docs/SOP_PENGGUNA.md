# Panduan Singkat & SOP Pengguna Sistem ITAM (Siap Cetak)

> **Tempel atau bagikan lembar ini kepada Petugas IT (`OFFICER`) dan Karyawan Peminjam (`BORROWER`).**
> Akses Aplikasi Lapangan HP: **`/m`** · Portal Admin: **`/admin`** · Lapor Cepat Tanpa Login: **Scan Stiker QR Ruangan (`/lapor/...`)**

---

## 1. Lima Aturan Disiplin Utama (Wajib Dipatuhi)

1. **Barang tanpa scan QR dianggap BELUM diserahkan / BELUM dikembalikan.** Seluruh peminjaman, pengembalian, dan serah terima tercatat atas nama pemegang terakhir di sistem sampai proses scan & simpan selesai.
2. **Foto bukti wajib langsung dari kamera aplikasi (BR-04).** Sistem menolak unggahan gambar dari galeri. Pastikan barang dan kelengkapannya terlihat jelas pada foto ber-_watermark_.
3. **Serah terima antar-orang wajib konfirmasi dua pihak (BR-20).** Pemberi dan penerima sama-sama menekan konfirmasi agar tanggung jawab pemegang berpindah resmi dan terbit **Berita Acara PDF (`BA-*`)**.
4. **Izinkan akses Lokasi (GPS) saat diminta.** Koordinat hanya diambil **satu kali** saat memotret bukti (bukan pelacakan terus-menerus di latar belakang) untuk memastikan keabsahan lokasi transaksi.
5. **Dilarang keras memakai aplikasi pemalsu lokasi (_mock location_ / Fake GPS).** Sistem mendeteksi _mock location_ secara otomatis, **memblokir transaksi**, dan mencatatnya di daftar tinjauan risiko Admin (BR-07).

---

## 2. Meminjam, Keranjang Multi-Barang, & Mengembalikan Barang

### A. Pinjam Satu Barang (`/m/scan`)

1. Buka tab **Scan** (`/m/scan`), arahkan kamera ke stiker QR barang → pastikan status barang **Tersedia**.
2. Tekan **Pinjam Barang Ini** → potret kondisi barang → pilih keperluan, tanggal rencana kembali, & centang kelengkapan (charger/kabel/tas) → tekan **Kirim**.
3. Bila kategori barang memerlukan persetujuan Admin, status menjadi **Menunggu Persetujuan**. Anda masih dapat membatalkannya dari menu **Pinjam** (`/m/loans`) sebelum disetujui Admin.

### B. Pinjam Banyak Barang Sekaligus — Keranjang (`/m/cart`)

1. Scan barang pertama di `/m/scan` → tekan **+ Tambah ke Keranjang Multi-Barang**. Ulangi untuk barang berikutnya.
2. Buka **Keranjang** (`/m/cart`) → ambil **1 foto kamera tersendiri untuk masing-masing barang** & periksa kelengkapannya → isi satu form keperluan lalu tekan **Kirim Semua**.

### C. Mengembalikan Barang (`/m/scan` atau `/m/loans`)

1. Scan kembali QR barang (atau tekan **Kembalikan** dari daftar pinjaman aktif di Beranda `/m`).
2. Ambil foto kondisi pengembalian, periksa kelengkapan, dan pilih kondisi:
   - **Normal:** langsung simpan pengembalian.
   - **Rusak:** Anda **wajib** mengisi catatan kerusakan **dan** mengambil **foto kedua khusus bagian detail yang rusak** (BR-09) agar otomatis diteruskan ke antrean perbaikan IT.

---

## 3. Serah Terima Dua Pihak (`/m/handovers`), Shift (`/m/shifts`), & PDF Berita Acara

- **Serah Terima:** Buka tab **Serah** (`/m/handovers`) → pilih pinjaman aktif & penerima → ambil foto serah terima → pihak penerima membuka menu **Serah** di HP-nya dan menekan **Konfirmasi Terima** (wajib saat _online_).
- **Unduh Berita Acara PDF:** Begitu kedua pihak mengonfirmasi, nomor resmi **`BA-YYYYMMDD-XXXXXX`** terbit otomatis. Tekan tombol **Unduh Berita Acara PDF** di `/m/handovers` atau `/admin/loans` sebagai bukti sah serah terima.
- **Buka & Tutup Shift Petugas (`/m/shifts`):** Petugas membuka shift di awal tugas dan **wajib menutup shift** sebelum pulang. Bila saat tutup shift masih ada barang yang belum kembali, petugas wajib mengisi alasan pada tiap barang keluar; catatan tersebut otomatis tampil bagi petugas shift berikutnya.

---

## 4. Lapor Kendala & Layanan Helpdesk IT

### A. Melalui Aplikasi HP (`/m/tickets` — Pengguna Login)

1. Buka tab **Tiket** (`/m/tickets`) atau tekan tombol **Lapor Kendala / Kerusakan Barang Ini ke IT** langsung dari layar hasil scan barang.
2. Pilih kategori masalah, tingkat urgensi, lokasi ruangan, deskripsi, dan foto kamera (opsional) → tekan **Kirim Tiket Helpdesk**.
3. Pantau progres dan balasan teknisi di detail tiket. Saat teknisi menandai tiket **Diselesaikan Teknisi (`SOLVED`)**:
   - Tekan **Ya, Sudah Beres & Tutup Tiket** disertai **Rating Kepuasan (1–5 Bintang)**, **atau**
   - Tekan **Masih Bermasalah? Buka Kembali Tiket (_Reopen_)** bila kendala belum tuntas.
   - _(Catatan: Tiket `SOLVED` tanpa konfirmasi/sanggahan selama **3 hari** akan ditutup otomatis oleh sistem.)_

### B. Tanpa Login via Stiker QR Lapor Cepat Ruangan (`/lapor/[token]`)

1. Buka kamera bawaan HP biasa → arahkan ke stiker **QR Lapor Cepat Helpdesk IT** yang tertempel di ruang rapat, area printer, atau perangkat → buka tautan `/lapor/...` yang muncul.
2. **Periksa Banner Gangguan Massal di bagian paling atas halaman terlebih dahulu.** Bila sedang tertulis pengumuman gangguan aktif (mis. WiFi/ISP kantor sedang diperbaiki), **Anda tidak perlu lapor ulang**.
3. Isi **Nama Pelapor**, **NIK/Divisi atau No. WhatsApp/Ext**, pilih kategori, tulis keluhan singkat (+ foto kamera opsional maks 5 MB) → tekan **Kirim Laporan ke Tim IT** dan simpan nomor tiket **`TKT-YYYYMM-XXXX`** yang muncul di layar.

---

## 5. Penanganan Kondisi Darurat di Lapangan

| Kondisi di Lapangan                               | Langkah yang Harus Dilakukan                                                                                                                                                                                                                                                                                    |
| :------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sinyal internet mati / ruang bawah tanah**      | **Jangan tunda pekerjaan.** Tetap lakukan scan, foto, pinjam/kembali, atau tutup shift seperti biasa. Data & foto aman tersimpan di **Antrean Lokal HP** (`/m/sync`) dan terkirim otomatis saat sinyal kembali. Jangan keluar (_logout_) sebelum antrean di `/m/sync` bertuliskan **0 operasi menunggu kirim**. |
| **Terjadi Konflik Sinkronisasi di `/m/sync`**     | Buka tab **Sinkron** (`/m/sync`), baca alasan konflik dalam bahasa Indonesia (mis. barang sudah dipinjam orang lain saat Anda offline, atau ada barang shift yang belum diberi alasan), lalu ikuti tombol penyelesaian yang tersedia.                                                                           |
| **Sinyal GPS tidak terbaca di dalam gedung**      | Pekerjaan **tidak diblokir** (BR-06). Cukup pilih nama **Lokasi Resmi / Ruangan** secara manual pada kolom pilihan lokasi sebelum menekan Kirim.                                                                                                                                                                |
| **Stiker QR barang lecet / tidak terbaca kamera** | Di layar `/m/scan`, ketik kode barang secara manual (mis. `AST-0042` atau nomor seri perangkat) pada kotak pencarian (BR-24), lalu laporkan ke Admin IT agar stiker QR dicetak ulang.                                                                                                                           |

## IT Clearance untuk resign dan mutasi (2C-3)

1. **Periksa hak akses.** ADMIN membuka profil karyawan dari menu User & Sesi. Di Matriks akses akun, catat sistem, ID akun dan cakupan setiap hak. Jangan masukkan password, PIN, OTP, token atau data sidik jari. Perubahan hak dicatat dengan mencabut hak lama lalu memberi hak baru.
2. **Buka kasus.** Gunakan pintasan pada profil atau menu IT Clearance. Cocokkan nama dan NIK. Pilih RESIGN atau TRANSFER dan tentukan departemen tujuan aktif untuk mutasi. Setelah OPEN, karyawan tidak dapat menerima pinjaman, handover, alokasi tetap, penyerahan ulang setelah servis, akses atau seat personal baru.
3. **Selesaikan tanggungan.** Ikuti tautan pada empat kelompok. Kembalikan pinjaman atau serahkan keluar secara sah. Selesaikan pinjaman pending melalui pembatalan atau penolakan. Tarik inventaris tetap dengan BAST pengembalian. Untuk aset di servis, selesaikan servis lalu tarik resmi atau ikuti prosedur afkir. Lepas seat personal meskipun kontraknya sudah kedaluwarsa. Seat perangkat tetap pada aset.
4. **Cabut akses di sumber.** Matikan akses di masing-masing sistem terlebih dahulu. Catat referensi pencabutan pada matriks. Aplikasi tidak mematikan akun eksternal secara otomatis. Selesaikan shift terbuka sebelum resign. Untuk insiden keamanan, ADMIN dapat mencabut semua sesi ITAM dengan POST `/api/v1/users/[id]/revoke-sessions` tanpa menutup kasus. Selama akun masih aktif, pengguna bisa masuk kembali.
5. **Verifikasi dan finalisasi.** Muat ulang setelah tindakan. Checklist juga disegarkan saat kembali ke tab dan tiap 30 detik selama terbuka. Gunakan koneksi aktif. Keempat kelompok harus nol. ADMIN tidak boleh memfinalisasi kasus sendiri. RESIGN menonaktifkan akun dan mencabut seluruh sesi. TRANSFER memindahkan departemen tanpa menonaktifkan akun. Berikan ulang hak dan seat sesuai tugas baru setelah mutasi.
6. **Serahkan bukti.** Buka kasus FINALIZED, unduh PDF CLR, cetak A4 dan minta tanda tangan petugas IT, karyawan dan HRD. Serahkan salinan melalui saluran internal yang disetujui. Cetak ulang mengambil data saat penerbitan. Jika proses dibatalkan sebelum finalisasi, isi alasan pembatalan. Pemblokiran berakhir dan hak yang sudah dicabut tetap dicabut.
