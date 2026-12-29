# ctx-fold v0.8.5 · Protokol Harian Universal (Basic & Top AI)

`ctx-fold` adalah otak kedua bersama di disk lokal (plain Markdown). Protokol ini menggunakan **Explicit-First Hybrid**: 2 trigger eksplisit tanpa awalan `/` (`cf:load` & `cf:save`) yang dipakai sebagai **checkpoint** (kapan pun di tengah maupun akhir sesi).

## 1. Perintah Harian (4 Pintu Sederhana)
- `ctx-fold setup` — Siapkan ruang memori proyek / brankas pusat (`--vault`, `--link`, `--local`).
- `ctx-fold load` — Baca Tier 0 read-only (`AKTIF.md` + indeks `topik/*.md` + revisi & `lastId`).
- `ctx-fold save` — Validasi Mini-ADR + tampilkan diff & `PlanHash` (**default dry-run**). Tambah `-y --confirm-plan <hash>` (atau `-y`) untuk simpan permanen.
- `ctx-fold status` — Cek proyek aktif, revisi `AKTIF.md`, dan daftar proyek terdaftar.
