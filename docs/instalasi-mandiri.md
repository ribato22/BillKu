# Pasang BillKu di server sendiri

Di instalasi mandiri, akun usaha, data pelanggan, faktur, dan pembayaran tersimpan di mesin Anda. Satu instalasi dapat melayani beberapa usaha. Jika Anda ingin langsung menerbitkan faktur tanpa memasang server, [gunakan BillKu online](https://billku.id/).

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

## Image Docker v2.65.0

**Koreksi refund.** Buka Saldo pelanggan dan pilih riwayat pengembalian. Saat mengganti metode, pilih rekening yang sesuai dan periksa saldo sesudah koreksi. Selesaikan perpindahan uang secara terpisah. BillKu hanya mencatat perubahan. Lepaskan rekonsiliasi terkait dan tutup sif aktif sebelum mengoreksi rekening tersebut.

**HPP penyerahan.** Untuk barang terlacak, margin menunjukkan selisih antara HPP awal dan nilai barang yang keluar dari stok. HPP unit yang belum dikirim tetap mengikuti faktur. Jika bukti nilai stok tidak lengkap, periksa peringatan margin. Laba Rugi memperhitungkan selisih pada penyerahan atau pembayaran yang relevan. Arsip lama tetap tersimpan.

**Arsip pelanggan.** Sebagai pemilik, periksa piutang dan saldo sebelum mengarsipkan. Tautan rekap selalu ditutup. Pilih apakah tautan dokumen lain juga dicabut. Jadwal berulang serta pengingat dijeda. Di daftar arsip, cabut akses yang tersisa atau pulihkan pelanggan. Pilih hanya jadwal yang ingin dijalankan lagi karena periode terlewat bisa menghasilkan draf susulan. Tautan yang sudah dicabut tetap nonaktif.

Verifikasi cadangan SQLite sebelum memasang pembaruan `api`, lalu perbarui `frontend`. Pembaruan dari v2.62.0 tidak mengubah skema basis data. Setelah koneksi terputus, buka **Ringkasan → Perlu diperiksa** di perangkat dan peramban yang sama. Periksa hasil sebelum mengirim ulang.

**Nota kredit dan laba.** Untuk potongan harga tanpa retur, terapkan nota kredit manual pada faktur. Contoh tanpa pajak, faktur Rp100.000 dengan HPP Rp60.000 dan kredit Rp20.000 menghasilkan laba kotor Rp20.000 setelah pelanggan membayar Rp80.000. Selama cicilan, Laba Rugi membebankan HPP sesuai proporsi pembayaran terhadap harga setelah kredit. Jika seluruh harga dikreditkan, biaya barang mengikuti jumlah yang sudah diserahkan dan baru diakui saat kredit serta penyerahan sudah dikonfirmasi. Kredit retur dihitung melalui retur satu kali.

**Kas keluar.** Pilih akun sumber ketika mencatat pengeluaran, membayar pemasok atau mengembalikan dana. Jika dana kurang, periksa sumber pembayaran dan hitung ulang kas bila perlu. Gunakan tanggal hari ini atau sebelumnya untuk pengeluaran tunai. Saat membuka sif pertama, periksa jumlah dari hitungan fisik terakhir beserta mutasi berikutnya. Jika berbeda, isi alasannya agar pemilik dapat meninjau selisih.

**Impor mutasi bank.** Jika koneksi terputus, pilih **Periksa hasil impor** atau **Periksa perubahan impor**. Pemeriksaan hanya membaca status. Jika belum tersimpan, tinjau kembali sebelum memilih kirim ulang. Setelah tab ditutup, pilih kembali berkas untuk mengulang impor yang belum masuk. Isi CSV tidak disimpan dalam referensi pemulihan. Periksa riwayat jika impor sudah dipindahkan atau dibatalkan dari perangkat lain.

**Neraca → Buku Kas.** Tinjau jumlah dan biaya sebelum memindahkan uang. Setelah sif ditutup, pemilik dapat membuka **Rekonsiliasi kas fisik**, menghitung uang yang ada, meninjau selisih terhadap buku, dan memberi alasan. Penyesuaian tercatat terpisah dari penjualan dan biaya. Koreksi atau batalkan hitungan terakhir selama bulan WIB yang sama masih terbuka, saldo belum berubah dan belum ada sif baru. Untuk hitungan berikutnya, gunakan jumlah uang saat ini.

Tinjau saldo sumber sebelum memindahkan uang antarlaci. Saat membuka sif, bandingkan uang fisik dengan rincian pembayaran dan refund. Jika koneksi terputus saat mencocokkan atau melepas pencairan kasir, periksa statusnya dari peramban yang sama sebelum mencoba lagi. Di Rekonsiliasi Bank, buka **Dana QRIS belum cair** untuk memeriksa struk dan refund sebelum tutup buku. Gunakan QRIS massal untuk mencocokkan struk dan refund dalam daftar tertunda di arsip terakhir dengan pencairan di periode terbuka, maksimal 31 hari kalender WIB sejak setiap transaksi. Biaya mengikuti tanggal pencairan. Arsip lama tanpa daftar tersebut tetap terkunci. Pencairan lama tetap seperti semula. Periksa biaya QRIS lama yang mungkin mencakup refund sebelum mencocokkan refund tersebut. Selama periode masih terbuka, lepaskan tautan yang keliru lalu cocokkan ulang. Sif lama tetap bisa ditutup. Sebelum tutup buku, buka Kasir → Riwayat sif untuk memeriksa selisih yang belum ditinjau, termasuk selisih bulan lalu. Tinjauan tidak memindahkan uang atau mengubah arsip lama. Jika masih ada sesi kasir dari sebelum v2.35.0, tutup sesi tersebut lalu buka sesi baru. Muat ulang tab tanpa menghapus data peramban.

**Penjualan → Kasir.** Masuk sebagai pemilik. Buka sif dengan uang awal laci. Cari produk atau atur barcode melalui ikon di kartu produk. Gunakan kamera pada peramban yang mendukung pemindaian melalui HTTPS, pemindai yang bekerja seperti papan ketik, atau masukkan kode secara manual. Atur diskon dan pajak di keranjang. Konfirmasi dana masuk sebelum mencatat QRIS atau transfer secara manual. Bagikan struk atau cetak pada kertas 58/80 mm. Jika koneksi terputus, buka Ringkasan → Perlu diperiksa sebelum mengirim ulang. Saat menutup sif, hitung uang fisik dan periksa selisih laci.

**HPP struk.** Di Laba Rugi, pilih periode dan mata uang, lalu tekan **Lengkapi HPP struk**. Masukkan biaya per unit sesuai bukti saat penjualan, tinjau laba kotor, lalu simpan. Gunakan riwayat untuk mengoreksi isian manual selama periode terbuka. Nilai yang dihitung dari persediaan tetap terkunci.

**Retur kasir.** Di Riwayat, buka struk lalu pilih retur aktif terakhir. Pemilik dapat memperbaiki jumlah barang dan status layak jual atau membatalkan retur. Periksa dampak pada stok, uang dan laporan, lalu isi alasan. Koreksi mempertahankan tanggal, metode, rekening dan sif refund asli. Periksa selisih jika sif sudah ditutup. BillKu hanya mencatat perubahan. Selesaikan selisih uang dengan pelanggan secara terpisah.

**Kas laci.** Siapkan satu akun kas khusus tiap laci di Buku Kas dan pilih saat membuka sif. Uang awal adalah hasil hitung fisik. Selama sif aktif, gunakan akun lain untuk pembayaran faktur dan pemasok. Saat memindahkan uang, catat kas masuk, kas keluar atau setoran bank di laci. Biaya operasional otomatis masuk Pengeluaran. Hindari mencatat ulang transfer atau biaya tersebut. Jika koneksi terputus, periksa status mutasi sebelum mencoba lagi. Hitung uang fisik saat menutup sif dan periksa selisih dengan nilai yang diharapkan.

**Akses tim.** Pemilik dapat mengundang Kasir atau Supervisor melalui Tim. Gunakan akun berbeda untuk setiap petugas. Kasir menjual sesuai harga katalog dan mencetak ulang struk sendiri. Supervisor juga bisa membatalkan struk, mencatat retur petugas lain, dan mencatat mutasi laci pada sif sendiri. Pemilik dapat menutup sif staf dari Riwayat setelah menghitung laci, termasuk ketika akses staf sudah dicabut.

**Pencairan kasir.** Di Rekonsiliasi bank, pilih **Tautkan struk kasir** pada mutasi masuk di rekening terdaftar. Pilih 1–20 struk nontunai pada rekening itu atau yang belum memiliki rekening, dalam rentang tiga hari kalender WIB dari mutasi. Contohnya, struk Rp100.000 dan Rp50.000 dengan potongan Rp1.000 harus cocok dengan mutasi Rp149.000. Potongan menjadi satu pengeluaran operasional. Gunakan **Lepas pencairan** dengan alasan untuk membatalkan tautan dan biaya selama periode terkait masih terbuka. Penjualan dan stok tetap sama.

**Mutasi masuk.** Periksa kemungkinan transfer internal atau pengembalian dari pemasok sebelum mencatat pembayaran pelanggan. Untuk satu setoran gabungan, tautkan 2–20 kuitansi transfer dari faktur berbeda milik satu pelanggan. Rekening, mata uang, dan total harus sesuai, dengan selisih maksimal tiga hari kalender WIB dari mutasi. Melepas tautan memerlukan alasan dan tetap mempertahankan kuitansi serta saldo.

**HPP saat offline.** Buka Ringkasan sebagai pemilik dan ikuti petunjuk ke Produk. Bandingkan HPP terbaru dan usulan dari perangkat, lalu pilih nilai yang ingin dipakai. Tutup buku menunggu penyelesaian konflik dan sinkronisasi HPP yang memengaruhi bulan tersebut di peramban ini. Periksa juga setiap perangkat lain karena perubahan yang masih tersimpan lokal belum terlihat di server. Pertahankan data peramban sampai sinkronisasi selesai. Perbarui integrasi yang mengubah atau mengosongkan HPP sesuai [panduan API produk](api-spec.md#products).

**Pembayaran manual.** Di Pembayaran, pemilik dapat memperbaiki tanggal WIB, metode, rekening penerima, nominal, atau faktur tujuan dengan mata uang dan jumlah desimal yang sama. Tanggal asal dan tujuan harus berada dalam periode terbuka. Tinjau perubahan kas dan saldo faktur, masukkan alasan, lalu konfirmasi. Bagikan kuitansi pengganti. Jika koneksi terputus, periksa hasil koreksi sebelum mencoba lagi. Untuk pembayaran yang sudah ditautkan ke mutasi, gunakan rekonsiliasi bank.

**Penjualan kasir.** Penjualan melalui [API kasir](api-spec.md#pos) masuk ke Ringkasan, Buku Kas, Laba Rugi, Neraca, dan arsip tutup buku. Kas bertambah sebesar nilai struk setelah memperhitungkan kembalian. Untuk transaksi baru, pajak dihitung setelah diskon barang dan transaksi, lalu dibulatkan ke satuan terkecil dengan pecahan setengah dibulatkan naik. HPP mengikuti nilai saat barang terjual. Laba masih sementara jika HPP belum lengkap. Periksa struk lama yang ditandai karena mata uang atau jumlah desimalnya belum diketahui. Nilainya dikecualikan dari total.

**Transfer internal.** Di Buku Kas, periksa tanggal keluar, masuk, dan pembukuan. Ketiga tanggal harus berada dalam rentang tiga hari kalender WIB dan periode terbuka. Gunakan transfer yang sudah dicatat jika cocok. Transfer baru mengikuti tanggal debit. Periksa biaya yang dipotong terpisah. Bila tanggal melewati akhir bulan, periksa selisih waktu di pratinjau dan arsip tutup buku.

**Arsip produk.** Pemilik dapat mengarsipkan atau memulihkan produk setelah sinkronisasi selesai dan perangkat tersambung. Produk arsip tetap memiliki stok, kartu stok, dan riwayat. Penawaran dan jadwal lama tetap berlaku. Pulihkan produk sebelum memilihnya pada transaksi baru.

**Retur pembelian.** Pilih retur pada pesanan, pilih **Koreksi retur**, lalu ubah jumlah atau pilih **Batalkan retur**. Tinjau perubahan stok, utang, dan klaim lalu isi alasan sebelum mengonfirmasi. Jika pemasok sudah mengembalikan dana atau barang, tinjau dan batalkan penyelesaian terkait terlebih dahulu hanya bila catatannya keliru. Periode retur dan periode koreksi harus terbuka. Setelah koneksi terputus, periksa hasil melalui Ringkasan di browser yang sama.

**Rekonsiliasi lintas tanggal.** Periksa transaksi dengan nominal dan mata uang yang sama hingga tiga hari kalender sebelum atau sesudah tanggal mutasi (WIB). BillKu mencari transfer manual, pengeluaran, pembayaran pemasok, dan pengembalian dana pada rekening yang sesuai atau transaksi yang belum diberi rekening. Untuk rekening terdaftar, kedua tanggal harus berada pada atau setelah tanggal saldo awal.

Contohnya, cicilan 30 Juni muncul di bank pada 1 Juli. Pilih kuitansi 30 Juni lalu **Tautkan pembayaran**. Saldo buku Juni tetap mencakup cicilan itu. Mutasi baru masuk saldo bank Juli. Jika tanggal berbeda, lepas atau ubah tautan tanpa memindahkan tanggal pembayaran. Pembagian transfer yang berpotensi menggandakan pembayaran manual harus diperiksa dahulu.

Pilih **Ini pembayaran berbeda** atau **Ini pengeluaran berbeda** hanya jika bukti menunjukkan dua transaksi terpisah. Peringatan duplikasi impor antar-rekening memerlukan konfirmasi tersendiri. Pada bulan terkunci, pencocokan dengan catatan lama tetap bisa dilakukan tanpa membukukan uang baru atau mengubah arsip.

**Penagihan dari CSV.** Gunakan kolom `Collectible` untuk menentukan nominal tagihan. `Book Remaining` menunjukkan sisa berdasarkan pembukuan. Nominal mengikuti satuan terkecil mata uang di setiap baris. Saat pembayaran Midtrans terverifikasi menunggu pembukuan, `Pending Posting` berisi `yes`, `Collectible` bernilai nol dan `Remaining` dikosongkan. Faktur tersebut tidak ikut dalam ekspor tagihan terbuka dan terlambat. Setelah pembayaran dibukukan, unduh ulang CSV sebelum menagih.

**Transaksi yang belum terkonfirmasi.** Buka **Ringkasan usaha → Perlu diperiksa** sebagai pemilik dengan usaha dan peramban yang sama. Pilih **Periksa semua** untuk membaca status pembayaran, saldo pelanggan dan refund, pengeluaran, transfer internal, pembelian dan pembayaran pemasok, nota kredit, surat jalan, serta retur penjualan. Buka setiap transaksi untuk menuntaskan pemeriksaan. Data ini tersimpan di peramban masing-masing. Periksa juga perangkat lain sebelum tutup buku.

Tutup buku menampilkan peringatan untuk transaksi yang belum diperiksa hingga akhir bulan pilihan (WIB), termasuk transaksi tanpa tanggal. Jika daftar berubah, periksa ulang sebelum menyetujui. Pembayaran Midtrans yang masih menunggu pembukuan tetap mencegah penguncian.

- Untuk **Stok opname** atau **Penyesuaian stok**, buka transaksi dari Ringkasan dan pilih **Periksa penyimpanan stok**. Cocokkan jumlah awal, perubahan, dan kartu stok terbaru. Gunakan **Kirim ulang** hanya jika perubahan memang belum tercatat. Jika stok sudah berubah, periksa jumlah fisik kembali.
- Untuk **Tutup buku** atau **Buka ulang buku**, pilih **Periksa penyimpanan**. Langkah ini hanya membaca status permintaan awal. Jika sudah tercatat, lihat status periode dan riwayat terbaru. Jika belum ditemukan, **Tinjau ulang** akan memeriksa sekali lagi dan memuat laporan terkini. Isi kembali data konfirmasi yang diperlukan sebelum memilih kunci atau buka ulang.

**Perlindungan dari pencatatan ganda.** Periksa riwayat untuk transaksi yang dimulai sebelum pembaruan. Bila koneksi putus atau tab tertutup, buka kembali halaman terkait dengan akun, usaha dan peramban yang sama.

- Di **Saldo pelanggan**, pilih **Periksa hasil** untuk pemakaian saldo, pengembalian dana, koreksi, atau pembatalan. Cocokkan nomor bukti dan saldo. Jangan mengirim uang lagi.
- Di **Faktur**, buka faktur asal dan pilih **Periksa penyimpanan** pada nota kredit. Pastikan nomor nota dan sisa tagihan sesuai. Draf belum mengurangi tagihan sampai kredit diterapkan.
- Untuk **Retur penjualan**, periksa draf pada faktur asal, termasuk koreksi atau pembatalan. Cocokkan nominal, barang dan riwayat. Jangan mengirim uang lagi. Jika retur sudah berubah, gunakan bukti terbaru yang masih aktif.
- Di **Surat Jalan**, pilih **Periksa penyimpanan** setelah membuat surat, mengonfirmasi penyerahan, atau mengoreksi jumlah. Cocokkan barang dan jumlahnya. Stok berkurang saat penyerahan dikonfirmasi. Buat surat baru hanya untuk pengiriman terpisah.

Pemeriksaan hanya membaca data. Bila transaksi belum ditemukan, periksa rincian sebelum memilih **Kirim ulang**. Untuk membuang salinan lokal, pilih **Buang draf** dan konfirmasi. Jangan menghapus data situs atau berpindah peramban sampai statusnya jelas.

**Transfer dan pembelian belum terkonfirmasi.** Jika koneksi putus atau tab tertutup, masuk dengan akun dan usaha yang sama di peramban semula. Untuk transfer internal, buka kembali laporan kas dan bank dengan mata uang semula. Untuk pesanan, penerimaan, pembayaran pemasok, atau retur pembelian, buka **Pembelian**. Periksa status untuk membaca catatan server. Langkah ini tidak mencatat transaksi baru.

Jika belum ditemukan, cocokkan tindakan, nominal atau jumlah barang dan bukti transaksi. Pilih **Kirim ulang** hanya jika catatan masih diperlukan. BillKu memakai referensi semula. Untuk menghapus salinan lokal, pilih **Buang draf** lalu konfirmasi. BillKu memeriksa server sekali lagi. Jika status belum dapat diperiksa, sambungkan kembali dan ulangi pemeriksaan. Jangan mengulangi transfer uang di bank.

**Rincian faktur dan tautan pembayaran.** Periksa pembayaran awal, dana yang dikembalikan, dan pembayaran bersih. Koreksi mengganti nilai retur sebelumnya. Pembatalan mengeluarkannya dari perhitungan. Nominal kuitansi asli tetap sama. Dana yang dikembalikan tidak menambah kembali sisa tagihan.

**Pengeluaran belum terkonfirmasi.** Buka kembali **Pengeluaran** di peramban, akun, dan usaha semula. Pilih **Periksa penyimpanan** untuk membaca status. Jika pengeluaran belum ditemukan, periksa rinciannya lalu pilih **Kirim ulang** untuk memakai referensi yang sama. Jika rincian salah, pilih **Buang draf**. BillKu memeriksa ulang status sebelum membuang salinan lokal. Pengeluaran yang sudah dihapus tidak dibuat kembali. Jangan hapus data situs sampai transaksi terkonfirmasi.

**Pengembalian dana.** Kolom `Refunded` dan `Net Paid` tetap berada di posisi sebelumnya. Pembayaran Rp100.000 dengan pengembalian dana Rp20.000 menghasilkan pembayaran bersih Rp80.000. Hanya retur aktif yang dihitung. Nota kredit mengurangi sisa tagihan dan tidak dipotong lagi dari pembayaran bersih.

**Dokumen pelanggan.** Rekap, penawaran, dan bukti retur diperbarui saat pelanggan kembali ke tab. Jika dokumen berubah saat dikonfirmasi atau dicetak, periksa rincian terbaru. Bukti retur yang sudah dikoreksi atau dibatalkan hanya dapat dicetak sebagai arsip melalui tombol di BillKu.

**Barang gratis.** Untuk faktur dengan total nol, BillKu mengakui HPP saat penyerahan dikonfirmasi. Penyerahan sebagian hanya membebankan unit yang diserahkan. Catat retur sesuai jumlah yang benar-benar diterima kembali. Barang yang masuk stok mengurangi HPP pada tanggal retur. Barang rusak yang tidak masuk stok tetap dihitung sebagai biaya sekali. Koreksi dan pembatalan mengikuti tanggal tindakan dalam WIB. Retur faktur nol tidak membuat pengembalian uang atau nota kredit. Arsip bulan yang telah ditutup tetap menyimpan angka semula.

**Ekspor faktur.** Pemilik dapat memilih **Unduh CSV** di daftar faktur. Pencarian, status, dan mata uang ikut disaring. Kolom `Discount` serta `Subtotal After Discount` disisipkan setelah `Subtotal`. Gunakan judul kolom saat mengimpor ke aplikasi lain. CSV daftar faktur memakai satuan terkecil. Jika `Minor Unit` bernilai 2, angka 1234 berarti 12,34. CSV satu faktur memakai nominal desimal. Diskon dan pajak mengikuti faktur asli. Cicilan dan nota kredit memengaruhi sisa tagihan.

Pilih diskon persentase bulat 0–100% atau nominal dalam mata uang dokumen. BillKu menghitung pajak dari subtotal sesudah diskon. Saat kembali dari aplikasi bank, tunggu pemeriksaan ulang saldo sebelum menyalin rekening atau membayar.

Jika koneksi putus saat menyimpan penawaran atau jadwal baru, buka kembali halaman yang sama dari peramban, akun, dan usaha semula. BillKu memeriksa hasil penyimpanan. Jika belum tercatat, periksa rincian lalu pilih **Coba simpan lagi** untuk memakai referensi semula.

Jika koneksi putus saat mencatat pembayaran, buka kembali **Pembayaran** di peramban dan akun usaha yang sama. Pilih pembayaran yang belum terkonfirmasi. BillKu memeriksa referensi transaksi dan membuka kuitansi jika sudah tercatat. Jika belum ditemukan, periksa nominal dan rekening sebelum menyimpan ulang. Jangan menghapus data situs selagi ada perubahan atau pembayaran yang masih perlu diperiksa.

Untuk memakai image siap pakai di server Linux AMD64, gunakan berkas Compose dari tag `v2.65.0`. Untuk **instalasi baru**, ambil tag dengan `git clone --branch v2.65.0 https://github.com/ribato22/BillKu.git`, masuk ke folder `BillKu`, lalu salin `.env.example` menjadi `.env`. Ganti `JWT_SECRET` di dalamnya dengan nilai acak privat, misalnya 32 byte yang dibuat oleh pengelola kata sandi. Untuk server dengan HTTPS, atur juga `FRONTEND_URL` dan `COOKIE_SECURE=true`.

Jika sudah menggunakan **v1.2.0 hingga v2.62.0**, [buat cadangan SQLite dan uji pemulihannya](pemulihan-cadangan.md) terlebih dahulu. Simpan salinan di luar volume aplikasi. Di folder instalasi yang sama, jalankan `git fetch origin tag v2.65.0` lalu `git switch --detach v2.65.0`. Pertahankan berkas `.env` dan volume. Jalankan kedua perintah Compose di bawah untuk memperbarui API dan web.

Formulir faktur baru menyimpan satu isian per pengguna dan usaha di peramban ini. Tekan **Buang isian** untuk membersihkannya. Isian lokal belum masuk cadangan server. Di Ringkasan, pemilik dapat mencatat cicilan dari Faktur terbaru dan kembali ke mata uang yang sama.

Pelanggan dapat mengunduh PDF dari tautan faktur dan penawaran yang masih berlaku. PDF pelanggan memakai tata letak standar dengan informasi yang sudah tampil di tautan. Untuk mencetak kuitansi, pilih A4 atau rol termal 58 mm atau 80 mm. Samakan ukuran rol di dialog cetak, gunakan skala 100%, lalu matikan kepala dan kaki halaman.

Saat **Tutup Buku**, masukkan saldo akhir dari rekening koran setiap bank. Bandingkan dengan saldo buku dan hasil impor. Periksa dan konfirmasi jika saldo berbeda atau belum diisi. BillKu menyimpan hasil pemeriksaan tanpa mengubah saldo. Dari Buku Kas atau pemeriksaan bulan, buka mutasi rekening terkait dan saring berdasarkan tanggal WIB, nominal, arah transaksi, keterangan, referensi, atau potensi duplikat.

Untuk biaya yang belum tercatat, pilih **Catat pengeluaran** pada mutasi keluar, pilih kategori, lalu tinjau nominal dan rekening. Jika sudah ada transaksi yang cocok, tautkan catatan tersebut. Bila rekening bank belum terdaftar, tambahkan di Buku Kas dengan nama dan mata uang yang sama. Lepaskan pencocokan sebelum mengoreksi pengeluaran. Melepas tautan tetap mempertahankan catatan pengeluaran.

Di **Rekonsiliasi**, pilih rekening bank dari Buku kas saat mengimpor CSV. Jika belum ada rekening bank, nama masih bisa diisi manual. Periksa peringatan mutasi serupa di rekening lain sebelum menyetujui impor. Dari **Riwayat impor**, pemilik bisa memindahkan satu unggahan ke rekening yang sesuai atau membatalkannya dengan alasan. Perubahan hanya berlaku untuk periode terbuka dan mutasi yang tidak terhubung. Impor dengan riwayat pencocokan tidak dapat dibatalkan.

Pembayaran pemasok lama yang tidak memiliki rincian waktu mengikuti tanggal pesanan. Saat menutup bulan, periksa saldo sebelumnya, saldo awal rekening baru, dan arus kas bersih. Jika jumlahnya berbeda dari saldo kas di Neraca, telusuri selisihnya sebelum mengunci periode.

Di **Neraca → Buku kas**, periksa nama rekening dan tanggal saldo awal. Mutasi yang sudah cocok mengikuti nama bank dan mata uang yang sama. Tetapkan rekening untuk pembayaran dan pengeluaran lama yang masih terbuka jika diperlukan. Masukkan saldo awal hanya untuk dana yang belum dibukukan.

Pilih rekening saat membayar pemasok, menerima pembelian tunai, menerima refund pemasok, atau mengembalikan dana ke pelanggan. Jika refund retur penjualan dibayar bertahap dari beberapa rekening, pengurangan dana membalik bagian terakhir terlebih dahulu.

Bila salah rekening, buka riwayat transaksi di **Buku kas**, pilih **Koreksi rekening**, lalu bandingkan kedua saldo dan isi alasannya. Pemindahan mempertahankan nominal transaksi dan kuitansi. Perubahan rekening pengeluaran yang sudah tercatat juga dilakukan di sini.

Pemilik dapat mengoreksi rekening asal, tujuan, nominal dan biaya atau membatalkan transfer dari riwayat **Transfer antar rekening**. Tanggal transfer tetap. Periksa seluruh saldo yang terdampak sebelum konfirmasi. Untuk koreksi rekening atau transfer, lepaskan pencocokan mutasi terkait di Rekonsiliasi terlebih dahulu, termasuk biaya yang dicocokkan terpisah. Periode yang sudah ditutup harus dibuka kembali oleh pemilik.

Gunakan **Transfer antar rekening** untuk mencatat pemindahan dana yang sudah dilakukan. BillKu tidak mengirim uang. Untuk dua mutasi satu mata uang pada hari WIB yang sama, periksa referensi, nominal, dan biaya sebelum menyetujui pasangan. BillKu mengusulkan biaya baru hingga 10% dari nominal yang diterima. Catat manual jika belum ada pasangan yang sesuai. Jika bank mencatat biaya secara terpisah, catat transfer beserta biayanya, pasangkan mutasi pokok, lalu cocokkan debit biaya dengan pengeluaran yang sudah dibuat.

Saat tutup buku, periksa kas fisik, selisih rekening, mutasi yang belum cocok, serta stok tanpa harga pokok atau riwayat. Pengisian kas fisik bersifat opsional dan tidak mengubah saldo buku. Konfirmasi peringatan menyimpan hasil pemeriksaan dalam arsip.

Saat mencatat pembayaran atau mencocokkan satu transfer masuk dengan satu faktur, periksa nominal pelunasan dan kelebihannya, lalu konfirmasi untuk menyimpan kelebihan sebagai saldo pelanggan. Rekap pelanggan menampilkan saldo terpisah per mata uang. BillKu tidak memotong saldo secara otomatis.

Buka **Pembayaran → Kelola saldo pelanggan** dan pilih transaksi pada riwayat untuk mengoreksi atau membatalkan penggunaan saldo. Tinjau perubahan pada kedua faktur, masukkan alasan dan konfirmasi. Tanggal transaksi tetap sama. Buka kembali periode yang terkunci dan lepaskan pencocokan mutasi pengembalian terkait sebelum melakukan koreksi. Bukti lama tersimpan dalam riwayat.

Di **Pembayaran**, pemilik bisa memakai kelebihan pembayaran untuk faktur lain milik pelanggan yang sama dalam mata uang yang sama. Jika dana sudah dikembalikan di luar aplikasi, catat pengembaliannya satu kali. BillKu tidak mengirim uang. Sisa saldo tercatat sebagai kewajiban di Neraca.

Selama pembayaran Midtrans terverifikasi menunggu pembukuan, seluruh faktur terkait dikeluarkan dari jumlah yang perlu ditagih. Setelah pembukuan, hanya sisa tagihan yang muncul kembali.

Pengingat WhatsApp memerlukan jadwal aktif dan pengirim yang terhubung. API memeriksa jadwal setiap jam pukul 09.00–17.00 WIB, saat mulai berjalan, dan ketika pengirim tersambung kembali. Pengiriman otomatis hanya berlangsung pukul 09.00 hingga sebelum 18.00 WIB. Server yang tidur perlu aktif kembali agar pemeriksaan berjalan. BillKu memilih satu pengingat terakhir yang masih relevan per faktur dalam tujuh hari terakhir. Pesan susulan memakai teks standar dengan sisa tagihan terbaru. Periksa riwayat pengiriman jika statusnya belum pasti sebelum mengirim secara manual.

- Di pengaturan pajak, pilih rentang tanggal terbit WIB dan satu mata uang. Periksa DPP dan PPN sebelum mengunduh CSV faktur atau CSV dengan rincian barang. Nilai mengikuti faktur terbit sebelum retur. Cocokkan dengan kebutuhan pelaporan Anda. BillKu tidak mengirim berkas ini ke otoritas pajak.
- Di Rekonsiliasi Bank, pilih satu transfer masuk yang belum dicocokkan. Bagi seluruh nominal ke 2–20 faktur terbit milik satu pelanggan dalam mata uang yang sama. Tiap bagian bisa melunasi atau mencicil satu faktur. Periksa sisa tagihan dan kuitansi sebelum menyimpan. Jika sudah ada transfer manual dengan tanggal dan nominal yang sama pada faktur, periksa transaksi itu dahulu.
- Untuk memperbaiki pembagian, tinjau perubahan dan isi alasan. Nominal yang tetap mempertahankan kuitansi semula. Membatalkan seluruh pembagian akan membatalkan semua kuitansi terkait dan mengembalikan mutasi ke daftar yang belum cocok. Gunakan cara ini bila seluruh transfer seharusnya hanya untuk satu faktur.

Jika beralih dari versi sebelum v1.29.0, perhatikan juga perubahan berikut.

- Di detail pembelian, buka penerimaan dana atau barang pengganti. Pilih koreksi atau pembatalan, tinjau selisih, lalu masukkan alasan dan tanggal. Koreksi mengubah sisa klaim. Barang yang telah terpakai atau diretur ulang membatasi jumlah yang dapat ditarik kembali.
- Di Rekonsiliasi Bank, sertakan uang keluar saat mengimpor mutasi. Pencocokan catatan memerlukan arah, tanggal WIB, mata uang dan nominal yang sama. Pembayaran pemasok, pengeluaran, serta pengembalian dana pemasok dan pelanggan harus sudah tercatat. Untuk memperbaiki pilihan, lepas tautan catatan dengan alasan lalu pilih catatan yang benar. Pencocokan ini tidak membuat transaksi kas baru.
- Pemilik dapat membuka **Tutup buku** dari Laba Rugi atau Neraca. Tinjau HPP, draf dan mutasi yang belum cocok. Penutupan pertama mengunci transaksi hingga akhir bulan yang dipilih, termasuk bulan sebelumnya, untuk semua mata uang. Pilih bulan paling awal yang ingin diarsipkan, lalu tutup bulan berikutnya secara berurutan. Setiap arsip memuat Laba Rugi, Arus Kas dan Buku Besar untuk satu bulan WIB. Neraca tetap menunjukkan posisi saat ini. Pembayaran baru di bulan terbuka tetap dapat dicatat untuk faktur lama. Buka kembali bulan terakhir dengan alasan jika perlu mengubah periode tertutup. Arsip terdahulu tetap tersedia.

Jika notifikasi Midtrans terlambat, buka **Pembayaran** dan pilih **Periksa status Midtrans**. Pemeriksaan juga berjalan saat pelanggan kembali dari pembayaran. Server memeriksa hingga 20 tautan aktif yang belum terkonfirmasi saat API dimulai dan setiap 15 menit ketika berjalan. Batas otomatisnya tujuh hari setelah waktu kedaluwarsa lokal. Pemeriksaan manual tetap tersedia untuk tautan aktif yang lebih lama. Nominal, ID, mata uang dan status diperiksa terhadap jawaban Midtrans. Jika hasil belum pasti, hindari pembayaran ulang dan periksa kembali. Konfigurasi Midtrans yang digunakan harus aktif dan sesuai dengan mode saat tautan dibuat.

Selesaikan sinkronisasi dari semua perangkat sebelum menutup bulan. Mulai v1.32.0, pembayaran Midtrans terverifikasi yang tertahan oleh periode terkunci muncul di **Pembayaran**. Selama menunggu, BillKu menahan penagihan ulang, pencatatan kas dan penerbitan kuitansi. Pemilik perlu membuka kembali bulan terkait dari yang terakhir, lalu memeriksa ulang pembayaran dengan Midtrans dari antrean. Setelah berhasil, periksa tanggal asli dan kuitansi sebelum menutup bulan secara berurutan. Jika pemberitahuan sudah ditolak sebelum pembaruan, periksa riwayat Midtrans dan minta pengiriman ulang pemberitahuan yang belum tercatat.

Migrasi `20261214100000_partial_supplier_settlements` dari v1.26.0 menyimpan riwayat tiap penerimaan dari pemasok. Penyelesaian lama tetap tercatat tanpa membukukan ulang kas atau stok.

- Buka detail pembelian dan pilih klaim. Masukkan nominal atau jumlah barang yang benar-benar diterima. Periksa sisa klaim setelah menyimpan. Untuk retur ulang barang pengganti yang rusak, pilih kiriman pengganti yang sesuai di riwayat. Jumlahnya dibatasi oleh barang yang diterima dari kiriman tersebut.
- Untuk mengoreksi HPP yang diisi manual, buka detail faktur sebagai pemilik. Pilih koreksi pada riwayat HPP, masukkan angka yang benar, periksa dampak pada margin, dan tulis alasan. Perubahan menghitung ulang laba periode cicilan dan retur terkait. Biaya yang sudah tercatat saat faktur terbit tetap terkunci.
- Laporan menyamakan jumlah desimal sebelum menjumlahkan dokumen dalam mata uang yang sama. Misalnya, US$2 dari faktur lama dan US$0,51 dari faktur baru menghasilkan US$2,51. Nominal asli pada faktur, pengingat, dan pembayaran tetap sama.

Jika memperbarui dari v1.20.0 atau sebelumnya, kedua migrasi ini juga diterapkan.

- `20261214080000_sales_return_revisions` mempertahankan bukti retur lama. Dari detail faktur, pilih retur aktif untuk dikoreksi atau dibatalkan. Periksa perubahan stok, sisa tagihan, dan selisih dana. Jika perlu memindahkan uang, selesaikan di luar BillKu sebelum mengonfirmasi. Isi alasan. Tautan lama tetap mengikuti pengaturan akses dan menunjukkan status bukti tersebut.
- `20261214090000_purchase_returns` menambahkan retur pembelian. Dari detail pembelian, pilih baris penerimaan yang sudah memiliki nilai tagihan. Retur dana mengurangi utang terlebih dahulu. Catat penerimaan sisanya hanya saat pemasok membayar. Untuk penggantian barang, stok berkurang saat retur dan bertambah saat pengganti diterima. Klaim yang masih ditunggu muncul di Neraca. Penerimaan lama tanpa nilai tagihan tidak otomatis menghasilkan klaim.

Untuk **melengkapi HPP historis**, masuk sebagai pemilik dan buka Laba Rugi atau detail faktur. Masukkan harga pokok per unit dari catatan saat transaksi dalam mata uang faktur. Periksa pratinjau margin dan cantumkan sumber angka sebelum menyimpan. Bila bukti belum tersedia, biarkan baris tersebut kosong. BillKu menghitung ulang HPP untuk cicilan dan retur tanpa mengubah harga jual, jumlah stok, atau tagihan pelanggan.

Jika memperbarui dari v1.17.0 atau sebelumnya, migrasi berikut juga diterapkan.

- `20261214060000_supplier_payment_corrections` menyimpan riwayat koreksi cicilan. Buka **Utang pemasok**, pilih cicilan yang keliru, lalu isi nominal yang benar atau batalkan dengan alasan. Selisih memengaruhi kas dan utang pada tanggal koreksi. Koreksi penerimaan barang tetap dilakukan dari Pembelian.
- `20261214070000_sales_returns` menambahkan bukti retur. Di detail faktur terbit, pilih jumlah yang diretur. Centang pengembalian ke stok hanya untuk barang yang sudah diserahkan dan layak dijual. Barang yang belum diserahkan mengurangi sisa yang masih dapat dikirim. Periksa pratinjau sebelum menyimpan. BillKu membuat nota kredit untuk mengurangi sisa tagihan. Jika ada dana yang perlu dikembalikan, lakukan pembayaran ke pelanggan secara terpisah lalu konfirmasikan nominal dan metode di BillKu. Bila koneksi putus, periksa status penyimpanan sebelum melakukan tindakan lain. Tautan bukti dapat dikelola dari halaman Pelanggan.

**Laba Rugi** memakai harga pokok saat penerbitan faktur dan mengakuinya secara bertahap mengikuti penerimaan kas per mata uang dan periode WIB. Laporan menandai hasil sementara jika ada harga pokok yang belum tersedia. Jangan mencatat pembelian stok sebagai pengeluaran kedua. Barang yang sudah diserahkan lalu diretur tanpa masuk kembali ke persediaan tetap menjadi biaya.

Untuk pembaruan dari v1.14.0 atau versi sebelumnya, tiga migrasi tambahan berikut juga dijalankan.

- `20261214030000_supplier_payments` menambahkan pilihan tunai atau tempo di **Pembelian**. Penerimaan tunai mencatat pembayaran otomatis. Untuk tempo, buka **Utang pemasok** untuk meninjau jatuh tempo WIB dan mencatat cicilan. Nilai utang dihitung dari barang yang diterima setelah pembaruan. BillKu tidak menebak pembayaran atau utang dari penerimaan lama. Periksa kewajiban lama secara terpisah. Hindari mencatat pembayaran pemasok yang sama di Pengeluaran.
- `20261214040000_stock_movements` menjadikan jumlah stok saat pembaruan sebagai saldo awal **Kartu stok**. Penerimaan berikutnya memakai rata-rata tertimbang dan menyimpan nilai total sebelum harga satuan dibulatkan. Lengkapi harga perolehan untuk stok awal yang belum punya harga. Koreksi penerimaan tempo yang membuat nilai penerimaan lebih rendah dari pembayaran akan ditolak. Harga pokok faktur yang sudah terbit tetap tersimpan.
- `20261214050000_customer_link_access` mempertahankan alamat lama. Di **Pelanggan → Kelola tautan**, pemilik dapat membatasi masa berlaku atau mencabut akses ke dokumen dan halaman pembayaran BillKu. Setelah membuat ulang tautan, bagikan alamat baru. Untuk versi penawaran lama yang tidak memiliki identitas pelanggan yang pasti, kelola tautannya dari **Penawaran**. Pencabutan akses BillKu tidak membatalkan transaksi di penyedia pembayaran. Nomor kuitansi dan keputusan pelanggan tetap tersimpan.

Jika memakai API kasir, sertakan `requestId` berupa UUID baru di setiap penjualan ke `POST /api/v1/pos/sessions/:sessionId/transactions`. Gunakan kembali UUID yang sama ketika mengulang transaksi setelah koneksi terputus. Identitas kasir diambil dari akun pemilik yang masuk.

Pembaruan dari v1.12.1 atau sebelumnya juga menerapkan migrasi penerimaan pembelian dan pengelolaan tautan penawaran. Pesanan lama yang sudah diterima tidak menambah stok lagi. Waktu buka pertama dan terakhir hanya menunjukkan bahwa tautan diakses. Siapa pun yang memiliki tautan aktif dapat membukanya.

Web memeriksa kesiapan API melalui `GET /health` saat ada permintaan setelah jeda. Pemeriksaan dilakukan ke server yang ditentukan oleh `BACKEND_URL` saat web dijalankan. Pastikan jalur tersebut bisa dijangkau dari layanan web. Permintaan yang bersamaan dapat berbagi pemeriksaan ini. Web menunggu hingga sekitar 10 detik sebelum memberi HTTP 503 jika API belum siap. Selama menunggu, hanya pemeriksaan kesiapan yang diulang. Web tidak mengirim ulang transaksi atau membangunkan API secara berkala saat tidak digunakan.

Sejak v1.12.1, API memakai satu koneksi SQLite secara bawaan agar transaksi bersamaan dapat menunggu giliran pada server satu CPU.

Versi 1.12.0 menambahkan riwayat koreksi surat jalan, referensi penyimpanan pengeluaran, dan tautan persetujuan untuk versi penawaran yang dibagikan. Penawaran lama dapat dibagikan dari halaman Penawaran setelah pembaruan. Periksa alamat publik web agar tautan pelanggan mengarah ke instalasi Anda.

Jika memperbarui dari v1.10.1 atau lebih lama, penawaran yang sudah disetujui terkunci. Untuk mengubahnya, buat revisi dan minta persetujuan lagi. Pengeluaran lama mempertahankan mata uang asal. Pembaruan ini menjaga jumlah stok yang tersimpan. Sebelum mengonfirmasi surat jalan lama, periksa apakah stoknya sudah dikurangi secara manual. Untuk baris yang perlu mengurangi stok, pilih baris faktur yang sesuai.

Jika memperbarui dari v1.10.0 atau lebih lama, API juga menambahkan catatan periode faktur berulang untuk mencegah draf ganda. Jadwal lama memakai tanggal berikutnya yang tersimpan sebagai acuan. Jika jadwal tanggal 31 pernah bergeser sebelum pembaruan, periksa tanggal berikutnya pada jadwal tersebut.

Jika server sedang tidur pada pukul 06.00 WIB, API memeriksa jadwal yang terlewat saat aktif kembali. Setiap pemeriksaan memproses hingga enam periode yang sudah jatuh tempo per jadwal. Sisa periode diproses pada pemeriksaan berikutnya.

Jika memperbarui dari v1.9.0 atau lebih lama, migrasi menambahkan total baris pada penawaran. Penawaran lama tetap memakai nilai yang disepakati. Pada penawaran dan faktur baru, 1,15 unit seharga Rp50 menghasilkan Rp58 per baris. Jika memperbarui dari v1.8.0 atau lebih lama, API juga menambahkan pengaturan PPN ke setiap usaha. Pemilik dapat mengaktifkan PPN dan memilih tarif di Pengaturan → Pajak. Faktur yang sudah dibuat menyimpan tarif dan total semula. Jika memperbarui dari v1.7.0 atau lebih lama, API juga menerapkan migrasi versi pencocokan mutasi bank. Saat memperbarui dari v1.4.0 atau lebih lama, API juga menerapkan migrasi v1.5.0 agar harga pokok tercatat saat faktur berikutnya diterbitkan. Biaya faktur yang terbit sebelum migrasi tetap ditandai belum diketahui. Jika berangkat dari v1.2.0, buka Neraca setelah masuk untuk melengkapi harga perolehan stok.

```sh
docker compose -f docker-compose.yaml -f compose.release.yaml pull api frontend
docker compose -f docker-compose.yaml -f compose.release.yaml up -d --no-build --wait
```

Buka `/register` di alamat web instalasi. Kedua image menggunakan tag `v2.65.0`. Web menghubungi layanan `api` di jaringan Compose pada port 4000.

## Upgrade dari v1.1.1 ke v1.2.0

1. Di setiap peramban yang dipakai secara luring, sambungkan kembali dan cocokkan transaksi dengan data di server. Simpan salinan transaksi yang masih tertunda. Antrean lokal v1.1.1 tersimpan di peramban, di luar cadangan SQLite. Catat jumlah faktur dan pembayaran serta saldo beberapa faktur, termasuk yang sudah dicicil. Hentikan penulisan dengan `docker compose stop`. Cadangkan seluruh isi volume data SQLite, volume sesi WhatsApp jika digunakan, dan `.env` ke lokasi privat. Periksa bahwa salinan database bisa dibuka dan hasilnya cocok dengan catatan tadi. Simpan cadangan ini untuk pemulihan.
2. Di folder proyek yang sama, jalankan `git fetch origin tag v1.2.0` dan `git switch --detach v1.2.0`. Pertahankan nama proyek Compose, volume, serta konfigurasi lokal. Jika instalasi sebelumnya memakai kunci sesi contoh, buat `JWT_SECRET` privat dan minta pengguna masuk kembali.
3. Tarik kedua image, lalu catat riwayat migrasi SQLite v1.1.1 dengan perintah berikut. Perintah baseline memeriksa kecocokan skema sebelum menulis riwayat. Jika pemeriksaan gagal, tinjau perbedaannya sebelum menyalakan layanan.

```sh
docker compose -f docker-compose.yaml -f compose.release.yaml pull api frontend
docker compose -f docker-compose.yaml -f compose.release.yaml run --rm --no-deps api baseline-v1.1.1
docker compose -f docker-compose.yaml -f compose.release.yaml up -d --no-build --wait
```

4. Masuk ke akun lama. Cocokkan jumlah faktur, pembayaran, dan sisa tagihan dengan catatan sebelum upgrade. Buka satu kuitansi cicilan dari tautan pelanggan. Terbitkan ulang undangan staf lama yang masih tertunda.

Jika harus kembali ke v1.1.1, hentikan layanan baru, jalankan versi lama dengan salinan volume dan konfigurasi **sebelum upgrade**, lalu cocokkan saldo sebelum membuka akses kembali. Rekonsiliasi transaksi yang masuk sesudah waktu cadangan. [Panduan pemulihan](pemulihan-cadangan.md)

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
