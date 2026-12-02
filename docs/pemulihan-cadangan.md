# Cadangan dan pemulihan SQLite

Perintah berikut menjalankan SQLite Online Backup melalui Node.js 22.16 atau lebih baru. Gunakan image API dari rilis yang memuat `prisma/sqlite-snapshot.js`. Snapshot mencakup transaksi yang sudah tersimpan, termasuk yang masih berada di write-ahead log (WAL). Setelah penyalinan, alat memeriksa integritas SQLite, relasi foreign key, dan tabel inti BillKu, lalu menerbitkan satu file beserta SHA-256. Sumber tetap bisa melayani transaksi selama pembuatan cadangan.

## Membuat dan mengunduh cadangan pilot

1. Pilih proyek `billku-pilot`, environment `production`, dan layanan `api` pada CLI Railway. Buka shell dengan `railway ssh --service api --environment production`. Perintah di bawah mengasumsikan volume terpasang di `/app/data` dan `DATABASE_URL=file:/app/data/billku.db`. Periksa bahwa lokasinya sesuai dengan konfigurasi layanan.
2. Di shell kontainer, jalankan perintah berikut. Catat nama file dan SHA-256 yang ditampilkan.

   ```sh
   umask 077
   stamp=$(date -u +%Y%m%dT%H%M%SZ)
   node /app/prisma/sqlite-snapshot.js create /app/data/billku.db "/app/data/billku-$stamp.db"
   ```

3. Kembali ke komputer operator. Buka direktori pada penyimpanan terenkripsi dengan akses terbatas. Ganti `VOLUME_ID` dengan ID volume API dan `STAMP` dengan waktu dari langkah kedua. Path unduhan dimulai pada akar volume. CLI yang mendukung `volume files` dapat mengunduh snapshot melalui perintah berikut.

   ```sh
   railway volume --service api --environment production list --json
   railway volume --service api --environment production files --volume VOLUME_ID download /billku-STAMP.db ./billku-STAMP.db
   ```

4. Bandingkan hash file lokal dengan hash pada langkah kedua. Di PowerShell gunakan `Get-FileHash -Algorithm SHA256 -LiteralPath .\billku-STAMP.db`. Di Linux gunakan `sha256sum billku-STAMP.db`. Simpan hash bersama catatan waktu dan rilis pada media yang dapat dipercaya. Cadangan memuat data pelanggan serta kredensial layanan yang tersimpan di database.

Pemanggilan `create` menghasilkan satu cadangan. Jadwal otomatis, retensi, dan penyimpanan di luar volume dikelola operator. Jika memakai Docker Compose, jalankan langkah pembuatan melalui `docker compose exec api sh` dan unduh file yang telah selesai dengan `docker compose cp api:/app/data/billku-STAMP.db ./billku-STAMP.db`.

## Memulihkan ke instalasi kosong

1. Siapkan direktori kosong yang mendukung hard link dan cukup ruang untuk satu salinan database. Gunakan mesin pemulihan terisolasi, dengan pengiriman keluar dan akses pelanggan ditutup selama pemeriksaan. Tempatkan arsip yang sudah diunduh di luar direktori tujuan.
2. Dari checkout BillKu jalankan perintah berikut. Ganti `SHA256` dengan hash asli 64 digit, `ARSIP` dengan direktori arsip, dan `BARU` dengan direktori kosong. Proses akan berhenti jika hash berbeda, pemeriksaan SQLite gagal, atau nama tujuan beserta file pendampingnya sudah digunakan.

   ```sh
   node prisma/sqlite-snapshot.js restore ARSIP/billku-STAMP.db BARU/billku.db SHA256
   ```

3. Atur `DATABASE_URL` pada instalasi pemulihan ke path absolut database baru. Saat menjalankan image API, pasang `BARU` sebagai `/app/data` dan gunakan `DATABASE_URL=file:/app/data/billku.db`. Jalankan rilis yang sesuai dengan arsip. Entrypoint menerapkan migrasi dan mengisi daftar mata uang. Periksa `/health`, login pemilik, serta nomor, total, cicilan, kredit, dan sisa satu faktur yang diketahui.
4. Untuk pemulihan operasional, pertahankan instalasi lama selama pemeriksaan. Sebelum mengalihkan trafik, hentikan penulisan dan pengiriman dari instalasi lama. Cocokkan transaksi Midtrans dan pengingat yang terjadi setelah waktu snapshot supaya pembayaran dan pesan yang sudah dikirim dapat ditelusuri ketika layanan dilanjutkan.

## Latihan pemulihan di Railway

Di shell kontainer API jalankan `node /app/prisma/sqlite-snapshot.js drill /app/data/billku.db`. Alat membuka database aktif dalam mode baca, membuat cadangan dan salinan pemulihan di direktori privat sementara dalam `/tmp`. Sediakan ruang sebesar dua kali ukuran database. Alat mencocokkan SHA-256, memeriksa integritas dan foreign key SQLite, serta membandingkan jumlah migrasi, faktur, pelanggan, pembayaran, nota kredit, dan catatan pengingat pada cadangan dan salinan pemulihan. Hasil yang muncul hanya status pemeriksaan. Alat membersihkan file sementara saat perintah selesai, termasuk saat verifikasi gagal.

Jika akses shell belum tersedia, setel `BILLKU_BACKUP_DRILL=1` pada layanan `api` untuk satu rilis. Periksa log startup untuk pesan `Restore drill passed`, lalu hapus variabel setelah pemeriksaan. Selama variabel bernilai `1`, setiap startup akan menjalankan pemeriksaan ulang. Untuk menyimpan cadangan jangka panjang, gunakan langkah pembuatan dan unduhan di atas.

## Berkas di luar database

| Bagian | Langkah pemulihan |
|---|---|
| Logo usaha | Salin direktori `/app/data/logos` dari volume pada waktu cadangan dan pulihkan ke path yang sama, atau unggah kembali logo melalui aplikasi. |
| Perangkat WhatsApp Baileys | Secara bawaan sesi perangkat disimpan di `/app/.wa-sessions`. Jika `WHATSAPP_SESSION_DIR` diatur, cadangkan direktori tersebut. Jika tersedia, pulihkan salinan privat direktori sesi yang diambil ketika koneksi berhenti. Pada instalasi baru, pemilik juga dapat memasangkan ulang perangkat dengan QR. Verifikasi koneksi sebelum mengaktifkan pengiriman. |
| Konfigurasi deployment | Atur kembali variabel Railway atau Compose dari penyimpanan rahasia operator, termasuk `JWT_SECRET`, alamat publik dan konfigurasi pengiriman email. |

Uji regresi pada checkout memakai data sintetis, menjalankan migrasi pada hasil pemulihan, menyalakan API dan membaca faktur pelanggan. Jalankan `npm run build` lalu `node --test tests/sqlite-snapshot.test.js`.
