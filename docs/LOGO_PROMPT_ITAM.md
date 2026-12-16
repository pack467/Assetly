# Prompt Desain Logo & Ikon Aplikasi **ITAM**

Dokumen ini berisi arahan desain dan prompt siap pakai untuk membuat logo/ikon sistem **ITAM** (IT Asset Management). Prompt bisa dipakai di Midjourney, Gemini / Nano Banana, DALL·E, Ideogram, atau diserahkan ke desainer.

---

## 1. Ringkasan Konsep

| Aspek              | Arahan                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nama               | **ITAM** (huruf kapital, 4 huruf)                                                                                                                                                                                                               |
| Fungsi sistem      | Pelacakan aset IT kantor: scan QR, pinjam/kembali barang, foto bukti + GPS, serah terima, perbaikan, helpdesk                                                                                                                                   |
| Kesan yang dicari  | Modern, rapi, ramah, bisa dipercaya, terasa "produk startup Indonesia" (seperti gaya visual aplikasi lokal masa kini), bukan korporat Barat yang dingin                                                                                         |
| Unsur IT           | Kotak/kode QR, titik-titik node jaringan, sudut piksel, garis sirkuit tipis, bentuk tag/label aset                                                                                                                                              |
| Unsur Indonesia    | **Kepulauan yang saling terhubung** (banyak pulau = banyak node yang terhubung jaringan), **warna tropis** (laut toska, hijau daun, oranye mangga/senja), nuansa hangat dan bersahabat                                                          |
| Yang **dihindari** | Batik, wayang, Garuda, keris, rumah adat, Monas, bendera/merah-putih dominan, peta Indonesia yang terlalu literal, ornamen tradisional, gaya nasionalis/upacara, gaya generik Silicon Valley (biru-ungu gradien neon), maskot kartun berlebihan |

### Ide Inti (Pilih Salah Satu atau Gabungkan)

1. **"Nusantara Node"** — Huruf **I** atau ikon utama berupa beberapa titik/pulau kecil berbentuk organik yang dihubungkan garis tipis seperti jaringan. Mewakili "banyak lokasi/cabang kantor di seluruh Indonesia, satu sistem".
2. **"Tag Tropis"** — Bentuk label/tag aset (persegi membulat dengan lubang gantungan) yang di dalamnya ada pola modul QR sederhana; salah satu modul QR diganti titik oranye hangat seperti matahari tropis.
3. **"Pulau Piksel"** — Siluet satu pulau abstrak (bukan pulau tertentu) yang tersusun dari kotak-kotak piksel/modul QR, sebagian piksel "lepas" menjadi pulau-pulau kecil di sekitarnya.
4. **Monogram "iT"** — Huruf i dan T yang menyatu, titik pada huruf **i** dibuat seperti pin lokasi/pulau berwarna oranye.

---

## 2. Palet Warna yang Disarankan

| Peran          | Warna                 | Hex       | Makna                                            |
| -------------- | --------------------- | --------- | ------------------------------------------------ |
| Utama          | Toska laut tropis     | `#0F766E` | Laut kepulauan, teknologi, tenang & terpercaya   |
| Utama terang   | Toska muda            | `#14B8A6` | Segar, modern                                    |
| Aksen          | Oranye mangga / senja | `#F59E0B` | Hangat, ramah, matahari tropis (pengganti merah) |
| Aksen sekunder | Hijau daun            | `#22C55E` | Status "Tersedia", kehidupan, pertumbuhan        |
| Netral gelap   | Biru malam / slate    | `#0F172A` | Teks, kesan profesional                          |
| Netral terang  | Putih pasir           | `#F8FAFC` | Latar bersih                                     |

> Hindari kombinasi merah-putih sebagai warna dominan agar tidak terasa nasionalis.

---

## 3. Spesifikasi Teknis Keluaran

- **Logo utama (lockup horizontal):** ikon + tulisan "ITAM", latar transparan.
- **Ikon aplikasi Android (adaptive icon):** 1024×1024 px, bentuk dasar persegi membulat, elemen penting berada di area aman tengah ±66%.
- **Favicon:** harus tetap terbaca di 32×32 px dan 16×16 px (bentuk sederhana, maksimal 2–3 warna).
- **Versi monokrom:** satu warna (putih di latar gelap & gelap di latar putih) untuk cetak label QR dan berita acara PDF.
- **Gaya:** flat / semi-flat vektor, garis bersih, tanpa efek 3D berat, tanpa teks kecil di dalam ikon.
- **Tipografi "ITAM":** sans-serif geometris yang membulat dan ramah (contoh referensi: _Plus Jakarta Sans_ — font buatan desainer Indonesia, _Manrope_, atau _Outfit_), tebal **SemiBold/Bold**.

