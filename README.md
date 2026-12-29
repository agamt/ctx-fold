# ctx-fold v0.9.0 — Otak Kedua Lokal untuk Semua AI

Saat bekerja dengan AI dalam proyek panjang, dua masalah selalu berulang: sesi chat baru melupakan keputusan lama, sementara menempel ulang riwayat panjang memboroskan token dan membuat AI salah menyimpulkan aturan yang sudah diganti.

**`ctx-fold`** memecahkan keduanya dengan menyimpan tujuan, batasan, keputusan aktif, dan catatan proyek sebagai **berkas Markdown polos di disk lokal**. Anda cukup memuat konteks ringkas di awal sesi (`load`), lalu menyimpan keputusan baru secara terverifikasi di akhir sesi (`save`) — lintas model AI (lokal, CLI, IDE, maupun Web AI).

---

## Manfaat Utama

1. **Hemat token tanpa kehilangan konteks penting** — Mode `--format compact --c-fixed` menyajikan papan aktif dan daftar topik secara ringkas dengan batas byte terkendali, serta mendukung *drill-down* ke keputusan tertentu (`--id slug#ID`) tanpa memuat seluruh riwayat.
2. **Bebas *vendor lock-in*** — Memori disimpan dalam Markdown biasa (`AKTIF.md` dan `topik/*.md`). Jika `.ctx-fold/` atau CLI dihapus, seluruh catatan tetap utuh dan mudah dibaca manusia.
3. **Aman dari penimpaan tak sengaja** — Perintah `save` berjalan dalam mode **`dry-run` secara bawaan** (0 byte berubah). Penyimpanan permanen baru terjadi setelah Anda melihat diff dan menyetujui dengan `-y` (opsional diikat ke `--confirm-plan <planHash>`).
4. **Satu penulis aktif & pemulihan terkendali** — Kunci tulis mencegah dua agen menimpa memori bersamaan, disertai jurnal perubahan dan jalur pemulihan aman.
5. **Nol dependensi eksternal** — Berjalan murni di **Node.js `>= 20` (ESM)** dengan `0` paket npm.
6. **Transport HTTP Google AI Studio siap pakai (Windows NTFS)** — Modul `transport/` menyediakan klien 1 upaya (`0` retry otomatis), header `x-goog-api-key` tanpa kebocoran kredensial, dan broker abort/cancel deterministik.

---

## Alur Kerja Harian

```mermaid
flowchart LR
    A["1. Mulai Sesi Baru<br/>ctx-fold load -p &lt;proyek&gt;"] --> B["2. Bekerja dengan AI<br/>(IDE, CLI, atau Web AI)"]
    B --> C["3. Cek Rencana Simpan (Dry-Run)<br/>ctx-fold save --paste"]
    C --> D{"Diff &amp; PlanHash<br/>sudah tepat?"}
    D -->|"Ya"| E["4. Simpan Permanen<br/>ctx-fold save --paste -y"]
    D -->|"Belum"| B
```

---

## Mulai Cepat (2 Menit)

**Prasyarat:** Node.js `>= 20` (`node -v`).

```powershell
# 1. Masuk ke folder repo ctx-fold dan pasang perintah global
cd ctx-fold
npm link

# 2. Pastikan CLI aktif
ctx-fold --version
```

### Pilih Salah Satu Cara Menyiapkan Ruang Memori
- **Proyek baru (memori di dalam folder proyek):**
  ```powershell
  cd proyek-anda
  ctx-fold setup --local
  ```
- **Menautkan folder memori yang sudah ada:**
  ```powershell
  cd proyek-anda
  ctx-fold setup --link "D:\jalur\ke\memori-proyek"
  ```

### Pakai Sehari-Hari (4 Perintah Inti)

| Perintah | Kapan Dipakai | Contoh |
|---|---|---|
| `ctx-fold status` | Cek proyek terdaftar, revisi `AKTIF.md`, dan lokasi memori | `ctx-fold status` |
| `ctx-fold load` | Baca konteks awal sesi (*read-only*, aman dijalankan kapan saja) | `ctx-fold load -p qek-next --format compact --c-fixed` |
| `ctx-fold load --copy` | Salin konteks langsung ke clipboard untuk ditempel ke Web AI | `ctx-fold load -p qek-next --copy` |
| `ctx-fold save` | Pratinjau perubahan Mini-ADR (`dry-run`), lalu simpan dengan `-y` | `ctx-fold save --paste` lalu `ctx-fold save --paste -y` |

Untuk panduan langkah demi langkah lengkap beserta contoh format Mini-ADR, cara pakai di Web AI/IDE, dan penanganan error, baca **[PANDUAN-PENGGUNAAN.md](PANDUAN-PENGGUNAAN.md)**.

---

## Struktur Memori Proyek

```text
memori-proyek/
├── AKTIF.md          # Papan kerja aktif (Tier 0): tujuan, batas, yang berlaku, titik lanjut
├── topik/            # Catatan topik terstruktur (Tier 1): keputusan & riwayat per topik
├── diskusi/          # Dokumen panjang, hasil audit, dan arsip diskusi (Tier 2)
└── .ctx-fold/        # Jurnal internal, manifest, dan kunci tulis (dikelola otomatis)
```

---

## Verifikasi & Pengujian

Seluruh pengujian berikut telah dijalankan dan lulus pada **Windows NTFS** (`Node.js v26.15.1`):

```powershell
# 110 tes inti ctx-fold (read, find, fold, unfold, save, lock, recovery)
npm test

# 25 tes C-fixed BDH graph guards & compact formatter
npm run test:c-fixed

# Kompilasi helper native Win32 64-bit & jalankan 37 tes transport (C1-A + C1-B loopback)
npm run build:win-native
npm run test:transport
```

**Hasil verifikasi lokal:** `110/110` tes inti lulus, `25/25` tes C-fixed lulus, `37/37` tes transport Windows lulus (`--unhandled-rejections=strict`), serta uji hidup Tahap D (1 pesan, 1 upaya, HTTP `200`, `gemini-3.5-flash-lite`, Free Tier Rp0).

---

## Batas Cakupan & Dokumentasi Lanjutan

- **Platform terverifikasi:** Windows NTFS. Dukungan pengamat OS untuk **Linux / WSL 2 Alpine** (`strace` non-root) dan **macOS** dicatat di [ENHANCEMENTS.md](ENHANCEMENTS.md).
- **[PANDUAN-PENGGUNAAN.md](PANDUAN-PENGGUNAAN.md)** — Tutorial lengkap pemakaian harian, format Mini-ADR, Web AI vs IDE, dan pemecahan masalah.
- **[CLI.md](CLI.md)** — Ringkasan sintaks dan flag CLI (`--help-all` untuk 10 operasi primitif v0.8).
- **[PROTOKOL.md](PROTOKOL.md)** — Spesifikasi format berkas memori, jurnal, dan aturan keselamatan.
