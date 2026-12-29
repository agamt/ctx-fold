import { createFenceTracker, detectEncodingMeta, sha256Text } from '../utf8.mjs';

const IS_WIN = process.platform === 'win32';

export function samePhysicalFile(resA, resB) {
  if (!resA || !resB) return false;
  if (resA.realPath && resB.realPath) {
    const pathA = IS_WIN ? resA.realPath.toLowerCase() : resA.realPath;
    const pathB = IS_WIN ? resB.realPath.toLowerCase() : resB.realPath;
    if (pathA === pathB) return true;
  }
  if (resA.stat && resB.stat) {
    const inoA = resA.stat.ino;
    const inoB = resB.stat.ino;
    const devA = resA.stat.dev;
    const devB = resB.stat.dev;
    const nonZeroA = typeof inoA === 'bigint' ? inoA !== 0n : Boolean(inoA);
    const nonZeroB = typeof inoB === 'bigint' ? inoB !== 0n : Boolean(inoB);
    if (
      nonZeroA &&
      nonZeroB &&
      typeof inoA === typeof inoB &&
      typeof devA === typeof devB &&
      devA === devB &&
      inoA === inoB
    ) {
      if (
        typeof inoA === 'number' &&
        (!Number.isSafeInteger(inoA) || !Number.isSafeInteger(inoB))
      ) {
        return false;
      }
      return true;
    }
  }
  return false;
}

function detectEolString(buf) {
  const meta = detectEncodingMeta(buf);
  return meta.eol === 'CRLF' ? '\r\n' : '\n';
}

/**
 * Format a canonical topic entry block matching ctx-fold's Markdown conventions (templat/TOPIK.md).
 */
export function formatTopicEntry({
  id,
  kind = 'Keputusan pemilik',
  date = null,
  author = null,
  statement,
  scope = null,
  reason = null,
  source,
  relation = null,
}) {
  const dateLabel = date || new Date().toISOString().slice(0, 10);
  const lines = [`## ${id} · ${kind} · ${dateLabel}`, ''];
  if (author) {
    lines.push(`- Pernyataan dan pihak yang menyampaikan — ${author}: ${statement}`);
  } else {
    lines.push(`- Pernyataan dan pihak yang menyampaikan — ${statement}`);
  }
  if (scope) lines.push(`- Berlaku ketika — ${scope}`);
  if (reason) lines.push(`- Alasan dan alternatif — ${reason}`);
  lines.push(`- Sumber — ${source}`);
  if (relation) lines.push(`- Hubungan — ${relation}`);
  return lines.join('\n');
}

export function canonicalEntryFingerprint({
  kind = 'Keputusan pemilik',
  author = null,
  statement,
  scope = null,
  reason = null,
  source,
  relation = null,
}) {
  const norm = (v) => (v == null ? '' : String(v).replace(/\r\n/g, '\n').trim());
  const payload = JSON.stringify({
    kind: norm(kind),
    author: norm(author),
    statement: norm(statement),
    scope: norm(scope),
    reason: norm(reason),
    source: norm(source),
    relation: norm(relation),
  });
  return sha256Text(payload);
}

function entryMatchesExistingSection(existingSection, entryFields) {
  const expectedBlock = formatTopicEntry({ ...entryFields, date: 'DUMMY' });
  const expectedBodyLines = expectedBlock
    .split('\n')
    .slice(1)
    .filter((l) => l.trim() !== '');
  if (existingSection.bodyLines.length !== expectedBodyLines.length) return false;
  for (let i = 0; i < expectedBodyLines.length; i++) {
    if (existingSection.bodyLines[i].trim() !== expectedBodyLines[i].trim()) {
      return false;
    }
  }
  return true;
}

