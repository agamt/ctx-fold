// Uniform workspace resolution across explicit flags, local .ctx-fold/, and central vault registry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { atomicWriteJsonSync } from '../atomic.mjs';
import { INTERNAL_DIR_NAME, openWorkspace } from '../workspace.mjs';

const IS_WIN = process.platform === 'win32';
const REGISTRY_LOCK_STALE_MS = 30_000;

function normCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function canonicalizePath(p) {
  const abs = path.resolve(String(p));
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return abs;
    }
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal mengakses jalur "${abs}": ${err.message}`,
      { path: abs }
    );
  }
}

export function samePhysicalPath(a, b) {
  if (!a || !b) return false;
  const ca = canonicalizePath(a);
  const cb = canonicalizePath(b);
  if (normCompare(ca) === normCompare(cb)) return true;
  try {
    const sa = fs.statSync(ca, { bigint: true });
    const sb = fs.statSync(cb, { bigint: true });
    if (sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0n) {
      return true;
    }
  } catch {
    // At least one does not exist or cannot be stat'd
  }
  return false;
}

export function getCtxFoldHome() {
  if (process.env.CTX_FOLD_HOME && process.env.CTX_FOLD_HOME.trim() !== '') {
    return path.resolve(process.env.CTX_FOLD_HOME.trim());
  }
  return path.join(os.homedir(), INTERNAL_DIR_NAME);
}

export function getRegistryPath() {
  return path.join(getCtxFoldHome(), 'registry.json');
}

function getRegistryLockPath() {
  return path.join(getCtxFoldHome(), 'registry.lock');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // brief synchronous backoff
  }
}

export function withRegistryLock(fn, { timeoutMs = 5000 } = {}) {
  const home = getCtxFoldHome();
  fs.mkdirSync(home, { recursive: true });
  const lockPath = getRegistryLockPath();
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n',
        'utf8'
      );
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        fd = null;
      }
      if (!err || err.code !== 'EEXIST') {
        throw new CtxFoldError(
          ERROR_CODES.AKSES_DITOLAK,
          `Gagal mengunci registry global (${lockPath}): ${err?.message || err}`
        );
      }

      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const info = JSON.parse(raw);
        const age = Date.now() - Number(info?.createdAt || 0);
        const alive = info?.pid ? isProcessAlive(Number(info.pid)) : false;
        if (!alive || age > REGISTRY_LOCK_STALE_MS) {
          try { fs.unlinkSync(lockPath); } catch { /* raced */ }
          continue;
        }
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > REGISTRY_LOCK_STALE_MS) {
            try { fs.unlinkSync(lockPath); } catch { /* raced */ }
            continue;
          }
        } catch {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_PENULIS,
          `Registry global sedang digunakan proses lain (${lockPath}). Coba ulangi beberapa saat lagi.`,
          { lockPath }
        );
      }
      sleepSync(20);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore cleanup error
    }
  }
}

export function loadRegistry() {
  const regPath = getRegistryPath();
  if (!fs.existsSync(regPath)) {
    return {
      schemaVersion: 1,
      defaultVault: null,
      projects: {},
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Struktur JSON registry bukan objek.');
    }
    return {
      schemaVersion: 1,
      defaultVault: parsed.defaultVault || null,
      projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
    };
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.SALINAN_RUSAK,
      `Berkas registry global rusak (${regPath}): ${err.message}`,
      {
        registryPath: regPath,
        fixHint: 'Periksa atau cadangkan registry.json lalu jalankan ulang "ctx-fold setup --vault <folder>".',
      }
    );
  }
}

export function saveRegistry(registry) {
  const regPath = getRegistryPath();
  const payload = {
    schemaVersion: 1,
    defaultVault: registry.defaultVault ? path.resolve(registry.defaultVault) : null,
    projects: registry.projects || {},
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJsonSync(regPath, payload);
  return regPath;
}

export function sanitizeSpaceId(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'proyek';
}

export function setDefaultVault(vaultDir, { _alreadyLocked = false } = {}) {
  if (!vaultDir || typeof vaultDir !== 'string' || vaultDir.trim() === '') {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Path brankas (--vault) tidak boleh kosong.', {
      fixHint: 'Contoh: ctx-fold setup --vault "D:\\ctx-brain"',
    });
  }
  const absVault = path.resolve(vaultDir.trim());
  if (fs.existsSync(absVault)) {
    const st = fs.statSync(absVault);
    if (!st.isDirectory()) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Path brankas (--vault) bukan direktori: ${absVault}`,
        { path: absVault }
      );
    }
  }
  fs.mkdirSync(absVault, { recursive: true });
  const realVault = canonicalizePath(absVault);

  const doSave = () => {
    const reg = loadRegistry();
    reg.defaultVault = realVault;
    const regPath = saveRegistry(reg);
    return { defaultVault: realVault, registryPath: regPath };
  };

  return _alreadyLocked ? doSave() : withRegistryLock(doSave);
}

