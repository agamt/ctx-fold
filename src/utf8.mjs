// Byte-exact UTF-8 slicing, line indexing, SHA-256 hashing, and Markdown structure extraction.
import { createHash } from 'node:crypto';
import { CtxFoldError, ERROR_CODES } from './errors.mjs';

export function sha256Bytes(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

/**
 * Compute 1-based line start byte offsets (same semantics as demo.mjs).
 * Empty buffer -> [].
 * Buffer ending with \n -> does NOT create a phantom trailing empty line.
 */
export function indexLines(buf) {
  const starts = buf.length > 0 ? [0] : [];
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0x0a) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function detectEncodingMeta(buf) {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf++;
      else lfOnly++;
    }
  }
  let eol = 'NONE';
  if (crlf > 0 && lfOnly > 0) eol = 'MIXED';
  else if (crlf > 0) eol = 'CRLF';
  else if (lfOnly > 0) eol = 'LF';
  const endsWithNewline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
  return { hasBom, eol, endsWithNewline };
}

/**
 * Returns byte slice for 1-based inclusive line range [firstLine, lastLine].
 */
export function sliceLines(buf, starts, firstLine, lastLine) {
  if (buf.length === 0) {
    if (firstLine === 1 && lastLine === 1) {
      return { slice: Buffer.alloc(0), startByte: 0, endByte: 0 };
    }
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Rentang baris ${firstLine}-${lastLine} tidak sah untuk berkas kosong.`
    );
  }
  if (
    !Number.isSafeInteger(firstLine) ||
    !Number.isSafeInteger(lastLine) ||
    firstLine < 1 ||
    lastLine < firstLine ||
    lastLine > starts.length
  ) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Rentang baris ${firstLine}-${lastLine} di luar batas 1-${starts.length}.`,
      { requested: { firstLine, lastLine }, totalLines: starts.length }
    );
  }
  const startByte = starts[firstLine - 1];
  const endByte = lastLine < starts.length ? starts[lastLine] : buf.length;
  return {
    slice: buf.subarray(startByte, endByte),
    startByte,
    endByte,
  };
}

/**
 * Find the valid UTF-8 character boundary <= rawEnd in buf (starting at startOffset).
 * Never splits a multi-byte UTF-8 sequence.
 */
export function alignUtf8End(buf, startOffset, maxBytes) {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > buf.length) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Offset byte ${startOffset} di luar batas 0-${buf.length}.`
    );
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `maxBytes harus bilangan bulat >= 1 (diterima: ${maxBytes}).`
    );
  }
  if (startOffset === buf.length) {
    return buf.length;
  }
  let end = Math.min(buf.length, startOffset + maxBytes);
  if (end === buf.length) {
    return end;
  }

  // If buf[end] is a UTF-8 continuation byte (10xxxxxx), walk backward to the start of that character.
  let charStart = end;
  while (charStart > startOffset && (buf[charStart] & 0xc0) === 0x80) {
    charStart--;
  }

  // If we landed on a lead byte inside the window, check if its full sequence fits before `end`.
  const lead = buf[charStart];
  let seqLen = 1;
  if ((lead & 0x80) === 0x00) seqLen = 1;
  else if ((lead & 0xe0) === 0xc0) seqLen = 2;
  else if ((lead & 0xf0) === 0xe0) seqLen = 3;
  else if ((lead & 0xf8) === 0xf0) seqLen = 4;

  if (charStart + seqLen <= end) {
    // Sequence fits completely before `end`.
    return end;
  }

  // Otherwise we must cut before `charStart`.
  // Edge case: maxBytes is smaller than a single multi-byte character (e.g. maxBytes=1 on a 4-byte emoji).
  if (charStart === startOffset) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Batas ${maxBytes} byte terlalu kecil untuk karakter UTF-8 sepanjang ${seqLen} byte pada offset ${startOffset}.`,
      { startOffset, maxBytes, requiredBytes: seqLen }
    );
  }
  return charStart;
}

/**
 * Align startOffset forward if it accidentally points into the middle of a UTF-8 sequence?
 * No — reject mid-character offsets so callers use valid cursors!
 */
export function assertValidUtf8Start(buf, startOffset) {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > buf.length) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Offset byte ${startOffset} di luar batas 0-${buf.length}.`
    );
  }
  if (startOffset < buf.length && (buf[startOffset] & 0xc0) === 0x80) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Offset byte ${startOffset} berada di tengah urutan karakter UTF-8.`
    );
  }
}

/**
 * Slice a buffer starting at startOffset up to maxBytes, respecting valid UTF-8 boundaries.
 */
