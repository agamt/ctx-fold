// Operation 2: find — literal phrase / ID search scoped to workspace with bounded output & failure reporting.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import {
  assertFileSpaceHeader,
  openWorkspace,
  scanWorkspaceFiles,
} from '../workspace.mjs';
import {
  indexLines,
  parseMarkdownHeadings,
  sha256Bytes,
} from '../utf8.mjs';

function headingForLine(headings, lineNum) {
  let current = null;
  for (const h of headings) {
    if (h.startLine <= lineNum && lineNum <= h.endLine) {
      current = h.title;
    }
  }
  return current;
}

export function opFind({
  dir,
  space,
  query,
  scope = null,
  ignoreCase = false,
  context = 2,
  maxBytes = 4096,
  maxMatches = 100,
  cursor = 0,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('find', ws.spaceId);

  if (typeof query !== 'string' || query.length === 0) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Parameter --query wajib diisi dengan ID atau frasa literal.'
    );
  }
  const ctxLines = Math.max(0, Math.min(20, Number(context) || 0));
  const maxBytesNum = Math.max(256, Number(maxBytes) || 4096);
  const maxMatchesNum = Math.max(1, Number(maxMatches) || 100);
  const startCursor = Math.max(0, Number(cursor) || 0);

  const scan = scanWorkspaceFiles(ws, { scope });
  const failedFiles = [...scan.failed];
  const allMatches = [];

  const needle = ignoreCase ? query.toLowerCase() : query;

  for (const file of scan.files) {
    metrics.addScanned();
    let buf;
    try {
      buf = fs.readFileSync(file.realPath);
    } catch (err) {
      metrics.addFailed();
      failedFiles.push({
        path: file.relPath,
        code: ERROR_CODES.AKSES_DITOLAK,
        reason: err.code || err.message,
      });
      continue;
    }
    metrics.addDiskRead(buf.length);

    try {
      assertFileSpaceHeader(ws, file.relPath, buf);
    } catch (err) {
      metrics.addFailed();
      failedFiles.push({
        path: file.relPath,
        code: err.code || ERROR_CODES.RUANG_TIDAK_COCOK,
        reason: err.message,
      });
      continue;
    }

    const version = sha256Bytes(buf);
    const starts = indexLines(buf);
    const text = buf.toString('utf8');
    const cleanText = text.startsWith('\uFEFF') ? text.slice(1) : text;
    const lines = cleanText.length === 0 ? [] : cleanText.split(/\r?\n/);
    // Remove phantom trailing empty element when file ends with newline to match 1-based starts
    if (lines.length > starts.length && lines[lines.length - 1] === '') {
      lines.pop();
    }

    let headings = null;

    for (let i = 0; i < lines.length; i++) {
      const haystack = ignoreCase ? lines[i].toLowerCase() : lines[i];
      const colIdx = haystack.indexOf(needle);
      if (colIdx !== -1) {
        if (headings === null) {
          headings = file.relPath.toLowerCase().endsWith('.md')
            ? parseMarkdownHeadings(buf, starts)
            : [];
        }
        const lineNum = i + 1;
        const beforeStart = Math.max(0, i - ctxLines);
        const afterEnd = Math.min(lines.length - 1, i + ctxLines);
        allMatches.push({
          path: file.relPath,
          version,
          line: lineNum,
          column: colIdx + 1,
          heading: headingForLine(headings, lineNum),
          text: lines[i],
          contextBefore: lines.slice(beforeStart, i).map((t, idx) => ({
            line: beforeStart + idx + 1,
            text: t,
          })),
          contextAfter: lines.slice(i + 1, afterEnd + 1).map((t, idx) => ({
            line: i + 2 + idx,
            text: t,
          })),
        });
      }
    }
  }

  // Paginate & cap returned matches to respect maxBytes
  const returnedMatches = [];
  let usedBytes = 0;
  let nextCursor = null;
  let truncated = false;

  for (let idx = startCursor; idx < allMatches.length; idx++) {
    if (returnedMatches.length >= maxMatchesNum) {
      truncated = true;
      nextCursor = idx;
      break;
    }
    const item = allMatches[idx];
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (returnedMatches.length > 0 && usedBytes + itemBytes > maxBytesNum) {
      truncated = true;
      nextCursor = idx;
      break;
    }
    // If single first match exceeds maxBytesNum, truncate its text/context cleanly
    if (returnedMatches.length === 0 && itemBytes > maxBytesNum) {
      const compactItem = {
        ...item,
        text: item.text.slice(0, Math.max(80, Math.floor(maxBytesNum / 3))) + '…',
        contextBefore: [],
        contextAfter: [],
        snippetTruncated: true,
      };
      returnedMatches.push(compactItem);
      usedBytes += Buffer.byteLength(JSON.stringify(compactItem), 'utf8');
      if (idx + 1 < allMatches.length) {
        truncated = true;
        nextCursor = idx + 1;
      }
      break;
    }
    returnedMatches.push(item);
    usedBytes += itemBytes;
  }

  const coverageStatus =
    !truncated && failedFiles.length === 0 ? 'LENGKAP' : 'TIDAK_LENGKAP';

  const continuation = truncated
    ? {
        query,
        scope,
        cursor: nextCursor,
        remainingMatches: allMatches.length - nextCursor,
      }
    : null;

  return metrics.finalize(
    {
      ok: true,
      status: truncated ? 'TERPOTONG' : 'OK',
      space: ws.spaceId,
      query,
      scope: scope || '.',
      ignoreCase: Boolean(ignoreCase),
      totalMatches: allMatches.length,
      returnedCount: returnedMatches.length,
      matches: returnedMatches,
      truncated,
      continuation,
      coverageStatus,
      zeroMatchesProvesAbsence: false,
      note:
        allMatches.length === 0
          ? 'Nol hasil tidak membuktikan ketiadaan aturan. Periksa istilah lain atau cakupan yang lebih luas.'
          : failedFiles.length > 0
            ? 'Sebagian berkas gagal dibaca sehingga cakupan pencarian tidak lengkap.'
            : null,
      filesScanned: scan.files.length,
      failedFiles,
      skippedCount: scan.skipped.length,
      size: {
        returnedBytes: usedBytes,
      },
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
