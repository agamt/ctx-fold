// Utility operation: purge — delete derived archive copy & map per MEMORI.md#7 retention/privacy rules.
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { getArchivePaths, openWorkspace } from '../workspace.mjs';

export function opPurge({ dir, space, version = null, path: targetRelPath = null, logMetrics = false, pretty = true }) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('purge', ws.spaceId);

  if (!ws.config.allowWrite) {
    throw new CtxFoldError(
      ERROR_CODES.IZIN_TULIS_DITOLAK,
      `Izin tulis tidak aktif pada ruang "${ws.spaceId}" (allowWrite=false).`
    );
  }

  if (!version && !targetRelPath) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      'Sertakan --version atau --path untuk menghapus salinan turunan.'
    );
  }

  const versionsToPurge = new Set();
  if (version) {
    versionsToPurge.add(getArchivePaths(ws, version).version);
  }

  if (targetRelPath) {
    const cleanRel = String(targetRelPath).replace(/\\/g, '/').replace(/^\.\//, '');
    const archiveDir = path.join(ws.internalDir, 'archive');
    if (fs.existsSync(archiveDir)) {
      for (const name of fs.readdirSync(archiveDir)) {
        if (!name.endsWith('.meta.json')) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(archiveDir, name), 'utf8'));
          if (meta.originalPath === cleanRel && meta.version) {
            versionsToPurge.add(meta.version);
          }
        } catch {
          // ignore malformed meta
        }
      }
    }
    const mapsDir = path.join(ws.internalDir, 'maps');
    if (fs.existsSync(mapsDir)) {
      for (const name of fs.readdirSync(mapsDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const mapData = JSON.parse(fs.readFileSync(path.join(mapsDir, name), 'utf8'));
          if (mapData.path === cleanRel && mapData.version) {
            versionsToPurge.add(mapData.version);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const removedFiles = [];
  for (const ver of versionsToPurge) {
    const paths = getArchivePaths(ws, ver);
    for (const p of [paths.binPath, paths.metaPath, paths.mapPath]) {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removedFiles.push(path.relative(ws.root, p).split(path.sep).join('/'));
      }
    }
  }

  return metrics.finalize(
    {
      ok: true,
      status: 'OK',
      space: ws.spaceId,
      purgedVersions: Array.from(versionsToPurge),
      removedFiles,
      sourceFilesTouched: false,
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
