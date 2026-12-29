// Operation: setup — plug-and-play onboarding for central vault (ctx-brain), existing memory folders, or local mode.
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { exclusiveCreateFileSync } from '../atomic.mjs';
import { INTERNAL_DIR_NAME, initWorkspace } from '../workspace.mjs';
import { parseDocMetadata } from '../utf8.mjs';
import {
  assertRegistryNoConflict,
  canonicalizePath,
  loadRegistry,
  readLocalSpaceId,
  registerProject,
  samePhysicalPath,
  sanitizeSpaceId,
  setDefaultVault,
  withRegistryLock,
} from '../resolvers/workspace-resolver.mjs';

function buildActiveScaffold(spaceId, projectLabel) {
  return [
    `# ${projectLabel}`,
    '',
    `Ruang = ${spaceId} · Revisi = 1 · Topik aktif = umum`,
    '',
    '**Tujuan** — Menyimpan keputusan, batasan, dan titik lanjut lintas sesi serta lintas model AI.',
    '',
    '**Batas** — Sesi hanya mencatat keputusan yang sudah disepakati. Jangan menghapus isi Batas lama tanpa penggantian eksplisit.',
    '',
    '**Yang berlaku** — ',
    '',
    '**Belum diputuskan** — ',
    '',
    '**Rujukan** — [Umum](topik/umum.md) revisi 0.',
    '',
  ].join('\n');
}

function buildTopicScaffold(spaceId, topicId = 'umum', title = 'Catatan Umum') {
  return [
    `# ${title}`,
    '',
    `Ruang = ${spaceId} · Topik = ${topicId} · Revisi = 0`,
    '',
  ].join('\n');
}

