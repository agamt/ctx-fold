// Strictly read-only record preview (dry-run + diff), unified planning, duplicate-claim check,
// length caps, physical-identity pending-tx parity, and Batas write policy guard.
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { JournalSnapshot, requireEvidence, targetKey } from './journal-evidence.mjs';
import { createFenceTracker, matchTopicEntryHeading, findTopicEntrySection } from '../utf8.mjs';
import {
  activeSectionHasExactUpdate, buildUpdatedActiveContent, canonicalEntryFingerprint,
  formatTopicEntry, samePhysicalFile, extractActiveSectionLine, joinLinesPreserveEol,
  escapeRegExp, LEGACY_SECTION_PLACEHOLDERS, entryMatchesExistingSection,
  bumpMarkdownRevision, hasLastUpdateMarker, hasSameLineTopicRef,
} from './record-content.mjs';
import { buildStructuredDiff } from '../diff.mjs';
import {
  assertFileSpaceHeader,
  openWorkspace,
  resolveWorkspacePath,
} from '../workspace.mjs';
import { detectEncodingMeta, sha256Bytes } from '../utf8.mjs';
import { normalizeClaimText } from '../adr/parser.mjs';

export { LEGACY_SECTION_PLACEHOLDERS };

const KNOWN_NON_AUTHOR_PREFIXES = new Set([
  'url', 'http', 'https', 'ftp', 'file', 'path', 'catatan', 'note', 'error', 'warning', 'id', 'status',
]);

export function getExactLegacyPlaceholder(activeText, sectionName) {
  const key = String(sectionName || 'Yang berlaku').trim().toLowerCase();
  const placeholder = LEGACY_SECTION_PLACEHOLDERS[key];
  if (!placeholder) return null;
  const sec = extractActiveSectionLine(activeText, sectionName);
  if (!sec.matched) return null;
  if (sec.body.trim() === placeholder) {
    return placeholder;
  }
  return null;
}

export function stripExactLegacyPlaceholderFromActiveText(activeText, sectionName, placeholder) {
  if (!placeholder) return activeText;
  const sec = extractActiveSectionLine(activeText, sectionName);
  if (!sec.matched) return activeText;
  const body = sec.body.trim();
  const esc = escapeRegExp(placeholder);
  const re = new RegExp(`^${esc}(?:[ \\t]+(.*))?$`);
  const m = body.match(re);
  if (!m) return activeText;
  const rest = (m[1] || '').trim();
  const normPrefix = `${sec.prefix.replace(/[ \t]+$/, '')} `;
  sec.parsed.entries[sec.lineIndex].text = rest ? `${normPrefix}${rest}` : normPrefix;
  return joinLinesPreserveEol(sec.parsed);
}

export { findTopicEntrySection };

/**
 * Parse all structured entries in a topic Markdown file (outside code fences)
 * to inspect entry kinds, ALL relations per entry, duplicate IDs, valid SUPERSEDE chains,
 * and ambiguous/invalid legacy relations.
 * N1: Only entries with kind "Penggantian keputusan" (SUPERSEDE) may mark a target as superseded.
 * N2a: Collect ALL relations and ALL occurrences of each ID before building indexes;
 *      NEVER pick a predecessor by line order when multiple relations or duplicate IDs exist.
 */
export function parseTopicEntriesIndex(text) {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const rawBlocks = [];
  const prose = createFenceTracker();
  let current = null;

  for (const line of lines) {
    if (!prose(line)) continue;
    const h = matchTopicEntryHeading(line);
    if (h) {
      current = {
        id: h.id,
        headingLine: line,
        kind: h.kind,
        relations: [],
      };
      rawBlocks.push(current);
      continue;
    }
    if (!current) continue;
    if (/^#{1,2}\s+/.test(line)) {
      current = null;
      continue;
    }
    const relMatch = line.match(/^-\s*Hubungan\s*[—–:-]\s*(.+)$/);
    if (relMatch) {
      current.relations.push(relMatch[1].trim());
    }
  }

  // Group all blocks by ID first so duplicate IDs are detected before building indexes
  const blocksById = new Map();
  for (const blk of rawBlocks) {
    if (!blocksById.has(blk.id)) blocksById.set(blk.id, []);
    blocksById.get(blk.id).push(blk);
  }

  const entries = new Map();
  const supersededBy = new Map();
  const validSupersedeTarget = new Map();
  const ambiguousEntries = new Map();
  const invalidRelations = [];

  for (const [id, blocks] of blocksById.entries()) {
    if (blocks.length > 1) {
      const kinds = blocks.map((b) => b.kind || '(kosong)');
      const allRels = blocks.flatMap((b) => b.relations);
      entries.set(id, {
        id,
        headingLine: blocks[0].headingLine,
        kind: kinds.join(' / '),
        relation: allRels.join(' | ') || null,
        relations: allRels,
        duplicateCount: blocks.length,
      });
      ambiguousEntries.set(id, {
        reason: 'ID_DUPLIKAT_DALAM_TOPIK',
        count: blocks.length,
        kinds,
        relations: allRels,
      });
      invalidRelations.push({
        id,
        kind: kinds.join(' / '),
        relation: allRels.join(' | ') || '(duplikasi heading ID)',
        targetId: null,
        reason: 'ID_DUPLIKAT_DALAM_TOPIK',
      });
      continue;
    }

    const blk = blocks[0];
    entries.set(id, {
      id: blk.id,
      headingLine: blk.headingLine,
      kind: blk.kind,
      relation: blk.relations.length === 1 ? blk.relations[0] : (blk.relations.join(' | ') || null),
      relations: blk.relations,
      duplicateCount: 1,
    });

    const isSupersedeKind = /^penggantian keputusan$/i.test(blk.kind || '');
    if (isSupersedeKind) {
      const validTargets = [];
      const nonMatchingRels = [];
      for (const rel of blk.relations) {
        const sup = rel.match(/^menggantikan\s+([A-Za-z0-9][A-Za-z0-9._-]{0,48})$/i);
        if (sup) validTargets.push(sup[1]);
        else nonMatchingRels.push(rel);
      }
      if (validTargets.length === 1 && nonMatchingRels.length === 0) {
        const targetId = validTargets[0];
        validSupersedeTarget.set(id, targetId);
        if (supersededBy.has(targetId) && supersededBy.get(targetId) !== id) {
          ambiguousEntries.set(targetId, {
            reason: 'PENGGANTI_GANDA',
            replacers: [supersededBy.get(targetId), id],
          });
          invalidRelations.push({
            id,
            kind: blk.kind,
            relation: blk.relations.join(' | '),
            targetId,
            reason: 'PENGGANTI_GANDA',
          });
        } else {
          supersededBy.set(targetId, id);
        }
      } else {
        const reason =
          validTargets.length > 1
            ? 'RELASI_PENGGANTIAN_GANDA'
            : 'RELASI_SUPERSEDE_TIDAK_LENGKAP';
        ambiguousEntries.set(id, {
          reason,
          targets: validTargets,
          relations: blk.relations,
        });
        invalidRelations.push({
          id,
          kind: blk.kind || '(kosong)',
          relation: blk.relations.join(' | ') || '(kosong)',
          targetId: validTargets.join(', ') || null,
          reason,
        });
      }
    } else {
      // N1: Non-SUPERSEDE entry with operational "Menggantikan <ID>" must NOT deactivate target
      for (const rel of blk.relations) {
        const sup = rel.match(/(?:^|[;,\s])menggantikan\s+([A-Za-z0-9][A-Za-z0-9._-]{0,48})/i);
        if (sup) {
          invalidRelations.push({
            id,
            kind: blk.kind || '(kosong)',
            relation: rel,
            targetId: sup[1],
            reason: 'RELASI_MENGGANTIKAN_NON_SUPERSEDE',
          });
        }
      }
    }
  }

  return { entries, supersededBy, validSupersedeTarget, ambiguousEntries, invalidRelations };
}

