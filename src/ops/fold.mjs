// Operation 3: fold — create structural map + optional policy-gated raw byte archive without modifying source.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../atomic.mjs';
import {
  assertFileSpaceHeader,
  getArchivePaths,
  openWorkspace,
  resolveWorkspacePath,
} from '../workspace.mjs';
import {
  detectEncodingMeta,
  indexLines,
  parseMarkdownHeadings,
  sha256Bytes,
} from '../utf8.mjs';

export function opFold({
  dir,
  space,
  path: relPath,
  archive = false,
  saveMap = true,
  maxBytes = 8192,
  cursor = 0,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('fold', ws.spaceId);

  if (archive && !ws.config.allowArchive) {
    throw new CtxFoldError(
      ERROR_CODES.ARSIP_DITOLAK,
      `Pengarsipan salinan tidak diizinkan pada ruang "${ws.spaceId}" (allowArchive=false). Izin membaca tidak otomatis mencakup pengarsipan.`,
      { space: ws.spaceId, path: relPath }
    );
  }
  if (archive && !ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Pengarsipan memerlukan izin tulis pada ruang "${ws.spaceId}" (allowWrite=false).`,
      { space: ws.spaceId, path: relPath }
    );
  }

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
  const version = sha256Bytes(buf);
  const starts = indexLines(buf);
  const encoding = detectEncodingMeta(buf);
  const headings = parseMarkdownHeadings(buf, starts);

  // Detect notable lines (ERROR/FATAL markers, matching demo.mjs, plus bullet ID markers)
  const errorLines = [];
  const idMarkers = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
    const lineBuf = buf.subarray(start, end);
    if (lineBuf.includes('ERROR') || lineBuf.includes('FATAL')) {
      errorLines.push(i + 1);
    }
    const lineStr = lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
    const idBullet = lineStr.match(/^-\s+([A-Z]{1,4}\d+(?:-\d+)?)\s*[·—:-]/);
    if (idBullet) {
      idMarkers.push({ id: idBullet[1], line: i + 1 });
    }
  }

  const archivePaths = getArchivePaths(ws, version);
  let archived = false;

  // Check existing archive integrity first
  if (fs.existsSync(archivePaths.binPath)) {
    const existingBytes = fs.readFileSync(archivePaths.binPath);
    const existingHash = sha256Bytes(existingBytes);
    if (existingHash !== version) {
      throw new CtxFoldError(
        ERROR_CODES.SALINAN_RUSAK,
        `Salinan arsip yang sudah ada untuk versi ${version} rusak (sidik terukur: ${existingHash}).`,
        { version, actualHash: existingHash, path: resolved.relPath }
      );
    }
    archived = true;
  }

  if (archive && !archived) {
    fs.mkdirSync(archivePaths.archiveDir, { recursive: true });
    atomicWriteFileSync(archivePaths.binPath, buf);
    metrics.addDerivedWrite(buf.length);

    // Post-write integrity verification
    const verifyBytes = fs.readFileSync(archivePaths.binPath);
    metrics.addDiskRead(verifyBytes.length);
    if (sha256Bytes(verifyBytes) !== version) {
      try {
        fs.unlinkSync(archivePaths.binPath);
      } catch {
        // ignore
      }
      throw new CtxFoldError(
        ERROR_CODES.VERIFIKASI_TULIS_GAGAL,
        `Verifikasi sidik pasca-tulis gagal untuk arsip versi ${version}.`
      );
    }

    const archiveMeta = {
      schemaVersion: 1,
      spaceId: ws.spaceId,
      version,
      originalPath: resolved.relPath,
      bytes: buf.length,
      lines: starts.length,
      encoding,
      policyVersion: ws.policyVersion,
      archivedAt: new Date().toISOString(),
    };
    metrics.addDerivedWrite(atomicWriteJsonSync(archivePaths.metaPath, archiveMeta));
    archived = true;
  }

  // Persist derived structural map ONLY when allowWrite is true and saveMap is enabled (Finding #9)
  const fullMapRecord = {
    schemaVersion: 1,
    spaceId: ws.spaceId,
    path: resolved.relPath,
    version,
    revision: meta ? meta.revision : null,
    bytes: buf.length,
    lines: starts.length,
    encoding,
    headings: headings.map((h) => ({
      level: h.level,
      title: h.title,
      slug: h.slug,
      startLine: h.startLine,
      endLine: h.endLine,
      bytes: h.bytes,
    })),
    errorLines,
    idMarkers,
    archived,
    createdAt: new Date().toISOString(),
  };

  let mapSaved = false;
  if (saveMap && ws.config.allowWrite) {
    metrics.addDerivedWrite(atomicWriteJsonSync(archivePaths.mapPath, fullMapRecord));
    mapSaved = true;
  }

  // Enforce maxBytes budget on returned heading list
  const maxBytesNum = Math.max(512, Number(maxBytes) || 8192);
  const startIdx = Math.max(0, Number(cursor) || 0);
  const returnedHeadings = [];
  let headingsBytes = 0;
  let truncated = false;
  let nextCursor = null;

  for (let i = startIdx; i < fullMapRecord.headings.length; i++) {
    const h = fullMapRecord.headings[i];
    const hBytes = Buffer.byteLength(JSON.stringify(h), 'utf8');
    if (returnedHeadings.length > 0 && headingsBytes + hBytes > maxBytesNum) {
      truncated = true;
      nextCursor = i;
      break;
    }
    returnedHeadings.push(h);
    headingsBytes += hBytes;
  }

  return metrics.finalize(
    {
      ok: true,
      status: truncated ? 'TERPOTONG' : 'OK',
      space: ws.spaceId,
      path: resolved.relPath,
      version,
      revision: fullMapRecord.revision,
      bytes: buf.length,
      lines: starts.length,
      encoding,
      headings: returnedHeadings,
      totalHeadings: fullMapRecord.headings.length,
      errorLines,
      idMarkers,
      archived,
      mapSaved,
      versionAvailable: archived ? 'ARCHIVE_AND_SOURCE' : 'SOURCE_ONLY',
      sourceModified: false,
      truncated,
      continuation: truncated
        ? {
            path: resolved.relPath,
            version,
            cursor: nextCursor,
            remainingHeadings: fullMapRecord.headings.length - nextCursor,
          }
        : null,
      size: {
        fileBytes: buf.length,
        mapBytes: Buffer.byteLength(JSON.stringify(returnedHeadings), 'utf8'),
      },
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
