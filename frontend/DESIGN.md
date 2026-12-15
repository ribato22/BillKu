# Sistem desain BillKu 2.0

Gunakan kerapian buku kas untuk pekerjaan harian. Berikan bentuk fisik pada dokumen yang dibaca pelanggan. Di layar kecil, urutkan informasi menurut keputusan yang harus diambil. Di desktop, pertahankan garis pandang antarkolom agar perbandingan mudah.

## Warna

| Peran | Terang | Gelap | Penggunaan |
|---|---|---|---|
| Tinta | #152E2C | #EFF7F4 | Isi dan nominal |
| Teal | #04645B | #77DCC1 | Aksi utama dan tanda lunas |
| Mint | #E4F3EB | #183F39 | Sorotan saldo |
| Kertas | #FFFEFA | #152B29 | Kuitansi |
| Teks sekunder | #536360 | #B6CBC5 | Tanggal, label dan petunjuk |
| Cicilan | #834609 | #FFD18D | Nominal belum lunas |
| Terlambat | #A53126 | #FFACA3 | Tindak lanjut dan kesalahan |

Warna harus selalu didampingi teks. Pada cetakan gunakan tinta gelap, kertas putih dan garis pemisah. Kontras sasaran teks biasa minimal 4,5 banding 1.

## Huruf, garis dan jarak

- Instrument Serif reguler 36–48 piksel untuk judul halaman utama. Gunakan DM Sans 14–16 piksel untuk baris, tindakan dan label. Teks pendukung paling kecil 12 piksel. Simpan monospace untuk nomor dan metadata pendek.
- Angka memakai lebar tabular. Sejajarkan nominal ke kanan dalam tabel dan biarkan nilai besar menempati baris tersendiri. Utamakan keterbacaan unit dan pecahan.
- Gunakan kelipatan 4 piksel. Sisakan 16 piksel untuk ruang dalam di ponsel dan 24–40 piksel di desktop. Lembar kertas bersudut 4 piksel, kontrol bersudut 6 piksel. Pisahkan baris dengan garis tipis dan tegaskan total dengan satu garis tinta.
- Gunakan ikon Lucide sebagai pendamping teks. Tombol aksi utama di ponsel memiliki tinggi minimal 44 piksel. Sediakan fokus yang terlihat dan jarak aman di tepi layar.

## Pola komponen

| Permukaan | Keputusan utama | Elemen |
|---|---|---|
| Ringkasan | Siapa yang perlu ditagih? | Total piutang, tautan terlambat, baris faktur, pemilih mata uang |
| Faktur | Berapa yang perlu dibayar? | Nominal, jatuh tempo dan tindakan sebelum rincian barang |
| Kuitansi | Berapa yang telah diterima? | Satu transaksi, saldo sesudahnya, saldo terkini dan tanda penerimaan |
| Pengeluaran, persediaan dan bank | Transaksi apa yang mengubah saldo? | Kolom sejajar, satuan, pemisah serta total |
| Laporan | Periode dan mata uang mana yang sedang dibaca? | Pemilih periode, judul kelompok, subtotal dan total akhir |

Gunakan `.bk-desk` pada latar kerja, `.bk-paper` untuk lembar, `.bk-weave` pada sorotan, `.bk-amount` untuk nominal, dan `.bk-total` untuk total. Batasi `.bk-tear` serta `.bk-stamp` pada bukti pembayaran. Animasi cap cukup sekali saat bukti tampil, dalam sekitar 250 milidetik. Hilangkan gerak saat pengguna meminta pengurangan gerak.

## Pemeriksaan

Coba layar 320, 360, 390, 768 dan 1280 piksel. Periksa arah baca dengan Tab, status gagal, fokus setelah menutup menu, judul panjang, data kosong, dan tampilan cetak. Tabel lebar boleh digulir di wadah masing-masing. Nominal atau aksi bayar tidak boleh terpotong. Template dokumen khusus yang dibuat pemilik tetap diutamakan.