/**
 * N2 + N2a: Walk valid SUPERSEDE predecessor chain back to root origin to determine whether
 * Batas/CONSTRAINT protection is inherited. Rejects cycles, missing predecessors, duplicate IDs,
 * or multiple/ambiguous relations without picking any predecessor by line order.
 */
function resolveSupersedeOriginChain(topicIndex, startId, topicRelPath) {
  const visited = new Set();
  const chain = [];
  let curId = startId;
  let inheritsBatas = false;

  for (;;) {
    if (visited.has(curId)) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Terdeteksi siklus pada rantai SUPERSEDE di "${topicRelPath}" (melibatkan "${curId}").`,
        {
          path: topicRelPath,
          cycleId: curId,
          chain,
          fixHint: 'Periksa relasi "Menggantikan" pada riwayat topik agar tidak membentuk siklus.',
        }
      );
    }
    visited.add(curId);

    if (topicIndex.ambiguousEntries.has(curId)) {
      const amb = topicIndex.ambiguousEntries.get(curId);
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Asal rantai SUPERSEDE ambigu pada "${topicRelPath}" di ID "${curId}" (${amb.reason}). Penggantian ditolak agar perlindungan Batas tidak hilang.`,
        {
          path: topicRelPath,
          ambiguousEntryId: curId,
          ambiguityReason: amb.reason,
          ambiguityDetails: amb,
          chain,
          fixHint: `Perbaiki entri "${curId}" pada "${topicRelPath}" agar ID unik dan hanya memiliki tepat satu baris "- Hubungan — Menggantikan <ID>".`,
        }
      );
    }

    const entry = topicIndex.entries.get(curId);
    if (!entry) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Asal rantai SUPERSEDE tidak dapat dipastikan di "${topicRelPath}": pendahulu "${curId}" tidak ditemukan.`,
        {
          path: topicRelPath,
          missingPredecessorId: curId,
          chain,
          fixHint: `Pastikan seluruh rantai pendahulu hingga entri asal ada di "${topicRelPath}".`,
        }
      );
    }
    chain.push(curId);
    if (/batasan/i.test(entry.kind || '')) {
      inheritsBatas = true;
    }

    const isSupersedeKind = /^penggantian keputusan$/i.test(entry.kind || '');
    if (!isSupersedeKind) {
      return {
        originId: curId,
        originKind: entry.kind || '',
        inheritsBatas,
        chain,
      };
    }

    const prevId = topicIndex.validSupersedeTarget.get(curId);
    if (!prevId) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Asal rantai SUPERSEDE tidak dapat dipastikan di "${topicRelPath}": entri "${curId}" memiliki relasi penggantian tidak lengkap atau ambigu.`,
        {
          path: topicRelPath,
          ambiguousEntryId: curId,
          relation: entry.relation || null,
          fixHint: `Perbaiki relasi pada "${curId}" menjadi satu relasi utuh "Menggantikan <ID>" atau gunakan entri baru yang jelas.`,
        }
      );
    }
    curId = prevId;
  }
}

/**
 * Scan topic Markdown for an identical normalized claim even under a different ID.
 * Handles statements with colons (e.g. "URL: https://...") without falsely stripping non-author prefixes.
 */
