// Operation: save — 2-stage checkpoint save facade (dry-run + diff + planHash by default;
// -y / --commit writes atomically per entry via opRecord with chained version preconditions).
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { listPendingTransactions, withWriterLock } from '../atomic.mjs';
import { resolveWorkspacePath, assertFileSpaceHeader } from '../workspace.mjs';
import { JournalSnapshot, targetKey } from './journal-evidence.mjs';
import { sha256Bytes } from '../utf8.mjs';
import { resolveWorkspaceTarget } from '../resolvers/workspace-resolver.mjs';
import { parseMiniAdr } from '../adr/parser.mjs';
import { readClipboardText } from '../io/clipboard.mjs';
import {
  findTopicEntrySection,
  previewRecord,
} from './preview-record.mjs';
import { recordUnderLock } from './record.mjs';

function formatStructuredDiffText(relPath, diff, { isNew = false } = {}) {
  if (!diff || (!diff.hunks || diff.hunks.length === 0)) return '';
  const out = [];
  out.push(`--- ${isNew ? '/dev/null' : 'a/' + relPath}`);
  out.push(`+++ b/${relPath}`);
  for (const h of diff.hunks) {
    out.push(`@@ ${h.heading ? h.heading + ' · ' : ''}baris ${h.newStart ?? h.oldStart ?? 1} @@`);
    for (const l of h.lines) {
      const prefix = l.kind === 'add' ? '+' : l.kind === 'delete' ? '-' : ' ';
      out.push(`${prefix} ${l.text}`);
    }
  }
  return out.join('\n');
}

export function formatSaveText(result) {
  const out = [];
  if (!result.ok) {
    out.push(`GAGAL [${result.code || result.status}]: ${result.message}`);
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      for (const e of result.errors) {
        out.push(`  - Baris ${e.line} [${e.code}]: ${e.message}`);
        if (e.fixHint) out.push(`    Perbaikan: ${e.fixHint}`);
      }
    } else if (result.fixHint) {
      out.push(`Perbaikan: ${result.fixHint}`);
    }
    return out.join('\n') + '\n';
  }

  const modeLabel = result.committed ? 'TERSIMPAN' : 'DRY-RUN (0 byte diubah)';
  out.push(`[ctx-fold: save | ruang=${result.space} | mode=${modeLabel} | entri=${result.items.length}]`);
  if (result.memoryDir) {
    out.push(`Tujuan   : ${result.memoryDir} (sumber: ${result.source || 'auto'})`);
  }
  if (!result.committed && result.planHash) {
    out.push(`PlanHash : ${result.planHash}`);
  }
  if (result.readOnlyWorkspace) {
    out.push('PERINGATAN: Ruang kerja ini hanya-baca (allowWrite=false). Commit dengan -y akan ditolak.');
  }

  for (const item of result.items) {
    const tag = item.status;
    out.push(`- [${item.entryId}] (${item.type}) -> ${item.topicPath} | ${tag}`);
    if (item.duplicateOfId) {
      out.push(`  Klaim identik sudah ada di ID ${item.duplicateOfId} (dilewati).`);
    }
    if (item.topicWillBeCreated) {
      out.push(`  [BARU] Berkas topik ${item.topicPath} akan dibuat.`);
    }
    if (!result.committed && item.topicDiffText) {
      out.push(item.topicDiffText);
    }
    if (!result.committed && item.activeDiffText) {
      out.push(item.activeDiffText);
    }
  }

  if (!result.committed) {
    const hasPendingWrite = result.items.some(
      (i) => i.status === 'DRY_RUN_VALID' || i.status === 'DRY_RUN_KOREKSI_VALID'
    );
    if (hasPendingWrite) {
      out.push('');
      out.push(
        `Periksa diff di atas. Untuk menyimpan rencana persis ini, jalankan ulang dengan "-y --confirm-plan ${result.planHash}" (atau "-y" untuk menyetujui masukan saat ini).`
      );
    } else {
      out.push('');
      out.push('Tidak ada perubahan baru yang perlu ditulis.');
    }
  } else {
    out.push('');
    out.push(`Selesai: ${result.writtenCount} entri ditulis, ${result.skippedCount} dilewati (idempoten/duplikat).`);
  }
  return out.join('\n') + '\n';
}

