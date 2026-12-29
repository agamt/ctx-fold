// Operation 4: unfold — retrieve exact versioned snippet across processes from archive or matching live source.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import {
  assertFileSpaceHeader,
  getArchivePaths,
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

/**
 * Load verified raw bytes for `version` (checks archive first, verifies SHA-256 & access policy,
 * then falls back to matching live source if provided and permitted).
 */
export function loadVerifiedVersionBytes(ws, { version, path: hintPath = null, requireArchive = false, metrics = null }) {
  const archivePaths = getArchivePaths(ws, version);

  // Check archive metadata if present (verify completeness, spaceId, and current access policy)
  let archiveMeta = null;
  if (fs.existsSync(archivePaths.metaPath)) {
    try {
      archiveMeta = JSON.parse(fs.readFileSync(archivePaths.metaPath, 'utf8'));
    } catch {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Metadata arsip untuk versi ${archivePaths.version} rusak.`
      );
    }
    if (
      !archiveMeta ||
      typeof archiveMeta !== 'object' ||
      !archiveMeta.spaceId ||
      !archiveMeta.version ||
      !archiveMeta.originalPath
    ) {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Metadata arsip untuk versi ${archivePaths.version} tidak lengkap (wajib memuat spaceId, version, dan originalPath).`
      );
    }
    if (archiveMeta.spaceId !== ws.spaceId) {
      throw new CtxFoldError(
        ERROR_CODES.RUANG_TIDAK_COCOK,
        `Arsip versi ${archivePaths.version} milik ruang "${archiveMeta.spaceId}", bukan "${ws.spaceId}".`
      );
    }
    if (String(archiveMeta.version).toLowerCase() !== archivePaths.version) {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Metadata arsip tidak cocok dengan sidik versi ${archivePaths.version}.`
      );
    }
    // Enforce current access policy (e.g. if path was added to deniedPaths / access revoked!)
    resolveWorkspacePath(ws, archiveMeta.originalPath, {
      mustExist: false,
      checkExtension: true,
    });
  }

  // 1. Check archive binary (metadata MUST accompany binary so spaceId & access revocation are always enforced)
  if (fs.existsSync(archivePaths.binPath)) {
    if (!archiveMeta) {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Metadata arsip tidak ditemukan untuk versi ${archivePaths.version}; integritas ruang dan kebijakan akses tidak dapat diverifikasi.`
      );
    }
    const archiveBuf = fs.readFileSync(archivePaths.binPath);
    if (metrics) metrics.addDiskRead(archiveBuf.length);
    const actualHash = sha256Bytes(archiveBuf);
    if (actualHash !== archivePaths.version) {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Salinan arsip untuk versi ${archivePaths.version} rusak (sidik terukur: ${actualHash}).`,
        { version: archivePaths.version, actualHash }
      );
    }
    return {
      buf: archiveBuf,
      sourceOrigin: 'archive',
      originalPath: archiveMeta.originalPath || hintPath,
      version: archivePaths.version,
    };
  }

  if (requireArchive) {
    throw new CtxFoldError(
      ERROR_CODES.VERSI_HILANG,
      `Versi tersimpan ${archivePaths.version} tidak ditemukan di arsip ruang "${ws.spaceId}".`,
      { version: archivePaths.version, space: ws.spaceId }
    );
  }

  // 2. Fallback to live source if path hint is available and matches SHA-256
  const candidatePath = hintPath || (archiveMeta && archiveMeta.originalPath) || null;
  if (candidatePath) {
    const resolved = resolveWorkspacePath(ws, candidatePath, {
      mustExist: false,
      checkExtension: true,
    });
    if (resolved.exists && resolved.stat.isFile()) {
      const liveBuf = fs.readFileSync(resolved.realPath);
      if (metrics) metrics.addDiskRead(liveBuf.length);
      assertFileSpaceHeader(ws, resolved.relPath, liveBuf);
      if (sha256Bytes(liveBuf) === archivePaths.version) {
        return {
          buf: liveBuf,
          sourceOrigin: 'live',
          originalPath: resolved.relPath,
          version: archivePaths.version,
        };
      }
    }
  }

  throw new CtxFoldError(
    ERROR_CODES.VERSI_HILANG,
    `Versi ${archivePaths.version} tidak tersedia di arsip maupun sumber aktif ruang "${ws.spaceId}".`,
    { version: archivePaths.version, space: ws.spaceId, path: candidatePath }
  );
}

export function opUnfold({
  dir,
  space,
  version,
  path: hintPath = null,
  from = null,
  to = null,
  heading = null,
  byteOffset = 0,
  maxBytes = 4096,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('unfold', ws.spaceId);

  const loaded = loadVerifiedVersionBytes(ws, {
    version,
    path: hintPath,
    requireArchive: false,
    metrics,
  });

  const buf = loaded.buf;
  const starts = indexLines(buf);
  const encoding = detectEncodingMeta(buf);

  let targetBuf = buf;
  let baseByteOffset = 0;
  let requestedStartLine = starts.length > 0 ? 1 : 0;
  let requestedEndLine = starts.length;
  let matchedHeading = null;

  if (heading !== null && heading !== undefined && String(heading).trim() !== '') {
    const headings = parseMarkdownHeadings(buf, starts);
    const found = findHeading(headings, heading);
    if (!found) {
      throw new CtxFoldError(
        ERROR_CODES.RENTANG_TIDAK_SAH,
        `Judul "${heading}" tidak ditemukan pada versi ${loaded.version}.`
      );
    }
    matchedHeading = { title: found.title, slug: found.slug, level: found.level };
    const sliced = sliceLines(buf, starts, found.startLine, found.endLine);
    targetBuf = sliced.slice;
    baseByteOffset = sliced.startByte;
    requestedStartLine = found.startLine;
    requestedEndLine = found.endLine;
  } else if (from !== null || to !== null) {
    const firstLine = from !== null ? Number(from) : 1;
    const lastLine = to !== null ? Number(to) : starts.length;
    const sliced = sliceLines(buf, starts, firstLine, lastLine);
    targetBuf = sliced.slice;
    baseByteOffset = sliced.startByte;
    requestedStartLine = firstLine;
    requestedEndLine = lastLine;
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
        version: loaded.version,
        path: loaded.originalPath,
        heading: heading || null,
        from: from !== null ? Number(from) : null,
        to: to !== null ? Number(to) : null,
        byteOffset: win.nextByteOffset,
        nextLine: lineNumberAtByte(starts, baseByteOffset + win.nextByteOffset),
        remainingBytes: win.remainingBytes,
      }
    : null;

  const result = metrics.finalize(
    {
      ok: true,
      status: win.truncated ? 'TERPOTONG' : 'OK',
      space: ws.spaceId,
      version: loaded.version,
      sourceOrigin: loaded.sourceOrigin,
      path: loaded.originalPath,
      heading: matchedHeading,
      encoding,
      range: {
        startLine: actualStartLine,
        endLine: actualEndLine,
        requestedStartLine,
        requestedEndLine,
        totalLines: starts.length,
        startByte: absStartByte,
        endByte: absEndByte,
        totalBytes: buf.length,
      },
      content: win.text,
      sliceSha256: sha256Bytes(win.slice),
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

  // Attach non-enumerable raw bytes buffer for programmatic / --raw CLI consumers
  Object.defineProperty(result, '_rawBytes', {
    value: Buffer.from(win.slice),
    enumerable: false,
  });
  return result;
}