---

## 4. Prompt Siap Pakai

### 4.1 Prompt Utama (Bahasa Inggris — hasil paling stabil di generator gambar)

```text
A modern, clean vector logo for an IT asset management app named "ITAM".
The icon combines a stylized QR-code tag shape with a small cluster of
organic island-like dots connected by thin network lines, subtly evoking
a connected tropical archipelago, without showing any real map.
Friendly, warm, trustworthy Southeast Asian startup aesthetic.
Color palette: deep tropical teal (#0F766E), light teal (#14B8A6),
warm mango orange accent (#F59E0B), dark slate (#0F172A) text.
Flat design, smooth rounded corners, geometric balance, minimal details,
works at small sizes, centered composition on a pure white background.
Wordmark "ITAM" in a rounded geometric sans-serif, bold, dark slate.
Professional app icon and brand logo, high resolution, vector style.
```

### 4.2 Prompt Ikon Aplikasi Saja (Tanpa Tulisan)

```text
Android app icon, rounded square, for an IT asset tracking app.
Inside: a minimal QR-module pattern forming an abstract island shape,
with three small detached square "islets" connected by thin glowing
lines like a network. One module is a warm mango orange circle like a
tropical sun or location pin. Background gradient from deep teal
(#0F766E) to light teal (#14B8A6). Flat vector, bold simple shapes,
no text, readable at 48px, clean and modern, centered, high resolution.
```

### 4.3 Prompt Varian Monogram "iT"

```text
Minimal monogram logo of lowercase "i" merged with uppercase "T",
the dot of the "i" is a warm mango orange location-pin shaped dot,
the stem has tiny pixel/QR-module cuts suggesting digital technology.
Deep teal and dark slate colors, flat vector, rounded geometric style,
friendly modern Indonesian tech startup feel, white background,
no traditional ornaments, simple and iconic.
```

### 4.4 Prompt Bahasa Indonesia (untuk Gemini / Nano Banana / desainer lokal)

```text
Buat logo vektor modern untuk aplikasi manajemen aset IT bernama "ITAM".
Ikon berupa bentuk label/tag aset dengan pola kotak-kotak QR sederhana,
dipadukan dengan beberapa titik berbentuk pulau kecil yang saling
terhubung garis tipis seperti jaringan — kesan kepulauan yang terhubung
secara digital, tetapi BUKAN peta Indonesia yang literal.
Nuansa startup teknologi Indonesia masa kini: hangat, ramah, rapi,
terpercaya. Warna toska laut tropis (#0F766E), toska muda (#14B8A6),
aksen oranye mangga (#F59E0B), teks biru gelap (#0F172A).
Gaya flat, sudut membulat, detail minimal, tetap jelas di ukuran kecil.
Tulisan "ITAM" memakai font sans-serif geometris membulat, tebal.
Latar putih bersih, komposisi di tengah, resolusi tinggi.
```

### 4.5 Negative Prompt (Tambahkan Bila Generator Mendukung)

```text
batik, wayang, garuda, keris, traditional ornament, temple, monas,
national flag, red and white dominant, literal map of Indonesia,
patriotic, ceremonial, cartoon mascot, 3D render, glossy, neon purple
gradient, cyberpunk, photorealistic, cluttered, tiny unreadable text,
watermark, blurry, low resolution
```

---

## 5. Kriteria Memilih Hasil Terbaik

1. Masih jelas dikenali saat diperkecil ke 32 px (favicon) dan 48 px (ikon HP).
2. Terlihat "aplikasi kantor IT", bukan aplikasi wisata atau game.
3. Unsur Indonesia terasa lewat warna tropis & konsep kepulauan-terhubung, **tanpa** simbol tradisional/nasional.
4. Tetap bagus dalam versi satu warna (untuk cetak stiker QR dan PDF berita acara).
5. Tidak mirip logo produk terkenal lain (cek sekilas di pencarian gambar).

---

## 6. Penerapan di Repo Setelah Logo Jadi

Ganti berkas brand lama (saat ini masih memakai aset "Assetly") di:

- `static/brand/assetly-mark.png` (ikon) dan `static/brand/assetly-wordmark.png` (tulisan)
- `static/favicon.png`, `static/apple-touch-icon.png`, `static/icon-192.png`, `static/icon-512.png`, serta nama aplikasi di `static/manifest.webmanifest`
- Ikon Android Capacitor (`android/app/src/main/res/mipmap-*`) saat build APK pada M6
- Referensi `<img src="/brand/...">` di `src/routes/admin/+layout.svelte` dan layout `/m/*`
