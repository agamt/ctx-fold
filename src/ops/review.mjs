// Operation 8: review — save immutable task-scoped reviews, inspect saved reviews, verify 9-tuple reuse,
// and advance shared baseline bound to verified workspace state & validated active boundaries.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import {
  atomicWriteJsonSync,
  exclusiveCreateJsonSync,
  listPendingTransactions,
  withWriterLock,
} from '../atomic.mjs';
import {
  assertFileSpaceHeader,
  getArchivePaths,
  isWithinDir,
  openWorkspace,
  scanWorkspaceFiles,
  toPosixRel,
} from '../workspace.mjs';
import { parseDocMetadata, sha256Bytes, sha256Text } from '../utf8.mjs';

export const VALID_VERDICTS = new Set([
  'LAYAK',
  'TERHALANG',
  'BELUM_PASTI',
  'TIDAK_TERKAIT',
]);

const VALID_REVIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateReviewId(id) {
  if (typeof id !== 'string' || !VALID_REVIEW_ID_RE.test(id) || id.includes('..')) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `ID tinjauan tidak sah: "${id}". Gunakan satu segmen alfanumerik (A-Z, a-z, 0-9, ., _, -) tanpa "/" atau "..".`,
      { reviewId: id }
    );
  }
  return id;
}

function resolveConfinedReviewFile(ws, subdir, reviewId) {
  validateReviewId(reviewId);
  const baseDir = path.join(ws.internalDir, 'reviews', subdir);
  fs.mkdirSync(baseDir, { recursive: true });
  const realBase = fs.realpathSync(baseDir);
  if (!isWithinDir(ws.internalDir, realBase)) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Direktori tinjauan "${subdir}" mengarah ke luar penyimpanan internal.`
    );
  }
  const targetPath = path.join(realBase, `${reviewId}.json`);
  if (!isWithinDir(realBase, targetPath) || path.dirname(targetPath) !== realBase) {
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Jalur tinjauan keluar dari direktori "${subdir}": ${reviewId}`
    );
  }
  // Reject symlinks at target file path
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Tautan simbolik pada berkas tinjauan ditolak: ${reviewId}`
      );
    }
  } catch (err) {
    if (err instanceof CtxFoldError) throw err;
    if (err.code !== 'ENOENT') throw err;
  }
  return { baseDir: realBase, targetPath };
}

/**
 * Domain-separated digest binding space, policy, baseline, inventory, and active batas block.
 * Issued ONLY by a completed `changes` call (`coverageStatus === 'LENGKAP'`) and never in error payloads.
 */
export function computeReviewStateDigest({
  spaceId,
  policyVersion,
  baselineId,
  baselineRecordSha256,
  inventorySha256,
  batasBlockSha256,
}) {
  return sha256Text(
    'CTX_FOLD_SHARED_COMMIT_V1:' +
      JSON.stringify({
        spaceId: spaceId || null,
        policyVersion: policyVersion || 1,
        baselineId: baselineId || null,
        baselineRecordSha256: baselineRecordSha256 || null,
        inventorySha256: inventorySha256 || null,
        batasBlockSha256: batasBlockSha256 || null,
        completedQueue: true,
      })
  );
}

export function loadSharedBaseline(ws, baselineId = null) {
  const reviewsDir = path.join(ws.internalDir, 'reviews');
  let targetPath;
  if (baselineId) {
    validateReviewId(baselineId);
    targetPath = path.join(reviewsDir, 'shared', `${baselineId}.json`);
  } else {
    targetPath = path.join(reviewsDir, 'shared-latest.json');
  }
  if (!fs.existsSync(targetPath)) {
    return null;
  }
  const raw = fs.readFileSync(targetPath);
  const parsed = JSON.parse(raw.toString('utf8'));
  if (!parsed.recordSha256) {
    parsed.recordSha256 = sha256Bytes(raw);
  }
  return parsed;
}

export function loadTaskReview(ws, reviewId) {
  validateReviewId(reviewId);
  const taskPath = path.join(ws.internalDir, 'reviews', 'tasks', `${reviewId}.json`);
  if (!fs.existsSync(taskPath)) {
    throw new CtxFoldError(
      ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
      `Tinjauan tugas "${reviewId}" tidak ditemukan di ruang "${ws.spaceId}".`
    );
  }
  return JSON.parse(fs.readFileSync(taskPath, 'utf8'));
}

/**
 * Scan workspace once, reading each allowed file at most once.
 */
export function buildCurrentInventory(ws, metrics = null) {
  const scan = scanWorkspaceFiles(ws);
  const inventory = {};
  const failed = [...scan.failed];
  const fileBuffers = new Map();

  for (const file of scan.files) {
    if (metrics) metrics.addScanned();
    let buf;
    try {
      buf = fs.readFileSync(file.realPath);
    } catch (err) {
      if (metrics) metrics.addFailed();
      failed.push({
        path: file.relPath,
        code: ERROR_CODES.AKSES_DITOLAK,
        reason: err.code || err.message,
      });
      continue;
    }
    if (metrics) metrics.addDiskRead(buf.length);

    let meta = null;
    try {
      meta = assertFileSpaceHeader(ws, file.relPath, buf);
    } catch (err) {
      if (metrics) metrics.addFailed();
      failed.push({
        path: file.relPath,
        code: err.code || ERROR_CODES.RUANG_TIDAK_COCOK,
        reason: err.message,
      });
      continue;
    }

    const sha256 = sha256Bytes(buf);
    const archivePaths = getArchivePaths(ws, sha256);
    const archived = fs.existsSync(archivePaths.binPath) && fs.existsSync(archivePaths.metaPath);

    inventory[file.relPath] = {
      sha256,
      revision: meta ? meta.revision : null,
      bytes: buf.length,
      archived,
    };
    fileBuffers.set(file.relPath, { buf, meta, sha256 });
  }

  const canonicalEntries = Object.keys(inventory)
    .sort()
    .map((p) => `${p}:${inventory[p].sha256}`);
  const inventorySha256 = sha256Text(canonicalEntries.join('\n'));

  const activeBoardPath = ws.config.activeBoard || 'AKTIF.md';
  let batasBlock = null;
  let batasBlockSha256 = null;
  let batasRefs = [];
  let activeBoardPresent = false;
  let activeBoardVersion = null;
  let activeBoardRevision = null;

  const activeEntry = fileBuffers.get(activeBoardPath);
  if (activeEntry) {
    activeBoardPresent = true;
    activeBoardVersion = activeEntry.sha256;
    const meta = activeEntry.meta || parseDocMetadata(activeEntry.buf.toString('utf8'));
    activeBoardRevision = meta.revision;
    batasBlock = meta.batasBlock;
    batasBlockSha256 = meta.batasBlockSha256;
    batasRefs = meta.batasRefs || [];
  }

  return {
    inventory,
    inventorySha256,
    fileBuffers,
    failed,
    skipped: scan.skipped,
    activeBoard: {
      path: activeBoardPath,
      present: activeBoardPresent,
      version: activeBoardVersion,
      revision: activeBoardRevision,
      batasBlock,
      batasBlockSha256,
      batasRefs,
    },
  };
}

/**
 * Split a markdown reference like `catatan.md#n2` into `{ source: 'catatan.md', fragment: 'n2' }`,
 * normalizing relative to `baseFilePath` (e.g. `AKTIF.md`).
 */
