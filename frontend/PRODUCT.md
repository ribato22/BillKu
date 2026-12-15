# BillKu

BillKu membantu UMKM Indonesia menyiapkan penawaran, menerbitkan faktur, mencatat cicilan, mengelola stok dan memeriksa pembukuan. Pemilik dan staf bekerja di ruang usaha dengan hak akses berbeda. Pelanggan dapat membuka tautan dokumen tanpa masuk ke akun usaha.

## Platform

Web responsif dan PWA. Dahulukan ponsel untuk pemilik yang sedang menagih dan pelanggan yang hendak membayar. Manfaatkan desktop untuk membandingkan transaksi, rekonsiliasi dan laporan per periode. Ini prioritas desain v2 berdasarkan alur yang diminta pengguna, bukan hasil survei perangkat.

## Apa yang harus tetap benar

- Pelanggan segera tahu jumlah yang masih perlu dibayar. Satu kuitansi mewakili satu pembayaran. Saldo sesudah transaksi bisa berbeda dari saldo terkini.
- Pemilik dapat membuka tagihan terlambat, mencatat pembayaran, dan membagikan bukti. Staf hanya melihat alur yang diizinkan.
- Pertahankan nilai dalam unit mata uang yang benar, kurs dan tanggal sesuai data server. Bedakan draf, data belum tersinkron, pembayaran menunggu pencatatan dan transaksi yang dibatalkan.
- Tampilkan petunjuk pemulihan ketika server belum siap. Jangan menerbitkan ulang aksi finansial semata-mata untuk memperbarui tampilan.
- Pakai bahasa Indonesia yang langsung, dukung bahasa Inggris, navigasi keyboard dan preferensi pengurangan gerak. Uji nama usaha panjang, saldo besar, dan perangkat berlayar sempit.

## Implementasi

Aplikasi Next.js dengan React, Tailwind, next-intl dan komponen Radix. Antarmuka memakai pemformat nominal dan klien API yang telah tersedia. Perubahan tampilan tidak mengubah skema penyimpanan, mekanisme pembayaran, atau hak akses.
