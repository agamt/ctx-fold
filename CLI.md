# ctx-fold v0.9.0 · Panduan CLI Lokal

> **Rilis v0.9.0 (Windows NTFS).** Jika muncul `KONFLIK_PENULIS`, hentikan percobaan tulis dan pastikan semua penulis telah berhenti. Simpan cadangan memori beserta `.ctx-fold`. Hanya setelah memastikan kunci yatim, pindahkan `.ctx-fold/write.lock` ke lokasi terpisah dan jalankan `record --recover` pada memori yang sama. PID atau umur saja tidak cukup.
>
> Simpan riwayat jurnal bersama papan dan topik. Riwayat parsial pada papan yang sama atau ringkasan identik dengan beberapa pemilik dapat memicu `KONFLIK_ID`. Periksa sumber dan cadangan sebelum mencoba lagi. Jangan hapus jurnal untuk memaksakan retry.

`ctx-fold` berjalan di Node.js `>= 20` tanpa dependensi eksternal. Seluruh memori tetap berupa Markdown polos (`AKTIF.md` dan `topik/*.md`) yang dapat dibaca manusia tanpa alat.

## 1. Perintah Harian (4 Pintu Sederhana)

| Perintah | Fungsi utama | Contoh |
|---|---|---|
| `setup` | Atur brankas pusat (`--vault`), tautkan memori lama (`--link`), atau mode lokal (`--local`) | `ctx-fold setup --vault "D:\ctx-brain"` |
| `load` | Baca Tier 0 *read-only* (`AKTIF.md` + indeks `topik/*.md` + `lastId` + struk konfirmasi) | `ctx-fold load --copy` |
| `save` | Validasi Mini-ADR datar dan tampilkan diff + `PlanHash` (default `dry-run`). Wajib tepat 1 sumber (`--file`, `--paste`, atau `--stdin`). Tambah `-y` atau `-y --confirm-plan <hash>` untuk simpan | `ctx-fold save --paste -y` |
| `status` | Lihat proyek aktif, revisi `AKTIF.md`, dan semua proyek di `registry.json` | `ctx-fold status` |

### Compact tanpa graf

Jalankan `node bin/ctx-fold.mjs load --format compact --dir <ruang-uji> --space <id>`. Format bawaan tetap `brief`. Flag `--compact` mengatur spasi JSON secara terpisah.

Struk `RX:` menandai papan `UTUH` atau `TUNDA`. Saat ruang terbatas, baca semua Batas dan peringatan, lalu buka bagian tertunda dengan `load --format brief` atau `read` untuk rentang lebih panjang. Indeks mencantumkan slug topik. Konfigurasi B belum mencari koreksi atau pengecualian lintas topik.

Anggaran 6.400 byte mencakup seluruh stdout UTF-8. Jika muatan wajib saja melebihi anggaran, keluaran menyertakan `WARN: MUATAN_WAJIB_MELEBIHI_PLAFON` dan tetap berhasil. Untuk plafon keras gunakan `--max-bytes N` dengan bilangan bulat positif. Bila tidak cukup, CLI keluar 1, memberi diagnostik di stderr, membiarkan stdout kosong dan tidak menyalin ke clipboard.

API `opLoad` menerima `format: 'compact'` dan `maxBytes` opsional. `_rendered` berisi teks akhir, `size.outputBytes` menghitung byte teks itu, `truncated` menandai penundaan. `activeBoard.content` memuat sumber lengkap untuk pengemasan. `maxActiveBytes` tetap mengatur jendela baca format lama.

## 2. Operasi Primitif v0.8 (`ctx-fold --help-all`)

Seluruh 10 operasi granular tetap tersedia penuh: `init`, `read`, `find`, `fold`, `unfold`, `restore`, `changes`, `record`, `review`, `purge`.

## 3. Pengujian Otomatis

```powershell
npm test
```