export function splitRefPathAndFragment(rawTarget, baseFilePath = 'AKTIF.md') {
  const str = String(rawTarget || '').trim();
  const hashIdx = str.indexOf('#');
  const rawPath = hashIdx >= 0 ? str.slice(0, hashIdx).trim() : str;
  const fragment = hashIdx >= 0 ? str.slice(hashIdx + 1).trim() || null : null;

  if (!rawPath) {
    return { source: toPosixRel(baseFilePath), fragment };
  }
  const baseDir = path.posix.dirname(toPosixRel(baseFilePath));
  const joined = baseDir === '.' ? rawPath.replace(/\\/g, '/') : path.posix.join(baseDir, rawPath.replace(/\\/g, '/'));
  const normalized = path.posix.normalize(joined).replace(/^\.\//, '');
  return { source: normalized, fragment };
}

function parseEvidenceSpecs(evidenceInput) {
  if (!evidenceInput) return [];
  const items = Array.isArray(evidenceInput)
    ? evidenceInput
    : String(evidenceInput)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  return items.map((item) => {
    if (typeof item === 'object' && item !== null) {
      const parsed = splitRefPathAndFragment(item.path || '', '');
      return {
        path: parsed.source,
        fragment: parsed.fragment,
        version: item.version ? String(item.version).toLowerCase() : null,
        note: item.note || null,
      };
    }
    const str = String(item);
    const atIdx = str.lastIndexOf('@');
    if (atIdx > 0) {
      const parsed = splitRefPathAndFragment(str.slice(0, atIdx), '');
      return {
        path: parsed.source,
        fragment: parsed.fragment,
        version: str.slice(atIdx + 1).trim().toLowerCase(),
        note: null,
      };
    }
    const parsed = splitRefPathAndFragment(str, '');
    return {
      path: parsed.source,
      fragment: parsed.fragment,
      version: null,
      note: null,
    };
  });
}

function cleanStr(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * Identical normalization for task/action scope on both save and --check-reuse.
 */
function normalizeScopeFields({ actor, task, action, target, evalTime, evaluatorVersion }) {
  const normTask = cleanStr(task);
  const normActionExplicit = cleanStr(action);
  return {
    actor: cleanStr(actor),
    task: normTask,
    action: normActionExplicit ?? normTask,
    actionExplicit: normActionExplicit,
    target: cleanStr(target),
    evalTime: cleanStr(evalTime),
    evaluatorVersion: cleanStr(evaluatorVersion),
  };
}

function makeReviewId(mode) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = randomBytes(3).toString('hex');
  return `${mode === 'shared' ? 'acuan' : 'tugas'}-${stamp}-${suffix}`;
}

function semanticReviewDigest(record) {
  if (record.mode === 'shared') {
    return sha256Text(
      JSON.stringify({
        mode: 'shared',
        spaceId: record.spaceId,
        policyVersion: record.policyVersion,
        allowedRoots: record.allowedRoots,
        verdict: record.verdict,
        authority: record.authority,
        note: record.note,
        evidence: record.evidence,
        inventorySha256: record.inventorySha256,
        batasBlockSha256: record.batasBlockSha256,
        batasAktif: record.batasAktif,
        closedBatas: record.closedBatas || [],
      })
    );
  }
  return sha256Text(
    JSON.stringify({
      mode: 'task',
      task: record.task,
      spaceId: record.spaceId,
      baselineId: record.baselineId,
      baselineRecordSha256: record.baselineRecordSha256,
      policyVersion: record.policyVersion,
      verdict: record.verdict,
      authority: record.authority,
      note: record.note,
      evidence: record.evidence,
      reuseKey: record.reuseKey,
      batasBlockSha256: record.batasBlockSha256,
      batasAktif: record.batasAktif,
    })
  );
}

/**
 * Validate & normalize batasAktif entries against current workspace inventory (Finding #7).
 */
function buildValidatedBatasAktif(snapshot, batasAktifInput) {
  const result = [];
  if (Array.isArray(batasAktifInput)) {
    for (let idx = 0; idx < batasAktifInput.length; idx++) {
      const b = batasAktifInput[idx];
      if (!b || typeof b !== 'object') {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Entri batasAktif ke-${idx + 1} harus berupa objek.`
        );
      }
      const rawSource = b.source || snapshot.activeBoard.path;
      const { source, fragment } = splitRefPathAndFragment(rawSource, snapshot.activeBoard.path);
      const invEntry = snapshot.inventory[source];
      if (!invEntry) {
        throw new CtxFoldError(
          ERROR_CODES.VERSI_BERUBAH,
          `Sumber batas "${source}" pada batasAktif "${b.id || idx + 1}" tidak ditemukan dalam inventaris ruang aktif.`,
          { batasId: b.id || `B-${idx + 1}`, source }
        );
      }
      if (b.version !== undefined && b.version !== null && String(b.version).trim() !== '') {
        const expectedVer = String(b.version).trim().toLowerCase();
        if (expectedVer !== invEntry.sha256) {
          throw new CtxFoldError(
            ERROR_CODES.VERSI_BERUBAH,
            `Versi sumber batas "${source}" tidak cocok dengan inventaris terkini (diberikan ${expectedVer}, kini ${invEntry.sha256}).`,
            { batasId: b.id || `B-${idx + 1}`, source, expectedVersion: expectedVer, actualVersion: invEntry.sha256 }
          );
        }
      }
      result.push({
        id: cleanStr(b.id) || `B-${idx + 1}`,
        source,
        fragment: cleanStr(b.fragment) || fragment,
        version: invEntry.sha256,
        scope: cleanStr(b.scope) || 'Umum',
        statusAtReview: cleanStr(b.statusAtReview) || 'AKTIF',
        terminationEvidence: cleanStr(b.terminationEvidence) || 'Belum ditetapkan',
      });
    }
    return result;
  }

  // Auto-extract from activeBoard Batas block, resolving each link's REAL target file & SHA-256!
  const seenKeys = new Set();
  for (let idx = 0; idx < snapshot.activeBoard.batasRefs.length; idx++) {
    const ref = snapshot.activeBoard.batasRefs[idx];
    if (ref.target) {
      const { source, fragment } = splitRefPathAndFragment(ref.target, snapshot.activeBoard.path);
      const invEntry = snapshot.inventory[source];
      const id = cleanStr(ref.label) || cleanStr(fragment?.toUpperCase()) || `REF-${idx + 1}`;
      const key = `${id}|${source}|${fragment || ''}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      result.push({
        id,
        source,
        fragment,
        version: invEntry ? invEntry.sha256 : null,
        sourceMissing: !invEntry,
        needsAttention: !invEntry,
        scope: ref.label || 'Batas pada papan aktif',
        statusAtReview: invEntry ? 'AKTIF' : 'SUMBER_HILANG_PERLU_PERIKSA',
        terminationEvidence: 'Periksa sumber rujukan asli',
      });
    } else if (ref.id) {
      // Skip bare ID if already covered by an explicit markdown link mentioning that same ID
      const alreadyLinked = result.some(
        (r) =>
          r.id.toUpperCase() === ref.id.toUpperCase() ||
          (r.fragment && r.fragment.toUpperCase() === ref.id.toUpperCase())
      );
      if (alreadyLinked) continue;
      const key = `${ref.id}|${snapshot.activeBoard.path}|`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      result.push({
        id: ref.id,
        source: snapshot.activeBoard.path,
        fragment: null,
        version: snapshot.activeBoard.version,
        scope: 'Batas pada papan aktif',
        statusAtReview: 'AKTIF',
        terminationEvidence: 'Periksa sumber rujukan asli',
      });
    }
  }
  return result;
}

export function opReview({
  dir,
  space,
  mode = 'task',
  id = null,
  task = null,
  verdict = 'BELUM_PASTI',
  authority = 'Hanya menilai',
  evidence = [],
  batasAktif = null,
  closeBatas = null,
  actor = null,
  action = null,
  target = null,
  evalTime = null,
  evaluatorVersion = 'ctx-fold-0.8',
  expectedBaseline = null,
  expectedInventory = null,
  expectedState = null,
  handledAllChanges = false,
  note = null,
  checkReuse = null,
  inspect = null,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('review', ws.spaceId);

  // Branch 0: Read-only inspection of a saved review record (separate from reuse proof!)
  if (inspect) {
    validateReviewId(inspect);
    let record = null;
    if (mode === 'shared') {
      record = loadSharedBaseline(ws, inspect);
    } else {
      const taskPath = path.join(ws.internalDir, 'reviews', 'tasks', `${inspect}.json`);
      if (fs.existsSync(taskPath)) {
        record = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
      } else {
        record = loadSharedBaseline(ws, inspect);
      }
    }
    if (!record) {
      throw new CtxFoldError(
        ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
        `Catatan tinjauan "${inspect}" tidak ditemukan di ruang "${ws.spaceId}".`
      );
    }
    return metrics.finalize(
      {
        ok: true,
        status: 'TINJAUAN_DITEMUKAN',
        space: ws.spaceId,
        inspectMode: true,
        review: record,
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  }

  // Branch A: Read-only strict 9-tuple reuse verification (Finding #3 & #6)
  if (checkReuse) {
    const saved = loadTaskReview(ws, checkReuse);
    const snapshot = buildCurrentInventory(ws, metrics);
    const currentBaseline = loadSharedBaseline(ws);
    const currentBaselineId = currentBaseline ? currentBaseline.reviewId : null;
    const currentBaselineRecordSha256 = currentBaseline ? currentBaseline.recordSha256 : null;

    const req = normalizeScopeFields({
      actor,
      task,
      action,
      target,
      evalTime,
      evaluatorVersion,
    });

    const missingFields = [];
    const mismatchedFields = [];

    // 1. Check required 9-tuple completeness on BOTH saved review AND caller check request!
    // P1 #6 fix: baselineId & baselineRecordSha256 MUST exist (cannot reuse before initial shared baseline!)
    const requiredSavedFields = [
      'spaceId',
      'policyVersion',
      'baselineId',
      'baselineRecordSha256',
      'inventorySha256',
      'actor',
      'action',
      'target',
      'evalTime',
      'evaluatorVersion',
    ];
    for (const f of requiredSavedFields) {
      if (saved.reuseKey?.[f] === null || saved.reuseKey?.[f] === undefined || saved.reuseKey?.[f] === '') {
        missingFields.push(`saved.${f}`);
      }
    }
    if (!currentBaselineId) missingFields.push('current.baselineId');
    if (!currentBaselineRecordSha256) missingFields.push('current.baselineRecordSha256');
    const requiredReqFields = ['actor', 'action', 'target', 'evalTime', 'evaluatorVersion'];
    for (const f of requiredReqFields) {
      if (req[f] === null || req[f] === undefined || req[f] === '') {
        missingFields.push(`request.${f}`);
      }
    }

    // 2. Compare all 9 dimensions + immutable baselineRecordSha256 + task/action consistency
    const checks = {
      spaceId: saved.reuseKey?.spaceId === ws.spaceId,
      policyVersion: saved.reuseKey?.policyVersion === ws.policyVersion,
      baselineId: currentBaselineId !== null && saved.reuseKey?.baselineId === currentBaselineId,
      baselineRecordSha256:
        currentBaselineRecordSha256 !== null &&
        saved.reuseKey?.baselineRecordSha256 === currentBaselineRecordSha256,
      inventorySha256: saved.reuseKey?.inventorySha256 === snapshot.inventorySha256,
      actor: req.actor !== null && saved.reuseKey?.actor === req.actor,
      action: req.action !== null && saved.reuseKey?.action === req.action,
      target: req.target !== null && saved.reuseKey?.target === req.target,
      evalTime: req.evalTime !== null && saved.reuseKey?.evalTime === req.evalTime,
      evaluatorVersion:
        req.evaluatorVersion !== null &&
        saved.reuseKey?.evaluatorVersion === req.evaluatorVersion,
    };

    // Enforce task consistency whenever --task is passed on check (including conflicting --task + --action!)
    if (req.task !== null) {
      const savedTask = cleanStr(saved.reuseKey?.task ?? saved.task);
      if (savedTask !== null && req.task !== savedTask) {
        checks.task = false;
      } else if (savedTask === null && req.actionExplicit !== null && req.task !== req.actionExplicit) {
        checks.task = false;
      }
    }

    for (const [field, ok] of Object.entries(checks)) {
      if (!ok) mismatchedFields.push(field);
    }

    const reusable =
      missingFields.length === 0 &&
      mismatchedFields.length === 0 &&
      snapshot.failed.length === 0 &&
      saved.verdict === 'TIDAK_TERKAIT';

    return metrics.finalize(
      {
        ok: true,
        status: reusable ? 'DAPAT_DIPAKAI_ULANG' : 'PERLU_PERIKSA_ULANG',
        space: ws.spaceId,
        checkedReviewId: checkReuse,
        savedVerdict: saved.verdict,
        reusable,
        missingFields,
        mismatchedFields,
        unreadableCount: snapshot.failed.length,
        currentBaselineId,
        currentBaselineRecordSha256,
        currentInventorySha256: snapshot.inventorySha256,
        savedReuseKey: saved.reuseKey,
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  }

  // Validate mode & verdict
  if (mode !== 'task' && mode !== 'shared') {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Mode review harus "task" atau "shared" (diterima: "${mode}").`
    );
  }
  if (!VALID_VERDICTS.has(verdict)) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Putusan tidak sah: "${verdict}". Gunakan salah satu: LAYAK, TERHALANG, BELUM_PASTI, TIDAK_TERKAIT.`
    );
  }
  if (id !== null && id !== undefined) {
    validateReviewId(id);
  }

  if (mode === 'shared' && !ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Tidak dapat memperbarui acuan bersama pada ruang "${ws.spaceId}" karena izin tulis nonaktif (allowWrite=false).`
    );
  }

  const evidenceSpecs = parseEvidenceSpecs(evidence);

  const executeReview = () => {
    const snapshot = buildCurrentInventory(ws, metrics);
    const currentShared = loadSharedBaseline(ws);

    // Verify all explicitly cited evidence versions match current disk bytes BEFORE writing
    const verifiedEvidence = [];
    for (const ev of evidenceSpecs) {
      const currentItem = snapshot.inventory[ev.path];
      if (!currentItem) {
        throw new CtxFoldError(
          ERROR_CODES.VERSI_BERUBAH,
          `Bukti "${ev.path}" tidak ditemukan di ruang aktif saat verifikasi pra-simpan.`,
          { path: ev.path }
        );
      }
      if (ev.version && currentItem.sha256 !== ev.version) {
        throw new CtxFoldError(
          ERROR_CODES.VERSI_BERUBAH,
          `Versi bukti "${ev.path}" berubah sebelum tinjauan disimpan (diharapkan ${ev.version}, kini ${currentItem.sha256}).`,
          { path: ev.path, expectedVersion: ev.version, actualVersion: currentItem.sha256 }
        );
      }
      verifiedEvidence.push({
        path: ev.path,
        fragment: ev.fragment || null,
        version: currentItem.sha256,
        revision: currentItem.revision,
        note: ev.note,
      });
    }

    // Validate & build batasAktif with real target SHA-256 (Finding #7)
    let normalizedBatas = buildValidatedBatasAktif(snapshot, batasAktif);

    const checkedAt = new Date().toISOString();
    const reviewId = id || makeReviewId(mode);
    validateReviewId(reviewId);

    if (mode === 'shared') {
      // Optimistic concurrency check on shared baseline
      if (expectedBaseline !== null && expectedBaseline !== undefined) {
        const currentId = currentShared ? currentShared.reviewId : null;
        if (currentId !== expectedBaseline) {
          throw new CtxFoldError(
            ERROR_CODES.KONFLIK_REVISI,
            `Acuan bersama telah maju (diharapkan "${expectedBaseline}", kini "${currentId}"). Periksa perubahan terlebih dahulu.`,
            { expectedBaseline, actualBaseline: currentId }
          );
        }
      }

      // Refuse to advance shared baseline if any unfinished/conflict record transaction exists
      const pendingTx = listPendingTransactions(ws.internalDir);
      if (pendingTx.length > 0) {
        throw new CtxFoldError(
          ERROR_CODES.TRANSAKSI_TERTUNDA,
          `Ada ${pendingTx.length} transaksi record yang belum selesai atau konflik. Pulihkan transaksi sebelum memperbarui acuan bersama.`,
          { pendingTransactions: pendingTx.map((t) => ({ txId: t.txId, status: t.status })) }
        );
      }

      // Refuse to advance shared baseline if any file in scope is unreadable
      if (snapshot.failed.length > 0) {
        throw new CtxFoldError(
          ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,
          `Acuan bersama tidak dapat diperbarui karena ${snapshot.failed.length} berkas gagal dibaca.`,
          { unreadableFiles: snapshot.failed }
        );
      }

      const currentStateDigest = computeReviewStateDigest({
        spaceId: ws.spaceId,
        policyVersion: ws.policyVersion,
        baselineId: currentShared ? currentShared.reviewId : null,
        baselineRecordSha256: currentShared ? currentShared.recordSha256 : null,
        inventorySha256: snapshot.inventorySha256,
        batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
      });

      // Finding #4 fix: bind shared commit to observed inventory/state digest so unseen changes cannot be swallowed!
      const hasChanges = currentShared
        ? currentShared.inventorySha256 !== snapshot.inventorySha256 ||
          currentShared.policyVersion !== ws.policyVersion ||
          currentShared.batasBlockSha256 !== snapshot.activeBoard.batasBlockSha256
        : false;

      if (expectedInventory !== null && expectedInventory !== undefined) {
        const expInv = String(expectedInventory).trim().toLowerCase();
        if (expInv !== snapshot.inventorySha256) {
          const unseenChanges = currentShared
            ? diffInventoryPaths(currentShared.inventory || {}, snapshot.inventory)
            : Object.keys(snapshot.inventory).sort();
          throw new CtxFoldError(
            ERROR_CODES.VERSI_BERUBAH,
            'Inventaris ruang berubah sejak changes terakhir dilihat. Jalankan changes ulang sebelum memajukan acuan bersama agar perubahan baru tidak terserap diam-diam.',
            {
              expectedInventorySha256: expInv,
              actualInventorySha256: snapshot.inventorySha256,
              unseenChanges,
            }
          );
        }
      }

      if (expectedState !== null && expectedState !== undefined) {
        const expSt = String(expectedState).trim().toLowerCase();
        if (expSt !== currentStateDigest) {
          const unseenChanges = currentShared
            ? diffInventoryPaths(currentShared.inventory || {}, snapshot.inventory)
            : Object.keys(snapshot.inventory).sort();
          // P0 #2 fix: NEVER emit currentStateDigest in error responses!
          throw new CtxFoldError(
            ERROR_CODES.VERSI_BERUBAH,
            'Identitas status tinjauan (reviewStateDigest) tidak cocok atau berubah sejak changes lengkap terakhir. Jalankan changes ulang hingga LENGKAP untuk memeriksa perubahan baru.',
            {
              expectedStateDigest: expSt,
              unseenChanges,
            }
          );
        }
      }

      if (currentShared && hasChanges) {
        if (!handledAllChanges) {
          throw new CtxFoldError(
            ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,
            'Ada perubahan ruang sejak acuan bersama sebelumnya. Pastikan seluruh halaman changes telah selesai (LENGKAP) lalu sertakan --handled-all-changes beserta --expected-state, atau gunakan --mode task.',
            {
              previousBaseline: currentShared.reviewId,
            }
          );
        }
        // P0 #2 fix: raw --expected-inventory NEVER proves all paginated pages were read! Require --expected-state!
        if (expectedState === null || expectedState === undefined || String(expectedState).trim() === '') {
          throw new CtxFoldError(
            ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,
            'Memajukan acuan bersama dengan --handled-all-changes wajib menyertakan --expected-state (reviewStateDigest) dari halaman terakhir changes yang berstatus LENGKAP. Sidik inventaris mentah (--expected-inventory) saja tidak membuktikan seluruh antrean halaman telah dibaca.',
            {
              previousBaseline: currentShared.reviewId,
            }
          );
        }
      }

      // P0 #3 & Finding #7 fix: validate --close-batas, check missing sources, and compare full (id + source + fragment) identity!
      const closedBatas = [];
      const closedIds = new Set();
      if (Array.isArray(closeBatas)) {
        for (const cb of closeBatas) {
          if (!cb || !cleanStr(cb.id) || !cleanStr(cb.reason) || !cleanStr(cb.evidence)) {
            throw new CtxFoldError(
              ERROR_CODES.ARGUMEN_TIDAK_SAH,
              'Setiap entri --close-batas wajib memuat { id, reason, evidence }.'
            );
          }
          const evSpec = parseEvidenceSpecs([cb.evidence])[0];
          const invItem = snapshot.inventory[evSpec.path];
          if (!invItem || (evSpec.version && invItem.sha256 !== evSpec.version)) {
            throw new CtxFoldError(
              ERROR_CODES.VERSI_BERUBAH,
              `Bukti penutupan batas "${cb.id}" (${cb.evidence}) tidak ditemukan atau versinya berubah.`,
              { batasId: cb.id, evidence: cb.evidence }
            );
          }
          closedIds.add(cleanStr(cb.id).toUpperCase());
          closedBatas.push({
            id: cleanStr(cb.id),
            reason: cleanStr(cb.reason),
            evidencePath: evSpec.path,
            evidenceFragment: evSpec.fragment,
            evidenceVersion: invItem.sha256,
            closedAt: checkedAt,
          });
        }
      }

      // Check newly extracted batasAktif entries with missing authoritative sources!
      const missingSourceBatas = normalizedBatas.filter((b) => b.sourceMissing || !b.version);
      if (missingSourceBatas.length > 0 && verdict === 'LAYAK') {
        throw new CtxFoldError(
          ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,
          `Sumber rujukan batas tidak ditemukan (${missingSourceBatas.map((b) => `${b.id}:${b.source}`).join(', ')}). Tidak boleh memajukan acuan sebagai LAYAK tanpa memulihkan sumber atau menutupnya lewat --close-batas.`,
          { missingSourceBatas }
        );
      }

      const carriedForwardBatas = [];
      if (currentShared && Array.isArray(currentShared.batasAktif)) {
        for (const prev of currentShared.batasAktif) {
          const prevStatus = String(prev.statusAtReview || 'AKTIF').toUpperCase();
          const isOpenPrev =
            prevStatus.startsWith('AKTIF') ||
            prevStatus.includes('HILANG') ||
            prevStatus.includes('BERUBAH') ||
            prev.carriedForward ||
            prev.needsAttention;
          if (!isOpenPrev) continue;
          const pid = String(prev.id).toUpperCase();
          if (closedIds.has(pid)) continue;

          // Match by FULL identity: id + source + fragment + source still exists in inventory!
          const exactMatch = normalizedBatas.find(
            (cur) =>
              String(cur.id).toUpperCase() === pid &&
              cur.source === prev.source &&
              (cur.fragment || null) === (prev.fragment || null) &&
              !cur.sourceMissing &&
              cur.version !== null
          );

          if (exactMatch) {
            if (prev.version && exactMatch.version !== prev.version) {
              exactMatch.previousVersion = prev.version;
            }
            continue;
          }

          // Check why full identity did not match: source missing vs source/fragment changed vs deleted from board!
          const prevSourceStillExists = Boolean(prev.source && snapshot.inventory[prev.source]);
          const sameIdDifferentSource = normalizedBatas.find(
            (cur) => String(cur.id).toUpperCase() === pid
          );

          let reasonStatus = 'AKTIF_TERBAWA_DARI_ACUAN_LAMA';
          if (!prevSourceStillExists) {
            reasonStatus = 'SUMBER_HILANG_PERLU_PERIKSA';
          } else if (sameIdDifferentSource) {
            reasonStatus = 'SUMBER_BERUBAH_TANPA_PENUTUPAN';
          }

          carriedForwardBatas.push({
            ...prev,
            statusAtReview: reasonStatus,
            sourceMissing: !prevSourceStillExists,
            needsAttention: true,
            carriedForward: true,
            carriedFromBaseline: currentShared.reviewId,
            ...(sameIdDifferentSource
              ? {
                  replacedAttempt: {
                    source: sameIdDifferentSource.source,
                    fragment: sameIdDifferentSource.fragment || null,
                  },
                }
              : {}),
          });
        }
      }

      if (carriedForwardBatas.length > 0 && verdict === 'LAYAK') {
        throw new CtxFoldError(
          ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,
          `Batas aktif sebelumnya (${carriedForwardBatas.map((b) => `${b.id}@${b.source}${b.fragment ? '#' + b.fragment : ''} [${b.statusAtReview}]`).join(', ')}) hilang, kehilangan sumber, atau berubah rujukan tanpa bukti penutupan --close-batas. Tidak boleh memajukan acuan sebagai LAYAK.`,
          { unclosedBatas: carriedForwardBatas }
        );
      }
      if (carriedForwardBatas.length > 0) {
        // Avoid duplicating an already-present missing-source entry with the same (id, source, fragment)
        const existingKeys = new Set(
          normalizedBatas.map((b) => `${String(b.id).toUpperCase()}|${b.source}|${b.fragment || ''}`)
        );
        for (const cf of carriedForwardBatas) {
          const key = `${String(cf.id).toUpperCase()}|${cf.source}|${cf.fragment || ''}`;
          if (!existingKeys.has(key)) {
            normalizedBatas.push(cf);
          } else {
            // Upgrade existing entry's metadata to preserve carriedForward & previous version
            const idx = normalizedBatas.findIndex(
              (b) => `${String(b.id).toUpperCase()}|${b.source}|${b.fragment || ''}` === key
            );
            if (idx >= 0) {
              normalizedBatas[idx] = { ...normalizedBatas[idx], ...cf };
            }
          }
        }
      }

      const archiveRefs = {};
      for (const [p, info] of Object.entries(snapshot.inventory)) {
        if (info.archived) archiveRefs[p] = info.sha256;
      }

      const sharedRecord = {
        schemaVersion: 2,
        reviewId,
        mode: 'shared',
        spaceId: ws.spaceId,
        previousBaselineId: currentShared ? currentShared.reviewId : null,
        previousBaselineRecordSha256: currentShared ? currentShared.recordSha256 : null,
        policyVersion: ws.policyVersion,
        allowedRoots: ws.config.allowedRoots,
        checkedAt,
        evaluatorVersion,
        verdict,
        authority,
        note,
        evidence: verifiedEvidence,
        inventory: snapshot.inventory,
        inventorySha256: snapshot.inventorySha256,
        archiveRefs,
        activeBoard: snapshot.activeBoard.path,
        activeBoardVersion: snapshot.activeBoard.version,
        activeBoardRevision: snapshot.activeBoard.revision,
        batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
        batasBlock: snapshot.activeBoard.batasBlock,
        batasAktif: normalizedBatas,
        closedBatas,
        carriedForwardBatasCount: carriedForwardBatas.length,
        disclaimer:
          'Sidik semata tidak membuktikan bahwa peninjau menemukan semua aturan.',
      };

      // Finding #6 fix: immutable shared review history (confined path, idempotent or KONFLIK_ID)
      const { targetPath } = resolveConfinedReviewFile(ws, 'shared', reviewId);
      if (fs.existsSync(targetPath)) {
        const existingRaw = fs.readFileSync(targetPath);
        metrics.addDiskRead(existingRaw.length);
        const existingRec = JSON.parse(existingRaw.toString('utf8'));
        if (semanticReviewDigest(existingRec) === semanticReviewDigest(sharedRecord)) {
          return metrics.finalize(
            {
              ok: true,
              status: 'IDEMPOTEN_TIDAK_DIUBAH',
              space: ws.spaceId,
              mode: 'shared',
              reviewId,
              recordSha256: existingRec.recordSha256 || sha256Bytes(existingRaw),
              sharedBaselineAdvanced: false,
              saved: false,
            },
            ws.internalDir,
            { allowLog: logMetrics && ws.config.allowWrite, pretty }
          );
        }
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_ID,
          `ID acuan bersama "${reviewId}" sudah ada dengan isi berbeda. Gunakan ID baru agar riwayat acuan tidak tertimpa.`,
          { reviewId, mode: 'shared' }
        );
      }

      const preHashText = JSON.stringify(sharedRecord, null, 2) + '\n';
      sharedRecord.recordSha256 = sha256Text(preHashText);

      const latestFile = path.join(ws.internalDir, 'reviews', 'shared-latest.json');
      metrics.addDerivedWrite(exclusiveCreateJsonSync(targetPath, sharedRecord));
      metrics.addDerivedWrite(atomicWriteJsonSync(latestFile, sharedRecord));

      return metrics.finalize(
        {
          ok: true,
          status: 'ACUAN_BERSAMA_DIPERBARUI',
          space: ws.spaceId,
          mode: 'shared',
          reviewId,
          recordSha256: sharedRecord.recordSha256,
          previousBaselineId: sharedRecord.previousBaselineId,
          sharedBaselineAdvanced: true,
          policyVersion: ws.policyVersion,
          checkedAt,
          fileCount: Object.keys(snapshot.inventory).length,
          inventorySha256: snapshot.inventorySha256,
          batasBlockSha256: sharedRecord.batasBlockSha256,
          batasAktifCount: normalizedBatas.length,
          carriedForwardBatasCount: carriedForwardBatas.length,
          verdict,
          authority,
          saved: true,
        },
        ws.internalDir,
        { allowLog: logMetrics && ws.config.allowWrite, pretty }
      );
    }

    // Mode === 'task': NEVER advances shared-latest.json!
    const normScope = normalizeScopeFields({
      actor,
      task,
      action,
      target,
      evalTime,
      evaluatorVersion,
    });

    const reuseKey = {
      spaceId: ws.spaceId,
      policyVersion: ws.policyVersion,
      baselineId: currentShared ? currentShared.reviewId : null,
      baselineRecordSha256: currentShared ? currentShared.recordSha256 : null,
      inventorySha256: snapshot.inventorySha256,
      actor: normScope.actor,
      task: normScope.task,
      action: normScope.action,
      target: normScope.target,
      evalTime: normScope.evalTime,
      evaluatorVersion: normScope.evaluatorVersion,
    };

    const taskRecord = {
      schemaVersion: 2,
      reviewId,
      mode: 'task',
      task: normScope.task || normScope.action || 'umum',
      spaceId: ws.spaceId,
      baselineId: reuseKey.baselineId,
      baselineRecordSha256: reuseKey.baselineRecordSha256,
      policyVersion: ws.policyVersion,
      checkedAt,
      verdict,
      authority,
      note,
      evidence: verifiedEvidence,
      reuseKey,
      batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
      batasAktif: normalizedBatas,
      sharedBaselineAdvanced: false,
      unreadableFiles: snapshot.failed,
    };

    let saved = false;
    if (ws.config.allowWrite) {
      const { targetPath } = resolveConfinedReviewFile(ws, 'tasks', reviewId);
      if (fs.existsSync(targetPath)) {
        const existingRaw = fs.readFileSync(targetPath);
        metrics.addDiskRead(existingRaw.length);
        const existingRec = JSON.parse(existingRaw.toString('utf8'));
        if (semanticReviewDigest(existingRec) === semanticReviewDigest(taskRecord)) {
          return metrics.finalize(
            {
              ok: true,
              status: 'IDEMPOTEN_TIDAK_DIUBAH',
              space: ws.spaceId,
              mode: 'task',
              reviewId,
              task: taskRecord.task,
              baselineId: taskRecord.baselineId,
              sharedBaselineAdvanced: false,
              verdict,
              authority,
              saved: false,
              reuseKey,
            },
            ws.internalDir,
            { allowLog: logMetrics && ws.config.allowWrite, pretty }
          );
        }
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_ID,
          `ID tinjauan tugas "${reviewId}" sudah ada dengan isi berbeda. Gunakan ID baru agar riwayat tidak tertimpa.`,
          { reviewId, mode: 'task' }
        );
      }
      metrics.addDerivedWrite(exclusiveCreateJsonSync(targetPath, taskRecord));
      saved = true;
    }

    return metrics.finalize(
      {
        ok: true,
        status: saved ? 'TINJAUAN_TUGAS_TERSIMPAN' : 'BELUM_TERSIMPAN',
        space: ws.spaceId,
        mode: 'task',
        reviewId,
        task: taskRecord.task,
        baselineId: taskRecord.baselineId,
        baselineRecordSha256: taskRecord.baselineRecordSha256,
        sharedBaselineAdvanced: false,
        verdict,
        authority,
        saved,
        reuseKey,
        batasBlockSha256: taskRecord.batasBlockSha256,
        batasAktifCount: normalizedBatas.length,
        evidenceCount: verifiedEvidence.length,
        unreadableCount: snapshot.failed.length,
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  };

  if (mode === 'shared' || ws.config.allowWrite) {
    return withWriterLock(ws.internalDir, ws.spaceId, executeReview);
  }
  return executeReview();
}

function diffInventoryPaths(oldInv, newInv) {
  const paths = new Set([...Object.keys(oldInv), ...Object.keys(newInv)]);
  const changed = [];
  for (const p of Array.from(paths).sort()) {
    if (!oldInv[p]) changed.push({ path: p, changeType: 'ADDED' });
    else if (!newInv[p]) changed.push({ path: p, changeType: 'REMOVED' });
    else if (oldInv[p].sha256 !== newInv[p].sha256) changed.push({ path: p, changeType: 'MODIFIED' });
  }
  return changed;
}
