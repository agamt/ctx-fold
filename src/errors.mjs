// Structured error codes for ctx-fold v0.8.

export const ERROR_CODES = Object.freeze({
  ARGUMEN_TIDAK_SAH: 'ARGUMEN_TIDAK_SAH',
  RUANG_BELUM_DIINISIALISASI: 'RUANG_BELUM_DIINISIALISASI',
  RUANG_TIDAK_COCOK: 'RUANG_TIDAK_COCOK',
  AKSES_DITOLAK: 'AKSES_DITOLAK',
  IZIN_TULIS_DITOLAK: 'IZIN_TULIS_DITOLAK',
  ARSIP_DITOLAK: 'ARSIP_DITOLAK',
  BERKAS_TIDAK_DITEMUKAN: 'BERKAS_TIDAK_DITEMUKAN',
  VERSI_BERUBAH: 'VERSI_BERUBAH',
  VERSI_HILANG: 'VERSI_HILANG',
  SALINAN_RUSAK: 'SALINAN_RUSAK',
  TUJUAN_SUDAH_ADA: 'TUJUAN_SUDAH_ADA',
  RENTANG_TIDAK_SAH: 'RENTANG_TIDAK_SAH',
  KONFLIK_REVISI: 'KONFLIK_REVISI',
  KONFLIK_ID: 'KONFLIK_ID',
  KONFLIK_PENULIS: 'KONFLIK_PENULIS',
  KONFLIK_PEMULIHAN: 'KONFLIK_PEMULIHAN',
  BELUM_TERINDEKS: 'BELUM_TERINDEKS',
  CAKUPAN_TIDAK_LENGKAP: 'CAKUPAN_TIDAK_LENGKAP',
  TRANSAKSI_TERTUNDA: 'TRANSAKSI_TERTUNDA',
  VERIFIKASI_TULIS_GAGAL: 'VERIFIKASI_TULIS_GAGAL',
});

export class CtxFoldError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CtxFoldError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      status: this.code,
      code: this.code,
      message: this.message,
      ...this.details,
    };
  }
}