function bumpMarkdownRevision(text, newRevision) {
  const hasBom = text.startsWith('\uFEFF');
  const body = hasBom ? text.slice(1) : text;
  const replaced = body.replace(/(\bRevisi[ \t]*=[ \t]*)(-?\d+)/i, `$1${newRevision}`);
  return (hasBom ? '\uFEFF' : '') + replaced;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a single-line regex matching a markdown link to `topicRelPath` followed by `revisi <num>`
 * strictly on the SAME physical line (never crossing LF/CRLF or paragraph boundaries).
 */
function makeSameLineTopicRefRegex(
  topicRelPath,
  { revision = null, captureNumber = false, flags = 'i' } = {}
) {
  const escapedPath = escapeRegExp(topicRelPath);
  const revPart =
    revision !== null && revision !== undefined
      ? `${revision}\\b`
      : captureNumber
        ? '(\\d+)'
        : '\\d+';
  const prefix = `\\]\\(${escapedPath}(?:#[^)\\r\\n]*)?\\)[ \\t]*revisi[ \\t]+`;
  return new RegExp(captureNumber ? `(${prefix})${revPart}` : `${prefix}${revPart}`, flags);
}

function hasSameLineTopicRef(text, topicRelPath, revision = null) {
  if (!topicRelPath) return false;
  const re = makeSameLineTopicRefRegex(topicRelPath, { revision, flags: 'i' });
  const parsed = splitLinesPreserveEol(text);
  const prose = createFenceTracker();
  return parsed.entries.some((entry) => prose(entry.text) && re.test(entry.text));
}

function hasLastUpdateMarker(text, topicRelPath, revision, entryId = null) {
  if (!topicRelPath || typeof revision !== 'number') return false;
  const marker = `${topicRelPath} revisi ${revision}`;
  const parsed = splitLinesPreserveEol(text);
  const prose = createFenceTracker();
  return parsed.entries.some(({ text: line }) => {
    if (!prose(line) || !line.startsWith('**Pembaruan terakhir**')) return false;
    if (entryId && !line.includes('— ' + entryId + ' pada ')) return false;
    return line.endsWith(marker + '.') || line.endsWith(marker);
  });
}

function splitLinesPreserveEol(text) {
  const hasBom = text.startsWith('\uFEFF');
  const body = hasBom ? text.slice(1) : text;
  const entries = [];
  let pos = 0;
  while (pos < body.length) {
    const nlIdx = body.indexOf('\n', pos);
    if (nlIdx === -1) {
      entries.push({ text: body.slice(pos), eol: '' });
      pos = body.length;
    } else {
      const hasCr = nlIdx > pos && body[nlIdx - 1] === '\r';
      entries.push({
        text: body.slice(pos, hasCr ? nlIdx - 1 : nlIdx),
        eol: hasCr ? '\r\n' : '\n',
      });
      pos = nlIdx + 1;
    }
  }
  return { hasBom, entries };
}

function joinLinesPreserveEol({ hasBom, entries }) {
  return (hasBom ? '\uFEFF' : '') + entries.map((e) => e.text + e.eol).join('');
}

/**
 * Extract a specific `**<sectionName>** — <body>` line from an active board.
 * Strictly confined to ONE physical line (uses `[ \t]*`, never `\s*` across LF/CRLF).
 */
function extractActiveSectionLine(activeText, sectionName) {
  const sec = sectionName || 'Yang berlaku';
  const lineRe = new RegExp(`^(\\*\\*${escapeRegExp(sec)}\\*\\*[ \\t]*[—–:-][ \\t]*)(.*)$`);
  const parsed = splitLinesPreserveEol(activeText);
  const prose = createFenceTracker();
  for (let i = 0; i < parsed.entries.length; i++) {
    if (!prose(parsed.entries[i].text)) continue;
    const m = parsed.entries[i].text.match(lineRe);
    if (m) {
      return {
        matched: true,
        lineIndex: i,
        prefix: m[1],
        body: m[2],
        parsed,
      };
    }
  }
  return { matched: false, lineIndex: -1, prefix: null, body: null, parsed };
}

/**
 * Check whether `cleanUpdate` appears as a COMPLETE standalone statement inside `sectionBody`.
 * Rejects partial/prefix/suffix matches such as `1.20` inside `1.20.3`, `Pakai C` inside `Pakai C++`,
 * `PENTING_101` inside `PENTING_101β` / `éPENTING_101` / `PENTING_101\u0301` / `PENTING_101-2` / `PENTING_101.2`,
 * or `izinkan rilis.` inside `Jangan izinkan rilis.`.
 */
function sectionBodyHasCompleteStatement(sectionBody, cleanUpdate) {
  if (!sectionBody || !cleanUpdate) return false;
  const trimmedBody = String(sectionBody).trim();
  const trimmedUpdate = String(cleanUpdate).trim();
  if (!trimmedBody || !trimmedUpdate) return false;

  const endsWithSeparator = /[.;]$/.test(trimmedUpdate);
  let searchFrom = 0;
  while (searchFrom <= trimmedBody.length - trimmedUpdate.length) {
    const idx = trimmedBody.indexOf(trimmedUpdate, searchFrom);
    if (idx === -1) break;
    const end = idx + trimmedUpdate.length;

    // Left boundary: start of body OR preceded by statement separator ('.' or ';') + horizontal whitespace
    let leftOk = idx === 0;
    if (!leftOk) {
      const before = trimmedBody.slice(0, idx);
      leftOk = /[.;][ \t]+$/.test(before);
    }

    // Right boundary:
    // - end of body, OR
    // - if update already ends with '.' or ';', followed by horizontal whitespace
    // - otherwise, followed by '.' or ';' at end-of-body or before horizontal whitespace
    const after = trimmedBody.slice(end);
    let rightOk = after.length === 0;
    if (!rightOk) {
      if (endsWithSeparator) {
        rightOk = /^[ \t]+/.test(after);
      } else {
        rightOk = /^[.;](?:$|[ \t]+)/.test(after);
      }
    }

    if (leftOk && rightOk) return true;
    searchFrom = idx + 1;
  }
  return false;
}

/**
 * Check whether the target section of `activeText` already contains `cleanUpdate` as a complete statement.
 * Never scans unrelated sections (e.g. **Riwayat** when target is **Batas**) and never crosses physical line boundaries.
 */
function activeSectionHasExactUpdate(activeText, sectionName, activeUpdate) {
  if (!activeUpdate || String(activeUpdate).trim() === '') return false;
  const cleanUpdate = String(activeUpdate).trim();
  const sec = extractActiveSectionLine(activeText, sectionName || 'Yang berlaku');
  if (!sec.matched) return false;
  return sectionBodyHasCompleteStatement(sec.body, cleanUpdate);
}

/**
 * Compute a deterministic SHA-256 proof over all physical lines of an active board that are
 * NOT permitted to change during this record operation (every line other than the first `Revisi = ...`
 * line, the target section line when `activeUpdate` is given, and same-line topic-ref lines).
 * Stored in schemaVersion 3 journals so crash recovery (`SUDAH_SELESAI_TERVERIFIKASI`) can
 * cryptographically verify that unrelated paragraphs/lines were never altered.
 */
function computeActiveUnchangedLinesProof(
  text,
  { sectionName, activeUpdate, topicRelPath, lineCountLimit = null, grewAtEnd = false }
) {
  const parsed = splitLinesPreserveEol(text);
  const limit = lineCountLimit !== null ? lineCountLimit : parsed.entries.length;
  if (parsed.entries.length < limit) {
    return { ok: false, digest: null, beforeLineCount: parsed.entries.length, grewAtEnd };
  }

  const revLineRe = /(\bRevisi[ \t]*=[ \t]*)(-?\d+)/i;
  const firstRevLineIdx = parsed.entries.findIndex((e) => revLineRe.test(e.text));
  const topicRefRe = topicRelPath ? makeSameLineTopicRefRegex(topicRelPath, { flags: 'i' }) : null;

  let targetLineIdx = -1;
  if (activeUpdate && String(activeUpdate).trim() !== '') {
    const sec = extractActiveSectionLine(text, sectionName || 'Yang berlaku');
    if (sec.matched && sec.lineIndex < limit) {
      targetLineIdx = sec.lineIndex;
    }
  }

  const unchangedParts = [];
  for (let i = 0; i < limit; i++) {
    if (i === firstRevLineIdx || i === targetLineIdx) continue;
    if (topicRefRe && topicRefRe.test(parsed.entries[i].text)) continue;
    const eolPart = grewAtEnd && i === limit - 1 ? '' : parsed.entries[i].eol;
    unchangedParts.push(`${i}:${parsed.entries[i].text}${eolPart}`);
  }

  const payload = JSON.stringify({
    hasBom: parsed.hasBom,
    limit,
    unchangedParts,
  });

  return {
    ok: true,
    digest: sha256Text(payload),
    beforeLineCount: limit,
    grewAtEnd: Boolean(grewAtEnd),
  };
}

/**
 * Verify structural integrity of active board transformation (both pre-write and post-write,
 * with OR without `--active-update`):
 * 1) When `activeUpdate` is given: target section contains `activeUpdate` as a complete statement on the exact target line.
 * 2) When `activeUpdate` is omitted: a same-line topic-ref at `newTopicRevision` OR `**Pembaruan terakhir**` marker is present.
 * 3) Every unrelated physical line (not first `Revisi = ...` line, not same-line topic-ref update, not target section)
 *    is strictly unchanged byte-for-byte.
 */
function verifyActiveBoardWriteIntegrity(
  beforeText,
  afterText,
  { sectionName, activeUpdate, topicRelPath, newTopicRevision = null, newActiveRevision = null, entryId = null }
) {
  const beforeParsed = splitLinesPreserveEol(beforeText);
  const afterParsed = splitLinesPreserveEol(afterText);
  const beforeEntries = beforeParsed.entries;
  const afterEntries = afterParsed.entries;

  const revLineRe = /(\bRevisi[ \t]*=[ \t]*)(-?\d+)/i;
  const firstRevLineIdx = beforeEntries.findIndex((e) => revLineRe.test(e.text));
  const topicRefRe = topicRelPath ? makeSameLineTopicRefRegex(topicRelPath, { flags: 'i' }) : null;
  const topicRefCaptureRe =
    topicRelPath && typeof newTopicRevision === 'number'
      ? makeSameLineTopicRefRegex(topicRelPath, { captureNumber: true, flags: 'gi' })
      : null;

  const hasUpdate = Boolean(activeUpdate && String(activeUpdate).trim() !== '');
  let targetLineIdx = -1;
  let grewAtEnd = false;

  if (hasUpdate) {
    const cleanUpdate = String(activeUpdate).trim();
    const secName = sectionName || 'Yang berlaku';
    const beforeSec = extractActiveSectionLine(beforeText, secName);
    const afterSec = extractActiveSectionLine(afterText, secName);
    if (!afterSec.matched || !sectionBodyHasCompleteStatement(afterSec.body, cleanUpdate)) {
      return false;
    }
    if (beforeSec.matched) {
      if (afterSec.lineIndex !== beforeSec.lineIndex) return false;
      if (afterEntries.length !== beforeEntries.length) return false;
      targetLineIdx = beforeSec.lineIndex;
    } else {
      if (afterSec.lineIndex < beforeEntries.length) return false;
      grewAtEnd = true;
    }
  } else {
    if (afterEntries.length < beforeEntries.length) return false;
    grewAtEnd = afterEntries.length > beforeEntries.length;
    if (entryId && topicRelPath && typeof newTopicRevision === 'number') {
      const okRef = hasSameLineTopicRef(afterText, topicRelPath, newTopicRevision);
      const okMarker = hasLastUpdateMarker(afterText, topicRelPath, newTopicRevision, entryId);
      if (!okRef && !okMarker) return false;
    }
  }

  const prose = createFenceTracker();
  for (let i = 0; i < beforeEntries.length; i++) {
    const outside = prose(beforeEntries[i].text);
    if (i === targetLineIdx) continue;
    const beforeLine = beforeEntries[i];
    const afterLine = afterEntries[i];
    if (!afterLine) return false;

    const eolMustMatch = !(grewAtEnd && i === beforeEntries.length - 1);
    if (eolMustMatch && afterLine.eol !== beforeLine.eol) return false;

    let expectedLineText = beforeLine.text;
    if (i === firstRevLineIdx && typeof newActiveRevision === 'number') {
      expectedLineText = expectedLineText.replace(revLineRe, `$1${newActiveRevision}`);
    }
    if (outside && topicRefCaptureRe && topicRefRe.test(expectedLineText)) {
      expectedLineText = expectedLineText.replace(topicRefCaptureRe, `$1${newTopicRevision}`);
    }
    if (afterLine.text !== expectedLineText) {
      return false;
    }
  }

  return true;
}

const LEGACY_SECTION_PLACEHOLDERS = Object.freeze({
  'yang berlaku': 'Belum ada keputusan tercatat.',
  'belum diputuskan': 'Belum ada pertanyaan terbuka.',
});

function buildUpdatedActiveContent(
  activeText,
  { newActiveRevision, topicRelPath, newTopicRevision, activeSection, activeUpdate, entryId, cleanLegacyPlaceholder = false }
) {
  const eol = activeText.includes('\r\n') ? '\r\n' : '\n';
  let updated = bumpMarkdownRevision(activeText, newActiveRevision);

  if (topicRelPath && typeof newTopicRevision === 'number') {
    const refRe = makeSameLineTopicRefRegex(topicRelPath, { captureNumber: true, flags: 'gi' });
    const parsed = splitLinesPreserveEol(updated);
    let changed = false;
    const prose = createFenceTracker();
    for (let i = 0; i < parsed.entries.length; i++) {
      if (!prose(parsed.entries[i].text)) continue;
      const nextText = parsed.entries[i].text.replace(refRe, `$1${newTopicRevision}`);
      if (nextText !== parsed.entries[i].text) {
        parsed.entries[i].text = nextText;
        changed = true;
      }
    }
    if (changed) {
      updated = joinLinesPreserveEol(parsed);
    }
  }

  if (activeUpdate && String(activeUpdate).trim() !== '') {
    const cleanUpdate = String(activeUpdate).trim();
    const sectionName = activeSection || 'Yang berlaku';
    const sec = extractActiveSectionLine(updated, sectionName);

    if (sec.matched) {
      const legacyKey = String(sectionName).trim().toLowerCase();
      const exactLegacy = cleanLegacyPlaceholder ? LEGACY_SECTION_PLACEHOLDERS[legacyKey] : null;
      if (exactLegacy && sec.body.trim() === exactLegacy) {
        const normPrefix = `${sec.prefix.replace(/[ \t]+$/, '')} `;
        sec.parsed.entries[sec.lineIndex].text = `${normPrefix}${cleanUpdate}`;
        updated = joinLinesPreserveEol(sec.parsed);
      } else if (!sectionBodyHasCompleteStatement(sec.body, cleanUpdate)) {
        const trimmedVal = sec.body.trim();
        const normPrefix = trimmedVal
          ? (/[ \t]$/.test(sec.prefix) ? sec.prefix : `${sec.prefix} `)
          : `${sec.prefix.replace(/[ \t]+$/, '')} `;
        const sep = trimmedVal.endsWith('.') ? ' ' : '. ';
        sec.parsed.entries[sec.lineIndex].text = trimmedVal
          ? `${normPrefix}${trimmedVal}${sep}${cleanUpdate}`
          : `${normPrefix}${cleanUpdate}`;
        updated = joinLinesPreserveEol(sec.parsed);
      }
    } else {
      const suffix = updated.endsWith(eol) ? '' : eol;
      updated = `${updated}${suffix}${eol}**${sectionName}** — ${cleanUpdate}${eol}`;
    }
  } else if (entryId && topicRelPath && typeof newTopicRevision === 'number') {
    const marker = `${topicRelPath} revisi ${newTopicRevision}`;
    if (
      !hasSameLineTopicRef(updated, topicRelPath, newTopicRevision) &&
      !hasLastUpdateMarker(updated, topicRelPath, newTopicRevision, entryId)
    ) {
      const suffix = updated.endsWith(eol) ? '' : eol;
      updated = `${updated}${suffix}${eol}**Pembaruan terakhir** — ${entryId} pada ${marker}.${eol}`;
    }
  }

  return updated;
}

export { LEGACY_SECTION_PLACEHOLDERS, extractActiveSectionLine, joinLinesPreserveEol, escapeRegExp,
  detectEolString, entryMatchesExistingSection, bumpMarkdownRevision, hasSameLineTopicRef, hasLastUpdateMarker, splitLinesPreserveEol, activeSectionHasExactUpdate, computeActiveUnchangedLinesProof, verifyActiveBoardWriteIntegrity, buildUpdatedActiveContent };
