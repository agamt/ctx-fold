// Atomic file replacement, single-writer lock, and write-ahead transaction journal.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CtxFoldError, ERROR_CODES } from './errors.mjs';

/**
 * Atomically write bytes to targetPath using temp-file + fsync + rename in the same directory.
 * Never truncates targetPath in place.
 */
export function atomicWriteFileSync(targetPath, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpName = `.ctx-fold-tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);

  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Rename into place (on Windows retry briefly if AV/indexer holds transient handle)
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          const waitUntil = Date.now() + 20 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // brief synchronous backoff for transient Windows rename lock
          }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Write a brand-new file exclusively (fails with TUJUAN_SUDAH_ADA if target or symlink already exists).
 * Uses O_CREAT | O_EXCL (`wx`) to prevent TOCTOU overwrite races.
 */
export function exclusiveCreateFileSync(targetPath, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  // Pre-check with lstatSync so even a dangling symlink is rejected explicitly
  try {
    fs.lstatSync(targetPath);
    throw new CtxFoldError(
      ERROR_CODES.TUJUAN_SUDAH_ADA,
      `Tujuan sudah ada dan tidak boleh ditimpa: ${targetPath}`
    );
  } catch (err) {
    if (err instanceof CtxFoldError) throw err;
    if (err.code !== 'ENOENT') throw err;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(targetPath, 'wx', 0o600);
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (err && err.code === 'EEXIST') {
      throw new CtxFoldError(
        ERROR_CODES.TUJUAN_SUDAH_ADA,
        `Tujuan sudah ada dan tidak boleh ditimpa: ${targetPath}`
      );
    }
    throw err;
  }
}

export function atomicWriteJsonSync(targetPath, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
  atomicWriteFileSync(targetPath, buf);
  return buf.length;
}

export function exclusiveCreateJsonSync(targetPath, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
  exclusiveCreateFileSync(targetPath, buf);
  return buf.length;
}

/**
 * Single-writer lock using exclusive file creation (`wx`) in `.ctx-fold/write.lock`.
 */
export function withWriterLock(internalDir, spaceId, fn) {
  fs.mkdirSync(internalDir, { recursive: true });
  const lockPath = path.join(internalDir, 'write.lock');
  const token = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const lockPayload = JSON.stringify({
    spaceId,
    pid: process.pid,
    token,
    acquiredAt: new Date().toISOString(),
  });

  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, lockPayload, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (err && err.code === 'EEXIST') {
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        // ignore corrupt lock payload
      }
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_PENULIS,
        `Ruang "${spaceId}" sedang dikunci penulis lain. Hanya satu penulis aktif per ruang.`,
        { lockPath, holder, fixHint: 'Pastikan semua penulis berhenti. Simpan jurnal dan lock sebelum mengisolasi lock yatim secara manual. Jalankan record --recover.' }
      );
    }
    throw err;
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * List pending (non-committed) transaction journals in `.ctx-fold/journal/`.
 */
export function listPendingTransactions(internalDir) {
  const journalDir = path.join(internalDir, 'journal');
  if (!fs.existsSync(journalDir)) return [];
  const entries = fs.readdirSync(journalDir, { withFileTypes: true });
  const pending = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const full = path.join(journalDir, ent.name);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (data && data.status !== 'COMMITTED') {
        pending.push({ ...data, _journalPath: full });
      }
    } catch {
      pending.push({
        txId: ent.name.replace(/\.json$/, ''),
        status: 'CORRUPT_JOURNAL',
        _journalPath: full,
      });
    }
  }
  return pending.sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
}
