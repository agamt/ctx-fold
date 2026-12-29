# Panduan Penggunaan `ctx-fold` v0.9.0

Panduan ini membantu pengguna baru memahami cara memasang, menyiapkan, dan memakai `ctx-fold` dalam pekerjaan harian bersama AI (baik di terminal/IDE maupun Web AI), serta cara menangani peringatan yang mungkin muncul.

---

## 1. Prasyarat

- **Node.js `>= 20.0.0`** (cek dengan `node -v`).
- Tidak memerlukan `npm install` dependensi eksternal (`0` paket pihak ketiga).
- Khusus kompilasi helper pengamat native Windows (`npm run build:win-native`): Windows 64-bit dengan `csc.exe` bawaan .NET Framework 4.x.

---

## 2. Pemasangan di Komputer Lokal

Jalankan sekali dari folder repositori `ctx-fold`:

```powershell
cd d:\Workarround\ctx-fold
npm link
```

**Hasil yang diharapkan:** Perintah `ctx-fold --version` menampilkan `0.9.0` dari folder mana saja di PowerShell.

---

## 3. Menyiapkan Ruang Memori Proyek

Anda dapat memilih salah satu dari tiga mode penyimpanan:

### Opsi A — Tautkan folder memori yang sudah ada (paling umum)
Jalankan dari dalam folder proyek kode Anda:
```powershell
cd d:\Workarround\qek-next
ctx-fold setup --link "d:\Workarround\memori-qek-next"
```
**Hasil yang diharapkan:** Muncul konfirmasi `[ctx-fold: proyek siap | mode=link]` tanpa menimpa catatan lama.

### Opsi B — Buat memori baru di dalam proyek
```powershell
cd d:\proyek-baru
ctx-fold setup --local
```
**Hasil yang diharapkan:** Folder memori beserta templat `AKTIF.md` dan `topik/` dibuat otomatis.

### Opsi C — Pakai satu brankas pusat untuk banyak proyek
```powershell
ctx-fold setup --vault "D:\ctx-brain"
cd d:\proyek-baru
ctx-fold setup
```
**Hasil yang diharapkan:** Setiap proyek otomatis mendapatkan subfolder memorinya sendiri di dalam `D:\ctx-brain` dan tercatat di `registry.json`.

Untuk mengecek semua proyek yang terdaftar kapan saja:
```powershell
ctx-fold status
```

---

## 4. Alur Pemakaian Harian

### Langkah 1 — Memuat Konteks di Awal Sesi (`load`)

Perintah `load` bersifat **baca-saja (*read-only*)** — tidak pernah mengubah berkas di disk.

- **Untuk IDE / AI Agent lokal (hemat token, direkomendasikan):**
  ```powershell
  ctx-fold load -p qek-next --format compact --c-fixed
  ```
- **Untuk Web AI (ChatGPT, Gemini Web, Claude Web):**
  ```powershell
  ctx-fold load -p qek-next --format compact --c-fixed --copy
  ```
  Lalu langsung tekan `Ctrl+V` di awal chat Web AI baru.
- **Membaca satu keputusan secara rinci (*drill-down*):**
  ```powershell
  ctx-fold load -p qek-next --format compact --c-fixed --id backlog-rilis-2027#B1-DONE
  ```
- **Membaca papan penuh (format `brief`):**
  ```powershell
  ctx-fold load -p qek-next --format brief
  ```

**Cara membaca struk baris pertama (`RX:`):**
- `RX: qek-next rev=10 batas=1 UTUH` -> Seluruh papan aktif muat dalam batas byte.
- `RX: qek-next rev=10 batas=1 TUNDA` -> Sebagian isi dipangkas agar tetap hemat token; gunakan `--format brief` atau `--id slug#ID` bila perlu membaca detail bagian yang ditunda.

---

### Langkah 2 — Menyimpan Keputusan Baru di Akhir Sesi (`save`)

`ctx-fold save` menerima blok **Mini-ADR** (catatan keputusan singkat berbentuk Markdown datar) dari salah satu sumber: `--paste` (clipboard), `--file <berkas.md>`, atau `--stdin`.

**Contoh isi Mini-ADR (`catatan.md` atau disalin ke clipboard):**
```markdown
topik: backlog-rilis-2027
id: B10
ringkas: Transport HTTP Windows lulus uji loopback C1-B dan Tahap D.
detail: Uji 9 kasus loopback dan 1 panggilan hidup gemini-3.5-flash-lite berhasil HTTP 200 di Free Tier.
titik_lanjut: Lanjutkan implementasi fitur prioritas berikutnya pada qek-next.
```