export function assertRegistryNoConflict(reg, { cleanName, realProject, realMemory }) {
  const existingByName = reg.projects[cleanName];
  if (existingByName) {
    const sameProj = existingByName.projectDir && samePhysicalPath(existingByName.projectDir, realProject);
    if (!sameProj) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Nama proyek "${cleanName}" sudah terdaftar untuk folder lain (${existingByName.projectDir}).`,
        {
          projectName: cleanName,
          existingProjectDir: existingByName.projectDir,
          existingMemoryDir: existingByName.memoryDir,
          fixHint: `Gunakan nama unik dengan "--name <nama-lain>" agar memori proyek tidak tercampur.`,
        }
      );
    }
  }

  for (const [key, val] of Object.entries(reg.projects || {})) {
    if (!val) continue;
    const sameProj = val.projectDir && samePhysicalPath(val.projectDir, realProject);
    const sameMem = val.memoryDir && samePhysicalPath(val.memoryDir, realMemory);
    if (sameMem && !sameProj) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Folder memori "${realMemory}" sudah digunakan oleh proyek lain "${key}" (${val.projectDir}).`,
        {
          conflictProject: key,
          memoryDir: realMemory,
          fixHint: 'Gunakan folder memori terpisah atau "--name <nama-unik>" agar memori antar proyek tetap terisolasi.',
        }
      );
    }
  }
}

export function registerProject({ name, projectDir, memoryDir, spaceId, _alreadyLocked = false }) {
  const cleanName = sanitizeSpaceId(name || path.basename(projectDir));
  const realProject = canonicalizePath(projectDir);
  const realMemory = canonicalizePath(memoryDir);

  const doRegister = () => {
    const reg = loadRegistry();
    assertRegistryNoConflict(reg, { cleanName, realProject, realMemory });

    const entry = {
      name: cleanName,
      projectDir: realProject,
      memoryDir: realMemory,
      spaceId: String(spaceId || cleanName).trim(),
      linkedAt: new Date().toISOString(),
    };

    for (const [key, val] of Object.entries(reg.projects)) {
      if (key !== cleanName && val?.projectDir && samePhysicalPath(val.projectDir, realProject)) {
        delete reg.projects[key];
      }
    }

    reg.projects[cleanName] = entry;
    const regPath = saveRegistry(reg);
    return { entry, registryPath: regPath };
  };

  return _alreadyLocked ? doRegister() : withRegistryLock(doRegister);
}