export function sliceUtf8Window(buf, startOffset, maxBytes) {
  assertValidUtf8Start(buf, startOffset);
  const endOffset = alignUtf8End(buf, startOffset, maxBytes);
  const slice = buf.subarray(startOffset, endOffset);
  const remainingBytes = buf.length - endOffset;
  return {
    slice,
    text: slice.toString('utf8'),
    startByte: startOffset,
    endByte: endOffset,
    returnedBytes: slice.length,
    truncated: remainingBytes > 0,
    nextByteOffset: remainingBytes > 0 ? endOffset : null,
    remainingBytes,
  };
}

/**
 * Convert a byte offset into its 1-based line number using binary search on `starts`.
 */
export function lineNumberAtByte(starts, byteOffset) {
  if (starts.length === 0) return 0;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= byteOffset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/**
 * Generate a URL/anchor-friendly slug from a Markdown heading title.
 */
export function slugifyHeading(title) {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-');
}

/**
 * Parse Markdown headings (ignoring fenced code blocks) with exact 1-based startLine, endLine, bytes.
 */
// The returned predicate consumes one line and reports whether it is prose.
export function createFenceTracker() {
  let fence = '';
  return line => {
    const token = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (token && token[1][0] === fence[0] && token[1].length >= fence.length &&
          /^[ \t]*$/.test(token[2])) fence = '';
      return false;
    }
    if (!token || (token[1][0] === '\x60' && token[2].includes('\x60'))) return true;
    fence = token[1];
    return false;
  };
}

export function matchTopicEntryHeading(line) {
  // Preserve literal legacy identifiers written by formatTopicEntry.
  const legacy = /^##[ \t]+(.+?) · (.+?) · (.+)$/.exec(line);
  if (legacy) return { id: legacy[1], kind: legacy[2] };
  const m = /^##[ \t]+([A-Za-z0-9][A-Za-z0-9._-]*)(?:(?:[ \t]*[·—–:]|[ \t]+-)[ \t]*(.*))?[ \t]*$/.exec(line);
  if (!m || (!/\d/.test(m[1]) && !/^##[ \t]+[\w.-]+[ \t]*·/.test(line))) return null;
  return { id: m[1], kind: (m[2] || '').split('·')[0].trim() };
}

export function* topicEntrySections(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const prose = createFenceTracker();
  let start = -1;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && (!prose(lines[i]) || !/^#{1,2}\s+/.test(lines[i]))) continue;
    if (start >= 0) {
      let end = i;
      while (end > start && !lines[end - 1].trim()) end--;
      const block = lines.slice(start, end);
      yield { ...matchTopicEntryHeading(lines[start]), startLine: start + 1, endLine: end,
        headingLine: block[0], bodyLines: block.slice(1).filter(l => l.trim()), fullText: block.join('\n') };
    }
    start = i < lines.length && matchTopicEntryHeading(lines[i]) ? i : -1;
  }
}

export function findTopicEntrySection(text, id) {
  for (const section of topicEntrySections(text)) if (section.id === id) return section;
  return null;
}

export function parseMarkdownHeadings(buf, starts = indexLines(buf)) {
  const headings = [];
  const prose = createFenceTracker();
  for (let i = 0; i < starts.length; i++) {
    const lineStart = starts[i];
    const lineEnd = i + 1 < starts.length ? starts[i + 1] : buf.length;
    let rawLine = buf.subarray(lineStart, lineEnd).toString('utf8');
    if (i === 0 && rawLine.startsWith('\uFEFF')) {
      rawLine = rawLine.slice(1);
    }
    const line = rawLine.replace(/\r?\n$/, '');

    if (!prose(line)) continue;


    const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const title = hMatch[2].trim();
      headings.push({
        level,
        title,
        slug: slugifyHeading(title),
        startLine: i + 1,
        endLine: starts.length,
        startByte: lineStart,
        endByte: buf.length,
      });
    }
  }

  // Compute section endLine/endByte (stops before next heading of <= level)
  for (let i = 0; i < headings.length; i++) {
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= headings[i].level) {
        headings[i].endLine = headings[j].startLine - 1;
        headings[i].endByte = headings[j].startByte;
        break;
      }
    }
    headings[i].bytes = headings[i].endByte - headings[i].startByte;
  }

  return headings;
}

/**
 * Find a heading by exact title, case-insensitive title, slug, or prefix ID (e.g. "N2" or "J3").
 */
