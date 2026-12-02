# Pasang BillKu di server sendiri

Di instalasi mandiri, akun usaha, data pelanggan, faktur, dan pembayaran tersimpan di mesin Anda. Satu instalasi dapat melayani beberapa usaha. Untuk mencoba aplikasi dengan data contoh sebelum memasang, gunakan [demo publik BillKu](https://web-production-f92324ef.up.railway.app/register).

## Siapkan komputer atau server

Pasang Git dan Docker dengan Docker Compose v2. Di Windows, buka Docker Desktop dan pilih kontainer Linux. Di Linux atau macOS, pastikan layanan Docker sudah berjalan. Periksa lewat terminal.

```sh
docker info
docker compose version
```

Unduh kode BillKu satu kali, lalu masuk ke folder proyek.

```sh
git clone https://github.com/ribato22/BillKu.git
cd BillKu
```

## Jalankan pemasang

Pilih satu perintah sesuai sistem operasi. Saat pemasangan pertama, BillKu membuat file konfigurasi privat `.env` berisi kunci penandatanganan sesi, membangun aplikasi, lalu menyalakan layanan web dan API. Unduhan pertama memerlukan internet.

**Windows PowerShell**

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1
```

**Linux atau macOS**

```sh
sh ./install.sh
```

Setelah layanan siap, buka [pendaftaran di komputer ini](http://localhost:4001/register). Buat akun pemilik dengan nama usaha dan email Anda. Untuk pemasangan di server jarak jauh, gunakan alamat HTTPS yang Anda siapkan pada langkah berikut.

Anda bisa menjalankan pemasang lagi dari folder yang sama. Simpan `.env` beserta kunci sesi di tempat privat. Jika membawa volume dari BillKu v1.1.1, ikuti [prosedur peningkatan versi](https://github.com/ribato22/BillKu#upgrading-a-v111-sqlite-volume) lebih dahulu.

## Buka faktur dari HP

Alamat `localhost` menunjuk ke perangkat yang sedang digunakan. Agar pelanggan bisa membuka faktur dari HP, siapkan nama domain untuk instalasi Anda dan sambungkan HTTPS ke layanan web di port 4001. Salah satu caranya adalah menjalankan Cloudflare Tunnel di mesin yang sama, dengan tujuan `http://127.0.0.1:4001`. Web meneruskan permintaan API melalui jaringan internal Docker. [Panduan Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)

Untuk **instalasi baru** dengan domain sendiri, ganti `tagihan.example.com` pada perintah berikut dengan domain Anda.

**Windows PowerShell**

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -PublicUrl https://tagihan.example.com
```

**Linux atau macOS**

```sh
sh ./install.sh --public-url https://tagihan.example.com
```

Jika sudah memasang secara lokal, setel `FRONTEND_URL` di `.env` ke alamat HTTPS tersebut dan `COOKIE_SECURE=true`, lalu jalankan kembali pemasang. Masuk dari alamat publik sebelum menyalin tautan pelanggan. Agar faktur tetap dapat diakses, server dan sambungan internet perlu tetap aktif.

## Coba satu faktur

1. Dari dasbor pemilik, pilih **Buat faktur pertama**. Tambahkan pelanggan contoh dan jasa seharga Rp50.000. Simpan faktur dengan jumlah dua jasa.
2. Buka draf Rp100.000, pilih **Terbitkan faktur**, lalu **Salin tautan faktur**. Buka tautannya di HP menggunakan tab privat. Periksa nama usaha, jatuh tempo, dan sisa Rp100.000.
3. Di akun pemilik, catat pembayaran contoh Rp40.000. Buka kembali faktur di HP. Sisa tagihan seharusnya Rp60.000 dan kuitansi mencantumkan pembayaran Rp40.000.

## Periksa data dan cadangan

Untuk memeriksa status layanan dan menguji pemulihan SQLite ke salinan sementara, jalankan dari folder BillKu.

```sh
docker compose ps
docker compose exec -T api node /app/prisma/sqlite-snapshot.js drill /app/data/billku.db
```

Pesan `Restore drill passed` menandakan bahwa salinan bisa dipulihkan dan diperiksa. Untuk menyimpan cadangan di luar server dan menjalankan BillKu dari arsip tersebut, ikuti [panduan cadangan dan pemulihan](https://github.com/ribato22/BillKu/blob/main/docs/pemulihan-cadangan.md). Simpan konfigurasi, logo, dan sesi WhatsApp secara terpisah sebagaimana dijelaskan di panduan itu.

## Jika aplikasi belum terbuka

- **Docker belum siap.** Buka Docker Desktop atau nyalakan layanan Docker, lalu ulangi `docker info`.
- **Halaman lokal belum tampil.** Gunakan `docker compose ps` untuk melihat layanan dan `docker compose logs --tail 60 api frontend` untuk membaca pesan awal. Jika port 4000 atau 4001 sedang digunakan, periksa aplikasi yang memakai port tersebut.
- **Lupa kata sandi belum tersedia.** Pemilik server perlu mengatur pengirim email dan menguji satu tautan pemulihan sampai berhasil dipakai. [Pengaturan email pemulihan](https://github.com/ribato22/BillKu#password-recovery)
