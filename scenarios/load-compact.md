# Compact B · kontrak 14 §3 · P0 · S2

1. Gagal bila Batas terpotong, P0 memicu peringatan palsu, atau stdout melampaui batas eksplisit.
2. Setiap uji membuat ruang dan home sementara miliknya sendiri serta membersihkannya setelah selesai.
3. Gunakan opSetup, opLoad, formatLoadOutput dan bin/ctx-fold.mjs. Periksa hasil dari byte stdout CLI dan salinan clipboard tiruan.
4. Cocokkan byte sumber wajib, status keluar, stderr dan snapshot isi pohon sebelum/sesudah. Jalankan dahulu CLI pada baseline untuk membuktikan kegagalan.

| ID | Kasus |
|---|---|
| B01 | Papan kecil utuh dan struk, indeks semua slug, CLI dan API |
| B02 | Batas lewat jendela lama, pagar kode, CRLF, emoji, blok berulang dan tebal |
| B03 | P0 6.280, 6.400, 6.401 dan batas eksplisit ±1 |
| B04 | Prioritas seksi, ekor terbaru, rujukan unik dan keutuhan unit |
| B05 | Kesalahan argumen, clipboard dan tanpa mutasi |
| B06 | Papan kosong, transaksi tertunda dan format lama |