export function findHeading(headings, query) {
  const clean = String(query).replace(/^#+\s*/, '').trim();
  const cleanLower = clean.toLowerCase();
  const cleanSlug = slugifyHeading(clean);

  // 1. Exact slug or exact case-insensitive title
  let found = headings.find(
    (h) => h.slug === cleanSlug || h.title.toLowerCase() === cleanLower
  );
  if (found) return found;

  // 2. Prefix ID match (e.g. "J3" matches "J3 · Pengecualian dari pemilik · urutan 4")
  found = headings.find((h) => {
    const firstToken = matchTopicEntryHeading('## ' + h.title)?.id || h.title.split(/\s+/)[0];
    return firstToken && firstToken.toLowerCase() === cleanLower;
  });
  if (found) return found;

  if (/^[a-z]+\d+[\w.-]*$/i.test(clean)) return null;
  // 3. Substring match
  return headings.find((h) => h.title.toLowerCase().includes(cleanLower)) || null;
}

// Call only on unfenced lines. Nested headings cannot reopen archived text.
const compactLabel = /^\s*\*\*(Yang berlaku|Batas|Belum diputuskan|Rujukan|Tujuan|Titik lanjut|Pembaruan terakhir|Riwayat|Arsip|Perubahan lintas topik|Topik lain)\*\*[ \t]*[—–:-]/i;
export function boardHistory(line, previous) {
  const title = /^#{1,2}[ \t]+(.*)/.exec(line)?.[1] ?? compactLabel.exec(line)?.[1];
  return title === undefined ? previous : /^(Riwayat|Arsip)\b/i.test(title);
}

/**
 * Extract structured metadata from ctx-fold Markdown files:
 * - Ruang = <spaceId>
 * - Revisi = <integer>
 * - Topik = <topicId>
 * - Batas block (**Batas** — ... or ## Batas section)
 */
export function parseDocMetadata(text, { compact = false } = {}) {
  const cleanText = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = cleanText.split(/\r?\n/);

  let space = null;
  let revision = null;
  let topic = null;

  // Scan top 15 lines for header line metadata
  const headerLines = lines.slice(0, 15);
  for (const line of headerLines) {
    const spaceMatch = line.match(/\bRuang\s*=\s*([^\s·|,;]+)/i);
    if (spaceMatch && space === null) space = spaceMatch[1].trim();
    const revMatch = line.match(/\bRevisi\s*=\s*(-?\d+)/i);
    if (revMatch && revision === null) revision = Number.parseInt(revMatch[1], 10);
    const topicMatch = line.match(/\bTopik\s*=\s*([^\s·|,;]+)/i);
    if (topicMatch && topic === null) topic = topicMatch[1].trim();
  }

  const visible = lines.map(createFenceTracker());
  const label = /^\*\*(Yang berlaku|Batas|Belum diputuskan|Rujukan|Tujuan|Titik lanjut|Pembaruan terakhir|Riwayat)\*\*[ \t]*[—–:-]/i;
  const batasBlocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!visible[i]) continue;
    const h = /^(#{1,6})\s+Batas\b/i.exec(lines[i]);
    if (!h && !/^\*\*Batas\*\*\s*[—–:-]/i.test(lines[i].trim())) continue;
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (!visible[j]) continue;
      const next = /^(#{1,6})\s+/.exec(lines[j]);
      if (next && (!h || next[1].length <= h[1].length || /^#+\s+Batas\b/i.test(lines[j]))) break;
      const trimmed = lines[j].trim();
      if ((compact ? compactLabel : label).test(trimmed) || (!h && !trimmed)) break;
    }
    const content = lines.slice(i, j).join('\n').trimEnd();
    batasBlocks.push({ content, startLine: i + 1, endLine: j });
    i = j - 1;
  }
  const batasBlock = batasBlocks.length ? batasBlocks.map(b => b.content).join('\n\n') : null;
  const batasLines = batasBlocks.length ? { startLine: batasBlocks[0].startLine, endLine: batasBlocks.at(-1).endLine } : null;
  const batasBlockSha256 = batasBlock !== null ? sha256Text(batasBlock) : null;

  // Extract inline references inside Batas block (IDs like N2, K1, J3 or markdown links)
  const batasRefs = [];
  if (batasBlock) {
    const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
    let m;
    while ((m = linkRe.exec(batasBlock)) !== null) {
      batasRefs.push({ label: m[1], target: m[2] });
    }
    const idRe = /\b([A-Z]{1,4}\d+(?:-\d+)?)\b/g;
    while ((m = idRe.exec(batasBlock)) !== null) {
      if (!batasRefs.some((r) => r.id === m[1])) {
        batasRefs.push({ id: m[1] });
      }
    }
  }

  return {
    space,
    revision,
    topic,
    batasBlock,
    batasLines,
    batasBlocks,
    batasBlockSha256,
    batasRefs,
  };
}
