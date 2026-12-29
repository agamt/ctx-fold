# Roadmap & Catatan Enhancement `ctx-fold`

Rilis `v0.9.0` berfokus pada kesiapan harian dan verifikasi penuh di **Windows NTFS** (CLI inti, C-fixed graph guards, broker abort/cancel/timing, transport HTTP Google AI Studio, loopback C1-B, dan uji hidup Tahap D).

Item berikut sengaja ditempatkan di luar jalur kritis `v0.9.0` sebagai *enhancement* berikutnya:

1. **Dukungan Pengamat OS Linux / WSL 2 Alpine:**
   - Implementasi pembungkus pengamat `strace` non-root untuk verifikasi jaringan OS (`L1`) di Linux/WSL 2 Alpine.
   - Menjalankan ulang suite regresi penuh & runner pada filesystem Linux (`ext4` dengan `fsync(dir)` S10).
2. **Dukungan macOS:**
   - Adaptasi pembungkus pengamat jaringan/proses dan pengujian regresi pada macOS (`APFS`).
3. **Audit Live ETW Sesi Elevated Windows (`G1` Penuh):**
   - Menjalankan `StartTraceW`/`OpenTraceW`/`ProcessTrace` sesi real-time elevated penuh secara live pada build Windows target dengan 4 provider aktif (`Kernel-Process`, `Winsock-AFD`, `Kernel-Network`, `DNS-Client`) beserta ekstraksi metadata TDH spesifik build.
4. **Durabilitas *Write-Through* Power-Loss Windows NTFS (Opsional):**
   - Penambahan helper native `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` jika kelak klaim ketahanan kehilangan daya mendadak di Windows NTFS dibutuhkan.
