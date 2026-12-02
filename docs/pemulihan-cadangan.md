# Cadangan dan pemulihan SQLite

Perintah berikut menjalankan SQLite Online Backup melalui Node.js 22.16 atau lebih baru. Gunakan image API dari rilis yang memuat `prisma/sqlite-snapshot.js`. Snapshot mencakup transaksi yang sudah tersimpan, termasuk yang masih berada di write-ahead log (WAL). Setelah penyalinan, alat memeriksa integritas SQLite, relasi foreign key, dan tabel inti BillKu, lalu menerbitkan satu file beserta SHA-256. Sumber tetap bisa melayani transaksi selama pembuatan cadangan.

## Cadangan dari komputer operator dalam satu perintah

Jalankan alat ini pada komputer operator dengan Node.js 22.16 atau lebih baru dan Railway CLI yang menyediakan `ssh` serta `volume files download` (sintaks diperiksa pada CLI 5.77.1). Gunakan rilis API yang menyimpan SQLite di `/app/data/billku.db` dengan volume terpasang di `/app/data`. Tentukan UUID proyek, environment, layanan API, dan volume yang terpasang dari dashboard Railway. Sesi yang menjalankan perintah harus memiliki akses SSH ke API dan izin mengunduh file pada volume itu.

Buat direktori tujuan privat di penyimpanan terenkripsi di luar volume Railway dan di luar checkout Git. Gunakan direktori terpisah dengan mode `0700` pada Linux/macOS. Pada Windows, atur ACL direktori agar file turunan hanya dapat dibaca oleh akun operator dan administrator yang bertanggung jawab. Sediakan ruang kosong untuk unduhan dan satu salinan pemulihan. Di direktori checkout jalankan perintah berikut setelah mengganti semua nilai contoh.

```sh
node scripts/railway-backup.js --project UUID_PROYEK --environment UUID_ENVIRONMENT --service UUID_API --volume UUID_VOLUME --dir "D:/Arsip/BillKu"
```

Pada Linux/macOS gunakan path absolut tujuan setempat. Alat memanggil `railway` dari PATH, atau `railway.exe` pada Windows. Jika instalasi Windows menyediakan pembungkus npm, atur `BILLKU_RAILWAY_CLI` ke path absolut executable resmi `railway.exe` yang digunakan operator.

Setiap eksekusi membuat satu snapshot dengan nama acak pada volume API. CLI mengunduhnya ke direktori sementara di dalam tujuan privat. Alat memulihkan salinan sementara, membandingkan SHA-256 dengan nilai dari kontainer, lalu menguji integritas, foreign key dan tabel inti SQLite. Sesudah pemeriksaan berhasil, arsip terbit sebagai `billku-WAKTU-UTC-SHA256.db`. Hasilnya dapat dipakai oleh perintah pemulihan di bawah. Arsip terdahulu tetap tersimpan sampai operator menjalankan kebijakan retensinya sendiri.

Alat membersihkan unduhan sementara dan mencoba menghapus hanya snapshot sementara yang dibuatnya di API. Jika SSH putus atau penghapusan gagal, periksa catatan eksekusi untuk path persis `/app/data/billku-tmp-….db` yang perlu ditinjau. Jika komputer mati tanpa sempat menyelesaikan pembersihan, periksa direktori `.billku-download-…` atau `.billku-snapshot-…` di tujuan setelah memastikan tidak ada pekerjaan yang masih berjalan.

Untuk menjalankan berkala, operator dapat memasukkan perintah dengan path absolut ke Node dan skrip ke Task Scheduler atau cron pada komputer yang memiliki akses ke direktori privat itu. Pantau exit code, peringatan pembersihan, dan umur arsip terakhir. Uji dahulu sekali melalui akun sistem yang akan menjalankan jadwal. Untuk penyimpanan di Google Drive, enkripsi snapshot memakai sertifikat pemilik sebelum unggah. [Cadangan terenkripsi Google Drive](cadangan-google-drive.md)

### Cadangan terjadwal melalui OpenSSH

Mode ini menggunakan konfigurasi khusus dengan alias `billku-backup` dan bisa berjalan setelah operator keluar dari CLI Railway. Aktifkan hanya jika pemilik menyetujui kunci SSH yang diizinkan tetap terdaftar di Railway. Kunci tersebut memberikan akses shell API sesuai izin Railway. Simpan private key dan konfigurasi pada akun sistem operator dengan akses terbatas. Pencabutan dilakukan melalui pengaturan kunci SSH Railway.

1. Pada saat penyiapan, gunakan sesi CLI yang telah diotorisasi. Pratinjau konfigurasi resmi untuk proyek, environment dan layanan API yang telah dipilih. Ganti semua nama contoh dengan UUID dan path milik operator.

   ```sh
   railway ssh config --project UUID_PROYEK --environment UUID_ENVIRONMENT --service UUID_API --alias billku-backup --identity-file "PATH_ABSOLUT_KUNCI" --dry-run
   ```

2. Cocokkan target yang ditampilkan dan pastikan blok memuat `Host billku-backup`, `HostName ssh.railway.com`, identitas remote dari Railway dan `IdentityFile` yang dipilih. Simpan blok resmi ke file konfigurasi khusus dengan mengulang perintah yang sama serta mengganti `--dry-run` dengan `--path "PATH_ABSOLUT_KONFIG"`. Gunakan file yang hanya dapat diubah operator.
3. Dengan akun sistem penjadwal, pastikan host key asli `ssh.railway.com` sudah dipercaya oleh OpenSSH sesudah sidik jarinya diverifikasi melalui sumber tepercaya. Uji koneksi dengan `ssh -F "PATH_ABSOLUT_KONFIG" -T -o BatchMode=yes -o StrictHostKeyChecking=yes billku-backup true`. Jika autentikasi gagal, periksa izin kunci dan akses akun penjadwal ke private key atau agen SSH.
4. Gunakan file konfigurasi ini sebagai pemilih target menggantikan keempat UUID. Contoh untuk menyimpan satu arsip ke disk operator:

   ```sh
   node scripts/railway-backup.js --ssh-config "PATH_ABSOLUT_KONFIG" --dir "PATH_ABSOLUT_ARSIP_PRIVAT"
   ```

Saat dijalankan, kolektor membuat snapshot di layanan API yang dipilih oleh konfigurasi, menyalurkannya sebagai data biner melalui OpenSSH, dan memverifikasi hasil pemulihan. Perintah memakai SSH noninteraktif, pemeriksaan host key ketat dan file tujuan baru di direktori privat. Pemilik dapat mengakhiri sesi CLI setelah penyiapan. Satu pemanggilan hanya membuat satu arsip.

## Langkah manual untuk membuat dan mengunduh cadangan pilot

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

Pemanggilan `create` menghasilkan satu cadangan. Sesudah hash lokal cocok, operator dapat menghapus snapshot sementara yang namanya dicatat pada langkah kedua. Jika memakai Docker Compose, jalankan langkah pembuatan melalui `docker compose exec api sh` dan unduh file yang telah selesai dengan `docker compose cp api:/app/data/billku-STAMP.db ./billku-STAMP.db`.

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
