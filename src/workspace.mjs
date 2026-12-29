// Workspace identity, configuration, confinement, symlink protection, and access policy enforcement.
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from './errors.mjs';
import { atomicWriteJsonSync } from './atomic.mjs';
import { parseDocMetadata } from './utf8.mjs';

export const INTERNAL_DIR_NAME = '.ctx-fold';
export const DEFAULT_EXTENSIONS = ['.md', '.txt', '.log', '.json'];
export const DEFAULT_DENIED_PATTERNS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa',
  'id_rsa.*',
  '.git',
];

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const IS_WIN = process.platform === 'win32';

function normCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function toPosixRel(relPath) {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

/**
 * True if candidateReal is strictly inside or equal to parentReal.
 */
export function isWithinDir(parentReal, candidateReal) {
  const p = normCompare(parentReal);
  const c = normCompare(candidateReal);
  if (p === c) return true;
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Simple glob/prefix matcher for deniedPaths (matches exact path, directory prefix, basename glob).
 */
export function matchesPattern(posixRelPath, pattern) {
  const cleanPath = posixRelPath.replace(/^\/+|\/+$/g, '');
  const cleanPat = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
  if (!cleanPat) return false;

  const cmpPath = IS_WIN ? cleanPath.toLowerCase() : cleanPath;
  const cmpPat = IS_WIN ? cleanPat.toLowerCase() : cleanPat;

  // Exact path or directory prefix match
  if (cmpPath === cmpPat || cmpPath.startsWith(cmpPat + '/')) {
    return true;
  }

  // Segment or basename glob match (supports * and ?)
  if (cmpPat.includes('*') || cmpPat.includes('?')) {
    const escaped = cmpPat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp(`^${escaped}$`);
    if (re.test(cmpPath)) return true;
    const base = path.posix.basename(cmpPath);
    if (!cmpPat.includes('/') && re.test(base)) return true;
  } else {
    // Match exact segment name for patterns like ".git" or ".env"
    const segments = cmpPath.split('/');
    if (!cmpPat.includes('/') && segments.includes(cmpPat)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate raw relative path syntax before filesystem touches.
 */
export function assertSafeRelativeInput(rawRelPath) {
  if (typeof rawRelPath !== 'string' || rawRelPath.trim() === '') {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Jalur berkas tidak boleh kosong.');
  }
  if (rawRelPath.includes('\0')) {
    throw new CtxFoldError(ERROR_CODES.AKSES_DITOLAK, 'Jalur mengandung byte nol (null byte).');
  }
  // Reject absolute paths, drive letters, UNC paths, Windows ADS colons
  if (
    path.isAbsolute(rawRelPath) ||
    rawRelPath.startsWith('/') ||
    rawRelPath.startsWith('\\') ||
    rawRelPath.includes(':')
  ) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Jalur harus relatif terhadap ruang kerja, bukan absolut atau lintas drive: ${rawRelPath}`
    );
  }
  const segments = rawRelPath.split(/[/\\]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '..') {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Jalur keluar ruang dengan ".." ditolak: ${rawRelPath}`
      );
    }
    if ((IS_WIN ? seg.toLowerCase() : seg) === INTERNAL_DIR_NAME) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Akses langsung ke direktori internal ${INTERNAL_DIR_NAME} ditolak: ${rawRelPath}`
      );
    }
    if (IS_WIN && WINDOWS_RESERVED_NAMES.test(seg)) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Nama perangkat sistem tidak diizinkan: ${rawRelPath}`
      );
    }
  }
}

/**
 * Initialize a ctx-fold workspace in `dir`.
 * Writes `.ctx-fold/config.json`. Does not modify existing Markdown/user files.
 */
