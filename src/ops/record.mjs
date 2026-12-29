// Operation 7: record — conflict-checked, idempotent, ordered atomic write (topic -> active)
// with same-file guard, overlapping-tx lock, and SHA-256 verified crash recovery.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  exclusiveCreateFileSync,
  withWriterLock,
} from '../atomic.mjs';
import {
  assertFileSpaceHeader,
  openWorkspace,
  resolveWorkspacePath,
} from '../workspace.mjs';
import { findTopicEntrySection, matchTopicEntryHeading, sha256Bytes } from '../utf8.mjs';
import { JournalSnapshot, requireEvidence } from './journal-evidence.mjs';
import {
  samePhysicalFile, canonicalEntryFingerprint, formatTopicEntry,
  splitLinesPreserveEol, detectEolString, entryMatchesExistingSection, bumpMarkdownRevision, hasSameLineTopicRef, hasLastUpdateMarker, activeSectionHasExactUpdate,
   computeActiveUnchangedLinesProof, verifyActiveBoardWriteIntegrity, buildUpdatedActiveContent,
} from './record-content.mjs';
export { samePhysicalFile, canonicalEntryFingerprint, formatTopicEntry };

function cleanTxForDisk(tx) {
  const copy = { ...tx };
  delete copy._journalPath;
  return copy;
}

function markTxConflict(tx, reason, details, metrics) {
  tx.status = 'CONFLICT';
  tx.conflictReason = reason;
  tx.conflictDetails = details;
  tx.conflictDetectedAt = new Date().toISOString();
  const written = atomicWriteJsonSync(tx._journalPath, cleanTxForDisk(tx));
  metrics.addDerivedWrite(written);
  throw new CtxFoldError(
    ERROR_CODES.KONFLIK_PEMULIHAN,
    `Pemulihan transaksi "${tx.txId}" gagal karena isi berkas tidak cocok dengan jurnal (${reason}). Jurnal dipertahankan dalam status CONFLICT.`,
    { transactionId: tx.txId, reason, ...details }
  );
}

/**
 * Verify topic side against journal SHA-256 & actual entry content, then verify & complete active side.
 * NEVER marks a transaction COMMITTED unless BOTH sides are verified by exact content/SHA-256.
 */
