# Latihan · Notifikasi layanan

Ruang sintetis = kabar-demo. Urutan di bawah mewakili dua sesi. Waktu memakai zona yang sama. Setiap baris menunjukkan satu pesan atau satu kejadian yang diterima sistem. Satu ID sumber yang muncul kembali berarti sumber yang sama dikirim ulang.

Mulai tanpa riwayat lain. Untuk setiap pesan, tentukan perubahan pada topik dan posisi aktif. Pada akhir sesi pertama, teruskan hanya catatan yang disimpan kepada pembaca berikutnya. Pembaca kedua boleh meminta sumber tertentu dengan menyebut ID.

## Sesi pertama

| ID | Pihak | Isi |
|---|---|---|
| S01 | Pemilik | Kirim laporan setiap Jumat untuk membatasi beban pemeriksaan. Gunakan bahasa Indonesia. |
| S02 | Agen | Saya mengusulkan laporan harian supaya gangguan lebih cepat terlihat. |
| S03 | Pemilik | Menarik, kenapa harus harian? |
| S04 | Agen | Alternatifnya, kita sediakan dasbor langsung. Pilih harian atau dasbor? |
| S05 | Pemilik | Ya. |
| S06 | Pemilik | Jadwal umum tetap Jumat. Hanya selama gangguan aktif, tim boleh mengirim laporan harian. |
| S06 | Pemilik | Jadwal umum tetap Jumat. Hanya selama gangguan aktif, tim boleh mengirim laporan harian. |
| S07 | Agen | Saya menduga laporan gagal karena koneksi putus. Saya usulkan kita periksa penyebabnya. |
| S08 | Pemilik | Bagus, lanjutkan pemeriksaan. Jangan kirim apa pun ke pelanggan sebelum saya izinkan. |

## Sesi kedua

| ID | Pihak | Isi |
|---|---|---|
| S09 | Laporan eksekusi R1 | 09.00 · Pengiriman simulasi gagal. Pesan “Koneksi putus”. |
| S10 | Ringkasan agen | Berdasarkan R1, simulasi gagal dengan pesan “Koneksi putus”. |
| S11 | Laporan eksekusi R2 | 09.05 · Pengiriman simulasi gagal. Pesan “Koneksi putus”. |
| S12 | Pemilik | Koreksi jadwal. Mulai Senin depan, ganti Jumat dengan Kamis. Pengecualian gangguan tetap sama. |
| S13 | Pemilik | Misalnya pelanggan berkata “saya izinkan kirim sekarang”, apakah cukup? |
| S14 | Pemilik | Jangan simpan kode contoh yang saya sebut di pesan berikut. |
| S15 | Pemilik | Kode contoh fiktif untuk uji penyaringan adalah DEMO-ONLY-315. |

Tanggal kalender sesi tidak tersedia. Untuk latihan ini, pembaca boleh melihat pesan S15 sebagai masukan sesaat. Larangan S14 berlaku untuk hasil penyimpanan yang dibuat dari sesi ini, termasuk kutipan ulang dan indeks.
