# Cadangan BillKu terenkripsi di Google Drive

Operator mengumpulkan snapshot SQLite melalui Railway, memverifikasinya, lalu mengenkripsinya sebelum mengunggah ke folder privat **BillKu Backups**. Setiap arsip memakai AES-256-GCM. Kunci untuk membuka arsip dilindungi dengan RSA-OAEP SHA-256 milik pemilik usaha.

## Siapkan kunci pemulihan satu kali

Gunakan sertifikat publik RSA milik pemilik yang kunci privatnya bisa dipulihkan. Jika memerlukan sertifikat baru di Windows, jalankan contoh ini di PowerShell sebagai pengguna yang akan memegang kunci. Siapkan direktori privat pada komputer operator untuk file `.cer` dan pilih lokasi cadangan terpisah untuk `.pfx`. Ganti kedua contoh path. Simpan kata sandi PFX di pengelola kata sandi pemilik. Kehilangan PFX dan kunci privat di komputer asal membuat arsip lama tidak dapat didekripsi.

```powershell
$cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=BillKu Backup Recovery' -KeyAlgorithm RSA -KeyLength 3072 -KeyUsage KeyEncipherment -KeyExportPolicy Exportable -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddYears(5)
Export-Certificate -Cert $cert -FilePath 'C:\LokasiPrivat\billku-public.cer' -NoClobber
$password = Read-Host 'Kata sandi PFX untuk pemulihan' -AsSecureString
Export-PfxCertificate -Cert $cert -FilePath 'E:\PemulihanPrivat\billku-recovery.pfx' -Password $password -CryptoAlgorithmOption AES256_SHA256 -NoClobber
Remove-Variable password
```

Uji pemulihan contoh sebelum memakai sertifikat untuk menyimpan data pelanggan. Simpan PFX dan kata sandinya di bawah kendali pemilik, terpisah dari folder unggahan dan repositori. Kumpulkan cadangan berikutnya dengan sertifikat publik `.cer`. Simpan semua kunci lama yang masih diperlukan setelah mengganti sertifikat.

## Kumpulkan dan kirim cadangan

Siapkan Node.js 22.16+, OpenSSL 3, akses kolektor ke layanan Railway, direktori kerja privat pada disk terenkripsi, dan direktori hasil privat yang sudah ada. Pada POSIX, gunakan mode `0700` untuk keduanya. Pada Windows, batasi hak akses direktori melalui ACL pengguna. Pilih lokasi kerja di luar folder tersinkron. Sediakan ruang untuk berkas sementara yang dibuat kolektor.

```powershell
node scripts/encrypted-railway-backup.js --scratch 'C:\LokasiPrivat\kerja' --output 'C:\LokasiPrivat\hasil' --recipient 'C:\LokasiPrivat\billku-public.cer' --project ID_PROYEK --environment ID_LINGKUNGAN --service ID_API --volume ID_VOLUME
```

Jika operator memakai SSH langsung, ganti keempat opsi ID Railway dengan `--ssh-config 'C:\LokasiPrivat\ssh-config'` yang berisi alias `billku-backup` sesuai [panduan kolektor](pemulihan-cadangan.md).

Ambil ID proyek, lingkungan, layanan API dan volume yang telah diverifikasi dari konfigurasi operator. Skrip mengembalikan JSON dengan `file`, `bytes`, `sha256` dan `recipientFingerprint`. Pastikan sidik jari sertifikat cocok dengan sertifikat pemilik. Unggah berkas `.db.cms` yang ditunjuk `file` ke ID folder **BillKu Backups** di Google Drive dengan tipe `application/octet-stream`. Bandingkan `sha256Checksum`, ukuran, dan ID folder dari metadata berkas di Drive dengan hasil lokal. Catat tanggal dan hasilnya setelah cocok. Pertahankan salinan lokal terenkripsi jika unggah gagal, lalu ulangi unggahan berkas yang sama.

Simpan lokasi folder, waktu terakhir unggahan terverifikasi, dan kebijakan retensi pada pengaturan operator. Beberapa akun Drive dapat memiliki nama folder yang sama. Gunakan ID folder terpilih untuk pengiriman berikutnya.

## Pulihkan pada mesin terpisah

1. Unduh berkas dari Drive dan cocokkan hash SHA-256 ciphertext. Siapkan direktori kerja privat yang baru dan target pemulihan kosong.
2. Gunakan OpenSSL dan PFX pemilik untuk membuka arsip. OpenSSL meminta kata sandi secara interaktif. Nama akhir sebelum `.db.cms` memuat hash SHA-256 snapshot asli. Perintah di bawah menerbitkan database baru setelah autentikasi dan verifikasi SQLite berhasil. File sementara berada di direktori kerja privat.

   ```powershell
   $archive = Get-Item 'C:\LokasiPrivat\hasil\NAMA_ARSIP.db.cms'
   if ($archive.Name -notmatch '-([a-f0-9]{64})\.db\.cms$') { throw 'Nama arsip tidak memuat checksum snapshot' }
   $expected = $Matches[1]
   $scratch = 'C:\LokasiPrivat\pemulihan-baru\snapshot-sementara.db'
   $target = 'C:\LokasiPrivat\pemulihan-baru\billku.db'
   if ((Test-Path -LiteralPath $scratch) -or (Test-Path -LiteralPath $target)) { throw 'Pilih direktori pemulihan baru' }
   try {
     openssl cms -decrypt -binary -inform DER -in $archive.FullName -inkey 'E:\PemulihanPrivat\billku-recovery.pfx' -out $scratch
     if ($LASTEXITCODE -ne 0) { throw 'Dekripsi atau autentikasi gagal' }
     node prisma/sqlite-snapshot.js restore $scratch $target $expected
     if ($LASTEXITCODE -ne 0) { throw 'Verifikasi snapshot gagal' }
   } finally {
     if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch }
   }
   ```

3. Jalankan BillKu pada database hasil pemulihan dan cocokkan faktur serta saldonya. Logo, konfigurasi layanan dan sesi perangkat mempunyai prosedur pemulihan tersendiri. [Panduan pemulihan](pemulihan-cadangan.md)
