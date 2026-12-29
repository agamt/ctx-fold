// Operation: load — strictly read-only Tier 0 context loader.
import { compactLimit } from '../formatters/compact.mjs';
import { guardGraph, fail } from '../guards/graph.mjs';
import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { listPendingTransactions } from '../atomic.mjs';
import {
  assertFileSpaceHeader,
  resolveWorkspacePath,
  scanWorkspaceFiles,
} from '../workspace.mjs';
import { sha256Bytes, sliceUtf8Window } from '../utf8.mjs';
import { resolveWorkspaceTarget } from '../resolvers/workspace-resolver.mjs';
import { buildReceiptLine, formatLoadOutput } from '../formatters/load-formatters.mjs';
import { writeClipboardText } from '../io/clipboard.mjs';
import { parseTopicEntriesIndex } from './preview-record.mjs';

import { createFenceTracker, matchTopicEntryHeading } from '../utf8.mjs';

export function extractLastEntryId(text) {
  const prose = createFenceTracker();
  let last = null;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!prose(line)) continue;
    const entry = matchTopicEntryHeading(line);
    if (entry) last = entry.id;
  }
  return last;
}

export function opLoad({
  dir = null,
  space = null,
  project = null,
  cwd = process.cwd(),
  format = 'brief',
  cFixed = false,
  guardBytes = 600,
  topic,
  id,
  maxBytes,
  maxActiveBytes = 8192,
  copy = false,
  logMetrics = false,
  pretty = true,
  _clipboardWriter = writeClipboardText,
} = {}) {
  const compact = format === 'compact';
  if (!cFixed && (topic !== undefined || id !== undefined)) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH,'--topic dan --id memerlukan --format compact --c-fixed.');
  }
  if (typeof cFixed !== 'boolean' || (cFixed && (!compact || ![600,1200,Infinity].includes(guardBytes)
      || (topic !== undefined && (typeof topic !== 'string' || !topic || !id))
      || (id !== undefined && (typeof id !== 'string' || !id.trim()))))) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH,'C-fixed memerlukan compact, jatah sah dan target yang jelas.');
  }
  const sources = [];
  let remaining = 16*1024*1024;
  function read(file) {
    if (cFixed && (file.stat.size>remaining || file.stat.size>4*1024*1024)) {
      fail('Batas baca C-fixed 4 MiB/berkas dan 16 MiB total: '+file.relPath);
    }
    const buf = fs.readFileSync(file.realPath);
    if (cFixed) {
      if (!isUtf8(buf)) fail('UTF-8 tidak valid: '+file.relPath);
      remaining -= buf.length;
      if (remaining<0 || buf.length>4*1024*1024) fail('Ukuran berubah: '+file.relPath);
    }
    return buf;
  }
  const limit = compact ? compactLimit(maxBytes) : undefined;
  let ranges = [];
  const resolvedTarget = resolveWorkspaceTarget({ dir, space, project, cwd });
  const ws = resolvedTarget.ws;
  const metrics = new MetricsTracker('load', ws.spaceId);

  const activeName = ws.config.activeBoard || 'AKTIF.md';
  let activeInfo = {
    path: activeName,
    exists: false,
    revision: null,
    version: null,
    hasBatas: false,
    batasBlockSha256: null,
    batasBlock: null, batasBlocksCount: 0, batasOutsideWindow: false,
    content: '',
    truncated: false,
    returnedBytes: 0,
    totalBytes: 0,
  };

  try {
    const activeRes = resolveWorkspacePath(ws, activeName, { mustExist: false, checkExtension: true });
    if (activeRes.exists && activeRes.stat.isFile()) {
      const buf = read(activeRes);
      metrics.addDiskRead(buf.length);
      const meta = assertFileSpaceHeader(ws, activeRes.relPath, buf, { compact });
      ranges = meta?.batasBlocks ?? [];
      const win = compact
        ? { text: buf.toString('utf8'), returnedBytes: buf.length, truncated: false }
        : sliceUtf8Window(buf, 0, Math.max(256, Number(maxActiveBytes) || 8192));
      activeInfo = {
        path: activeRes.relPath,
        exists: true,
        revision: meta ? meta.revision : null,
        version: sha256Bytes(buf),
        hasBatas: Boolean(meta && meta.batasBlock && meta.batasBlock.trim() !== ''),
        batasBlockSha256: meta ? meta.batasBlockSha256 : null,
        batasBlock: meta?.batasBlock ?? null,
        batasBlocksCount: meta?.batasBlocks?.length ?? 0,
        batasOutsideWindow: Boolean(win.truncated && meta?.batasBlocks?.some(b => {
          const window = win.text.replace(/^\uFEFF/, '').split(/\r?\n/);
          return !window.slice(b.startLine - 1, b.endLine).join('\n').startsWith(b.content);
        })),
        content: win.text,
        truncated: win.truncated,
        returnedBytes: win.returnedBytes,
        totalBytes: buf.length,
      };
    }
  } catch (err) {
    if (err instanceof CtxFoldError) throw err;
    throw new CtxFoldError(
      ERROR_CODES.AKSES_DITOLAK,
      `Gagal membaca papan aktif "${activeName}": ${err.message}`
    );
  }

  const scan = scanWorkspaceFiles(ws);
  if (cFixed && (scan.failed.length || scan.files.length>4096)) {
    fail('Pemindaian tidak lengkap atau melebihi 4096 berkas: '+(scan.failed[0]?.path ?? scan.files.length));
  }
  const topics = [];
  const otherMarkdownFiles = [];
  const warnings = [];
  if (compact) {
    for (const failure of scan.failed) warnings.push({ ...failure, code: ERROR_CODES.AKSES_DITOLAK });
  }

  for (const file of scan.files) {
    if (!file.relPath.toLowerCase().endsWith('.md')) continue;
    if (file.relPath.toLowerCase() === activeInfo.path.toLowerCase()) continue;

    let buf;
    try {
      buf = read(file);
      metrics.addDiskRead(buf.length);
    } catch (err) {
      if (cFixed) fail('Gagal membaca '+file.relPath+': '+err.message);
      warnings.push({
        path: file.relPath,
        code: ERROR_CODES.AKSES_DITOLAK,
        reason: `Gagal membaca berkas (${err?.code || 'IO_ERROR'}).`,
      });
      continue;
    }

    let meta = null;
    try {
      meta = assertFileSpaceHeader(ws, file.relPath, buf);
    } catch (err) {
      if (cFixed) fail('Header tidak valid '+file.relPath+': '+err.message);
      warnings.push({
        path: file.relPath,
        code: err instanceof CtxFoldError ? err.code : ERROR_CODES.RUANG_TIDAK_COCOK,
        reason: 'Header ruang tidak cocok dengan ruang aktif (dilewati dari indeks).',
      });
      continue;
    }

    const text = buf.toString('utf8');
    if (file.relPath.toLowerCase().startsWith('topik/')) {
      if (cFixed) sources.push({slug:file.relPath.slice(6,-3),text});
      const idx = cFixed ? {} : parseTopicEntriesIndex(text);
      for (const inv of idx.invalidRelations || []) {
        warnings.push({
          path: file.relPath,
          id: inv.id,
          code: inv.reason || 'RELASI_TIDAK_SAH',
          reason: `Entri "${inv.id}" (${inv.kind}) memiliki relasi/struktur tidak sah atau ambigu: "${inv.relation}" (diabaikan untuk penentuan status target).`,
        });
      }
      topics.push({
        path: file.relPath,
        revision: meta ? meta.revision : null,
        version: sha256Bytes(buf),
        lastId: extractLastEntryId(text),
        bytes: buf.length,
      });
    } else if (!file.relPath.includes('/')) {
      otherMarkdownFiles.push({
        path: file.relPath,
        revision: meta ? meta.revision : null,
        bytes: buf.length,
      });
    }
  }

  if (activeInfo.batasBlocksCount > 1) warnings.push({ code: 'BATAS_GANDA', path: activeName, reason: 'Beberapa blok Batas ditemukan. Baca semuanya.' });
  const pendingTransactions = listPendingTransactions(ws.internalDir);
  const topicLabels = topics.map((t) => path.posix.basename(t.path, '.md'));
  const receipt = buildReceiptLine({
    spaceId: ws.spaceId,
    activeRevision: activeInfo.revision,
    hasBatas: activeInfo.hasBatas,
    topicNames: topicLabels,
  });

  const payload = metrics.finalize(
    {
      ok: true,
      status: 'LOADED',
      space: ws.spaceId,
      source: resolvedTarget.source,
      projectName: resolvedTarget.projectName,
      memoryDir: ws.root,
      receipt,
      activeBoard: activeInfo,
      topics,
      otherMarkdownFiles,
      warnings,
      pendingTransactionsCount: pendingTransactions.length,
      copiedToClipboard: false,
    },
    ws.internalDir,
    { allowLog: false, pretty }
  );

  const validFormat = ['brief', 'bundle', 'json', 'compact'].includes(format) ? format : 'brief';
  if (compact) {
    const requested = cFixed && id ? [topic ? topic+'#'+id : id] : [];
    const graph = cFixed ? guardGraph(sources,activeInfo.content,requested) : undefined;
    Object.defineProperty(payload, '_compact', { value: { ranges, limit, graph, quota:guardBytes, detail:cFixed && !!id } });
  }
  const rendered = formatLoadOutput(payload, validFormat, pretty);
  if (compact) {
    payload.receipt = rendered.slice(0, rendered.indexOf('\n'));
    payload.truncated = payload.receipt.endsWith(' TUNDA');
    payload.size.outputBytes = Buffer.byteLength(rendered);
  }

  if (copy) {
    _clipboardWriter(rendered);
    payload.copiedToClipboard = true;
    if (validFormat === 'json') {
      let bytes;
      do {
        bytes = payload.size.outputBytes;
        payload.size.outputBytes = Buffer.byteLength(formatLoadOutput(payload, 'json', pretty));
      } while (bytes !== payload.size.outputBytes);
    }
  }

  Object.defineProperty(payload, '_rendered', {
    value: validFormat === 'json' && copy ? formatLoadOutput(payload, 'json', pretty) : rendered,
    enumerable: false,
  });
  Object.defineProperty(payload, '_format', {
    value: validFormat,
    enumerable: false,
  });

  return payload;
}
