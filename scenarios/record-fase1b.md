# Skenario penerimaan kandidat Fase 1B

## Regresi review 11

1. N11-01–04 melindungi retry dan deduplikasi dari bukti parsial, jenis keliru, revisi tanpa nomor, serta klaim dari prosa.
2. N11-05–08 memeriksa bukti akhir rantai, bentuk pembatalan, normalisasi argumen dan identitas peringatan atau pemblokir.
3. Gunakan fixture lokal test/19 dengan jurnal asli, perubahan terkendali pada satu bukti dan snapshot byte sebelum retry.
4. Bandingkan hasil pada kandidat awal dan patch. Wajib ada kontrol batch virtual, empat ID lama, penolakan revisi mundur dan bukti ruang tetap dapat ditulis sesudah penolakan rekonsiliasi.

## Kontrak awal

1. Cegah retry palsu, perubahan lintas ruang, status recovery salah, kehilangan Batas dan skip berdasarkan snapshot usang sesuai kontrak 06 §5.5 serta 09 §2.
2. Setiap skenario memakai ruang sintetis terpisah, CTX_FOLD_HOME sementara, pemulihan hook lewat finally serta pembersihan direktori milik tes.
3. Gunakan API src/index.mjs, parser utf8, CLI bin/ctx-fold.mjs dan jurnal v3 yang dihasilkan penulis. Ubah satu kondisi per kontrol jika memungkinkan.
4. Periksa status, langkah transaksi, byte akhir topik, papan dan jurnal. Ulangi kontrol negatif terhadap salinan v0.8.5 dan uji kandidat melalui tools/check-phase1b.mjs di Windows serta filesystem Linux.

| Uji | Kontrol positif | Penolakan |
|---|---|---|
| A1–A2 | Koreksi lintas API, rekonsiliasi, solo, jurnal batal | Marker pindah, fingerprint rusak, transisi atau ruang asing |
| A3–A4 | S1 sesudah S2, lintas topik, fallback tanpa jurnal | Ringkasan palsu, klaim ganda, riwayat putus |
| A5–A6 | Skip sah, laporan parsial | Interupsi, lock, perubahan target atau bukti |
| A7 | ID literal, prosa dan Batas utuh | Heading semu, penutup semu, log load |
| A8–A9 | Snapshot, alias kapitalisasi, hardlink | Data basi, jalur tidak portabel, UNC asing |