export function initWorkspace({
  dir,
  space,
  allowedRoots = ['.'],
  allowedExtensions = DEFAULT_EXTENSIONS,
  deniedPaths = [],
  allowArchive = false,
  allowWrite = true,
  activeBoard = 'AKTIF.md',
  retentionNote = 'Hapus salinan turunan bila sumber utama dicabut atau wajib dihapus.',
  overwrite = false,
}) {
  if (!space || typeof space !== 'string' || !/^[A-Za-z0-9._-]+$/.test(space.trim())) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Identitas ruang (--space) wajib diisi (huruf, angka, titik, garis bawah, atau tanda hubung).'
    );
  }
  const absDir = path.resolve(dir || process.cwd());
  fs.mkdirSync(absDir, { recursive: true });
  const realRoot = fs.realpathSync(absDir);
  const internalDir = path.join(realRoot, INTERNAL_DIR_NAME);
  const configPath = path.join(internalDir, 'config.json');

  let existing = null;
  if (fs.existsSync(configPath)) {
    existing = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!overwrite) {
      throw new CtxFoldError(
        ERROR_CODES.TUJUAN_SUDAH_ADA,
        `Ruang sudah diinisialisasi di ${configPath} (space=${existing.spaceId}). Gunakan --force untuk memperbarui kebijakan.`
      );
    }
  }

  // Validate allowedRoots stay inside realRoot
  const normalizedRoots = [];
  for (const r of allowedRoots) {
    const clean = String(r).trim() || '.';
    if (clean !== '.') {
      assertSafeRelativeInput(clean);
      const full = path.resolve(realRoot, clean);
      if (fs.existsSync(full)) {
        const realSub = fs.realpathSync(full);
        if (!isWithinDir(realRoot, realSub)) {
          throw new CtxFoldError(
            ERROR_CODES.AKSES_DITOLAK,
            `Akar yang diizinkan mengarah ke luar ruang: ${clean}`
          );
        }
      }
      normalizedRoots.push(toPosixRel(path.normalize(clean)));
    } else {
      normalizedRoots.push('.');
    }
  }

  const normalizedExts = allowedExtensions.map((e) => {
    const trimmed = String(e).trim().toLowerCase();
    return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  });

  const policyVersion = existing ? (Number(existing.policyVersion) || 1) + 1 : 1;
  const config = {
    schemaVersion: 1,
    spaceId: space.trim(),
    policyVersion,
    allowedRoots: Array.from(new Set(normalizedRoots)),
    allowedExtensions: Array.from(new Set(normalizedExts)),
    deniedPaths: Array.from(new Set(deniedPaths.map((p) => String(p).trim()).filter(Boolean))),
    allowArchive: Boolean(allowArchive),
    allowWrite: Boolean(allowWrite),
    activeBoard: activeBoard ? toPosixRel(activeBoard) : 'AKTIF.md',
    retention: {
      note: retentionNote,
      purgeRemovesArchiveAndMaps: true,
    },
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(internalDir, { recursive: true });
  const configWritten = atomicWriteJsonSync(configPath, config);

  const payload = {
    ok: true,
    status: existing ? 'KEBIJAKAN_DIPERBARUI' : 'TERINISIALISASI',
    space: config.spaceId,
    root: realRoot,
    configPath: toPosixRel(path.relative(realRoot, configPath)),
    policyVersion: config.policyVersion,
    config,
    size: {
      diskBytesRead: 0,
      diskBytesWritten: configWritten,
      appBytesWritten: 0,
      derivedBytesWritten: configWritten,
      outputBytes: 0,
    },
  };
  for (let pass = 0; pass < 3; pass++) {
    const len = Buffer.byteLength(JSON.stringify(payload, null, 2) + '\n', 'utf8');
    if (payload.size.outputBytes === len) break;
    payload.size.outputBytes = len;
  }
  return payload;
}

/**
 * Load workspace configuration and verify workspace identity (`space`).
 */
