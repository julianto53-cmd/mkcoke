# Panduan Upload & Hosting MKC CBT (Node.js 20+ & SQLite Lokal)

Aplikasi ini berjalan penuh menggunakan **Node.js + Express** dan database **SQLite (`sql.js`) lokal** di masing-masing server/hosting Node.js, tanpa pengiriman data ke Vercel, tanpa database eksternal (seperti Neon/PostgreSQL maupun Firestore), dan tanpa kompilasi C++ native.

## 1. Kebutuhan Server Hosting
- **Node.js versi 20+** (kompatibel penuh dengan **Node.js 20.20.2** maupun Node.js 22+).
- Sistem operasi Linux / VPS / cPanel Node.js / Docker dengan izin tulis ke folder `data/` untuk menyimpan file database lokal masing-masing hosting (`data/mkc_cbt.db`).

## 2. Pengaturan Environment (`.env`)
Salin `.env.example` menjadi `.env` pada server hosting (opsional jika menggunakan konfigurasi default):
- `PORT=3000`
- `NODE_ENV=production`
- `DB_PATH=data/mkc_cbt.db` (lokasi penyimpanan database SQLite lokal pada hosting ini)
- `SESSION_SECRET=<string-acak-minimal-32-karakter>` (disarankan di produksi agar sesi login tetap aktif saat server restart)
- `SUPER_ADMIN_USERNAME=` & `SUPER_ADMIN_PASSWORD=` *(opsional; jika dikosongkan, Anda bisa mengaktifkan Super Admin langsung dari halaman login saat pertama kali dibuka)*

## 3. Cara Build & Menjalankan di Hosting (Termasuk cPanel / Nodevenv)
```bash
npm install
npm run build
npm start
```

> **Catatan Hosting cPanel (Setup Node.js App):**
> 1. Setelah mengunggah pembaruan file, jalankan `npm install` lalu `npm run build` di virtual environment Node.js Anda.
> 2. Pada menu **Setup Node.js App** di cPanel, isi **Application startup file** dengan `app.cjs`, lalu klik **Save** dan **Restart** agar aplikasi langsung aktif melalui domain Anda (tanpa perlu menjalankan `npm start` secara manual).
> 3. Jika tetap ingin menjalankan manual lewat terminal SSH dengan `npm start` dan muncul `EADDRINUSE` pada port `3000`, isi `.env` terlebih dahulu (misalnya `echo "PORT=3105" > .env`) lalu jalankan `npm start`.

Server akan otomatis membuat folder `data/` beserta seluruh tabel database SQLite lokal (`data/mkc_cbt.db`) pada saat dijalankan pertama kali apabila file database belum ada. Setiap server/hosting Node.js menyimpan datanya sendiri secara terpisah; jika ingin memulai server hosting baru dalam kondisi kosong, pastikan file `data/mkc_cbt.db` lama tidak ikut diunggah sebelum server dijalankan.

## 4. Backup Database
Untuk membackup seluruh data ujian, akun guru, siswa, soal (termasuk gambar), dan nilai hasil ujian pada suatu hosting, cukup salin file `data/mkc_cbt.db` dari server hosting tersebut secara berkala.

## 5. Catatan Keamanan Exam Mode
Browser web standar tidak dapat menjamin penguncian perangkat 100% pada tingkat sistem operasi. Untuk ujian berisiko tinggi, gunakan perangkat terkelola (*managed device* / Chromebook Kiosk) atau peramban ujian khusus (*Safe Exam Browser*).

## 6. Menjalankan untuk 800+ Siswa Bersamaan
Aplikasi sudah dioptimalkan dengan penyimpanan asinkron terkelompok (*coalesced async persistence*), verifikasi PIN cepat untuk siswa, cache soal/gambar di RAM (`ETag` + `gzip`), dan *delta autosave* dari browser siswa. Untuk memastikan server hosting tetap stabil di 800+ koneksi bersamaan:
1. **Wajib Single-Process Node.js (Jangan Cluster Mode)**: Jalankan **1 proses Node.js** saja (jangan pakai `pm2 -i max` atau cluster multi-worker) karena database SQLite (`sql.js`) berjalan di memori proses tersebut dan menulis ke file `data/mkc_cbt.db`.
2. **Spesifikasi Hosting yang Disarankan**:
   - Shared hosting / cPanel entry-level sering membatasi *Entry Processes* (`EP`) di 20–50 proses atau memutus koneksi >100 user. Untuk **800 siswa serentak**, gunakan **VPS / Cloud Server** minimal **2 vCPU & 2 GB RAM** (atau paket Node.js hosting tanpa limit *Entry Processes* ketat).
   - Atur `SESSION_SECRET` di `.env` agar token login dan token gambar tetap valid jika server perlu di-restart.
   - Jika memakai Nginx di depan Node.js, naikkan `worker_connections 2048;` dan `proxy_read_timeout 60s;`.
