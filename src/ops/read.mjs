// Operation 1: read — direct version-checked, range/heading-scoped, UTF-8-safe bounded reading.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import {
  assertFileSpaceHeader,
  openWorkspace,
  resolveWorkspacePath,
} from '../workspace.mjs';
import {
  detectEncodingMeta,
  findHeading,
  indexLines,
  lineNumberAtByte,
  parseMarkdownHeadings,
  sha256Bytes,
  sliceLines,
  sliceUtf8Window,
} from '../utf8.mjs';

export function opRead({
  dir,
  space,
  path: relPath,
  expectedVersion = null,
  expectedRevision = null,
  from = null,
  to = null,
  heading = null,
  byteOffset = 0,
  maxBytes = 4096,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('read', ws.spaceId);

  const resolved = resolveWorkspacePath(ws, relPath, {
    mustExist: true,
    checkExtension: true,
  });

  let buf;
  try {
    buf = fs.readFileSync(resolved.realPath);
  } catch (err) {
    metrics.addFailed();
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal membaca berkas "${resolved.relPath}": ${err.code || err.message}`,
      { path: resolved.relPath }
    );
  }
  metrics.addDiskRead(buf.length);

  const meta = assertFileSpaceHeader(ws, resolved.relPath, buf);
  const actualVersion = sha256Bytes(buf);
  const actualRevision = meta ? meta.revision : null;
  const encoding = detectEncodingMeta(buf);
  const starts = indexLines(buf);

  // Version / revision verification (never silently quote from a changed version!)
  if (expectedVersion !== null && expectedVersion !== undefined) {
    const exp = String(expectedVersion).trim().toLowerCase();
    if (actualVersion !== exp) {
      return metrics.finalize(
        {
          ok: false,
          status: ERROR_CODES.VERSI_BERUBAH,
          code: ERROR_CODES.VERSI_BERUBAH,
          message: `Versi berkas "${resolved.relPath}" telah berubah. Cari ulang rujukan sebelum mengutip atau menyimpulkan.`,
          space: ws.spaceId,
          path: resolved.relPath,
          expectedVersion: exp,
          version: actualVersion,
          revision: actualRevision,
          size: { fileBytes: buf.length, returnedBytes: 0 },
        },
        ws.internalDir,
        { allowLog: logMetrics && ws.config.allowWrite, pretty }
      );
    }
  }

  if (expectedRevision !== null && expectedRevision !== undefined) {
    const expRev = Number(expectedRevision);
    if (!Number.isSafeInteger(expRev)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `expectedRevision harus berupa bilangan bulat (diterima: ${expectedRevision}).`
      );
    }
    if (actualRevision !== expRev) {
      return metrics.finalize(
        {
          ok: false,
          status: ERROR_CODES.VERSI_BERUBAH,
          code: ERROR_CODES.VERSI_BERUBAH,
          message: `Revisi berkas "${resolved.relPath}" berubah (diharapkan ${expRev}, kini ${actualRevision}). Cari ulang rujukan sebelum mengutip.`,
          space: ws.spaceId,
          path: resolved.relPath,
          expectedRevision: expRev,
          revision: actualRevision,
          version: actualVersion,
          size: { fileBytes: buf.length, returnedBytes: 0 },
        },
        ws.internalDir,
        { allowLog: logMetrics && ws.config.allowWrite, pretty }
      );
    }
  }

  // Determine target slice (heading OR line range OR full file)
  let targetBuf = buf;
  let rangeStartLine = starts.length > 0 ? 1 : 0;
  let rangeEndLine = starts.length;
  let baseByteOffset = 0;
  let matchedHeading = null;

  if (heading !== null && heading !== undefined && String(heading).trim() !== '') {
    const headings = parseMarkdownHeadings(buf, starts);
    const found = findHeading(headings, heading);
    if (!found) {
      throw new CtxFoldError(
        ERROR_CODES.RENTANG_TIDAK_SAH,
        `Judul "${heading}" tidak ditemukan di "${resolved.relPath}".`,
        { path: resolved.relPath, availableHeadings: headings.map((h) => h.title) }
      );
    }
    matchedHeading = { title: found.title, slug: found.slug, level: found.level };
    const sliced = sliceLines(buf, starts, found.startLine, found.endLine);
    targetBuf = sliced.slice;
    baseByteOffset = sliced.startByte;
    rangeStartLine = found.startLine;
    rangeEndLine = found.endLine;
  } else if (from !== null || to !== null) {
    const firstLine = from !== null ? Number(from) : 1;
    const lastLine = to !== null ? Number(to) : starts.length;
    const sliced = sliceLines(buf, starts, firstLine, lastLine);
    targetBuf = sliced.slice;
    baseByteOffset = sliced.startByte;
    rangeStartLine = firstLine;
    rangeEndLine = lastLine;
  }

  const offsetNum = Number(byteOffset) || 0;
  const maxBytesNum = Number(maxBytes) || 4096;
  const win = sliceUtf8Window(targetBuf, offsetNum, maxBytesNum);

  const absStartByte = baseByteOffset + win.startByte;
  const absEndByte = baseByteOffset + win.endByte;
  const actualStartLine = starts.length > 0 ? lineNumberAtByte(starts, absStartByte) : 0;
  const actualEndLine =
    starts.length > 0 && absEndByte > absStartByte
      ? lineNumberAtByte(starts, absEndByte - 1)
      : actualStartLine;

  const continuation = win.truncated
    ? {
        path: resolved.relPath,
        version: actualVersion,
        heading: heading || null,
        from: from !== null ? Number(from) : null,
        to: to !== null ? Number(to) : null,
        byteOffset: win.nextByteOffset,
        nextLine: lineNumberAtByte(starts, baseByteOffset + win.nextByteOffset),
        remainingBytes: win.remainingBytes,
      }
    : null;

  return metrics.finalize(
    {
      ok: true,
      status: win.truncated ? 'TERPOTONG' : 'OK',
      space: ws.spaceId,
      path: resolved.relPath,
      version: actualVersion,
      revision: actualRevision,
      heading: matchedHeading,
      encoding,
      range: {
        startLine: actualStartLine,
        endLine: actualEndLine,
        requestedStartLine: rangeStartLine,
        requestedEndLine: rangeEndLine,
        totalLines: starts.length,
        startByte: absStartByte,
        endByte: absEndByte,
        totalBytes: buf.length,
      },
      content: win.text,
      truncated: win.truncated,
      continuation,
      size: {
        fileBytes: buf.length,
        returnedBytes: win.returnedBytes,
      },
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