export function openWorkspace({ dir, space }) {
  const absDir = path.resolve(dir || process.cwd());
  if (!fs.existsSync(absDir)) {
    throw new CtxFoldError(
      ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
      `Direktori ruang kerja tidak ditemukan: ${absDir}`
    );
  }
  const realRoot = fs.realpathSync(absDir);
  const internalDir = path.join(realRoot, INTERNAL_DIR_NAME);
  const configPath = path.join(internalDir, 'config.json');

  if (!fs.existsSync(configPath)) {
    throw new CtxFoldError(
      ERROR_CODES.RUANG_BELUM_DIINISIALISASI,
      `Ruang kerja belum diinisialisasi (${INTERNAL_DIR_NAME}/config.json tidak ditemukan). Jalankan "ctx-fold init --dir <folder> --space <id>" terlebih dahulu.`,
      { dir: realRoot }
    );
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Konfigurasi ruang rusak: ${err.message}`
    );
  }

  if (!space || typeof space !== 'string' || space.trim() === '') {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Parameter --space wajib disertakan pada setiap operasi untuk menjaga isolasi ruang.'
    );
  }

  if (space.trim() !== config.spaceId) {
    throw new CtxFoldError(
      ERROR_CODES.RUANG_TIDAK_COCOK,
      `Identitas ruang tidak cocok: diminta "${space.trim()}", ruang aktif "${config.spaceId}".`,
      { requestedSpace: space.trim(), workspaceSpace: config.spaceId }
    );
  }

  // Resolve allowedRoots strictly inside realRoot
  const allowedRealRoots = [];
  for (const r of config.allowedRoots || ['.']) {
    const full = r === '.' ? realRoot : path.resolve(realRoot, r);
    if (fs.existsSync(full)) {
      const realSub = fs.realpathSync(full);
      if (!isWithinDir(realRoot, realSub)) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Akar yang diizinkan "${r}" mengarah ke luar ruang kerja.`
        );
      }
      allowedRealRoots.push({ rel: r, real: realSub });
    } else {
      // Allow configured root that doesn't exist yet on disk (validated lexically)
      if (!isWithinDir(realRoot, full)) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Akar yang diizinkan "${r}" berada di luar ruang kerja.`
        );
      }
      allowedRealRoots.push({ rel: r, real: full });
    }
  }

  return {
    root: realRoot,
    internalDir,
    configPath,
    config,
    spaceId: config.spaceId,
    policyVersion: config.policyVersion || 1,
    allowedRealRoots,
  };
}

/**
 * Walk every existing path segment from ws.root down to candidatePath to ensure
 * NO intermediate symlink/junction escapes ws.root.
 */
function assertNoEscapingSymlinks(ws, candidatePath) {
  const rel = path.relative(ws.root, candidatePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Jalur berada di luar batas ruang kerja: ${rel}`
    );
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = ws.root;
  for (const part of parts) {
    if ((IS_WIN ? part.toLowerCase() : part) === INTERNAL_DIR_NAME) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Akses ke direktori internal ${INTERNAL_DIR_NAME} dilarang.`
      );
    }
    cur = path.join(cur, part);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // Non-existent suffix (allowed for mustExist=false); remaining parts cannot be symlinks yet.
        break;
      }
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Gagal memeriksa jalur "${toPosixRel(path.relative(ws.root, cur))}": ${err.code || err.message}`
      );
    }
    if (lst.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(cur);
      } catch {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Tautan simbolik rusak atau tidak dapat diverifikasi ditolak: ${toPosixRel(path.relative(ws.root, cur))}`
        );
      }
      if (!isWithinDir(ws.root, realTarget)) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Tautan simbolik mengarah ke luar ruang kerja ditolak: ${toPosixRel(path.relative(ws.root, cur))}`
        );
      }
      // Also verify symlink target does not point into .ctx-fold
      const targetRel = toPosixRel(path.relative(ws.root, realTarget));
      if (
        targetRel
          .split('/')
          .some((seg) => (IS_WIN ? seg.toLowerCase() : seg) === INTERNAL_DIR_NAME)
      ) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Tautan simbolik mengarah ke direktori internal ${INTERNAL_DIR_NAME} ditolak.`
        );
      }
    }
  }
}

/**
 * Resolve and authorize a relative path inside the workspace.
 * Enforces:
 * - Relative path syntax (no .., no absolute, no null byte, no .ctx-fold)
 * - Symlink confinement inside ws.root
 * - Containment inside configured allowedRoots
 * - Not matched by default or custom deniedPaths
 * - Extension in allowedExtensions (when checkExtension is true)
 */
export function resolveWorkspacePath(
  ws,
  rawRelPath,
  { mustExist = true, checkExtension = true, allowDirectory = false } = {}
) {
  assertSafeRelativeInput(rawRelPath);
  const fullPath = path.resolve(ws.root, rawRelPath);
  if (!isWithinDir(ws.root, fullPath)) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Jalur keluar ruang kerja ditolak: ${rawRelPath}`
    );
  }

  assertNoEscapingSymlinks(ws, fullPath);

  let exists = false;
  let stat = null;
  let realPath = fullPath;

  try {
    const lst = fs.lstatSync(fullPath);
    exists = true;
    // Resolve realpath to follow any in-workspace symlinks
    try {
      realPath = fs.realpathSync(fullPath);
    } catch {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Tautan simbolik rusak ditolak: ${rawRelPath}`
      );
    }
    stat = fs.statSync(realPath, { bigint: true });
    if (!isWithinDir(ws.root, realPath)) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Tujuan sebenarnya dari berkas berada di luar ruang kerja: ${rawRelPath}`
      );
    }
    if (lst.isSymbolicLink()) {
      const realRelCheck = toPosixRel(path.relative(ws.root, realPath));
      if (
        realRelCheck
          .split('/')
          .some((seg) => (IS_WIN ? seg.toLowerCase() : seg) === INTERNAL_DIR_NAME)
      ) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Tautan ke direktori internal ${INTERNAL_DIR_NAME} ditolak.`
        );
      }
    }
  } catch (err) {
    if (err instanceof CtxFoldError) throw err;
    if (err.code === 'ENOENT') {
      exists = false;
      // Resolve nearest existing ancestor to ensure parent chain is strictly inside ws.root
      let parent = path.dirname(fullPath);
      while (!fs.existsSync(parent)) {
        const nextParent = path.dirname(parent);
        if (nextParent === parent) break;
        parent = nextParent;
      }
      const realParent = fs.realpathSync(parent);
      if (!isWithinDir(ws.root, realParent)) {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Direktori induk mengarah ke luar ruang kerja: ${rawRelPath}`
        );
      }
      realPath = path.join(realParent, path.relative(parent, fullPath));
    } else {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Berkas tidak dapat diakses (${err.code || err.message}): ${rawRelPath}`
      );
    }
  }

  if (mustExist && !exists) {
    throw new CtxFoldError(
      ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
      `Berkas tidak ditemukan: ${rawRelPath}`,
      { path: toPosixRel(rawRelPath) }
    );
  }

  if (exists && stat.isDirectory() && !allowDirectory) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Jalur adalah direktori, bukan berkas: ${rawRelPath}`
    );
  }

  const relPath = toPosixRel(path.relative(ws.root, fullPath));
  const realRelPath = toPosixRel(path.relative(ws.root, realPath));

  // Verify containment in allowedRoots (both logical and real path)
  const inAllowedRoot = ws.allowedRealRoots.some(
    (ar) => isWithinDir(ar.real, realPath) && isWithinDir(ar.real, fullPath)
  );
  if (!inAllowedRoot) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Jalur berada di luar akar yang diizinkan (${ws.config.allowedRoots.join(', ')}): ${relPath}`,
      { path: relPath, allowedRoots: ws.config.allowedRoots }
    );
  }

  // Check denied patterns (default security patterns + workspace policy deniedPaths)
  const allDenied = [...DEFAULT_DENIED_PATTERNS, ...(ws.config.deniedPaths || [])];
  for (const pat of allDenied) {
    if (matchesPattern(relPath, pat) || matchesPattern(realRelPath, pat)) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Akses berkas dilarang oleh kebijakan ruang (${pat}): ${relPath}`,
        { path: relPath, matchedPolicy: pat }
      );
    }
  }

  // Check allowed file extension
  if (checkExtension && (!exists || !stat.isDirectory())) {
    const ext = path.extname(relPath).toLowerCase();
    const allowedExts = ws.config.allowedExtensions || DEFAULT_EXTENSIONS;
    if (!allowedExts.includes(ext)) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Jenis berkas "${ext || '(tanpa ekstensi)'}" tidak termasuk izin ruang (${allowedExts.join(', ')}): ${relPath}`,
        { path: relPath, extension: ext, allowedExtensions: allowedExts }
      );
    }
  }

  return {
    relPath,
    realRelPath,
    fullPath,
    realPath,
    exists,
    stat,
  };
}

/**
 * Verify that a Markdown file's explicit `Ruang = <id>` header (if present) matches workspace spaceId.
 */
export function assertFileSpaceHeader(ws, relPath, buf, metadataOptions) {
  if (!relPath.toLowerCase().endsWith('.md')) return null;
  const meta = parseDocMetadata(buf.toString('utf8'), metadataOptions);
  if (meta.space && meta.space !== ws.spaceId) {
    throw new CtxFoldError(
      ERROR_CODES.RUANG_TIDAK_COCOK,
      `Berkas "${relPath}" menyatakan Ruang = "${meta.space}", bukan ruang aktif "${ws.spaceId}".`,
      { path: relPath, fileSpace: meta.space, workspaceSpace: ws.spaceId }
    );
  }
  return meta;
}

/**
 * Recursively scan all allowed files within workspace (or optional scope subpath).
 * Never traverses `.ctx-fold/` or symlinks escaping workspace.
 * Returns { files: [{ relPath, fullPath, realPath }], skipped: [], failed: [] }.
 */
export function scanWorkspaceFiles(ws, { scope = null } = {}) {
  const files = [];
  const skipped = [];
  const failed = [];
  const seenRealDirs = new Set();
  const seenRelFiles = new Set();

  let startEntries = [];
  if (scope) {
    const resolvedScope = resolveWorkspacePath(ws, scope, {
      mustExist: true,
      checkExtension: false,
      allowDirectory: true,
    });
    if (resolvedScope.stat.isFile()) {
      // Single file scope — verify extension too
      const fileResolved = resolveWorkspacePath(ws, scope, {
        mustExist: true,
        checkExtension: true,
        allowDirectory: false,
      });
      return {
        files: [fileResolved],
        skipped: [],
        failed: [],
      };
    }
    startEntries = [resolvedScope.fullPath];
  } else {
    startEntries = ws.allowedRealRoots.map((ar) => ar.real);
  }

  const allDenied = [...DEFAULT_DENIED_PATTERNS, ...(ws.config.deniedPaths || [])];
  const allowedExts = ws.config.allowedExtensions || DEFAULT_EXTENSIONS;

  function walk(dirPath) {
    let realDir;
    try {
      realDir = fs.realpathSync(dirPath);
    } catch (err) {
      failed.push({
        path: toPosixRel(path.relative(ws.root, dirPath)),
        code: ERROR_CODES.AKSES_DITOLAK,
        reason: err.code || err.message,
      });
      return;
    }

    if (!isWithinDir(ws.root, realDir)) {
      skipped.push({
        path: toPosixRel(path.relative(ws.root, dirPath)),
        reason: 'KELUAR_RUANG',
      });
      return;
    }

    const dirInAllowed = ws.allowedRealRoots.some((ar) => isWithinDir(ar.real, realDir));
    if (!dirInAllowed) {
      skipped.push({
        path: toPosixRel(path.relative(ws.root, dirPath)),
        reason: 'LUAR_AKAR_DIIZINKAN',
      });
      return;
    }

    const dirKey = normCompare(realDir);
    if (seenRealDirs.has(dirKey)) return;
    seenRealDirs.add(dirKey);

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      failed.push({
        path: toPosixRel(path.relative(ws.root, dirPath)),
        code: ERROR_CODES.AKSES_DITOLAK,
        reason: err.code || err.message,
      });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if ((IS_WIN ? ent.name.toLowerCase() : ent.name) === INTERNAL_DIR_NAME) {
        continue; // Always exclude internal directory silently from scan
      }
      if (ent.name.startsWith('.ctx-fold-tmp-')) {
        continue; // Ignore transient atomic temp files
      }

      const childFull = path.join(dirPath, ent.name);
      const childRel = toPosixRel(path.relative(ws.root, childFull));

      // Check denied patterns before opening
      const matchedDeny = allDenied.find((pat) => matchesPattern(childRel, pat));
      if (matchedDeny) {
        skipped.push({ path: childRel, reason: `DILARANG_KEBIJAKAN:${matchedDeny}` });
        continue;
      }

      // Check symlink target confinement
      let realChild;
      let stat;
      try {
        if (ent.isSymbolicLink()) {
          realChild = fs.realpathSync(childFull);
          if (!isWithinDir(ws.root, realChild)) {
            failed.push({
              path: childRel,
              code: ERROR_CODES.AKSES_DITOLAK,
              reason: 'TAUTAN_KELUAR_RUANG',
            });
            continue;
          }
          const realChildRel = toPosixRel(path.relative(ws.root, realChild));
          if (
            realChildRel
              .split('/')
              .some((seg) => (IS_WIN ? seg.toLowerCase() : seg) === INTERNAL_DIR_NAME)
          ) {
            failed.push({
              path: childRel,
              code: ERROR_CODES.AKSES_DITOLAK,
              reason: 'TAUTAN_KE_INTERNAL',
            });
            continue;
          }
          const deniedTarget = allDenied.find((pat) => matchesPattern(realChildRel, pat));
          if (deniedTarget) {
            skipped.push({ path: childRel, reason: `DILARANG_KEBIJAKAN:${deniedTarget}` });
            continue;
          }
        } else {
          realChild = childFull;
        }
        stat = fs.statSync(realChild, { bigint: true });
      } catch (err) {
        failed.push({
          path: childRel,
          code: ERROR_CODES.AKSES_DITOLAK,
          reason: err.code || err.message,
        });
        continue;
      }

      if (stat.isDirectory()) {
        walk(childFull);
      } else if (stat.isFile()) {
        const ext = path.extname(childRel).toLowerCase();
        if (!allowedExts.includes(ext)) {
          skipped.push({ path: childRel, reason: `EKSTENSI_TIDAK_DIIZINKAN:${ext || 'none'}` });
          continue;
        }
        // Verify also inside allowedRealRoots
        const inAllowed = ws.allowedRealRoots.some((ar) => isWithinDir(ar.real, realChild));
        if (!inAllowed) {
          skipped.push({ path: childRel, reason: 'LUAR_AKAR_DIIZINKAN' });
          continue;
        }
        if (!seenRelFiles.has(childRel)) {
          seenRelFiles.add(childRel);
          files.push({ relPath: childRel, fullPath: childFull, realPath: realChild, stat });
        }
      }
    }
  }

  for (const startDir of startEntries) {
    if (fs.existsSync(startDir)) {
      walk(startDir);
    }
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, skipped, failed };
}

/**
 * Helper to check if a version is archived in `.ctx-fold/archive/<sha256>.bin`.
 */
export function getArchivePaths(ws, versionSha256) {
  if (!/^[a-f0-9]{64}$/i.test(String(versionSha256 || ''))) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Versi harus berupa SHA-256 hex 64 karakter (diterima: "${versionSha256}").`
    );
  }
  const clean = versionSha256.toLowerCase();
  const archiveDir = path.join(ws.internalDir, 'archive');
  return {
    version: clean,
    archiveDir,
    binPath: path.join(archiveDir, `${clean}.bin`),
    metaPath: path.join(archiveDir, `${clean}.meta.json`),
    mapPath: path.join(ws.internalDir, 'maps', `${clean}.json`),
  };
}
