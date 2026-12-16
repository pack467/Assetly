# Ikon peluncur Android ITAM

Salin isi folder `res/` ke proyek Android Capacitor saat build M6. Paket Tag Tropis ini berisi ikon adaptif untuk Android 8 ke atas, lapisan monokrom untuk ikon bertema, serta ikon persegi membulat dan bulat untuk Android versi sebelumnya.

Master ikon berukuran 1024 × 1024 tersedia di [aset brand ITAM](../../static/brand/itam-app-1024.png).

Jalankan dari root repo di PowerShell. Jalankan `npx cap add android` sekali saat proyek `android/` pertama kali dibuat.

```powershell
npm run build:mobile
npx cap add android
Copy-Item -Path 'resources/android-launcher/res/*' -Destination 'android/app/src/main/res' -Recurse -Force
npx cap sync android
```

Di Android Studio, pratinjau `mipmap-anydpi-v26/ic_launcher.xml` dengan mask bulat dan squircle. Setelah build APK, periksa nama **ITAM** dan ikon di peluncur perangkat. Gunakan pengaturan ikon bertema pada perangkat yang mendukungnya untuk memeriksa lapisan monokrom.