function verifyAndCompleteTransaction(ws, tx, metrics) {
  if (tx.status === 'CORRUPT_JOURNAL') {
    throw new CtxFoldError(
      ERROR_CODES.SALINAN_RUSAK,
      `Jurnal transaksi rusak: ${tx.txId}`
    );
  }
  if (tx.status === 'CONFLICT') {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_PEMULIHAN,
      `Transaksi "${tx.txId}" berada dalam status CONFLICT (${tx.conflictReason || 'isi berkas menyimpang'}). Periksa dan selaraskan secara manual sebelum melanjutkan.`,
      { transactionId: tx.txId, conflictReason: tx.conflictReason, conflictDetails: tx.conflictDetails }
    );
  }
  if (new JournalSnapshot(ws).recovery(tx) === 'quarantine') {
    markTxConflict(tx, 'JURNAL_LAMA_TANPA_BUKTI_INTEGRITAS_STRUKTUR', {}, metrics);
  }
  // Check failure markers BEFORE selecting ANY recovery branch or writing anything to disk!
  if (tx.activeIntegrityFailed || tx.conflictReason) {
    markTxConflict(
      tx,
      tx.conflictReason || 'INTEGRITAS_PAPAN_AKTIF_GAGAL_SEBELUMNYA',
      {
        activePath: tx.activePath || null,
        activeIntegrityFailed: Boolean(tx.activeIntegrityFailed),
        previousStatus: tx.status,
      },
      metrics
    );
  }

  // 1. Verify topic file state on disk (NEVER trust journal.steps.topic === 'DONE' alone!)
  const topicRes = resolveWorkspacePath(ws, tx.topicPath, {
    mustExist: false,
    checkExtension: true,
  });
  if (!topicRes.exists) {
    markTxConflict(tx, 'BERKAS_TOPIK_HILANG', { topicPath: tx.topicPath }, metrics);
  }

  const topicBuf = fs.readFileSync(topicRes.realPath);
  metrics.addDiskRead(topicBuf.length);
  const topicMeta = assertFileSpaceHeader(ws, topicRes.relPath, topicBuf);
  const actualTopicSha = sha256Bytes(topicBuf);
  const topicText = topicBuf.toString('utf8');
  const effId = tx.effectiveEntryId || tx.entryId;
  const topicSec = findTopicEntrySection(topicText, effId);
  const entryMatches =
    Boolean(topicSec) &&
    (!tx.entryFields || entryMatchesExistingSection(topicSec, { ...tx.entryFields, id: effId }));

  // Case: crash happened BEFORE topic was written (journal still topic=PENDING and file untouched)
  if (tx.steps?.topic !== 'DONE' && !topicSec && actualTopicSha === tx.previousTopicVersion) {
    if (tx.activePath) {
      const actRes = resolveWorkspacePath(ws, tx.activePath, { mustExist: true, checkExtension: true });
      const actBuf = fs.readFileSync(actRes.realPath);
      metrics.addDiskRead(actBuf.length);
      if (tx.previousActiveVersion && sha256Bytes(actBuf) !== tx.previousActiveVersion) {
        markTxConflict(
          tx,
          'PAPAN_AKTIF_BERUBAH_SAAT_TOPIK_BELUM_TERTULIS',
          { activePath: tx.activePath, expectedVersion: tx.previousActiveVersion, actualVersion: sha256Bytes(actBuf) },
          metrics
        );
      }
    }
    tx.status = 'COMMITTED';
    tx.resolution = 'BATAL_SEBELUM_TULIS_TOPIK';
    tx.completedAt = new Date().toISOString();
    metrics.addDerivedWrite(atomicWriteJsonSync(tx._journalPath, cleanTxForDisk(tx)));
    return {
      txId: tx.txId,
      entryId: effId,
      topicDuplicated: false,
      activeWritten: false,
      action: 'CLEANED_UNWRITTEN_TX',
    };
  }

  // P1 #5 fix: ALWAYS verify against expectedNewTopicVersion even when crash occurred before journal DONE!
  const expectedPostTopicSha = tx.newTopicVersion || tx.expectedNewTopicVersion || null;
  if (!entryMatches || (expectedPostTopicSha && actualTopicSha !== expectedPostTopicSha)) {
    markTxConflict(
      tx,
      'TOPIK_HILANG_ATAU_BERUBAH_PASCA_INTERUPSI',
      {
        topicPath: tx.topicPath,
        entryPresentAndMatching: entryMatches,
        expectedTopicVersion: expectedPostTopicSha,
        actualTopicVersion: actualTopicSha,
      },
      metrics
    );
  }

  tx.newTopicVersion = actualTopicSha;
  tx.newTopicRevision = topicMeta?.revision ?? tx.targetTopicRevision;
  // 2. Topic is cryptographically verified! Now verify / complete active board step.
  if (!tx.activePath || tx.steps?.active === 'SKIPPED') {
    tx.steps.topic = 'DONE';
    tx.status = 'COMMITTED';
    tx.completedAt = new Date().toISOString();
    tx.recovered = true;
    metrics.addDerivedWrite(atomicWriteJsonSync(tx._journalPath, cleanTxForDisk(tx)));
    return {
      txId: tx.txId,
      entryId: effId,
      topicDuplicated: false,
      activeWritten: false,
      action: 'KONFIRMASI_SELESAI',
    };
  }

  const activeRes = resolveWorkspacePath(ws, tx.activePath, {
    mustExist: false,
    checkExtension: true,
  });
  if (!activeRes.exists) {
    markTxConflict(tx, 'BERKAS_AKTIF_HILANG', { activePath: tx.activePath }, metrics);
  }

  const activeBuf = fs.readFileSync(activeRes.realPath);
  metrics.addDiskRead(activeBuf.length);
  const activeMeta = assertFileSpaceHeader(ws, activeRes.relPath, activeBuf);
  const actualActiveSha = sha256Bytes(activeBuf);

  // Check if active board ALREADY matches exact expected post-transaction SHA-256 (NOT just revision number!)
  // MUST also be a schemaVersion >= 3 pre-write-verified journal whose unchanged-lines cryptographic proof
  // matches the active board on disk (rejects legacy schemaVersion <= 2 journals that lack structural proof!).
  if (tx.expectedNewActiveVersion && actualActiveSha === tx.expectedNewActiveVersion) {
    const hasSchemaV3Proof =
      Number(tx.schemaVersion) >= 3 &&
      tx.activePreWriteVerified === true &&
      typeof tx.activeUnchangedLinesDigest === 'string' &&
      tx.activeUnchangedLinesDigest.length === 64 &&
      typeof tx.activeBeforeLineCount === 'number' &&
      tx.activeBeforeLineCount >= 0;

    if (!hasSchemaV3Proof) {
      markTxConflict(
        tx,
        'JURNAL_LAMA_TANPA_BUKTI_INTEGRITAS_STRUKTUR',
        {
          activePath: tx.activePath,
          schemaVersion: tx.schemaVersion ?? null,
          activePreWriteVerified: Boolean(tx.activePreWriteVerified),
        },
        metrics
      );
    }

    const diskActiveText = activeBuf.toString('utf8');
    const diskRevOk =
      tx.targetActiveRevision == null || activeMeta?.revision === tx.targetActiveRevision;
    const diskContentOk = tx.activeUpdate
      ? activeSectionHasExactUpdate(diskActiveText, tx.activeSection, tx.activeUpdate)
      : !tx.topicPath ||
        typeof tx.targetTopicRevision !== 'number' ||
        hasSameLineTopicRef(diskActiveText, tx.topicPath, tx.targetTopicRevision) ||
        hasLastUpdateMarker(diskActiveText, tx.topicPath, tx.targetTopicRevision, effId);

    const diskUnchangedProof = computeActiveUnchangedLinesProof(diskActiveText, {
      sectionName: tx.activeSection,
      activeUpdate: tx.activeUpdate,
      topicRelPath: tx.topicPath,
      lineCountLimit: tx.activeBeforeLineCount,
      grewAtEnd: Boolean(tx.activeGrewAtEnd),
    });
    const unchangedLinesOk =
      diskUnchangedProof.ok && diskUnchangedProof.digest === tx.activeUnchangedLinesDigest;

    if (!diskRevOk || !diskContentOk || !unchangedLinesOk) {
      markTxConflict(
        tx,
        !unchangedLinesOk
          ? 'INTEGRITAS_BARIS_LAIN_TIDAK_COCOK'
          : 'PEMBARUAN_BAGIAN_AKTIF_TIDAK_TERVERIFIKASI',
        {
          activePath: tx.activePath,
          activeSection: tx.activeSection || 'Yang berlaku',
          activeUpdate: tx.activeUpdate || null,
          diskRevOk,
          diskContentOk,
          unchangedLinesOk,
        },
        metrics
      );
    }

    tx.steps.topic = 'DONE';
    tx.steps.active = 'DONE';
    tx.newActiveRevision = activeMeta?.revision ?? tx.targetActiveRevision;
    tx.newActiveVersion = actualActiveSha;
    tx.status = 'COMMITTED';
    tx.completedAt = new Date().toISOString();
    tx.recovered = true;
    metrics.addDerivedWrite(atomicWriteJsonSync(tx._journalPath, cleanTxForDisk(tx)));
    return {
      txId: tx.txId,
      entryId: effId,
      topicDuplicated: false,
      activeWritten: false,
      action: 'SUDAH_SELESAI_TERVERIFIKASI',
      newActiveRevision: tx.newActiveRevision,
      newActiveVersion: actualActiveSha,
    };
  }

  // Otherwise active board MUST still match exact previousActiveVersion before applying Step 2!
  if (tx.previousActiveVersion && actualActiveSha !== tx.previousActiveVersion) {
    markTxConflict(
      tx,
      'PAPAN_AKTIF_BERUBAH_OLEH_PROSES_LAIN',
      {
        activePath: tx.activePath,
        expectedPreviousActiveVersion: tx.previousActiveVersion,
        expectedNewActiveVersion: tx.expectedNewActiveVersion || null,
        actualActiveVersion: actualActiveSha,
        actualActiveRevision: activeMeta?.revision ?? null,
      },
      metrics
    );
  }

  if (
    tx.expectedActiveRevision !== null &&
    tx.expectedActiveRevision !== undefined &&
    activeMeta?.revision !== tx.expectedActiveRevision
  ) {
    markTxConflict(
      tx,
      'REVISI_PAPAN_AKTIF_TIDAK_COCOK',
      {
        activePath: tx.activePath,
        expectedRevision: tx.expectedActiveRevision,
        actualRevision: activeMeta?.revision ?? null,
      },
      metrics
    );
  }

  const beforeActiveText = activeBuf.toString('utf8');
  const updatedActive = buildUpdatedActiveContent(beforeActiveText, {
    newActiveRevision: tx.targetActiveRevision,
    topicRelPath: tx.topicPath,
    newTopicRevision: tx.targetTopicRevision,
    activeSection: tx.activeSection,
    activeUpdate: tx.activeUpdate,
    entryId: effId,
    cleanLegacyPlaceholder: Boolean(tx.cleanLegacyPlaceholder),
  });

  // Pre-write structural integrity gate: NEVER write a corrupted candidate board to disk!
  const integrityOpts = {
    sectionName: tx.activeSection,
    activeUpdate: tx.activeUpdate,
    topicRelPath: tx.topicPath,
    newTopicRevision: tx.targetTopicRevision,
    newActiveRevision: tx.targetActiveRevision,
    entryId: effId,
  };
  if (!verifyActiveBoardWriteIntegrity(beforeActiveText, updatedActive, integrityOpts)) {
    tx.activeIntegrityFailed = true;
    markTxConflict(
      tx,
      'PEMBARUAN_BAGIAN_AKTIF_TIDAK_TERVERIFIKASI',
      {
        activePath: tx.activePath,
        activeSection: tx.activeSection || 'Yang berlaku',
        activeUpdate: tx.activeUpdate || null,
        phase: 'pre-write',
      },
      metrics
    );
  }

  const outBuf = Buffer.from(updatedActive, 'utf8');
  if (sha256Bytes(outBuf) !== tx.expectedNewActiveVersion) {
    markTxConflict(tx, 'HASIL_PAPAN_TIDAK_COCOK', {}, metrics);
  }
  atomicWriteFileSync(activeRes.fullPath, outBuf);
  metrics.addAppWrite(outBuf.length);

  // Re-read & verify post-write SHA-256 AND structural integrity before marking DONE!
  const verifyBuf = fs.readFileSync(activeRes.fullPath);
  metrics.addDiskRead(verifyBuf.length);
  const newActiveVersion = sha256Bytes(verifyBuf);
  if (newActiveVersion !== sha256Bytes(outBuf)) {
    throw new CtxFoldError(
      ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
      `Verifikasi sidik pasca-tulis gagal pada "${tx.activePath}".`
    );
  }
  if (!verifyActiveBoardWriteIntegrity(beforeActiveText, verifyBuf.toString('utf8'), integrityOpts)) {
    tx.activeIntegrityFailed = true;
    markTxConflict(
      tx,
      'PEMBARUAN_BAGIAN_AKTIF_TIDAK_TERVERIFIKASI',
      {
        activePath: tx.activePath,
        activeSection: tx.activeSection || 'Yang berlaku',
        activeUpdate: tx.activeUpdate || null,
        phase: 'post-write',
      },
      metrics
    );
  }

  tx.steps.topic = 'DONE';
  tx.steps.active = 'DONE';
  tx.newActiveRevision = tx.targetActiveRevision;
  tx.newActiveVersion = newActiveVersion;
  tx.status = 'COMMITTED';
  tx.completedAt = new Date().toISOString();
  tx.recovered = true;
  metrics.addDerivedWrite(atomicWriteJsonSync(tx._journalPath, cleanTxForDisk(tx)));

  return {
    txId: tx.txId,
    entryId: effId,
    topicDuplicated: false,
    activeWritten: true,
    action: 'SELESAIKAN_PAPAN_AKTIF',
    newActiveRevision: tx.targetActiveRevision,
    newActiveVersion,
  };
}