export function findDuplicateClaimInTopic(topicText, statement, author = null) {
  const needle = normalizeClaimText(statement);
  if (!needle) return null;
  const needleWithAuthor = author ? normalizeClaimText(`${author}: ${statement}`) : null;
  const clean = topicText.startsWith('\uFEFF') ? topicText.slice(1) : topicText;
  const lines = clean.split(/\r?\n/);
  let currentId = null;
  let currentHeading = null;
  const prose = createFenceTracker();

  for (const line of lines) {
    if (!prose(line)) continue;
    if (/^#{1,2}\s+/.test(line)) {
      currentId = matchTopicEntryHeading(line)?.id;
      currentHeading = line;
      continue;
    }
    const stmtMatch = line.match(/^-\s*Pernyataan dan pihak yang menyampaikan\s*[—–:-]\s*(.+)$/);
    if (stmtMatch && currentId) {
      const rawStmt = stmtMatch[1].trim();
      const normFull = normalizeClaimText(rawStmt);
      if (normFull === needle || (needleWithAuthor && normFull === needleWithAuthor)) {
        return { id: currentId, headingLine: currentHeading };
      }
      // Cross-author match: strip human/role author prefix only when prefix is not a known non-author token (like URL/http)
      const authorSep = rawStmt.match(/^([A-Za-z][A-Za-z0-9 ._-]{0,40}):\s+(.+)$/);
      if (authorSep) {
        const prefix = authorSep[1].trim().toLowerCase();
        const rest = authorSep[2].trim();
        if (!KNOWN_NON_AUTHOR_PREFIXES.has(prefix) && !rest.startsWith('//')) {
          if (normalizeClaimText(rest) === needle) {
            return { id: currentId, headingLine: currentHeading };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Enforce append-only protection on **Batas** unless entry type is CONSTRAINT / SUPERSEDE
 * or explicit allowBatasUpdate is provided.
 */
export function checkBatasWritePolicy({ activeSection, adrType = null, allowBatasUpdate = false }) {
  if (String(activeSection || '').trim().toLowerCase() !== 'batas') return { ok: true };
  if (allowBatasUpdate) return { ok: true };
  if (adrType === 'CONSTRAINT' || adrType === 'SUPERSEDE') return { ok: true };
  return {
    ok: false,
    message: `Menulis ke bagian **Batas** hanya diizinkan untuk TYPE CONSTRAINT atau SUPERSEDE (diterima: ${adrType || 'tanpa tipe'}).`,
    fixHint: 'Ubah TYPE menjadi CONSTRAINT (untuk larangan/batas baru) atau arahkan papan ke "Yang berlaku" / "Belum diputuskan".',
  };
}

/**
 * Validate that no parent path segment between ws.root and target fullPath is an existing non-directory file.
 */
export function assertParentPathIsDirectory(wsRoot, targetFullPath, relPath) {
  let cur = path.dirname(targetFullPath);
  const rootNorm = path.resolve(wsRoot);
  while (cur && path.resolve(cur) !== rootNorm) {
    try {
      const st = fs.lstatSync(cur);
      if (!st.isDirectory()) {
        const relParent = path.relative(rootNorm, cur).split(path.sep).join('/');
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Induk jalur "${relParent}" adalah berkas biasa (bukan direktori), sehingga tidak dapat membuat "${relPath}".`,
          {
            path: relPath,
            blockingParent: relParent,
            fixHint: `Ubah Target ke jalur topik yang induknya direktori valid, bukan di bawah berkas "${relParent}".`,
          }
        );
      }
      break; // existing directory found; ancestors above it are already directories
    } catch (err) {
      if (err instanceof CtxFoldError) throw err;
      if (err && err.code === 'ENOENT') {
        const next = path.dirname(cur);
        if (next === cur) break;
        cur = next;
        continue;
      }
      throw new CtxFoldError(
        ERROR_CODES.AKSES_DITOLAK,
        `Gagal memeriksa direktori induk untuk "${relPath}": ${err.message}`,
        { path: relPath }
      );
    }
  }
}


/**
 * Shared entry-bound evidence verifier for ALL idempotent retry paths (SUPERSEDE, ordinary entries,
 * and corrections like D1-K1). Never infers idempotency from shared board text belonging to another entry.
 */
function assertRetryEvidenceMatches({
  entryId,
  adrType = null,
  topicRelPath = '',
  activeRelPath = null,
  activeText = null,
  activeSection = 'Yang berlaku',
  effUpd = null,
  entryEvidence = null,
  topicIndex = null,
  isCorrection = false,
}) {
  const reqActiveSec = String(activeSection || 'Yang berlaku').trim();
  const reqUpd = effUpd ? String(effUpd).trim() : null;
  const label = adrType === 'SUPERSEDE' ? 'SUPERSEDE' : isCorrection ? 'koreksi' : 'entri';

  if (topicIndex && topicIndex.ambiguousEntries.has(entryId)) {
    const amb = topicIndex.ambiguousEntries.get(entryId);
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `Retry ${label} "${entryId}" ditolak karena entri tersimpan pada "${topicRelPath}" ambigu (${amb.reason}).`,
      {
        path: topicRelPath,
        entryId,
        ambiguityReason: amb.reason,
        fixHint: `Perbaiki entri "${entryId}" pada "${topicRelPath}" agar unik dan memiliki relasi tunggal, atau gunakan ID baru.`,
      }
    );
  }

  if (entryEvidence && entryEvidence.status === 'CONFLICT') {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `Retry ${label} "${entryId}" ditolak karena bukti transaksi milik entri "${entryId}" bertentangan (${entryEvidence.reason}).`,
      {
        path: topicRelPath,
        entryId,
        requestedSection: reqActiveSec,
        requestedActiveUpdate: reqUpd,
        evidenceStatus: entryEvidence.status,
        evidenceReason: entryEvidence.reason,
        fixHint: 'Periksa jurnal transaksi di .ctx-fold/journal/ agar konsisten dengan berkas fisik dan isi topik saat ini, atau gunakan ID baru.',
      }
    );
  }

  if (entryEvidence?.status === 'MISSING' && entryEvidence.allowFallback) {
    if (!activeRelPath || (reqUpd ? activeSectionHasExactUpdate(activeText,activeSection,reqUpd)
      : hasSameLineTopicRef(activeText,topicRelPath,entryEvidence.revision) ||
        hasLastUpdateMarker(activeText,topicRelPath,entryEvidence.revision,entryId))) return;
    throw new CtxFoldError(ERROR_CODES.KONFLIK_PEMULIHAN, 'Entri tanpa jurnal tidak memiliki bukti papan.');
  }
  if (!activeRelPath && entryEvidence?.status === 'MATCHED') return;

  if (!entryEvidence || entryEvidence.status === 'MISSING') {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `Retry ${label} "${entryId}" tidak dapat dibuktikan kesamaan tujuan papan dan ringkasan papan: tidak ditemukan bukti transaksi selesai (COMMITTED) milik entri "${entryId}" pada ruang dan topik "${topicRelPath}".`,
      {
        path: topicRelPath,
        entryId,
        requestedSection: reqActiveSec,
        requestedActiveUpdate: reqUpd,
        evidenceStatus: entryEvidence?.status || 'MISSING',
        fixHint: 'Pastikan jurnal transaksi COMMITTED untuk entri ini tersedia dan cocok dengan berkas fisik serta isi topik saat ini, atau gunakan ID baru untuk perubahan baru.',
      }
    );
  }

  const ev = entryEvidence.evidence;
  if (!entryEvidence.activeTargetMatches) {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `Entri ${label} "${entryId}" tersimpan pada target papan aktif "${ev.activePath || '(tanpa papan aktif)'}", bukan "${activeRelPath || '(tanpa papan aktif)'}".`,
      {
        path: topicRelPath,
        entryId,
        existingActivePath: ev.activePath || null,
        requestedActivePath: activeRelPath || null,
        evidenceSource: ev.source,
        committedTransactionId: ev.txId,
        fixHint: 'Samakan berkas papan aktif, tujuan bagian papan, dan ringkasan papan dengan entri tersimpan untuk retry idempoten, atau gunakan ID baru.',
      }
    );
  }

  const sectionMatches = ev.activeSection?.trim().toLowerCase() === reqActiveSec.toLowerCase();
  if (!ev.activeUpdate && !reqUpd && sectionMatches) return;
  if (!ev.activeSection || !ev.activeUpdate || !reqUpd) {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `Bukti transaksi untuk ${label} "${entryId}" tidak memuat tujuan bagian papan dan ringkasan papan secara lengkap.`,
      {
        path: topicRelPath,
        entryId,
        existingSection: ev.activeSection || null,
        existingActiveUpdate: ev.activeUpdate || null,
        requestedSection: reqActiveSec,
        requestedActiveUpdate: reqUpd,
        evidenceSource: ev.source,
        committedTransactionId: ev.txId,
        fixHint: 'Gunakan ID baru untuk perubahan baru, atau pastikan bukti transaksi memuat bagian dan ringkasan papan secara lengkap.',
      }
    );
  }

  const updateMatches = ev.activeUpdate.trim() === reqUpd;
  if (!sectionMatches || !updateMatches) {
    const detailMsg = !sectionMatches && !updateMatches
      ? `Entri ${label} "${entryId}" sudah tersimpan pada bagian papan "${ev.activeSection}" dengan ringkasan "${ev.activeUpdate}", bukan "${reqActiveSec}" dengan "${reqUpd}".`
      : !sectionMatches
        ? `Entri ${label} "${entryId}" sudah tersimpan pada bagian papan "${ev.activeSection}", bukan "${reqActiveSec}".`
        : `Ringkasan papan untuk ${label} "${entryId}" berbeda dengan bukti tersimpan ("${ev.activeUpdate}" != "${reqUpd}") pada bagian "${ev.activeSection}".`;
    throw new CtxFoldError(ERROR_CODES.KONFLIK_ID, detailMsg, {
      path: topicRelPath,
      entryId,
      existingSection: ev.activeSection,
      existingActiveUpdate: ev.activeUpdate,
      requestedSection: reqActiveSec,
      requestedActiveUpdate: reqUpd,
      evidenceSource: ev.source,
      committedTransactionId: ev.txId,
      fixHint: 'Untuk retry idempoten, samakan persis tujuan papan dan ringkasan papan dengan entri tersimpan; untuk perubahan baru, gunakan ID baru.',
    });
  }
}

/**
 * Pure entry-action planner shared by previewRecord and opSave so preview and commit NEVER diverge.
 * Resolves exact action, effectiveEntryId (including existing identical correction D1-K1..K100),
 * effectiveKind, effectiveRelation, and effectiveActiveUpdate.
 */
export function planEntryAction({
  topicText,
  activeText = null,
  entryId,
  entryFields,
  correction = false,
  correctionId = null,
  customActiveUpdate = null,
  explicitActiveUpdate = null,
  autoActiveUpdateFromClaim = false,
  checkDuplicateClaim = false,
  adrType = null,
  activeSection = 'Yang berlaku',
  supersededTargetId = null,
  correctionTargetId = null,
  allowBatasUpdate = false,
  topicRelPath = '',
  activeRelPath = null,
  entryEvidence = null,
  getCorrectionEvidence = null,
}) {
  const existingSection = findTopicEntrySection(topicText, entryId);
  const topicIndex = parseTopicEntriesIndex(topicText);
  const existingEntryMeta = topicIndex.entries.get(entryId);
  const headingKindMatches =
    !existingEntryMeta ||
    !existingEntryMeta.kind ||
    existingEntryMeta.kind.trim().toLowerCase() ===
      String(entryFields.kind || 'Keputusan pemilik').trim().toLowerCase();

  // 0. Exact idempotency check FIRST (N5 + N5a: identical retry returns IDEMPOTEN_TIDAK_DIUBAH ONLY when
  //    topic entry, heading kind, relation, target board section, AND effective summary all match
  //    entry-bound evidence belonging to this same entry in the same space & physical topic!)
  if (existingSection && headingKindMatches && entryMatchesExistingSection(existingSection, entryFields)) {
    const effUpd =
      customActiveUpdate ?? explicitActiveUpdate ?? (autoActiveUpdateFromClaim ? `${entryFields.statement} (${entryId}).` : null);

    assertRetryEvidenceMatches({
      entryId,
      adrType,
      topicRelPath,
      activeRelPath,
      activeText,
      activeSection,
      effUpd,
      entryEvidence,
      topicIndex,
      isCorrection: false,
    });

    return {
      action: 'SKIP_IDEMPOTENT',
      status: 'IDEMPOTEN_TIDAK_DIUBAH',
      effectiveEntryId: entryId,
      effectiveKind: entryFields.kind,
      effectiveRelation: entryFields.relation,
      effectiveActiveUpdate: effUpd,
      useCorrection: false,
      duplicateOfId: null,
      invalidRelations: topicIndex.invalidRelations,
    };
  }

  // 1. Validate SUPERSEDE semantics (B5 + N1 + N2)
  if (adrType === 'SUPERSEDE') {
    if (existingSection) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Entri SUPERSEDE wajib memakai ID baru; ID "${entryId}" sudah ada di "${topicRelPath}" dengan isi/relasi berbeda.`,
        {
          path: topicRelPath,
          entryId,
          fixHint: 'Gunakan ID baru (cek lastId di "ctx-fold load") untuk entri SUPERSEDE.',
        }
      );
    }
    if (!supersededTargetId) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        'Entri SUPERSEDE wajib memiliki tepat satu relasi utuh "Menggantikan <ID>".',
        { fixHint: 'Isi "  - Relasi: Menggantikan <ID-lama>".' }
      );
    }
    const targetEntry = topicIndex.entries.get(supersededTargetId);
    if (!targetEntry) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Target SUPERSEDE "${supersededTargetId}" tidak ditemukan di "${topicRelPath}".`,
        {
          path: topicRelPath,
          supersededTargetId,
          fixHint: `Pastikan ID "${supersededTargetId}" ada di topik "${topicRelPath}" (tidak bisa menggantikan ID di topik lain atau ID yang tidak ada).`,
        }
      );
    }
    if (topicIndex.supersededBy.has(supersededTargetId)) {
      const alreadyBy = topicIndex.supersededBy.get(supersededTargetId);
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_ID,
        `Target SUPERSEDE "${supersededTargetId}" sudah digantikan sebelumnya oleh "${alreadyBy}".`,
        {
          path: topicRelPath,
          supersededTargetId,
          alreadySupersededBy: alreadyBy,
          fixHint: `Arahkan "Relasi: Menggantikan ${alreadyBy}" jika ingin menggantikan keputusan aktif terbaru.`,
        }
      );
    }
    // N2: Walk full valid SUPERSEDE predecessor chain back to root origin to inherit Batas protection
    const chainInfo = resolveSupersedeOriginChain(topicIndex, supersededTargetId, topicRelPath);
    const writingToBatas = String(activeSection || '').trim().toLowerCase() === 'batas';
    if (chainInfo.inheritsBatas && !writingToBatas && !allowBatasUpdate) {
      throw new CtxFoldError(
        ERROR_CODES.IZIN_TULIS_DITOLAK,
        `Target "${supersededTargetId}" mewarisi perlindungan Batas/CONSTRAINT (asal: "${chainInfo.originId}"); tidak boleh digantikan dari bagian papan "${activeSection}".`,
        {
          path: topicRelPath,
          supersededTargetId,
          originId: chainInfo.originId,
          chain: chainInfo.chain,
          activeSection,
          fixHint: 'Tambahkan "| papan: Batas" pada Target bila memang bermaksud mengganti aturan Batas.',
        }
      );
    }
  }

  // 2. Validate correction relation consistency (B5)
  if (correctionTargetId) {
    if (existingSection && correctionTargetId !== entryId) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Relasi koreksi kontradiktif: ID "${entryId}" sudah ada, tetapi Relasi menunjuk "Mengoreksi ${correctionTargetId}".`,
        {
          path: topicRelPath,
          entryId,
          correctionTargetId,
          fixHint: `Untuk mengoreksi "${entryId}", tulis "Relasi: Mengoreksi ${entryId}". Untuk mengoreksi "${correctionTargetId}", gunakan ID "${correctionTargetId}" atau ID baru.`,
        }
      );
    }
    if (!topicIndex.entries.has(correctionTargetId)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Target koreksi "${correctionTargetId}" tidak ditemukan di "${topicRelPath}".`,
        {
          path: topicRelPath,
          correctionTargetId,
          fixHint: `Pastikan ID "${correctionTargetId}" benar-benar ada di "${topicRelPath}".`,
        }
      );
    }
  }

  // 4. Existing ID with different content -> require correction & check existing identical D1-K1..K100 FIRST!
  if (existingSection && !correction) {
    throw new CtxFoldError(
      ERROR_CODES.KONFLIK_ID,
      `ID "${entryId}" sudah ada di "${topicRelPath}" dengan isi berbeda.`,
      {
        path: topicRelPath,
        entryId,
        fixHint: `Gunakan ID baru (cek lastId di "ctx-fold load"), atau tambahkan "Relasi: Mengoreksi ${entryId}" bila ingin mengoreksi entri lama.`,
      }
    );
  }

  if (existingSection && correction) {
    const corrRelPrefix = `Mengoreksi ${entryId}`;
    const expectedCorrRelation = entryFields.relation
      ? `${corrRelPrefix}; ${entryFields.relation}`
      : corrRelPrefix;
    const expectedCorrKind =
      !entryFields.kind || entryFields.kind === 'Keputusan pemilik'
        ? 'Koreksi'
        : entryFields.kind;
    const corrFields = {
      ...entryFields,
      kind: expectedCorrKind,
      relation: expectedCorrRelation,
    };

    // Match record.mjs L1575–1605: scan existing D1-K1..K100 for identical correction FIRST!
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
      const candFields = { ...corrFields, id: candId };
      const candMeta = topicIndex.entries.get(candId);
      const candKindMatches =
        !candMeta ||
        !candMeta.kind ||
        candMeta.kind.trim().toLowerCase() === String(expectedCorrKind).trim().toLowerCase();
      if (candSec && candKindMatches && entryMatchesExistingSection(candSec, candFields)) {
        const candEffUpd =
          customActiveUpdate ?? explicitActiveUpdate ?? (autoActiveUpdateFromClaim ? `${entryFields.statement} (${candId}).` : null);
        const candEvidence =
          typeof getCorrectionEvidence === 'function'
            ? getCorrectionEvidence({
                candId,
                candFields,
                candSec,
              })
            : null;
        assertRetryEvidenceMatches({
          entryId: candId,
          adrType: null,
          topicRelPath,
          activeRelPath,
          activeText,
          activeSection,
          effUpd: candEffUpd,
          entryEvidence: candEvidence,
          topicIndex,
          isCorrection: true,
        });
        return {
          action: 'SKIP_IDEMPOTENT',
          status: 'IDEMPOTEN_TIDAK_DIUBAH',
          effectiveEntryId: candId,
          effectiveKind: expectedCorrKind,
          effectiveRelation: expectedCorrRelation,
          effectiveActiveUpdate: candEffUpd,
          useCorrection: true,
          duplicateOfId: null,
        };
      }
    }

    // Allocate next unused correction ID
    let effectiveEntryId;
    if (correctionId && String(correctionId).trim()) {
      effectiveEntryId = String(correctionId).trim();
      if (findTopicEntrySection(topicText, effectiveEntryId)) {
        throw new CtxFoldError(ERROR_CODES.KONFLIK_ID, `ID koreksi "${effectiveEntryId}" sudah ada.`);
      }
    } else {
      let seq = 1;
      while (findTopicEntrySection(topicText, `${entryId}-K${seq}`)) seq++;
      effectiveEntryId = `${entryId}-K${seq}`;
    }

    const effectiveActiveUpdate =
      customActiveUpdate ??
      (autoActiveUpdateFromClaim
        ? `${entryFields.statement} (${effectiveEntryId}).`
        : explicitActiveUpdate);

    return {
      action: 'WRITE_CORRECTION',
      status: 'DRY_RUN_KOREKSI_VALID',
      effectiveEntryId,
      effectiveKind: expectedCorrKind,
      effectiveRelation: expectedCorrRelation,
      effectiveActiveUpdate,
      useCorrection: true,
      duplicateOfId: null,
    };
  }

  // 5. Duplicate normalized claim under a different ID (skip for correction/supersede)
  if (checkDuplicateClaim && !correction && adrType !== 'SUPERSEDE') {
    const dup = findDuplicateClaimInTopic(topicText, entryFields.statement, entryFields.author);
    if (dup) {
      return {
        action: 'SKIP_DUPLICATE',
        status: 'DUPLIKAT_KLAIM_DILEWATI',
        effectiveEntryId: entryId,
        effectiveKind: entryFields.kind,
        effectiveRelation: entryFields.relation,
        effectiveActiveUpdate: null,
        useCorrection: false,
        duplicateOfId: dup.id,
      };
    }
  }

  const effectiveActiveUpdate =
    customActiveUpdate ??
    (autoActiveUpdateFromClaim
      ? `${entryFields.statement} (${entryId}).`
      : explicitActiveUpdate);

  return {
    action: 'WRITE_NEW',
    status: 'DRY_RUN_VALID',
    effectiveEntryId: entryId,
    effectiveKind: entryFields.kind,
    effectiveRelation: entryFields.relation,
    effectiveActiveUpdate,
    useCorrection: false,
    duplicateOfId: null,
  };
}

/**
 * Dry-run simulation of opRecord: 0 disk writes, no lock, no journal, exact structured diff.
 */
export function previewRecord({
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
  customActiveUpdate = null,
  autoActiveUpdateFromClaim = false,
  correction = false,
  correctionId = null,
  supersededTargetId = null,
  correctionTargetId = null,
  maxStatementChars = null,
  maxActiveUpdateChars = null,
  checkDuplicateClaim = false,
  protectBatas = false,
  allowBatasUpdate = false,
  adrType = null,
  allowNewTopic = false,
  cleanLegacyPlaceholder = false,
  requireCommittedJournal = true,
  _snapshot = null,
  _virtualBuffers = null,
  _virtualEvidence = null,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  if (!active) activeUpdate = customActiveUpdate = null;
  const metrics = new MetricsTracker('record-dry-run', ws.spaceId);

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
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --active-section harus satu baris.');
  }
  if (activeUpdate && /[\r\n]/.test(String(activeUpdate))) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Parameter --active-update harus satu baris.');
  }
  if (customActiveUpdate && /[\r\n]/.test(String(customActiveUpdate))) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Ringkasan papan aktif harus satu baris.');
  }

  const stmtClean = String(statement).trim();
  const explicitUpdClean = activeUpdate ? String(activeUpdate).trim() : null;
  const customUpdClean = customActiveUpdate ? String(customActiveUpdate).trim() : null;

  if (maxStatementChars && stmtClean.length > Number(maxStatementChars)) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Pernyataan melebihi batas ${maxStatementChars} karakter (${stmtClean.length} karakter).`,
      { fixHint: `Ringkas pernyataan menjadi <= ${maxStatementChars} karakter.` }
    );
  }

  if (protectBatas) {
    const policy = checkBatasWritePolicy({ activeSection, adrType, allowBatasUpdate });
    if (!policy.ok) {
      throw new CtxFoldError(ERROR_CODES.IZIN_TULIS_DITOLAK, policy.message, {
        fixHint: policy.fixHint,
      });
    }
  }

  const topicResolved = resolveWorkspacePath(ws, topic, {
    mustExist: !allowNewTopic,
    checkExtension: true,
  });

  // Validate non-directory parent segments BEFORE any write simulation (P1 Astra fix)
  if (!topicResolved.exists) {
    assertParentPathIsDirectory(ws.root, topicResolved.fullPath, topicResolved.relPath);
  }

  let activeResolved = null;
  if (active) {
    activeResolved = resolveWorkspacePath(ws, active, {
      mustExist: true,
      checkExtension: true,
    });
    if (samePhysicalFile(topicResolved, activeResolved)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `--topic ("${topicResolved.relPath}") dan --active ("${activeResolved.relPath}") menunjuk ke berkas fisik yang sama.`,
        { fixHint: 'Arahkan --topic ke berkas topik/*.md, bukan AKTIF.md.' }
      );
    }
  }

  let topicWillBeCreated = false;
  let topicBuf;
  let initialTopicExistsOnDisk = topicResolved.exists;
  let skeletonSha256 = null;

  if (_virtualBuffers && _virtualBuffers.has(targetKey(topicResolved))) {
    topicBuf = _virtualBuffers.get(targetKey(topicResolved));
  } else if (topicResolved.exists) {
    topicBuf = fs.readFileSync(topicResolved.realPath);
    metrics.addDiskRead(topicBuf.length);
  } else {
    topicWillBeCreated = true;
    const topicSlug = topicResolved.relPath.replace(/^topik\//i, '').replace(/\.md$/i, '');
    const title = topicSlug
      .split(/[-_./]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    topicBuf = Buffer.from(
      `# ${title || 'Topik'}\n\nRuang = ${ws.spaceId} · Topik = ${topicSlug || 'umum'} · Revisi = 0\n`,
      'utf8'
    );
    skeletonSha256 = sha256Bytes(topicBuf);
  }

  const topicMeta = assertFileSpaceHeader(ws, topicResolved.relPath, topicBuf);
  const currentTopicVersion = sha256Bytes(topicBuf);
  const currentTopicRevision = topicMeta ? topicMeta.revision : null;
  const topicText = topicBuf.toString('utf8');

  let activeBuf = null;
  let activeMeta = null;
  let currentActiveVersion = null;
  let currentActiveRevision = null;
  if (activeResolved) {
    if (_virtualBuffers && _virtualBuffers.has(targetKey(activeResolved))) {
      activeBuf = _virtualBuffers.get(targetKey(activeResolved));
    } else {
      activeBuf = fs.readFileSync(activeResolved.realPath);
      metrics.addDiskRead(activeBuf.length);
    }
    activeMeta = assertFileSpaceHeader(ws, activeResolved.relPath, activeBuf);
    currentActiveVersion = sha256Bytes(activeBuf);
    currentActiveRevision = activeMeta ? activeMeta.revision : null;
  }

  const entryId = String(id).trim();
  kind = kind || 'Keputusan pemilik';
  const entryFields = {
    id: entryId,
    kind,
    date,
    author,
    statement: stmtClean,
    scope: scope ? String(scope).trim() : null,
    reason: reason ? String(reason).trim() : null,
    source: String(source).trim(),
    relation: relation ? String(relation).trim() : null,
  };

  const snapshot = _snapshot ?? new JournalSnapshot(ws);
  snapshot.checkPending([topicResolved, activeResolved]);
  // Precondition checks (matching opRecord)
  function checkTopicRevision() {
    if (expectedTopicRevision !== null && expectedTopicRevision !== undefined && currentTopicRevision !== Number(expectedTopicRevision)) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_REVISI,
        `Konflik revisi pada topik "${topicResolved.relPath}" (diharapkan ${expectedTopicRevision}, kini ${currentTopicRevision}).`,
        { path: topicResolved.relPath, expectedRevision: Number(expectedTopicRevision), actualRevision: currentTopicRevision }
      );
    }
  }
  if (expectedTopicVersion && currentTopicVersion !== String(expectedTopicVersion).toLowerCase()) {
    throw new CtxFoldError(ERROR_CODES.KONFLIK_REVISI, `Konflik versi SHA-256 pada topik "${topicResolved.relPath}".`);
  }
  if (activeResolved) {
    if (expectedActiveRevision !== null && expectedActiveRevision !== undefined && currentActiveRevision !== Number(expectedActiveRevision)) {
      throw new CtxFoldError(
        ERROR_CODES.KONFLIK_REVISI,
        `Konflik revisi pada papan aktif "${activeResolved.relPath}" (diharapkan ${expectedActiveRevision}, kini ${currentActiveRevision}).`
      );
    }
    if (expectedActiveVersion && currentActiveVersion !== String(expectedActiveVersion).toLowerCase()) {
      throw new CtxFoldError(ERROR_CODES.KONFLIK_REVISI, `Konflik versi SHA-256 pada papan aktif "${activeResolved.relPath}".`);
    }
  }


  function lookup(id, fields, section, duplicate = false) {
    const virtual = _virtualEvidence?.find(e => e.effectiveEntryId === id &&
      targetKey({realPath:e.topicRealPath}) === targetKey(topicResolved));
    if (virtual) {
      if (virtual.spaceId !== ws.spaceId ||
          (!duplicate && (virtual.entryId !== entryId ||
            canonicalEntryFingerprint(virtual.entryFields) !== canonicalEntryFingerprint(fields))) ||
          (duplicate && (matchTopicEntryHeading(section.headingLine)?.kind !== virtual.entryFields.kind ||
            (activeResolved && (!virtual.activeRealPath ||
              targetKey({realPath:virtual.activeRealPath}) !== targetKey(activeResolved))))) ||
          !entryMatchesExistingSection(section,virtual.entryFields)) {
        return {status:'CONFLICT',reason:'VIRTUAL_ENTRY_EVIDENCE_INVALID'};
      }
      return {status:'MATCHED',evidence:virtual,activeTargetMatches:activeResolved
        ? !!virtual.activeRealPath && targetKey({realPath:virtual.activeRealPath}) === targetKey(activeResolved)
        : !virtual.activeRealPath};
    }
    const result = snapshot.lookup({topic:topicResolved,active:activeResolved,id,base:entryId,fields,section,duplicate});
    return { ...result, allowFallback:!requireCommittedJournal, revision:currentTopicRevision };
  }
  const section = findTopicEntrySection(topicText,entryId);
  const entryEvidence = section ? lookup(entryId,entryFields,section) : null;
  const getCorrectionEvidence = ({candId,candFields,candSec}) => lookup(candId,candFields,candSec);

  // Unified pure entry action planning
  const plan = planEntryAction({
    topicText,
    activeText: activeBuf ? activeBuf.toString('utf8') : null,
    entryId,
    entryFields,
    correction,
    correctionId,
    customActiveUpdate: customUpdClean,
    explicitActiveUpdate: explicitUpdClean,
    autoActiveUpdateFromClaim,
    checkDuplicateClaim,
    adrType,
    activeSection,
    supersededTargetId,
    correctionTargetId,
    allowBatasUpdate,
    topicRelPath: topicResolved.relPath,
    activeRelPath: activeResolved ? activeResolved.relPath : null,
    entryEvidence,
    getCorrectionEvidence,
  });

  if (maxActiveUpdateChars && plan.effectiveActiveUpdate && plan.effectiveActiveUpdate.length > Number(maxActiveUpdateChars)) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Ringkasan papan aktif melebihi batas ${maxActiveUpdateChars} karakter (${plan.effectiveActiveUpdate.length} karakter).`,
      { fixHint: `Ringkas --active-update menjadi <= ${maxActiveUpdateChars} karakter.` }
    );
  }

  checkTopicRevision();
  if (plan.action === 'SKIP_DUPLICATE') {
    const id = plan.duplicateOfId;
    const source = findTopicEntrySection(topicText,id);
    if (!source || parseTopicEntriesIndex(topicText).ambiguousEntries.has(id)) {
      throw new CtxFoldError(ERROR_CODES.KONFLIK_ID, 'Sumber duplikat ambigu.');
    }
    requireEvidence(lookup(id,null,source,true),false);
  }
  if (plan.action === 'SKIP_IDEMPOTENT' || plan.action === 'SKIP_DUPLICATE') {
    return metrics.finalize(
      {
        ok: true,
        status: plan.status,
        action: plan.action,
        dryRun: true,
        written: false,
        readOnlyWorkspace: !ws.config.allowWrite,
        space: ws.spaceId,
        entryId,
        effectiveEntryId: plan.effectiveEntryId,
        effectiveActiveUpdate: plan.effectiveActiveUpdate,
        duplicateOfId: plan.duplicateOfId,
        topicPath: topicResolved.relPath,
        topicWillBeCreated: false,
        initialTopicExistsOnDisk,
        initialTopicVersion: initialTopicExistsOnDisk ? currentTopicVersion : null,
        topicRevision: currentTopicRevision,
        activePath: activeResolved ? activeResolved.relPath : null,
        initialActiveVersion: currentActiveVersion,
        activeRevision: currentActiveRevision,
        legacyPlaceholderCleared: null,
        topicDiff: null,
        activeDiff: null,
      },
      ws.internalDir,
      { allowLog: false, pretty }
    );
  }

  const targetTopicRevision = typeof currentTopicRevision === 'number' ? currentTopicRevision + 1 : 1;
  const targetActiveRevision =
    activeResolved && typeof currentActiveRevision === 'number'
      ? currentActiveRevision + 1
      : activeResolved
        ? 1
        : null;

  const eol = detectEncodingMeta(topicBuf).eol === 'CRLF' ? '\r\n' : '\n';
  const formattedEntry = formatTopicEntry({
    ...entryFields,
    id: plan.effectiveEntryId,
    kind: plan.effectiveKind,
    relation: plan.effectiveRelation,
  }).replace(/\n/g, eol);

  let updatedTopicText =
    typeof currentTopicRevision === 'number'
      ? bumpMarkdownRevision(topicText, targetTopicRevision)
      : topicText;
  updatedTopicText = `${updatedTopicText.replace(/(\r?\n)+$/, '')}${eol}${eol}${formattedEntry}${eol}`;
  const newTopicBuf = Buffer.from(updatedTopicText, 'utf8');
  const topicDiff = buildStructuredDiff(topicWillBeCreated ? Buffer.alloc(0) : topicBuf, newTopicBuf, {
    isMarkdown: true,
    context: 2,
  });

  let newActiveBuf = null;
  let activeDiff = null;
  let legacyPlaceholderCleared = null;
  if (activeResolved) {
    const before = activeBuf.toString('utf8');
    if (cleanLegacyPlaceholder && plan.effectiveActiveUpdate) {
      legacyPlaceholderCleared = getExactLegacyPlaceholder(before, activeSection);
    }
    const updated = buildUpdatedActiveContent(before, {
      newActiveRevision: targetActiveRevision,
      topicRelPath: topicResolved.relPath,
      newTopicRevision: targetTopicRevision,
      activeSection,
      activeUpdate: plan.effectiveActiveUpdate,
      entryId: plan.effectiveEntryId,
      cleanLegacyPlaceholder,
    });
    newActiveBuf = Buffer.from(updated, 'utf8');
    activeDiff = buildStructuredDiff(activeBuf, newActiveBuf, { isMarkdown: true, context: 2 });
  }

  const result = metrics.finalize(
    {
      ok: true,
      status: plan.status,
      action: plan.action,
      dryRun: true,
      written: false,
      readOnlyWorkspace: !ws.config.allowWrite,
      space: ws.spaceId,
      entryId,
      effectiveEntryId: plan.effectiveEntryId,
      effectiveActiveUpdate: plan.effectiveActiveUpdate,
      topicWillBeCreated,
      initialTopicExistsOnDisk,
      skeletonSha256,
      legacyPlaceholderCleared,
      topic: {
        path: topicResolved.relPath,
        previousRevision: currentTopicRevision,
        revision: targetTopicRevision,
        previousVersion: currentTopicVersion,
        version: sha256Bytes(newTopicBuf),
      },
      active: activeResolved
        ? {
            path: activeResolved.relPath,
            previousRevision: currentActiveRevision,
            revision: targetActiveRevision,
            previousVersion: currentActiveVersion,
            version: sha256Bytes(newActiveBuf),
            section: activeSection,
          }
        : null,
      topicDiff,
      activeDiff,
    },
    ws.internalDir,
    { allowLog: false, pretty }
  );

  const plannedEntryFields = {
    ...entryFields,
    id: plan.effectiveEntryId,
    kind: plan.effectiveKind,
    relation: plan.effectiveRelation,
  };
  Object.defineProperty(result, '_previewTopicBuf', { value: newTopicBuf, enumerable: false });
  Object.defineProperty(result, '_previewActiveBuf', { value: newActiveBuf, enumerable: false });
  Object.defineProperty(result, '_plannedEvidence', {
    value: {
      source: 'virtual_batch',
      spaceId: ws.spaceId,
      entryId,
      effectiveEntryId: plan.effectiveEntryId,
      fingerprint: canonicalEntryFingerprint(entryFields),
      entryFields: plannedEntryFields,
      topicPath: topicResolved.relPath,
      topicRealPath: topicResolved.realPath || topicResolved.fullPath,
      activePath: activeResolved ? activeResolved.relPath : null,
      activeRealPath: activeResolved ? (activeResolved.realPath || activeResolved.fullPath) : null,
      activeSection: String(activeSection || 'Yang berlaku').trim(),
      activeUpdate: plan.effectiveActiveUpdate ? String(plan.effectiveActiveUpdate).trim() : null,
    },
    enumerable: false,
  });
  return result;
}
