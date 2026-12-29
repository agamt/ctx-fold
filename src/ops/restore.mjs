// Operation 5: restore — byte-exact restoration from verified archived version to a brand-new allowed target.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { exclusiveCreateFileSync } from '../atomic.mjs';
import { openWorkspace, resolveWorkspacePath } from '../workspace.mjs';
import { sha256Bytes } from '../utf8.mjs';
import { loadVerifiedVersionBytes } from './unfold.mjs';

export function opRestore({
  dir,
  space,
  version,
  to,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('restore', ws.spaceId);

  if (!ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Izin tulis tidak aktif pada ruang "${ws.spaceId}" (allowWrite=false).`
    );
  }

  // Validate new target path (confined to allowedRoots, not in .ctx-fold, allowed extension, no escaping symlinks)
  const resolvedTo = resolveWorkspacePath(ws, to, {
    mustExist: false,
    checkExtension: true,
    allowDirectory: false,
  });

  // Reject if target already exists (including symlinks via lstatSync)
  let targetExists = false;
  try {
    fs.lstatSync(resolvedTo.fullPath);
    targetExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Gagal memeriksa tujuan "${resolvedTo.relPath}": ${err.code || err.message}`
      );
    }
  }
  if (targetExists) {
    throw new CtxFoldError(
      ERROR_CODES.TUJUAN_SUDAH_ADA,
      `Tujuan pemulihan sudah ada dan tidak boleh ditimpa: ${resolvedTo.relPath}`,
      { path: resolvedTo.relPath }
    );
  }

  // Load and verify archived bytes (pre-write SHA-256 verification)
  const loaded = loadVerifiedVersionBytes(ws, {
    version,
    requireArchive: true,
    metrics,
  });

  const preWriteSha256 = sha256Bytes(loaded.buf);
  if (preWriteSha256 !== loaded.version) {
    throw new CtxFoldError(
      ERROR_CODES.SALINAN_RUSAK,
      `Verifikasi sidik pra-tulis gagal untuk versi ${loaded.version}.`
    );
  }

  // Exclusive create (atomic against existing file)
  exclusiveCreateFileSync(resolvedTo.fullPath, loaded.buf);
  metrics.addAppWrite(loaded.buf.length);

  // Post-write SHA-256 verification from disk
  const writtenBytes = fs.readFileSync(resolvedTo.fullPath);
  metrics.addDiskRead(writtenBytes.length);
  const postWriteSha256 = sha256Bytes(writtenBytes);

  if (postWriteSha256 !== loaded.version) {
    try {
      fs.unlinkSync(resolvedTo.fullPath);
    } catch {
      // ignore cleanup error
    }
    throw new CtxFoldError(
      ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
      `Verifikasi sidik pasca-tulis tidak cocok (diharapkan ${loaded.version}, terukur ${postWriteSha256}).`,
      { expected: loaded.version, actual: postWriteSha256 }
    );
  }

  return metrics.finalize(
    {
      ok: true,
      status: 'OK',
      space: ws.spaceId,
      version: loaded.version,
      originalPath: loaded.originalPath,
      restoredTo: resolvedTo.relPath,
      bytes: writtenBytes.length,
      preWriteSha256,
      postWriteSha256,
      verified: true,
      size: {
        restoredBytes: writtenBytes.length,
      },
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