export function readLocalSpaceId(candidateDir) {
  const cfgPath = path.join(candidateDir, INTERNAL_DIR_NAME, 'config.json');
  let exists = false;
  try {
    fs.accessSync(cfgPath, fs.constants.F_OK);
    exists = true;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal mengakses konfigurasi ruang (${cfgPath}): ${err.message}`,
      { path: cfgPath }
    );
  }
  if (!exists) return null;
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && typeof cfg.spaceId === 'string' && cfg.spaceId.trim() !== '') {
      return cfg.spaceId.trim();
    }
    throw new Error('Field spaceId kosong atau tidak sah.');
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.SALINAN_RUSAK,
      `Konfigurasi ruang rusak (${cfgPath}): ${err.message}`,
      { path: cfgPath }
    );
  }
}

function findRegistryMatchByDir(reg, candidateDir) {
  for (const entry of Object.values(reg.projects || {})) {
    if (!entry) continue;
    if (entry.projectDir && samePhysicalPath(entry.projectDir, candidateDir)) {
      return entry;
    }
    if (entry.memoryDir && samePhysicalPath(entry.memoryDir, candidateDir)) {
      return entry;
    }
  }
  return null;
}

function hasGitMarker(dirPath) {
  const gitPath = path.join(dirPath, '.git');
  try {
    const st = fs.lstatSync(gitPath);
    return st.isDirectory() || st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveWorkspaceTarget({
  dir = null,
  space = null,
  project = null,
  cwd = process.cwd(),
} = {}) {
  if (dir && space) {
    const ws = openWorkspace({ dir, space });
    return {
      dir: ws.root,
      space: ws.spaceId,
      source: 'explicit',
      projectName: null,
      ws,
    };
  }

  if (project) {
    const reg = loadRegistry();
    const wanted = String(project).trim();
    const entry =
      reg.projects[wanted] ||
      Object.values(reg.projects).find(
        (p) => p && (p.name === wanted || p.spaceId === wanted || p.name.toLowerCase() === wanted.toLowerCase())
      );
    if (!entry) {
      const known = Object.keys(reg.projects).sort();
      throw new CtxFoldError(
        ERROR_CODES.RUANG_BELUM_DIINISIALISASI,
        `Proyek "${wanted}" tidak ditemukan di registry global.`,
        {
          project: wanted,
          knownProjects: known,
          fixHint:
            known.length > 0
              ? `Gunakan salah satu proyek terdaftar: ${known.join(', ')}, atau jalankan "ctx-fold setup" di folder proyek tersebut.`
              : 'Belum ada proyek terdaftar. Masuk ke folder proyek lalu jalankan "ctx-fold setup".',
        }
      );
    }
    const ws = openWorkspace({ dir: entry.memoryDir, space: space || entry.spaceId });
    return {
      dir: ws.root,
      space: ws.spaceId,
      source: 'project-flag',
      projectName: entry.name,
      ws,
    };
  }

  if (dir) {
    const canonDir = canonicalizePath(dir);
    const localSpace = readLocalSpaceId(canonDir);
    if (localSpace) {
      const ws = openWorkspace({ dir: canonDir, space: localSpace });
      return {
        dir: ws.root,
        space: ws.spaceId,
        source: 'local',
        projectName: null,
        ws,
      };
    }
    const reg = loadRegistry();
    const match = findRegistryMatchByDir(reg, canonDir);
    if (match) {
      const ws = openWorkspace({ dir: match.memoryDir, space: match.spaceId });
      return {
        dir: ws.root,
        space: ws.spaceId,
        source: 'registry',
        projectName: match.name,
        ws,
      };
    }
    const ws = openWorkspace({ dir: canonDir, space });
    return {
      dir: ws.root,
      space: ws.spaceId,
      source: 'explicit',
      projectName: null,
      ws,
    };
  }

  const reg = loadRegistry();
  const startDir = canonicalizePath(cwd);
  let cur = startDir;
  let stoppedAtGitRoot = null;

  for (;;) {
    const localSpace = readLocalSpaceId(cur);
    if (localSpace) {
      const ws = openWorkspace({ dir: cur, space: space || localSpace });
      return {
        dir: ws.root,
        space: ws.spaceId,
        source: 'local',
        projectName: null,
        ws,
      };
    }
    const match = findRegistryMatchByDir(reg, cur);
    if (match) {
      const ws = openWorkspace({ dir: match.memoryDir, space: space || match.spaceId });
      return {
        dir: ws.root,
        space: ws.spaceId,
        source: 'registry',
        projectName: match.name,
        ws,
      };
    }
    if (hasGitMarker(cur)) {
      stoppedAtGitRoot = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  throw new CtxFoldError(
    ERROR_CODES.RUANG_BELUM_DIINISIALISASI,
    stoppedAtGitRoot
      ? `Repositori Git "${stoppedAtGitRoot}" belum terhubung ke ruang ctx-fold (pencarian dihentikan pada batas .git agar tidak mewarisi memori induk).`
      : `Folder "${startDir}" belum terhubung ke ruang ctx-fold mana pun.`,
    {
      cwd: startDir,
      stoppedAtGitRoot,
      registryPath: getRegistryPath(),
      fixHint:
        'Jalankan "ctx-fold setup" di folder proyek ini (atau "ctx-fold setup --link <folder-memori>" untuk menautkan folder memori yang sudah ada).',
    }
  );
}