function makeTopicSkeleton(spaceId, relPath) {
  const slug = relPath.replace(/^topik\//i, '').replace(/\.md$/i, '');
  const title = slug
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
  return `# ${title || 'Topik'}\n\nRuang = ${spaceId} · Topik = ${slug || 'umum'} · Revisi = 0\n`;
}

function checkCanAutoCreateTopic(relPath) {
  const posix = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return /^topik\/[A-Za-z0-9._/-]+\.md$/i.test(posix);
}

function stripRedundantCorrectionPrefix(relation, entryId) {
  if (!relation) return null;
  const esc = String(entryId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cleaned = String(relation).replace(new RegExp(`^(?:mengoreksi|koreksi)\\s+${esc}\\s*(?:;\\s*)?`, 'i'), '').trim();
  return cleaned || null;
}

/**
 * Deterministic plan fingerprint binding physical target, space, effective inputs
 * (including date & source), action order, initial disk state (or MISSING), and expected output hashes.
 */
function computePlanHash({ memoryDir, space, activeBoard, initialActiveVersion, previewItems }) {
  const spec = {
    schemaVersion: 1,
    memoryDir,
    space,
    activeBoard,
    initialActiveVersion: initialActiveVersion || 'MISSING',
    actions: previewItems.map(({ entry, topicRelPath, preview }) => ({
      entryId: entry.id,
      effectiveEntryId: preview.effectiveEntryId || entry.id,
      type: entry.type,
      action: preview.action,
      status: preview.status,
      topicPath: topicRelPath,
      date: entry.date || null,
      source: entry.source,
      author: entry.author,
      statement: entry.statement,
      scope: entry.scope || null,
      reason: entry.reason || null,
      relation: entry.relation || null,
      activeSection: entry.activeSection,
      activeUpdate: preview.effectiveActiveUpdate || null,
      topicWillBeCreated: Boolean(preview.topicWillBeCreated),
      initialTopicState: preview.initialTopicExistsOnDisk
        ? (preview.topic ? preview.topic.previousVersion : preview.initialTopicVersion)
        : 'MISSING',
      expectedTopicVersion: preview.topic ? preview.topic.version : (preview.initialTopicVersion || null),
      expectedActiveVersion: preview.active ? preview.active.version : (preview.initialActiveVersion || null),
    })),
  };
  return sha256Bytes(Buffer.from(JSON.stringify(spec), 'utf8'));
}

export function opSave({
  dir = null,
  space = null,
  project = null,
  cwd = process.cwd(),
  adrText = null,
  file = null,
  stdinText = null,
  paste = false,
  commit = false,
  confirmPlan = undefined,
  allowBatasUpdate = false,
  maxClaimChars = null,
  maxActiveUpdateChars = null,
  format = 'text',
  pretty = true,
  _clipboardReader = readClipboardText,
} = {}) {
  // N3: Validate explicitly supplied confirmPlan BEFORE reading stdin/clipboard or touching disk
  if (confirmPlan !== undefined) {
    if (typeof confirmPlan !== 'string' || !/^[0-9a-f]{64}$/i.test(confirmPlan)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Nilai confirmPlan tidak sah: harus berupa string 64 karakter heksadesimal SHA-256 (diterima: ${JSON.stringify(confirmPlan)}).`,
        {
          field: 'confirmPlan',
          fixHint: 'Gunakan nilai PlanHash 64 karakter hex persis dari keluaran "ctx-fold save" (dry-run), atau jangan kirim confirmPlan.',
        }
      );
    }
  }

  const resolvedTarget = resolveWorkspaceTarget({ dir, space, project, cwd });
  const ws = resolvedTarget.ws;
  const activeBoard = ws.config.activeBoard || 'AKTIF.md';

  // Enforce exactly ONE source (B7) even when called programmatically
  const hasAdrText = adrText !== null && adrText !== undefined;
  const hasFile = Boolean(file);
  const hasPaste = Boolean(paste);
  const hasStdin = stdinText !== null && stdinText !== undefined;
  const sourceCount = (hasAdrText ? 1 : 0) + (hasFile ? 1 : 0) + (hasPaste ? 1 : 0) + (hasStdin ? 1 : 0);
  if (sourceCount === 0) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Sumber blok Mini-ADR belum diberikan.',
      {
        fixHint: 'Gunakan salah satu: "ctx-fold save --file <adr.md>", "ctx-fold save --paste", atau "ctx-fold save --stdin".',
      }
    );
  }
  if (sourceCount > 1) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Sumber blok Mini-ADR ambigu (lebih dari satu sumber diberikan bersamaan).',
      { fixHint: 'Berikan tepat satu sumber masukan.' }
    );
  }

  let rawText = null;
  if (hasAdrText) {
    rawText = String(adrText);
  } else if (hasFile) {
    const absFile = path.resolve(String(file));
    if (!fs.existsSync(absFile)) {
      throw new CtxFoldError(ERROR_CODES.BERKAS_TIDAK_DITEMUKAN, `Berkas Mini-ADR tidak ditemukan: ${absFile}`, {
        fixHint: 'Pastikan jalur --file benar, atau gunakan --paste / --stdin.',
      });
    }
    rawText = fs.readFileSync(absFile, 'utf8');
  } else if (hasPaste) {
    rawText = _clipboardReader();
  } else if (hasStdin) {
    rawText = String(stdinText);
  }

  const parsed = parseMiniAdr(rawText, {
    activeBoard,
    ...(maxClaimChars ? { maxClaimChars: Number(maxClaimChars) } : {}),
    ...(maxActiveUpdateChars ? { maxActiveUpdateChars: Number(maxActiveUpdateChars) } : {}),
  });

  if (!parsed.ok) {
    const failPayload = {
      ok: false,
      status: ERROR_CODES.ARGUMEN_TIDAK_SAH,
      code: ERROR_CODES.ARGUMEN_TIDAK_SAH,
      space: ws.spaceId,
      memoryDir: ws.root,
      source: resolvedTarget.source,
      committed: false,
      written: false,
      message: `Validasi Mini-ADR gagal (${parsed.errors.length} masalah). 0 byte diubah.`,
      errors: parsed.errors,
    };
    Object.defineProperty(failPayload, '_rendered', {
      value: format === 'json'
        ? (pretty ? JSON.stringify(failPayload, null, 2) + '\n' : JSON.stringify(failPayload) + '\n')
        : formatSaveText(failPayload),
      enumerable: false,
    });
    return failPayload;
  }

  // Snapshot initial active board SHA for planHash
  const activeResInit = resolveWorkspacePath(ws, activeBoard, { mustExist: true, checkExtension: true });
  const initialActiveBuf = fs.readFileSync(activeResInit.realPath);
  const initialActiveVersion = sha256Bytes(initialActiveBuf);

  // Always run full dry-run chain FIRST (zero writes, verifies multi-entry chains, parent dirs & policies!)
  const initialTopics = new Map();
  const initialJournal = new JournalSnapshot(ws);
  const virtualBuffers = new Map();
  const virtualEvidence = [];
  const previewItems = [];

  for (const entry of parsed.entries) {
    const topicRes = resolveWorkspacePath(ws, entry.topic, {
      mustExist: false,
      checkExtension: true,
    });
    const canCreate = !topicRes.exists && checkCanAutoCreateTopic(topicRes.relPath);
    if (!topicRes.exists && !canCreate) {
      throw new CtxFoldError(
        ERROR_CODES.BERKAS_TIDAK_DITEMUKAN,
        `Berkas topik "${topicRes.relPath}" tidak ditemukan (pembuatan otomatis hanya diizinkan di dalam folder topik/).`,
        {
          path: topicRes.relPath,
          fixHint: `Ubah Target ke "topik/${path.posix.basename(topicRes.relPath)}" atau buat berkasnya terlebih dahulu.`,
        }
      );
    }

    const key = targetKey(topicRes);
    if (!initialTopics.has(key)) {
      const version = topicRes.exists ? sha256Bytes(fs.readFileSync(topicRes.realPath)) : null;
      initialTopics.set(key,{rel:topicRes.relPath,version});
    }
    let currentTopicStr = '';
    if (virtualBuffers.has(key)) {
      currentTopicStr = virtualBuffers.get(key).toString('utf8');
    } else if (topicRes.exists) {
      currentTopicStr = fs.readFileSync(topicRes.realPath, 'utf8');
    }
    const existingIdInTopic = Boolean(findTopicEntrySection(currentTopicStr, entry.id));
    // Activate correction mode ONLY when relation explicitly corrects this exact existing ID (B5)
    const useCorrection = Boolean(
      entry.isCorrection && existingIdInTopic && entry.correctionTargetId === entry.id
    );

    const options = {
      dir: ws.root,
      space: ws.spaceId,
      id: entry.id,
      topic: entry.topic,
      active: activeBoard,
      kind: entry.kind,
      date: entry.date,
      author: entry.author,
      statement: entry.statement,
      scope: entry.scope,
      reason: entry.reason,
      source: entry.source,
      relation: useCorrection ? stripRedundantCorrectionPrefix(entry.relation, entry.id) : entry.relation,
      activeSection: entry.activeSection,
      customActiveUpdate: entry.customActiveUpdate,
      autoActiveUpdateFromClaim: true,
      correction: useCorrection,
      supersededTargetId: entry.supersededTargetId,
      correctionTargetId: entry.correctionTargetId,
      maxStatementChars: maxClaimChars || 260,
      maxActiveUpdateChars: maxActiveUpdateChars || 300,
      checkDuplicateClaim: true,
      protectBatas: true,
      allowBatasUpdate,
      adrType: entry.type,
      allowNewTopic: canCreate,
      cleanLegacyPlaceholder: true,
      requireCommittedJournal: true,
      pretty,
    };
    const prev = previewRecord({ ...options, _snapshot:initialJournal,
      _virtualBuffers:virtualBuffers, _virtualEvidence:virtualEvidence });

    if (prev._previewTopicBuf) virtualBuffers.set(key, prev._previewTopicBuf);
    if (prev._previewActiveBuf) virtualBuffers.set(targetKey(activeResInit), prev._previewActiveBuf);
    if (prev._plannedEvidence) virtualEvidence.push(prev._plannedEvidence);

    previewItems.push({
      entry,
      options,
      key,
      useCorrection,
      canCreate,
      topicRelPath: topicRes.relPath,
      preview: prev,
    });
  }

  const planHash = computePlanHash({
    memoryDir: ws.root,
    space: ws.spaceId,
    activeBoard,
    initialActiveVersion,
    previewItems,
  });

  // Dry-run mode ends here — 0 bytes written to disk!
  if (!commit) {
    const payload = {
      ok: true,
      status: 'DRY_RUN_SELESAI',
      space: ws.spaceId,
      source: resolvedTarget.source,
      memoryDir: ws.root,
      planHash,
      readOnlyWorkspace: !ws.config.allowWrite,
      committed: false,
      written: false,
      items: previewItems.map(({ entry, topicRelPath, preview }) => ({
        entryId: preview.effectiveEntryId || entry.id,
        type: entry.type,
        topicPath: topicRelPath,
        status: preview.status,
        action: preview.action,
        duplicateOfId: preview.duplicateOfId || null,
        topicWillBeCreated: Boolean(preview.topicWillBeCreated),
        topicDiff: preview.topicDiff,
        activeDiff: preview.activeDiff,
        topicDiffText: formatStructuredDiffText(topicRelPath, preview.topicDiff, {
          isNew: Boolean(preview.topicWillBeCreated),
        }),
        activeDiffText: formatStructuredDiffText(activeBoard, preview.activeDiff),
      })),
    };
    Object.defineProperty(payload, '_rendered', {
      value: format === 'json'
        ? (pretty ? JSON.stringify(payload, null, 2) + '\n' : JSON.stringify(payload) + '\n')
        : formatSaveText(payload),
      enumerable: false,
    });
    return payload;
  }

  // Verify --confirm-plan hash BEFORE touching disk (B4.1 + N3)
  if (confirmPlan !== undefined) {
    const wantedHash = confirmPlan.toLowerCase();
    if (wantedHash !== planHash) {
      throw new CtxFoldError(
        ERROR_CODES.VERSI_BERUBAH,
        `Sidik jari rencana (--confirm-plan) tidak cocok: diharapkan "${wantedHash}", saat ini "${planHash}". Berkas atau masukan telah berubah sejak pratinjau. 0 byte diubah.`,
        {
          expectedPlanHash: wantedHash,
          actualPlanHash: planHash,
          fixHint: 'Jalankan ulang "ctx-fold save" tanpa -y untuk memeriksa diff terbaru dan mendapatkan PlanHash baru.',
        }
      );
    }
  }

  // Commit mode: enforce write permission before any file creation or opRecord()
  if (!ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Izin tulis nonaktif pada ruang "${ws.spaceId}" (allowWrite=false).`
    );
  }

  return withWriterLock(ws.internalDir, ws.spaceId, () => {
    function verifyFile(rel, key, version) {
      const target = resolveWorkspacePath(ws,rel,{mustExist:false,checkExtension:true});
      const buf = target.exists ? fs.readFileSync(target.realPath) : null;
      if (buf) assertFileSpaceHeader(ws,rel,buf);
      if (targetKey(target) !== key || (buf ? sha256Bytes(buf) : null) !== version) {
        throw new CtxFoldError(ERROR_CODES.KONFLIK_REVISI, 'Target berubah sejak preview: ' + rel, {path:rel});
      }
      return target;
    }

    const boardKey = targetKey(activeResInit);
    const targets = [verifyFile(activeBoard,boardKey,initialActiveVersion)];
    for (const [key, {rel,version}] of initialTopics) targets.push(verifyFile(rel,key,version));
    initialJournal.checkStable();
    const snapshot = new JournalSnapshot(ws);
    snapshot.checkPending(targets);

    // Track live chained versions/revisions per entry (B4.2) & honest per-entry status report
    const liveTopics = new Map();
    let liveActiveVersion = initialActiveVersion;
    let liveActiveRevision = null;
    for (const item of previewItems) {
      if (item.preview.active && liveActiveRevision === null) {
        liveActiveRevision = item.preview.active.previousRevision;
      }
    }

    const batchReport = previewItems.map(({ entry, topicRelPath, preview }) => ({
      entryId: preview.effectiveEntryId || entry.id,
      type: entry.type,
      topicPath: topicRelPath,
      outcome: 'not_attempted',
      status: null,
      written: false,
      transactionId: null,
      errorCode: null,
      errorMessage: null,
    }));

    const finalItems = [];
    let writtenCount = 0;
    let skippedCount = 0;

    for (let idx = 0; idx < previewItems.length; idx++) {
      const { entry, useCorrection, canCreate, topicRelPath, preview, options, key } = previewItems[idx];
      const reportRow = batchReport[idx];

      try {
        snapshot.checkStable();
        verifyFile(activeBoard,boardKey,liveActiveVersion);
        const version = liveTopics.get(key)?.version ?? initialTopics.get(key).version;
        verifyFile(topicRelPath,key,version);
        if (preview.action === 'SKIP_IDEMPOTENT' || preview.action === 'SKIP_DUPLICATE') {
          const actual = previewRecord({ ...options, _snapshot:snapshot, allowNewTopic:false,
            expectedTopicVersion:version, expectedActiveVersion:liveActiveVersion });
          if (actual.action !== preview.action || actual.effectiveEntryId !== preview.effectiveEntryId ||
              actual.duplicateOfId !== preview.duplicateOfId || actual.effectiveActiveUpdate !== preview.effectiveActiveUpdate) {
            throw new CtxFoldError(ERROR_CODES.KONFLIK_ID, 'Bukti skip berubah sejak preview.');
          }
          snapshot.checkStable();
          skippedCount++;
          reportRow.outcome = 'skipped';
          reportRow.status = preview.status;
          finalItems.push({
            entryId: preview.effectiveEntryId || entry.id,
            type: entry.type,
            topicPath: topicRelPath,
            status: preview.status,
            duplicateOfId: preview.duplicateOfId || null,
            written: false,
          });
          continue;
        }

        let expectedTopicVersion = liveTopics.has(key)
          ? liveTopics.get(key).version
          : (preview.topic ? preview.topic.previousVersion : null);
        let expectedTopicRevision = liveTopics.has(key)
          ? liveTopics.get(key).revision
          : (preview.topic ? preview.topic.previousRevision : null);

        let createTopicSkeleton = null;
        if (canCreate && !liveTopics.has(key)) {
          const skeletonText = makeTopicSkeleton(ws.spaceId, topicRelPath);
          const skeletonBuf = Buffer.from(skeletonText, 'utf8');
          const skeletonSha = sha256Bytes(skeletonBuf);
          if (preview.skeletonSha256 && skeletonSha !== preview.skeletonSha256) {
            throw new CtxFoldError(
              ERROR_CODES.VERSI_BERUBAH,
              `Hash skeleton untuk topik baru "${topicRelPath}" tidak cocok dengan pratinjau.`,
              { path: topicRelPath }
            );
          }
          // N4a: Defer physical creation of new topic & parent dirs into opRecord() under write.lock!
          createTopicSkeleton = {
            content: skeletonText,
            expectedSha256: skeletonSha,
          };
          expectedTopicVersion = skeletonSha;
          expectedTopicRevision = 0;
        }

        const rec = recordUnderLock(ws, {
          dir: ws.root,
          space: ws.spaceId,
          id: entry.id,
          topic: topicRelPath,
          expectedTopicRevision,
          expectedTopicVersion,
          active: activeBoard,
          expectedActiveRevision: liveActiveRevision,
          expectedActiveVersion: liveActiveVersion,
          kind: entry.kind,
          date: entry.date,
          author: entry.author,
          statement: entry.statement,
          scope: entry.scope,
          reason: entry.reason,
          source: entry.source,
          relation: useCorrection ? stripRedundantCorrectionPrefix(entry.relation, entry.id) : entry.relation,
          activeSection: entry.activeSection,
          activeUpdate: preview.effectiveActiveUpdate,
          correction: useCorrection,
          cleanLegacyPlaceholder: true,
          createTopicSkeleton,
          logMetrics: false,
          pretty,
        }, snapshot, true, id => { reportRow.transactionId = id; });

        if (rec.topic) {
          liveTopics.set(key, {
            version: rec.topic.version,
            revision: rec.topic.revision,
          });
        }
        if (rec.active) {
          liveActiveVersion = rec.active.version;
          liveActiveRevision = rec.active.revision;
        }

        if (rec.written) writtenCount++;
        else skippedCount++;

        reportRow.outcome = rec.written ? 'completed' : 'skipped';
        reportRow.status = rec.status;
        reportRow.written = Boolean(rec.written);
        reportRow.transactionId = rec.transactionId || null;

        finalItems.push({
          entryId: rec.effectiveEntryId || entry.id,
          type: entry.type,
          topicPath: topicRelPath,
          status: rec.status,
          written: Boolean(rec.written),
          topicRevision: rec.topic ? rec.topic.revision : null,
          activeRevision: rec.active ? rec.active.revision : null,
          transactionId: rec.transactionId || null,
        });
        if (rec.written) snapshot.appended(rec.transactionId);
      } catch (err) {
        reportRow.transactionId ||= err?.details?.transactionId || null;
        const ownPending = reportRow.transactionId && listPendingTransactions(ws.internalDir)
          .some(tx => tx.txId === reportRow.transactionId);
        const hadSideEffect = Boolean(err?.details?.topicWritten || err?.details?.activeWritten);
        const needsRecovery = Boolean(ownPending || hadSideEffect);
        if (!reportRow.written) reportRow.outcome = needsRecovery ? 'needs_recovery' : 'failed_before_write';
        reportRow.errorCode = err instanceof CtxFoldError ? err.code : 'GALAT_INTERNAL';
        reportRow.errorMessage = err?.message || String(err);

        const completedIds = batchReport.filter((r) => r.outcome === 'completed').map((r) => r.entryId);
        const summaryParts = [
          `Penyimpanan berhenti pada entri "${reportRow.entryId}" (${topicRelPath}): ${reportRow.errorMessage}`,
        ];
        if (completedIds.length > 0) {
          summaryParts.push(`Entri yang SUDAH tersimpan sebelumnya: ${completedIds.join(', ')} (tidak di-rollback).`);
        }
        if (needsRecovery) {
          summaryParts.push(`Ada transaksi tertunda; jalankan "ctx-fold record --dir "${ws.root}" --space ${ws.spaceId} --recover".`);
        }

        throw new CtxFoldError(
          err instanceof CtxFoldError ? err.code : ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
          summaryParts.join(' '),
          {
            ...(err instanceof CtxFoldError ? err.details : {}),
            failedEntryId: reportRow.entryId,
            needsRecovery,
            batchReport,
            fixHint: needsRecovery
              ? `Pulihkan transaksi tertunda terlebih dahulu dengan "ctx-fold record --dir "${ws.root}" --space ${ws.spaceId} --recover".`
              : 'Perbaiki masalah pada entri yang gagal lalu jalankan ulang save (entri yang sudah tersimpan akan dilewati secara idempoten).',
          }
        );
      }
    }

    const payload = {
      ok: true,
      status: 'TERSIMPAN',
      space: ws.spaceId,
      source: resolvedTarget.source,
      memoryDir: ws.root,
      planHash,
      committed: true,
      written: writtenCount > 0,
      writtenCount,
      skippedCount,
      items: finalItems,
      batchReport,
    };
    Object.defineProperty(payload, '_rendered', {
      value: format === 'json'
        ? (pretty ? JSON.stringify(payload, null, 2) + '\n' : JSON.stringify(payload) + '\n')
        : formatSaveText(payload),
      enumerable: false,
    });
    return payload;
  });
}
