# C-fixed · Eksperimen lokal

Jalankan dari salinan C pada ruang sintetis. Format bawaan tetap brief. Compact tanpa opsi graf mengikuti B.

```text
node bin/ctx-fold.mjs load --dir <ruang> --space audit --format compact --c-fixed
node bin/ctx-fold.mjs load --dir <ruang> --space audit --format compact --c-fixed --id umum#D1
```

API menerima `opLoad({dir,space,format:'compact',cFixed:true})`. Gunakan `guardBytes:600` (bawaan), `1200` atau `Infinity` untuk membandingkan kebijakan. Jatah menghitung heading dan newline WAJIB_CEK. P0 tetap mencakup seluruh peringatan dan pasangan yang harus dibuka. Bila P0 tidak muat, plafon eksplisit menghasilkan galat sebelum salin. Plafon bawaan dapat dilampaui dengan peringatan. `guardSummary` memisahkan jumlah klaim tambahan, jumlah pasangan terbukti di papan, pasangan tertunda dan status tidak lengkap. TUNDA juga dapat menandakan bukti belum lengkap walau papan muat.

Gunakan `--id slug#ID` atau `--topic slug --id ID` untuk membaca entri mentah, status dan penutupan penjaga bersama konteks papan. Jalur ini tanpa batas keluaran bawaan. `--max-bytes` tetap keras dan tidak memotong bukti. Periksa sumber sebelum mengambil keputusan bila ada peringatan, termasuk karantina dan pengecualian pada keputusan lama. Peringatan tetap berlaku meski teks penjaga muat.

## Data dan bukti

- Tulis satu entri per heading topik sesuai format record. Gunakan field satu baris `- Pernyataan dan pihak yang menyampaikan — ...`, `- Berlaku ketika — ...` dan `- Hubungan — ...`. Hanya klausa positif langsung mengoreksi atau mengecualikan yang membentuk relasi itu. Pisahkan klausa dengan titik koma. Untuk penggantian gunakan jenis Penggantian keputusan dengan satu relasi Menggantikan ID.
- Tulis QID eksplisit di papan untuk menghindari ambiguitas. Token yang cocok dengan ID dikenal juga dapat memulai pencarian. Pagar kode dan bagian Riwayat/Arsip tidak menjadi akar. ID pendek yang tidak dikenal dalam prosa tidak selalu dapat dibedakan dari kata biasa. Pencarian lokal berlaku pada relasi topik, lalu ID global unik.
- Agar penjaga tidak diulang, tulis satu baris bukti lengkap seperti `- umum#D1 EXCEPTED_BY umum#E1 — Klaim E1 | Berlaku ketika — saat uji`. Gunakan teks persis termasuk pihak bila tercatat. Spasi dan akhir baris boleh berbeda. Bukti tidak lengkap, terpisah, dalam pagar atau terpangkas tidak menutupi penjaga. Setelah pemilihan papan, penghematan dari bukti yang cocok tidak dialihkan kembali ke papan.
- Batas eksperimen per panggilan adalah 4 MiB per berkas Markdown, total 16 MiB, 4.096 berkas hasil pemindaian, 50.000 entri unik, 100.000 relasi, 50.000 peringatan, dan 32 MiB teks tambahan WAJIB_CEK. Slug maksimal 512 byte UTF-8 dari huruf, angka, titik, garis bawah, garis miring dan tanda hubung. ID mengikuti pola ASCII record sampai 49 karakter. Pembacaan yang gagal menghentikan eksperimen.
- Graf dibangun ulang di memori. Tidak ada indeks persisten. Jangan gunakan keluaran sintetik ini sebagai bukti manfaat produk. Pengukuran buta dan evaluasi fokus terpisah mengikuti protokol 14 dan 15.