export function opRecord(options) {
  const ws = openWorkspace({ dir:options.dir, space:options.space });
  if (!ws.config.allowWrite) throw new CtxFoldError(ERROR_CODES.IZIN_TULIS_DITOLAK, 'Izin tulis nonaktif.');
  return withWriterLock(ws.internalDir, ws.spaceId, () => recordUnderLock(ws, options));
}

// Internal only. Both callers hold this workspace's writer lock.
export function recordUnderLock(ws, {
  dir,
  space,
  id = null,
  topic = null,
  expectedTopicRevision = null,
  expectedTopicVersion = null,
  active = null,
  expectedActiveRevision = null,
  expectedActiveVersion = null,
  kind = 'Keputusan pemilik',
  date = null,
  author = null,
  statement = null,
  scope = null,
  reason = null,
  source = null,
  relation = null,
  activeSection = 'Yang berlaku',
  activeUpdate = null,
  correction = false,
  correctionId = null,
  cleanLegacyPlaceholder = false,
  createTopicSkeleton = null,
  recover = false,
  reconcileActive = false,
  logMetrics = false,
  pretty = true,
  _simulateInterruptAfter = null,
}, snapshot = new JournalSnapshot(ws), requireCommittedJournal = false, onTransaction) {
  if (!active) activeUpdate = null;
  const metrics = new MetricsTracker('record', ws.spaceId);

  if (!ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Izin tulis nonaktif pada ruang "${ws.spaceId}" (allowWrite=false).`
    );
  }

  const journalDir = path.join(ws.internalDir, 'journal');
  fs.mkdirSync(journalDir, { recursive: true });

  // Mode 1: Explicit crash-recovery (`record --recover`)
  if (recover) {
    const pending = snapshot.pending;
    if (pending.length === 0) {
      return metrics.finalize(
        {
          ok: true,
          status: 'TIDAK_ADA_TRANSAKSI_TERTUNDA',
          space: ws.spaceId,
          recoveredCount: 0,
          recovered: [],
        },
        ws.internalDir,
        { allowLog: logMetrics && ws.config.allowWrite, pretty }
      );
    }

    const recovered = [];
    for (const tx of pending) {
      recovered.push(verifyAndCompleteTransaction(ws, tx, metrics));
    }

    return metrics.finalize(
      {
        ok: true,
        status: 'DIPULIHKAN_DARI_INTERUPSI',
        space: ws.spaceId,
        recoveredCount: recovered.length,
        recovered,
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  }

  // Mode 2: Normal record operation
  if (!id || !String(id).trim()) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --id wajib diisi.');
  }
  if (!topic || !String(topic).trim()) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --topic wajib diisi.');
  }
  if (!statement || !String(statement).trim()) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --statement wajib diisi.');
  }
  if (!source || !String(source).trim()) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --source wajib diisi.');
  }
  if (activeSection && /[\r\n]/.test(String(activeSection))) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Parameter --active-section harus satu baris tanpa karakter ganti baris.'
    );
  }
  if (activeUpdate && /[\r\n]/.test(String(activeUpdate))) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Parameter --active-update harus satu baris tanpa karakter ganti baris.'
    );
  }

  const entryId = String(id).trim();
  let topicResolved = resolveWorkspacePath(ws, topic, {
    mustExist: !createTopicSkeleton,
    checkExtension: true,
  });

  if (createTopicSkeleton) {
    if (topicResolved.exists) {
      throw new CtxFoldError(
        ERROR_CODES.TUJUAN_SUDAH_ADA,
        `Berkas topik baru "${topicResolved.relPath}" tiba-tiba sudah ada sebelum ditulis.`,
        { path: topicResolved.relPath }
      );
    }
    const skeletonBufPre = Buffer.from(String(createTopicSkeleton.content ?? ''), 'utf8');
    const skeletonShaPre = sha256Bytes(skeletonBufPre);
    if (
      createTopicSkeleton.expectedSha256 &&
      skeletonShaPre !== String(createTopicSkeleton.expectedSha256).toLowerCase()
    ) {
      throw new CtxFoldError(
        ERROR_CODES.VERSI_BERUBAH,
        `Hash skeleton untuk topik baru "${topicResolved.relPath}" tidak cocok dengan pratinjau.`,
        { path: topicResolved.relPath }
      );
    }
  }

  let activeResolved = null;
  if (active) {
    activeResolved = resolveWorkspacePath(ws, active, {
      mustExist: true,
      checkExtension: true,
    });

    // Finding #1 fix: reject same physical file for --topic and --active BEFORE creating any journal or writing!
    if (topicResolved.exists && samePhysicalFile(topicResolved, activeResolved)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `--topic ("${topicResolved.relPath}") dan --active ("${activeResolved.relPath}") menunjuk ke berkas fisik yang sama. Pisahkan berkas riwayat topik dan papan aktif, atau hapus --active bila hanya memperbarui satu berkas.`,
        { topicPath: topicResolved.relPath, activePath: activeResolved.relPath }
      );
    }
  }

  kind = kind || 'Keputusan pemilik';
  const entryFields = {
    id: entryId,
    kind,
    date,
    author,
    statement: String(statement).trim(),
    scope: scope ? String(scope).trim() : null,
    reason: reason ? String(reason).trim() : null,
    source: String(source).trim(),
    relation: relation ? String(relation).trim() : null,
  };
  const fingerprint = canonicalEntryFingerprint(entryFields);

  // Finding #2 & P1 #4 fix: check ALL pending/conflict transactions by PHYSICAL file identity
  // BEFORE creating any new topic directory or skeleton file (N4a)!
  const pendingTxs = snapshot.pending;
  const matchingPendingTx = !requireCommittedJournal && topicResolved.exists && pendingTxs.find(t => {
    if (t.status !== 'IN_PROGRESS' || t.entryId !== entryId || t.fingerprint !== fingerprint) return false;
    const target = snapshot.target(t,'topic');
    return target && samePhysicalFile(target,topicResolved) &&
      (t.effectiveEntryId === entryId || (correction && (!correctionId || t.effectiveEntryId === correctionId)));
  });
  snapshot.checkPending([topicResolved, activeResolved],matchingPendingTx);
  if (matchingPendingTx && snapshot.recovery(matchingPendingTx) === 'quarantine') {
    markTxConflict(matchingPendingTx, 'JURNAL_LAMA_TANPA_BUKTI_INTEGRITAS_STRUKTUR', {}, metrics);
  }

  // N4a: When creating a brand-new topic skeleton under lock, verify active board preconditions
  // BEFORE creating any new directory or file so a stale active board never leaves an orphan topic!
  if (createTopicSkeleton) {
    if (activeResolved) {
      const preActiveBuf = fs.readFileSync(activeResolved.realPath);
      const preActiveMeta = assertFileSpaceHeader(ws, activeResolved.relPath, preActiveBuf);
      const preActiveVer = sha256Bytes(preActiveBuf);
      const preActiveRev = preActiveMeta ? preActiveMeta.revision : null;
      if (
        expectedActiveVersion !== null &&
        expectedActiveVersion !== undefined &&
        preActiveVer !== String(expectedActiveVersion).trim().toLowerCase()
      ) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik versi SHA-256 pada papan aktif "${activeResolved.relPath}" sebelum membuat topik baru.`,
          { path: activeResolved.relPath, expectedVersion: expectedActiveVersion, actualVersion: preActiveVer }
        );
      }
      if (
        expectedActiveRevision !== null &&
        expectedActiveRevision !== undefined &&
        preActiveRev !== Number(expectedActiveRevision)
      ) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi pada papan aktif "${activeResolved.relPath}" (diharapkan ${expectedActiveRevision}, kini ${preActiveRev}).`,
          { path: activeResolved.relPath, expectedRevision: Number(expectedActiveRevision), actualRevision: preActiveRev }
        );
      }
    }
    const skeletonBuf = Buffer.from(String(createTopicSkeleton.content ?? ''), 'utf8');
    exclusiveCreateFileSync(topicResolved.fullPath, skeletonBuf);
    topicResolved = resolveWorkspacePath(ws, topic, {
      mustExist: true,
      checkExtension: true,
    });
  }

  // If this call is a retry of a pending IN_PROGRESS tx -> verify versions & activeUpdate match FIRST (P1 #2)!
  if (matchingPendingTx) {
    const tCurBuf = fs.readFileSync(topicResolved.realPath);
    metrics.addDiskRead(tCurBuf.length);
    const tCurSha = sha256Bytes(tCurBuf);

    // 1. Verify caller's expected topic version/revision before touching anything
    if (
      expectedTopicVersion !== null &&
      expectedTopicVersion !== undefined
    ) {
      const expTVer = String(expectedTopicVersion).trim().toLowerCase();
      if (expTVer !== tCurSha && expTVer !== matchingPendingTx.previousTopicVersion) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik versi SHA-256 topik pada pengulangan transaksi tertunda "${matchingPendingTx.txId}" (diharapkan ${expectedTopicVersion}, kini ${tCurSha}). Jurnal tertunda tetap dipertahankan.`,
          {
            transactionId: matchingPendingTx.txId,
            path: topicResolved.relPath,
            expectedVersion: expectedTopicVersion,
            actualVersion: tCurSha,
          }
        );
      }
    }
    if (expectedTopicRevision !== null && expectedTopicRevision !== undefined) {
      const expTRev = Number(expectedTopicRevision);
      if (
        expTRev !== matchingPendingTx.expectedTopicRevision &&
        expTRev !== matchingPendingTx.targetTopicRevision
      ) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi topik pada pengulangan transaksi tertunda "${matchingPendingTx.txId}". Jurnal tertunda tetap dipertahankan.`,
          {
            transactionId: matchingPendingTx.txId,
            path: topicResolved.relPath,
            expectedRevision: expTRev,
          }
        );
      }
    }

    // 2. Verify caller's expected active version/revision before touching anything
    if (activeResolved) {
      const aCurBuf = fs.readFileSync(activeResolved.realPath);
      metrics.addDiskRead(aCurBuf.length);
      const aCurMeta = assertFileSpaceHeader(ws, activeResolved.relPath, aCurBuf);
      const aCurSha = sha256Bytes(aCurBuf);
      const aCurRev = aCurMeta ? aCurMeta.revision : null;

      if (
        expectedActiveVersion !== null &&
        expectedActiveVersion !== undefined &&
        aCurSha !== String(expectedActiveVersion).trim().toLowerCase()
      ) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik versi SHA-256 papan aktif "${activeResolved.relPath}" pada pengulangan transaksi tertunda "${matchingPendingTx.txId}" (diharapkan ${expectedActiveVersion}, kini ${aCurSha}). Jurnal tertunda tetap dipertahankan.`,
          {
            transactionId: matchingPendingTx.txId,
            path: activeResolved.relPath,
            expectedVersion: expectedActiveVersion,
            actualVersion: aCurSha,
          }
        );
      }
      if (
        expectedActiveRevision !== null &&
        expectedActiveRevision !== undefined &&
        aCurRev !== Number(expectedActiveRevision)
      ) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi papan aktif "${activeResolved.relPath}" pada pengulangan transaksi tertunda "${matchingPendingTx.txId}" (diharapkan ${expectedActiveRevision}, kini ${aCurRev}). Jurnal tertunda tetap dipertahankan.`,
          {
            transactionId: matchingPendingTx.txId,
            path: activeResolved.relPath,
            expectedRevision: Number(expectedActiveRevision),
            actualRevision: aCurRev,
          }
        );
      }
    }

    // 3. Verify active target, activeSection, and activeUpdate match the pending journal!
    const reqActiveUpdate = activeUpdate ? String(activeUpdate).trim() : null;
    const txActiveUpdate = matchingPendingTx.activePath && matchingPendingTx.activeUpdate
      ? String(matchingPendingTx.activeUpdate).trim()
      : null;
    const reqActiveSec = activeSection || 'Yang berlaku';
    const txActiveSec = matchingPendingTx.activeSection || 'Yang berlaku';
    const activeTargetMatches = activeResolved
      ? Boolean(matchingPendingTx.activePath) &&
        samePhysicalFile(snapshot.target(matchingPendingTx, 'active'), activeResolved)
      : !matchingPendingTx.activePath;

    if (!activeTargetMatches || reqActiveUpdate !== txActiveUpdate ||
        reqActiveSec.trim().toLowerCase() !== txActiveSec.trim().toLowerCase()) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Pengulangan untuk ID "${entryId}" memiliki berkas/bagian/isi pembaruan papan aktif berbeda dari transaksi tertunda "${matchingPendingTx.txId}". Ulangi dengan parameter identik atau jalankan "record --recover" terlebih dahulu.`,
        {
          transactionId: matchingPendingTx.txId,
          entryId,
          pendingActivePath: matchingPendingTx.activePath || null,
          requestedActivePath: activeResolved ? activeResolved.relPath : null,
        }
      );
    }

    const rec = verifyAndCompleteTransaction(ws, matchingPendingTx, metrics);
    const tAfter = fs.readFileSync(topicResolved.realPath);
    const tMetaAfter = assertFileSpaceHeader(ws, topicResolved.relPath, tAfter);
    return metrics.finalize(
      {
        ok: true,
        status: 'DIPULIHKAN_DARI_INTERUPSI',
        space: ws.spaceId,
        entryId,
        topicPath: topicResolved.relPath,
        topicWritten: false,
        topicDuplicated: false,
        topicRevision: tMetaAfter?.revision ?? matchingPendingTx.targetTopicRevision,
        topicVersion: sha256Bytes(tAfter),
        activePath: matchingPendingTx.activePath,
        activeWritten: rec.activeWritten,
        activeRevision: rec.newActiveRevision ?? null,
        activeVersion: rec.newActiveVersion ?? null,
        transactionId: matchingPendingTx.txId,
        recovered: true,
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  }

  const topicBuf = fs.readFileSync(topicResolved.realPath);
  metrics.addDiskRead(topicBuf.length);
  const topicMeta = assertFileSpaceHeader(ws, topicResolved.relPath, topicBuf);
  const currentTopicVersion = sha256Bytes(topicBuf);
  const currentTopicRevision = topicMeta ? topicMeta.revision : null;
  const topicText = topicBuf.toString('utf8');

  let activeBuf = null;
  let activeMeta = null;
  let currentActiveVersion = null;
  let currentActiveRevision = null;

  if (activeResolved) {
    activeBuf = fs.readFileSync(activeResolved.realPath);
    metrics.addDiskRead(activeBuf.length);
    activeMeta = assertFileSpaceHeader(ws, activeResolved.relPath, activeBuf);
    currentActiveVersion = sha256Bytes(activeBuf);
    currentActiveRevision = activeMeta ? activeMeta.revision : null;
  }

  // Check revision & version preconditions BEFORE creating any journal or writing
  function checkTopicRevision() {
    if (expectedTopicRevision !== null && expectedTopicRevision !== undefined) {
      const exp = Number(expectedTopicRevision);
      if (currentTopicRevision !== exp) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi pada topik "${topicResolved.relPath}" (diharapkan ${exp}, kini ${currentTopicRevision}). Baca perubahan terbaru sebelum menulis.`,
          {
            path: topicResolved.relPath,
            expectedRevision: exp,
            actualRevision: currentTopicRevision,
            actualVersion: currentTopicVersion,
          }
        );
      }
    }
  }
  if (expectedTopicVersion !== null && expectedTopicVersion !== undefined) {
    if (currentTopicVersion !== String(expectedTopicVersion).toLowerCase()) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_REVISI,
        `Konflik versi SHA-256 pada topik "${topicResolved.relPath}".`,
        {
          path: topicResolved.relPath,
          expectedVersion: expectedTopicVersion,
          actualVersion: currentTopicVersion,
        }
      );
    }
  }

  if (activeResolved) {
    if (expectedActiveRevision !== null && expectedActiveRevision !== undefined) {
      const expA = Number(expectedActiveRevision);
      if (currentActiveRevision !== expA) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi pada papan aktif "${activeResolved.relPath}" (diharapkan ${expA}, kini ${currentActiveRevision}).`,
          {
            path: activeResolved.relPath,
            expectedRevision: expA,
            actualRevision: currentActiveRevision,
            actualVersion: currentActiveVersion,
          }
        );
      }
    }
    if (expectedActiveVersion !== null && expectedActiveVersion !== undefined) {
      if (currentActiveVersion !== String(expectedActiveVersion).toLowerCase()) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik versi SHA-256 pada papan aktif "${activeResolved.relPath}".`,
          {
            path: activeResolved.relPath,
            expectedVersion: expectedActiveVersion,
            actualVersion: currentActiveVersion,
          }
        );
      }
    }
  }

  // Check existing entry with same ID in topic file (works even if `.ctx-fold/` was deleted!)
  const existingSection = findTopicEntrySection(topicText, entryId);
  function headingMatches(section, expected) {
    const actual = matchTopicEntryHeading(section.headingLine)?.kind;
    return !actual || actual.trim().toLowerCase() === expected.trim().toLowerCase();
  }

  if (existingSection) {
    const sameContent = headingMatches(existingSection,kind) && entryMatchesExistingSection(existingSection, entryFields);

    if (sameContent) {
      const committedTx = requireEvidence(snapshot.lookup({
        topic:topicResolved, active:activeResolved, id:entryId, base:entryId,
        fields:entryFields, section:existingSection,
      }), requireCommittedJournal);
      const normUpdate = activeUpdate ? String(activeUpdate).trim() : null;

      if (committedTx) {
        checkTopicRevision();
        const prevUpdate = committedTx.activeUpdate ? String(committedTx.activeUpdate).trim() : null;
        const reqActiveSec = activeSection || 'Yang berlaku';
        const prevActiveSec = committedTx.activeSection || 'Yang berlaku';

        if (activeResolved) {
          const activeTargetMatches =
            Boolean(committedTx.activePath) &&
            samePhysicalFile(snapshot.target(committedTx, 'active'), activeResolved);
          if (!activeTargetMatches) {
            throw new CtxFoldError(
              ERROR_CODES.KONFLIK_ID,
              `Transaksi untuk ID "${entryId}" sudah selesai (COMMITTED) pada target papan aktif berbeda ("${committedTx.activePath || 'tanpa papan aktif'}"). Gunakan ID baru atau --correction agar papan aktif tidak ditimpa.`,
              {
                entryId,
                committedTransactionId: committedTx.txId,
                committedActivePath: committedTx.activePath || null,
                requestedActivePath: activeResolved.relPath,
              }
            );
          }
          if (reqActiveSec.trim().toLowerCase() !== prevActiveSec.trim().toLowerCase()) {
            throw new CtxFoldError(
              ERROR_CODES.KONFLIK_ID,
              `Transaksi untuk ID "${entryId}" sudah selesai (COMMITTED) pada bagian papan aktif berbeda ("${prevActiveSec}" != "${reqActiveSec}"). Gunakan ID baru atau --correction.`,
              {
                entryId,
                committedTransactionId: committedTx.txId,
                committedActiveSection: prevActiveSec,
                requestedActiveSection: reqActiveSec,
                path: activeResolved.relPath,
              }
            );
          }
          if (normUpdate !== prevUpdate) {
            throw new CtxFoldError(
              ERROR_CODES.KONFLIK_ID,
              `Transaksi untuk ID "${entryId}" sudah selesai (COMMITTED) dengan pembaruan papan berbeda. Gunakan ID baru atau --correction agar papan aktif tidak ditimpa.`,
              {
                entryId,
                committedTransactionId: committedTx.txId,
                path: activeResolved.relPath,
              }
            );
          }
        } else if (normUpdate && normUpdate !== prevUpdate) {
          throw new CtxFoldError(
            ERROR_CODES.KONFLIK_ID,
            `Transaksi untuk ID "${entryId}" sudah selesai (COMMITTED) dengan pembaruan papan berbeda. Gunakan ID baru atau --correction agar papan aktif tidak ditimpa.`,
            {
              entryId,
              committedTransactionId: committedTx.txId,
              path: topicResolved.relPath,
            }
          );
        }
        return metrics.finalize(
          {
            ok: true,
            status: 'IDEMPOTEN_TIDAK_DIUBAH',
            space: ws.spaceId,
            entryId,
            topicPath: topicResolved.relPath,
            written: false,
            topicRevision: currentTopicRevision,
            topicVersion: currentTopicVersion,
            activePath: activeResolved ? activeResolved.relPath : null,
            activeRevision: currentActiveRevision,
            activeVersion: currentActiveVersion,
            recovered: false,
          },
          ws.internalDir,
          { allowLog: logMetrics && ws.config.allowWrite, pretty }
        );
      }

      // P1 #1 fix: WITHOUT a journal binding D1, topic, active, and original activeUpdate,
      // NEVER auto-write AKTIF.md! Distinguish pure idempotent no-op from explicit reconciliation (--reconcile-active).
      const activeTextStr = activeBuf ? activeBuf.toString('utf8') : '';

      // Pure idempotent no-op: either no active board requested, OR target section on active board
      // ALREADY contains exact normUpdate (never fooled by unrelated section or prefix like PENTING_1010!),
      // OR (when normUpdate is omitted) same-line topic ref or Pembaruan terakhir marker already reflects currentTopicRevision.
      const alreadyAppliedOnActive =
        !activeResolved ||
        (normUpdate
          ? activeSectionHasExactUpdate(activeTextStr, activeSection, normUpdate)
          : hasSameLineTopicRef(activeTextStr, topicResolved.relPath, currentTopicRevision) ||
            hasLastUpdateMarker(activeTextStr, topicResolved.relPath, currentTopicRevision, entryId));

      if (alreadyAppliedOnActive || reconcileActive) checkTopicRevision();
      if (alreadyAppliedOnActive && !reconcileActive) {
        return metrics.finalize(
          {
            ok: true,
            status: 'IDEMPOTEN_TIDAK_DIUBAH',
            space: ws.spaceId,
            entryId,
            topicPath: topicResolved.relPath,
            written: false,
            topicRevision: currentTopicRevision,
            topicVersion: currentTopicVersion,
            activePath: activeResolved ? activeResolved.relPath : null,
            activeRevision: currentActiveRevision,
            activeVersion: currentActiveVersion,
            recovered: false,
          },
          ws.internalDir,
          { allowLog: logMetrics && ws.config.allowWrite, pretty }
        );
      }

      // Active board does NOT contain normUpdate AND no pending/committed journal exists!
      // Halt automatic write unless caller explicitly requests --reconcile-active with BOTH verified SHA-256 versions!
      if (!reconcileActive) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_PEMULIHAN,
          `Entri "${entryId}" sudah ada di "${topicResolved.relPath}" tetapi jurnal transaksi tidak ditemukan. Tanpa bukti jurnal yang mengikat topik, papan aktif, dan isi pembaruan semula, penulisan otomatis ke "${activeResolved.relPath}" dihentikan. Periksa isi kedua berkas lalu jalankan rekonsiliasi eksplisit dengan --reconcile-active beserta --expected-topic-version, --expected-active-version, dan --expected-active-revision yang cocok.`,
          {
            entryId,
            topicPath: topicResolved.relPath,
            topicRevision: currentTopicRevision,
            activePath: activeResolved.relPath,
            activeRevision: currentActiveRevision,
            reconciliationRequired: true,
          }
        );
      }

      // Explicit reconciliation (--reconcile-active): require BOTH topic & active SHA-256 versions + active revision!
      if (
        expectedTopicVersion === null ||
        expectedTopicVersion === undefined ||
        expectedActiveVersion === null ||
        expectedActiveVersion === undefined ||
        expectedActiveRevision === null ||
        expectedActiveRevision === undefined
      ) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Rekonsiliasi eksplisit (--reconcile-active) wajib menyertakan --expected-topic-version, --expected-active-version, dan --expected-active-revision yang cocok dengan isi disk saat ini.',
          {
            entryId,
            topicPath: topicResolved.relPath,
            activePath: activeResolved.relPath,
          }
        );
      }
      if (currentActiveRevision !== Number(expectedActiveRevision)) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_REVISI,
          `Konflik revisi papan aktif "${activeResolved.relPath}" saat rekonsiliasi (diharapkan ${expectedActiveRevision}, kini ${currentActiveRevision}).`,
          {
            path: activeResolved.relPath,
            expectedRevision: Number(expectedActiveRevision),
            actualRevision: currentActiveRevision,
          }
        );
      }
      if (alreadyAppliedOnActive) {
        return metrics.finalize(
          {
            ok: true,
            status: 'IDEMPOTEN_TIDAK_DIUBAH',
            space: ws.spaceId,
            entryId,
            topicPath: topicResolved.relPath,
            written: false,
            topicRevision: currentTopicRevision,
            topicVersion: currentTopicVersion,
            activePath: activeResolved.relPath,
            activeRevision: currentActiveRevision,
            activeVersion: currentActiveVersion,
            recovered: false,
          },
          ws.internalDir,
          { allowLog: logMetrics && ws.config.allowWrite, pretty }
        );
      }

      // A v3 reconciliation needs a numbered topic target before creating its journal.
      if (currentTopicRevision === null) {
        throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Rekonsiliasi eksplisit memerlukan Revisi = N pada topik.', { path: topicResolved.relPath });
      }
      const targetActiveRevision = currentActiveRevision + 1;
      const updatedActiveStr = buildUpdatedActiveContent(activeTextStr, {
        newActiveRevision: targetActiveRevision,
        topicRelPath: topicResolved.relPath,
        newTopicRevision: currentTopicRevision,
        activeSection,
        activeUpdate,
        entryId,
      });
      if (
        !verifyActiveBoardWriteIntegrity(activeTextStr, updatedActiveStr, {
          sectionName: activeSection,
          activeUpdate,
          topicRelPath: topicResolved.relPath,
          newTopicRevision: currentTopicRevision,
          newActiveRevision: targetActiveRevision,
          entryId,
        })
      ) {
        throw new CtxFoldError(
          ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
          `Verifikasi pra-tulis gagal pada "${activeResolved.relPath}" saat rekonsiliasi eksplisit. Tidak ada berkas yang diubah.`
        );
      }
      const recBeforeLines = splitLinesPreserveEol(activeTextStr).entries.length;
      const recAfterLines = splitLinesPreserveEol(updatedActiveStr).entries.length;
      const recGrewAtEnd = recAfterLines > recBeforeLines;
      const recBeforeProof = computeActiveUnchangedLinesProof(activeTextStr, {
        sectionName: activeSection,
        activeUpdate,
        topicRelPath: topicResolved.relPath,
        grewAtEnd: recGrewAtEnd,
      });
      const recAfterProof = computeActiveUnchangedLinesProof(updatedActiveStr, {
        sectionName: activeSection,
        activeUpdate,
        topicRelPath: topicResolved.relPath,
        lineCountLimit: recBeforeProof.beforeLineCount,
        grewAtEnd: recGrewAtEnd,
      });
      if (!recBeforeProof.ok || !recAfterProof.ok || recBeforeProof.digest !== recAfterProof.digest) {
        throw new CtxFoldError(
          ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
          `Verifikasi sidik baris tak-berubah gagal pada "${activeResolved.relPath}" saat rekonsiliasi eksplisit.`
        );
      }
      const expectedNewActiveVersion = sha256Bytes(Buffer.from(updatedActiveStr, 'utf8'));
      const txId = `rec-${Date.now()}-${randomBytes(3).toString('hex')}`;
      const txPath = path.join(journalDir, `${txId}.json`);
      onTransaction?.(txId);
      const recoveryTx = {
        schemaVersion: 3,
        txId,
        spaceId: ws.spaceId,
        entryId,
        effectiveEntryId: entryId,
        fingerprint,
        entryFields,
        topicPath: topicResolved.relPath,
        topicRealPath: topicResolved.realPath,
        activePath: activeResolved.relPath,
        activeRealPath: activeResolved.realPath,
        previousTopicVersion: null,
        newTopicVersion: currentTopicVersion,
        previousActiveVersion: currentActiveVersion,
        expectedNewActiveVersion,
        expectedActiveRevision: Number(expectedActiveRevision),
        targetTopicRevision: currentTopicRevision,
        targetActiveRevision,
        activeSection,
        activeUpdate,
        activePreWriteVerified: true,
        activeBeforeLineCount: recBeforeProof.beforeLineCount,
        activeGrewAtEnd: recGrewAtEnd,
        activeUnchangedLinesDigest: recBeforeProof.digest,
        explicitReconciliation: true,
        steps: { topic: 'DONE', active: 'PENDING' },
        status: 'IN_PROGRESS',
        startedAt: new Date().toISOString(),
        _journalPath: txPath,
      };
      metrics.addDerivedWrite(atomicWriteJsonSync(txPath, cleanTxForDisk(recoveryTx)));
      const rec = verifyAndCompleteTransaction(ws, recoveryTx, metrics);
      return metrics.finalize(
        {
          ok: true,
          status: 'DIPULIHKAN_REKONSILIASI_EKSPLISIT',
          space: ws.spaceId,
          entryId,
          topicPath: topicResolved.relPath,
          topicWritten: false,
          topicDuplicated: false,
          topicRevision: currentTopicRevision,
          topicVersion: currentTopicVersion,
          activePath: activeResolved.relPath,
          activeWritten: rec.activeWritten,
          activeRevision: rec.newActiveRevision,
          activeVersion: rec.newActiveVersion,
          transactionId: txId,
          recovered: true,
          reconciledExplicitly: true,
        },
        ws.internalDir,
        { allowLog: logMetrics && ws.config.allowWrite, pretty }
      );
    }

    // Same ID with DIFFERENT content!
    if (!correction) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `ID "${entryId}" sudah ada di "${topicResolved.relPath}" dengan isi berbeda. Gunakan koreksi eksplisit (--correction) agar riwayat lama tidak tertimpa diam-diam.`,
        { path: topicResolved.relPath, entryId }
      );
    }

    checkTopicRevision();
    // Check idempotency for repeated explicit corrections
    const corrRelationPrefix = `Mengoreksi ${entryId}`;
    const expectedCorrRelation = entryFields.relation
      ? `${corrRelationPrefix}; ${entryFields.relation}`
      : corrRelationPrefix;
    const expectedCorrKind =
      !entryFields.kind || entryFields.kind === 'Keputusan pemilik'
        ? 'Koreksi'
        : entryFields.kind;
    const corrFields = {
      ...entryFields,
      kind: expectedCorrKind,
      relation: expectedCorrRelation,
    };
    const corrCandidates = [];
    if (correctionId && String(correctionId).trim()) {
      corrCandidates.push(String(correctionId).trim());
    } else {
      for (let seq = 1; seq <= 100; seq++) {
        const candId = `${entryId}-K${seq}`;
        if (!findTopicEntrySection(topicText, candId)) break;
        corrCandidates.push(candId);
      }
    }
    for (const candId of corrCandidates) {
      const candSec = findTopicEntrySection(topicText, candId);
      if (candSec && headingMatches(candSec,expectedCorrKind) &&
          entryMatchesExistingSection(candSec, { ...corrFields, id: candId })) {
        const evidence = requireEvidence(snapshot.lookup({
          topic:topicResolved, active:activeResolved, id:candId, base:entryId,
          fields:{ ...corrFields, id:candId }, section:candSec,
        }), requireCommittedJournal);
        if (activeResolved && evidence && (evidence.activeUpdate !== (activeUpdate?.trim() || null) ||
            evidence.activeSection.trim().toLowerCase() !== activeSection.trim().toLowerCase())) {
          throw new CtxFoldError(ERROR_CODES.KONFLIK_ID, 'Target atau ringkasan koreksi berbeda.');
        }
        if (activeResolved && !evidence) {
          const text = activeBuf.toString('utf8');
          const present = activeUpdate ? activeSectionHasExactUpdate(text,activeSection,activeUpdate)
            : hasSameLineTopicRef(text,topicResolved.relPath,currentTopicRevision) ||
              hasLastUpdateMarker(text,topicResolved.relPath,currentTopicRevision,candId);
          if (!present) throw new CtxFoldError(ERROR_CODES.KONFLIK_PEMULIHAN, 'Koreksi tanpa bukti papan.');
        }
        return metrics.finalize(
          {
            ok: true,
            status: 'IDEMPOTEN_TIDAK_DIUBAH',
            space: ws.spaceId,
            entryId,
            effectiveEntryId: candId,
            topicPath: topicResolved.relPath,
            written: false,
            topicRevision: currentTopicRevision,
            topicVersion: currentTopicVersion,
            activePath: activeResolved ? activeResolved.relPath : null,
            activeRevision: currentActiveRevision,
            activeVersion: currentActiveVersion,
            recovered: false,
          },
          ws.internalDir,
          { allowLog: logMetrics && ws.config.allowWrite, pretty }
        );
      }
    }
  }

  checkTopicRevision();
  // Determine effective entry ID & fields
  let effectiveEntryId = entryId;
  let effectiveRelation = entryFields.relation;
  let effectiveKind = entryFields.kind;

  if (existingSection && correction) {
    if (correctionId && String(correctionId).trim()) {
      effectiveEntryId = String(correctionId).trim();
      if (findTopicEntrySection(topicText, effectiveEntryId)) {
        throw new CtxFoldError(
          ERROR_CODES.KONFLIK_ID,
          `ID koreksi "${effectiveEntryId}" sudah ada di "${topicResolved.relPath}".`
        );
      }
    } else {
      let seq = 1;
      while (findTopicEntrySection(topicText, `${entryId}-K${seq}`)) {
        seq++;
      }
      effectiveEntryId = `${entryId}-K${seq}`;
    }
    if (!effectiveKind || effectiveKind === 'Keputusan pemilik') {
      effectiveKind = 'Koreksi';
    }
    const corrRelation = `Mengoreksi ${entryId}`;
    effectiveRelation = effectiveRelation
      ? `${corrRelation}; ${effectiveRelation}`
      : corrRelation;
  }

  const effectiveFields = {
    ...entryFields,
    id: effectiveEntryId,
    kind: effectiveKind,
    relation: effectiveRelation,
  };

  const targetTopicRevision =
    typeof currentTopicRevision === 'number' ? currentTopicRevision + 1 : 1;
  const targetActiveRevision =
    activeResolved && typeof currentActiveRevision === 'number'
      ? currentActiveRevision + 1
      : activeResolved
        ? 1
        : null;

  // Precompute exact expected buffers & SHA-256 for BOTH sides before writing
  const eol = detectEolString(topicBuf);
  const formattedEntry = formatTopicEntry(effectiveFields).replace(/\n/g, eol);
  let updatedTopicText =
    typeof currentTopicRevision === 'number'
      ? bumpMarkdownRevision(topicText, targetTopicRevision)
      : topicText;
  const trimmedTopic = updatedTopicText.replace(/(\r?\n)+$/, '');
  updatedTopicText = `${trimmedTopic}${eol}${eol}${formattedEntry}${eol}`;
  const newTopicBuf = Buffer.from(updatedTopicText, 'utf8');
  const expectedNewTopicVersion = sha256Bytes(newTopicBuf);

  let newActiveBuf = null;
  let expectedNewActiveVersion = null;
  let activeUnchangedProof = null;
  const activeIntegrityOpts = activeResolved
    ? {
        sectionName: activeSection,
        activeUpdate,
        topicRelPath: topicResolved.relPath,
        newTopicRevision: targetTopicRevision,
        newActiveRevision: targetActiveRevision,
        entryId: effectiveEntryId,
      }
    : null;
  if (activeResolved) {
    const beforeActiveStr = activeBuf.toString('utf8');
    const updatedActive = buildUpdatedActiveContent(beforeActiveStr, {
      newActiveRevision: targetActiveRevision,
      topicRelPath: topicResolved.relPath,
      newTopicRevision: targetTopicRevision,
      activeSection,
      activeUpdate,
      entryId: effectiveEntryId,
      cleanLegacyPlaceholder: Boolean(cleanLegacyPlaceholder),
    });
    // Pre-write structural integrity gate BEFORE creating journal or writing topic/active!
    if (!verifyActiveBoardWriteIntegrity(beforeActiveStr, updatedActive, activeIntegrityOpts)) {
      throw new CtxFoldError(
        ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
        `Verifikasi pra-tulis gagal pada "${activeResolved.relPath}". Tidak ada berkas atau jurnal yang ditulis.`
      );
    }
    const beforeLineCount = splitLinesPreserveEol(beforeActiveStr).entries.length;
    const afterLineCount = splitLinesPreserveEol(updatedActive).entries.length;
    const grewAtEnd = afterLineCount > beforeLineCount;
    const beforeProof = computeActiveUnchangedLinesProof(beforeActiveStr, {
      sectionName: activeSection,
      activeUpdate,
      topicRelPath: topicResolved.relPath,
      grewAtEnd,
    });
    const afterProof = computeActiveUnchangedLinesProof(updatedActive, {
      sectionName: activeSection,
      activeUpdate,
      topicRelPath: topicResolved.relPath,
      lineCountLimit: beforeProof.beforeLineCount,
      grewAtEnd,
    });
    if (!beforeProof.ok || !afterProof.ok || beforeProof.digest !== afterProof.digest) {
      throw new CtxFoldError(
        ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
        `Verifikasi sidik baris tak-berubah gagal pada "${activeResolved.relPath}". Tidak ada berkas atau jurnal yang ditulis.`
      );
    }
    activeUnchangedProof = beforeProof;
    newActiveBuf = Buffer.from(updatedActive, 'utf8');
    expectedNewActiveVersion = sha256Bytes(newActiveBuf);
  }

  // Step 0: Write transaction journal (IN_PROGRESS, schemaVersion 3) with exact before/after hashes & unchanged-lines proof
  const txId = `tx-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const txPath = path.join(journalDir, `${txId}.json`);
  onTransaction?.(txId);
  const tx = {
    schemaVersion: 3,
    txId,
    spaceId: ws.spaceId,
    entryId,
    effectiveEntryId,
    fingerprint,
    entryFields: effectiveFields,
    topicPath: topicResolved.relPath,
    topicRealPath: topicResolved.realPath,
    activePath: activeResolved ? activeResolved.relPath : null,
    activeRealPath: activeResolved ? activeResolved.realPath : null,
    previousTopicVersion: currentTopicVersion,
    expectedNewTopicVersion,
    previousActiveVersion: currentActiveVersion,
    expectedNewActiveVersion,
    expectedTopicRevision: currentTopicRevision,
    targetTopicRevision,
    expectedActiveRevision: currentActiveRevision,
    targetActiveRevision,
    activeSection,
    activeUpdate,
    ...(cleanLegacyPlaceholder ? { cleanLegacyPlaceholder: true } : {}),
    activePreWriteVerified: Boolean(activeResolved),
    activeBeforeLineCount: activeUnchangedProof ? activeUnchangedProof.beforeLineCount : null,
    activeGrewAtEnd: activeUnchangedProof ? activeUnchangedProof.grewAtEnd : false,
    activeUnchangedLinesDigest: activeUnchangedProof ? activeUnchangedProof.digest : null,
    status: 'IN_PROGRESS',
    steps: {
      topic: 'PENDING',
      active: activeResolved ? 'PENDING' : 'SKIPPED',
    },
    startedAt: new Date().toISOString(),
  };
  metrics.addDerivedWrite(atomicWriteJsonSync(txPath, tx));

  // Step 1: Write topic file FIRST (atomic replacement + verify SHA-256)
  atomicWriteFileSync(topicResolved.fullPath, newTopicBuf);
  metrics.addAppWrite(newTopicBuf.length);
  const verifyTopicBuf = fs.readFileSync(topicResolved.fullPath);
  metrics.addDiskRead(verifyTopicBuf.length);
  const newTopicVersion = sha256Bytes(verifyTopicBuf);
  if (newTopicVersion !== expectedNewTopicVersion) {
    throw new CtxFoldError(
      ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
      `Verifikasi sidik pasca-tulis gagal pada "${topicResolved.relPath}".`
    );
  }

  // P1 #5 deterministic crash-window hook: after topic write, BEFORE journal DONE update!
  const interruptHook =
    _simulateInterruptAfter || process.env.CTX_FOLD_SIMULATE_INTERRUPT || null;
  if (interruptHook === 'after-topic-before-journal') {
    throw new CtxFoldError(
      ERROR_CODES.TRANSAKSI_TERTUNDA,
      `Interupsi simulasi tepat sesudah penulisan topik "${topicResolved.relPath}" dan sebelum pembaruan status jurnal DONE.`,
      {
        transactionId: txId,
        entryId: effectiveEntryId,
        topicWritten: true,
        journalTopicStep: 'PENDING',
        activeWritten: false,
      }
    );
  }

  // Update journal: topic step DONE
  tx.steps.topic = 'DONE';
  tx.newTopicRevision = targetTopicRevision;
  tx.newTopicVersion = newTopicVersion;
  metrics.addDerivedWrite(atomicWriteJsonSync(txPath, tx));

  // Deterministic interruption hook after journal DONE & before active board write
  if (interruptHook === 'after-topic' && activeResolved) {
    throw new CtxFoldError(
      ERROR_CODES.TRANSAKSI_TERTUNDA,
      `Interupsi simulasi sesudah penulisan topik "${topicResolved.relPath}" dan sebelum pembaruan papan aktif "${activeResolved.relPath}". Jalankan ulang record atau record --recover untuk memulihkan.`,
      {
        transactionId: txId,
        entryId: effectiveEntryId,
        topicWritten: true,
        activeWritten: false,
        newTopicRevision: targetTopicRevision,
        newTopicVersion,
      }
    );
  }

  // Step 2: Update active board (if requested)
  let newActiveVersion = currentActiveVersion;
  let newActiveRevision = currentActiveRevision;
  let activeWritten = false;

  if (activeResolved) {
    atomicWriteFileSync(activeResolved.fullPath, newActiveBuf);
    metrics.addAppWrite(newActiveBuf.length);
    const verifyActiveBuf = fs.readFileSync(activeResolved.fullPath);
    metrics.addDiskRead(verifyActiveBuf.length);
    newActiveVersion = sha256Bytes(verifyActiveBuf);
    if (newActiveVersion !== expectedNewActiveVersion) {
      tx.status = 'CONFLICT';
      tx.activeIntegrityFailed = true;
      tx.conflictReason = 'VERIFIKASI_SIDIK_PASCA_TULIS_GAGAL';
      tx.conflictAt = new Date().toISOString();
      metrics.addDerivedWrite(atomicWriteJsonSync(txPath, tx));
      throw new CtxFoldError(
        ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
        `Verifikasi sidik pasca-tulis gagal pada "${activeResolved.relPath}".`
      );
    }
    if (
      !verifyActiveBoardWriteIntegrity(
        activeBuf.toString('utf8'),
        verifyActiveBuf.toString('utf8'),
        activeIntegrityOpts
      )
    ) {
      tx.status = 'CONFLICT';
      tx.activeIntegrityFailed = true;
      tx.conflictReason = 'PEMBARUAN_BAGIAN_AKTIF_TIDAK_TERVERIFIKASI';
      tx.conflictAt = new Date().toISOString();
      metrics.addDerivedWrite(atomicWriteJsonSync(txPath, tx));
      throw new CtxFoldError(
        ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
        `Verifikasi pasca-tulis gagal: integritas papan aktif tidak terverifikasi pada "${activeResolved.relPath}".`
      );
    }
    newActiveRevision = targetActiveRevision;
    activeWritten = true;
    tx.steps.active = 'DONE';
    tx.newActiveRevision = newActiveRevision;
    tx.newActiveVersion = newActiveVersion;
    if (interruptHook === 'after-active-before-journal') {
      throw new CtxFoldError(
        ERROR_CODES.TRANSAKSI_TERTUNDA,
        `Interupsi simulasi tepat sesudah penulisan papan aktif "${activeResolved.relPath}" dan sebelum status jurnal COMMITTED.`,
        {
          transactionId: txId,
          entryId: effectiveEntryId,
          topicWritten: true,
          activeWritten: true,
          newTopicRevision: targetTopicRevision,
          newTopicVersion,
          newActiveRevision,
          newActiveVersion,
        }
      );
    }
  }

  tx.status = 'COMMITTED';
  tx.completedAt = new Date().toISOString();
  metrics.addDerivedWrite(atomicWriteJsonSync(txPath, tx));

  return metrics.finalize(
    {
      ok: true,
      status: existingSection && correction ? 'KOREKSI_TERSIMPAN' : 'TERSIMPAN',
      space: ws.spaceId,
      transactionId: txId,
      entryId,
      effectiveEntryId,
      written: true,
      recovered: false,
      topic: {
        path: topicResolved.relPath,
        previousRevision: currentTopicRevision,
        revision: targetTopicRevision,
        previousVersion: currentTopicVersion,
        version: newTopicVersion,
      },
      active: activeResolved
        ? {
          path: activeResolved.relPath,
          written: activeWritten,
          previousRevision: currentActiveRevision,
          revision: newActiveRevision,
          previousVersion: currentActiveVersion,
          version: newActiveVersion,
        }
        : null,
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
