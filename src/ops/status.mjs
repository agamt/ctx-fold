// Operation: status — compact read-only status for active workspace and registered central vault projects.
import fs from 'node:fs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { getRegistryPath, loadRegistry, resolveWorkspaceTarget } from '../resolvers/workspace-resolver.mjs';
import { opLoad } from './load.mjs';

export function formatStatusText(data) {
  const out = [];
  out.push('=== Status ctx-fold ===');
  out.push(`Brankas pusat : ${data.defaultVault || '(belum diatur — jalankan: ctx-fold setup --vault <folder>)'}`);
  out.push(`Registry      : ${data.registryPath}`);
  out.push('');
  if (data.activeWorkspace) {
    const aw = data.activeWorkspace;
    out.push(`Ruang aktif   : ${aw.space} (sumber: ${aw.source})`);
    out.push(`Folder memori : ${aw.memoryDir}`);
    out.push(`AKTIF.md      : rev=${aw.activeRevision ?? '-'} | Batas=${aw.hasBatas ? 'ada' : 'kosong'}`);
    out.push(`Topik (${aw.topicCount})     : ${aw.topicPaths.length > 0 ? aw.topicPaths.join(', ') : '-'}`);
    if (aw.warningsCount > 0) {
      out.push(`PERINGATAN    : ${aw.warningsCount} berkas dilewati saat pemindaian indeks (jalankan "ctx-fold load" untuk detail).`);
    }
    if (aw.pendingTransactionsCount > 0) {
      out.push(`PERINGATAN    : ${aw.pendingTransactionsCount} transaksi tertunda (periksa dengan record --recover).`);
    }
  } else if (data.workspaceError) {
    out.push(`GALAT RUANG   : [${data.workspaceError.code}] ${data.workspaceError.message}`);
  } else {
    out.push('Ruang aktif   : (folder ini belum terhubung — jalankan "ctx-fold setup")');
  }
  out.push('');
  out.push(`Proyek terdaftar (${data.projects.length}):`);
  if (data.projects.length === 0) {
    out.push('  - (belum ada)');
  } else {
    for (const p of data.projects) {
      const state = p.memoryExists && p.projectExists ? 'OK' : 'PERLU_CEK';
      out.push(`  - ${p.name} [${state}] -> ${p.memoryDir}`);
    }
  }
  return out.join('\n') + '\n';
}

export function opStatus({
  dir = null,
  space = null,
  project = null,
  cwd = process.cwd(),
  format = 'text',
  pretty = true,
} = {}) {
  const reg = loadRegistry();
  let activeWorkspace = null;
  let workspaceError = null;

  try {
    const resolved = resolveWorkspaceTarget({ dir, space, project, cwd });
    const loaded = opLoad({ dir: resolved.dir, space: resolved.space, format: 'json' });
    activeWorkspace = {
      space: resolved.space,
      source: resolved.source,
      projectName: resolved.projectName,
      memoryDir: resolved.ws.root,
      activeRevision: loaded.activeBoard.revision,
      hasBatas: loaded.activeBoard.hasBatas,
      topicCount: loaded.topics.length,
      topicPaths: loaded.topics.map((t) => t.path),
      warningsCount: (loaded.warnings || []).length,
      pendingTransactionsCount: loaded.pendingTransactionsCount,
    };
  } catch (err) {
    if (err instanceof CtxFoldError && err.code === ERROR_CODES.RUANG_BELUM_DIINISIALISASI) {
      activeWorkspace = null;
    } else {
      workspaceError = {
        code: err instanceof CtxFoldError ? err.code : 'GALAT_INTERNAL',
        message: err?.message || String(err),
      };
    }
  }

  const projects = Object.values(reg.projects || {})
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((p) => ({
      name: p.name,
      spaceId: p.spaceId,
      projectDir: p.projectDir,
      memoryDir: p.memoryDir,
      projectExists: p.projectDir ? fs.existsSync(p.projectDir) : false,
      memoryExists: p.memoryDir ? fs.existsSync(p.memoryDir) : false,
    }));

  const payload = {
    ok: !workspaceError,
    status: workspaceError ? workspaceError.code : 'OK',
    defaultVault: reg.defaultVault,
    registryPath: getRegistryPath(),
    activeWorkspace,
    workspaceError,
    projects,
  };

  Object.defineProperty(payload, '_rendered', {
    value: format === 'json'
      ? (pretty ? JSON.stringify(payload, null, 2) + '\n' : JSON.stringify(payload) + '\n')
      : formatStatusText(payload),
    enumerable: false,
  });
  return payload;
}
