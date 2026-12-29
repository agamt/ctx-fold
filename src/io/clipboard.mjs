// Zero-dependency cross-OS clipboard helper (UTF-8 safe on Windows PowerShell, macOS, Linux).
import { execFileSync } from 'node:child_process';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';

export function writeClipboardText(text) {
  const payload = String(text ?? '');
  try {
    if (process.platform === 'win32') {
      if (payload === '') {
        execFileSync(
          'powershell.exe',
          ['-NoProfile', '-Command', 'Set-Clipboard -Value $null'],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        return true;
      }
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())',
        ],
        { input: Buffer.from(payload, 'utf8'), stdio: ['pipe', 'ignore', 'pipe'] }
      );
      return true;
    }
    if (process.platform === 'darwin') {
      execFileSync('pbcopy', [], { input: Buffer.from(payload, 'utf8'), stdio: ['pipe', 'ignore', 'pipe'] });
      return true;
    }
    for (const [cmd, args] of [
      ['wl-copy', []],
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']],
    ]) {
      try {
        execFileSync(cmd, args, { input: Buffer.from(payload, 'utf8'), stdio: ['pipe', 'ignore', 'pipe'] });
        return true;
      } catch {
        // try next tool
      }
    }
    throw new Error('Tidak ditemukan alat clipboard OS (wl-copy / xclip / xsel).');
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal menyalin ke clipboard OS: ${err.message}`,
      { fixHint: 'Hapus flag --copy dan arahkan keluaran ke file atau terminal secara langsung.' }
    );
  }
}

export function readClipboardText() {
  try {
    if (process.platform === 'win32') {
      return execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }
    if (process.platform === 'darwin') {
      return execFileSync('pbpaste', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
    for (const [cmd, args] of [
      ['wl-paste', ['--no-newline']],
      ['xclip', ['-selection', 'clipboard', '-o']],
      ['xsel', ['--clipboard', '--output']],
    ]) {
      try {
        return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        // try next
      }
    }
    throw new Error('Tidak ditemukan alat clipboard OS (wl-paste / xclip / xsel).');
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal membaca dari clipboard OS: ${err.message}`,
      { fixHint: 'Simpan blok Mini-ADR ke file sementara lalu gunakan "ctx-fold save --file <file.md>".' }
    );
  }
}