function inspectMemoryDirectory(memoryDir) {
  let configSpace = null;
  let hasConfig = false;
  let aktifSpace = null;
  let hasAktif = false;

  if (!fs.existsSync(memoryDir)) {
    return { exists: false, isEmpty: true, hasConfig, configSpace, hasAktif, aktifSpace };
  }

  const st = fs.statSync(memoryDir);
  if (!st.isDirectory()) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Jalur memori bukan direktori: ${memoryDir}`,
      { path: memoryDir }
    );
  }

  const entries = fs.readdirSync(memoryDir);
  const isEmpty = entries.length === 0;

  configSpace = readLocalSpaceId(memoryDir);
  hasConfig = configSpace !== null;

  const aktifPath = path.join(memoryDir, 'AKTIF.md');
  if (fs.existsSync(aktifPath)) {
    const ast = fs.statSync(aktifPath);
    if (ast.isFile()) {
      hasAktif = true;
      const meta = parseDocMetadata(fs.readFileSync(aktifPath, 'utf8'));
      if (meta && meta.space) {
        aktifSpace = meta.space;
      }
    }
  }

  if (configSpace && aktifSpace && configSpace !== aktifSpace) {
    throw new CtxFoldError(
      ERROR_CODES.RUANG_TIDAK_COCOK,
      `Konflik ruang di "${memoryDir}": config.json menyatakan "${configSpace}", sedangkan AKTIF.md menyatakan "${aktifSpace}".`,
      {
        memoryDir,
        configSpace,
        aktifSpace,
        fixHint: 'Selaraskan header "Ruang = ..." di AKTIF.md dengan spaceId di .ctx-fold/config.json terlebih dahulu.',
      }
    );
  }

  return { exists: true, isEmpty, hasConfig, configSpace, hasAktif, aktifSpace };
}

function scaffoldIfMissing(memoryDir, spaceId, projectLabel) {
  const created = [];
  const aktifPath = path.join(memoryDir, 'AKTIF.md');
  if (!fs.existsSync(aktifPath)) {
    exclusiveCreateFileSync(aktifPath, buildActiveScaffold(spaceId, projectLabel));
    created.push('AKTIF.md');
  }
  const topikDir = path.join(memoryDir, 'topik');
  fs.mkdirSync(topikDir, { recursive: true });
  const existingTopics = fs
    .readdirSync(topikDir)
    .filter((f) => f.toLowerCase().endsWith('.md'));
  if (existingTopics.length === 0) {
    const umumPath = path.join(topikDir, 'umum.md');
    exclusiveCreateFileSync(umumPath, buildTopicScaffold(spaceId, 'umum', 'Catatan Umum'));
    created.push('topik/umum.md');
  }
  return created;
}

export function opSetup({
  vault = null,
  link = null,
  local = false,
  name = null,
  space = null,
  cwd = process.cwd(),
  allowArchive = true,
} = {}) {
  const modeFlags = [
    local ? '--local' : null,
    link ? '--link' : null,
    vault ? '--vault' : null,
  ].filter(Boolean);
  if (modeFlags.length > 1) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Kombinasi mode setup ambigu: ${modeFlags.join(' + ')}. Pilih tepat satu mode.`,
      {
        modes: modeFlags,
        fixHint: 'Gunakan hanya salah satu: "--vault <folder>", "--link <folder-memori>", "--local", atau "ctx-fold setup" tanpa flag mode.',
      }
    );
  }

  if (vault && !name && !space) {
    const saved = setDefaultVault(vault);
    return {
      ok: true,
      status: 'BRANKAS_DISIMPAN',
      defaultVault: saved.defaultVault,
      registryPath: saved.registryPath,
      nextStep: 'Masuk ke folder proyek lalu jalankan "ctx-fold setup" (atau "ctx-fold setup --link <folder-memori-lama>").',
    };
  }

  const absCwd = canonicalizePath(cwd);
  const projectLabel = name ? String(name).trim() : path.basename(absCwd);
  const projectName = sanitizeSpaceId(projectLabel);
  const requestedSpace = space ? sanitizeSpaceId(space) : null;

  if (vault) {
    if (typeof vault !== 'string' || vault.trim() === '') {
      throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Path brankas (--vault) tidak boleh kosong.');
    }
    const checkVault = path.resolve(vault.trim());
    if (fs.existsSync(checkVault) && !fs.statSync(checkVault).isDirectory()) {
      throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, `Path brankas (--vault) bukan direktori: ${checkVault}`);
    }
  }

  const runSetup = () => {
    const reg = loadRegistry();
    const effectiveVault = vault ? path.resolve(vault.trim()) : reg.defaultVault;

    let mode = 'vault';
    let memoryDir;
    if (local) {
      mode = 'local';
      memoryDir = absCwd;
    } else if (link) {
      mode = 'link';
      if (typeof link !== 'string' || link.trim() === '') {
        throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Path tautan (--link) tidak boleh kosong.');
      }
      memoryDir = canonicalizePath(link.trim());
      if (!fs.existsSync(memoryDir)) {
        throw new CtxFoldError(
          ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
          `Folder memori untuk --link tidak ditemukan: ${memoryDir}`,
          {
            path: memoryDir,
            fixHint: 'Periksa kembali path folder memori lama Anda, atau jalankan "ctx-fold setup" (tanpa --link) untuk membuat ruang baru di brankas pusat.',
          }
        );
      }
    } else if (effectiveVault) {
      mode = 'vault';
      memoryDir = path.join(effectiveVault, projectName);
    } else {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        'Brankas otak pusat belum diatur.',
        {
          fixHint:
            'Jalankan sekali: ctx-fold setup --vault "D:\\path\\ke\\ctx-brain" — atau gunakan "ctx-fold setup --local" untuk menyimpan memori di dalam folder proyek ini.',
        }
      );
    }

    const info = inspectMemoryDirectory(memoryDir);

    if (mode === 'link') {
      const hasValidEvidence = info.hasConfig || (info.hasAktif && info.aktifSpace !== null);
      if (info.isEmpty || !hasValidEvidence) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Folder "${memoryDir}" tidak memiliki bukti memori ctx-fold yang sah (.ctx-fold/config.json atau AKTIF.md dengan header "Ruang = ...").`,
          {
            path: memoryDir,
            fixHint: 'Pastikan --link menunjuk ke folder memori lama yang berisi AKTIF.md valid atau .ctx-fold/config.json.',
          }
        );
      }
    }

    const existingSpace = info.configSpace || info.aktifSpace || null;
    if (requestedSpace && existingSpace && requestedSpace !== existingSpace) {
      throw new CtxFoldError(
        ERROR_CODES.RUANG_TIDAK_COCOK,
        `Flag --space "${requestedSpace}" bertentangan dengan ruang yang sudah ada "${existingSpace}" di "${memoryDir}".`,
        {
          memoryDir,
          requestedSpace,
          existingSpace,
          fixHint: `Hapus flag --space agar memakai "${existingSpace}", atau gunakan folder memori terpisah.`,
        }
      );
    }

    const spaceId = requestedSpace || existingSpace || projectName;

    if (!local) {
      assertRegistryNoConflict(reg, {
        cleanName: projectName,
        realProject: absCwd,
        realMemory: memoryDir,
      });

      if (mode === 'vault' && info.exists && !info.isEmpty) {
        const existingEntry = reg.projects[projectName];
        const ownedByThisProject =
          existingEntry &&
          existingEntry.projectDir &&
          samePhysicalPath(existingEntry.projectDir, absCwd) &&
          existingEntry.memoryDir &&
          samePhysicalPath(existingEntry.memoryDir, memoryDir);
        if (!ownedByThisProject) {
          throw new CtxFoldError(
            ERROR_CODES.KONFLIK_ID,
            `Folder brankas "${memoryDir}" sudah ada isinya tetapi tidak terdaftar untuk proyek ini (${absCwd}).`,
            {
              projectName,
              memoryDir,
              fixHint: `Jika folder tersebut memang memori proyek ini, tautkan secara eksplisit dengan: ctx-fold setup --link "${memoryDir}" — atau pakai "--name <nama-unik>" untuk proyek baru.`,
            }
          );
        }
      }
    }

    if (vault) {
      setDefaultVault(vault, { _alreadyLocked: true });
    }
    if (mode === 'vault') {
      fs.mkdirSync(memoryDir, { recursive: true });
    }

    const cfgPath = path.join(memoryDir, INTERNAL_DIR_NAME, 'config.json');
    let initializedConfig = false;
    if (!fs.existsSync(cfgPath)) {
      initWorkspace({
        dir: memoryDir,
        space: spaceId,
        allowArchive: Boolean(allowArchive),
        allowWrite: true,
      });
      initializedConfig = true;
    }

    const createdFiles = scaffoldIfMissing(memoryDir, spaceId, projectLabel);

    let registryEntry = null;
    let registryPath = null;
    if (!local) {
      const registered = registerProject({
        name: projectName,
        projectDir: absCwd,
        memoryDir,
        spaceId,
        _alreadyLocked: true,
      });
      registryEntry = registered.entry;
      registryPath = registered.registryPath;
    }

    return {
      ok: true,
      status: 'SIAP_DIGUNAKAN',
      mode,
      projectName,
      space: spaceId,
      projectDir: absCwd,
      memoryDir: canonicalizePath(memoryDir),
      initializedConfig,
      createdFiles,
      registryEntry,
      registryPath,
    };
  };

  return local ? runSetup() : withRegistryLock(runSetup);
}