1. **Jalankan pratinjau terlebih dahulu (`dry-run`, 0 byte berubah):**
   ```powershell
   ctx-fold save -p qek-next --file catatan.md
   ```
   *(Atau `ctx-fold save -p qek-next --paste` jika teks sudah disalin ke clipboard.)*
   **Hasil yang diharapkan:** Terminal menampilkan diff perubahan dan nilai **`PlanHash`**. Tidak ada berkas yang diubah.

2. **Simpan permanen setelah diff sesuai:**
   ```powershell
   ctx-fold save -p qek-next --file catatan.md -y --confirm-plan <planHash>
   ```
   *(Atau cukup `-y` jika tidak ingin mengetik ulang `PlanHash`.)*
   **Hasil yang diharapkan:** `AKTIF.md`, berkas topik terkait, dan jurnal `.ctx-fold/` diperbarui secara atomik.

---

## 5. Menggunakan Transport HTTP Google AI Studio (Windows)

Modul `transport/` menyediakan klien HTTP 1 upaya (`0` retry otomatis) yang memisahkan tiga mode secara ketat:
- `C1-A-OFFLINE`: Memblokir seluruh jaringan nyata (untuk pengujian logika broker/ledger).
- `C1-B-LOOPBACK`: Hanya mengizinkan `http://127.0.0.1:<port>` (uji protokol lokal tanpa internet).
- `STAGE-D-LIVE`: Hanya mengizinkan `https://generativelanguage.googleapis.com/v1beta/models/...` dengan persetujuan eksplisit `G6` dan API key via header `x-goog-api-key`.

**Menjalankan uji hidup 1 pesan (Free Tier / Rp0):**
```powershell
$env:GEMINI_API_KEY = "<API_KEY_GOOGLE_AI_STUDIO_ANDA>"
node --unhandled-rejections=strict transport/src/stage-d-smoke.mjs --confirm-g6-single-message
Remove-Item Env:GEMINI_API_KEY
```
- Jangan menyimpan API key di berkas repositori atau riwayat Git (`.gitignore` sudah memblokir `.env*`).
- Jika ingin mencoba model lain yang aktif di akun Anda, tambahkan `--model=<nama-model>`.

---

## 6. Menangani Error & Peringatan Umum

| Pesan / Gejala | Penyebab | Tindakan yang Tepat |
|---|---|---|
| `CAKUPAN_TIDAK_LENGKAP` (`Batas baca C-fixed 4 MiB/berkas`) | Ada berkas ekspor/log raksasa (`> 4 MiB`) di dalam folder memori (misalnya ekspor NotebookLM). | Pindahkan berkas ekspor/log raksasa ke luar folder memori aktif (mis. ke `arsip-workspace/`), lalu jalankan ulang `ctx-fold load`. |
| `KONFLIK_PENULIS` | Ada proses/agen lain yang sedang menulis, atau proses sebelumnya mati saat memegang kunci `.ctx-fold/write.lock`. | Hentikan percobaan tulis. Pastikan semua agen/terminal penulis lain sudah berhenti, cadangkan folder memori beserta `.ctx-fold/`, lalu pindahkan `.ctx-fold/write.lock` ke tempat terpisah dan jalankan `ctx-fold record --recover`. |
| `KONFLIK_ID` | ID keputusan sudah dipakai sebelumnya atau riwayat jurnal tidak sinkron. | Periksa ID yang sudah ada di berkas `topik/*.md` dan gunakan ID baru (atau koreksi eksplisit). Jangan menghapus jurnal untuk memaksa *retry*. |
| `WARN: MUATAN_WAJIB_MELEBIHI_PLAFON` | Bagian wajib (`AKTIF.md` + `Batas`) melebihi plafon 6.400 byte. | Perintah tetap berhasil; ringkas poin lama di `AKTIF.md` ke berkas `topik/*.md` agar `AKTIF.md` kembali ramping. |
| `G6_CONFIRMATION_FLAG_REQUIRED` | Menjalankan `stage-d-smoke.mjs` tanpa flag pengaman. | Tambahkan `--confirm-g6-single-message` hanya jika Anda benar-benar berniat mengirim 1 panggilan hidup ke API Google. |

---

## 7. Menjalankan Pengujian Otomatis

```powershell
# Tes inti CLI & penyimpanan (110 tes)
npm test

# Tes C-fixed graph guards (25 tes)
npm run test:c-fixed

# Kompilasi helper native Win32 & tes transport Windows C1-A + C1-B (37 tes)
npm run build:win-native
npm run test:transport
```

Untuk perintah lanjutan (`read`, `find`, `fold`, `unfold`, `restore`, `changes`, `record`, `review`, `purge`), jalankan `ctx-fold --help-all` atau baca [CLI.md](CLI.md).
