import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, initWorkspace, opRead, opReview } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTempDir(prefix = 'ctx-fold-t5-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { expectFail = false, env = {} } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    if (expectFail) assert.fail(`Expected CLI failure for args: ${args.join(' ')}`);
    return JSON.parse(out);
  } catch (err) {
    if (!expectFail) throw err;
    return JSON.parse(err.stdout || '{}');
  }
}

test('CLI end-to-end: interrupt via env + recover via --recover + stale evidence & expected-baseline checks', () => {
  const dir = makeTempDir();
  try {
    runCli(['init', '--dir', dir, '--space', 'cli-e2e', '--allow-archive']);
    fs.mkdirSync(path.join(dir, 'topik'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Demo CLI\n\nRuang = cli-e2e · Revisi = 1\n\n**Batas** — Sesi hanya mencatat keputusan pemilik.\n\n**Yang berlaku** — Aturan awal.\n\n**Rujukan** — [Desain](topik/desain.md) revisi 1.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'topik', 'desain.md'),
      '# Desain\n\nRuang = cli-e2e · Topik = desain · Revisi = 1\n\n## D1 · Keputusan pemilik · 2026-12-20\n\n- Pernyataan dan pihak yang menyampaikan — Pemilik: Gunakan antrean lokal.\n- Sumber — rapat#1\n',
      'utf8'
    );

    const readDesain = runCli(['read', '--dir', dir, '--space', 'cli-e2e', '--path', 'topik/desain.md']);
    assert.equal(readDesain.ok, true);

    // Baseline 1
    const rev1 = runCli([
      'review',
      '--dir',
      dir,
      '--space',
      'cli-e2e',
      '--mode',
      'shared',
      '--id',
      'base-1',
      '--verdict',
      'LAYAK',
      '--evidence',
      `topik/desain.md@${readDesain.version}`,
    ]);
    assert.equal(rev1.ok, true);

    // Simulate interruption right after writing topic via CLI subprocess
    const interrupted = runCli(
      [
        'record',
        '--dir',
        dir,
        '--space',
        'cli-e2e',
        '--id',
        'D2',
        '--topic',
        'topik/desain.md',
        '--expected-topic-revision',
        '1',
        '--active',
        'AKTIF.md',
        '--expected-active-revision',
        '1',
        '--author',
        'Pemilik',
        '--statement',
        'Batas ukuran pesan 4 KiB.',
        '--source',
        'rapat#2',
        '--active-update',
        'Batas pesan 4 KiB (D2).',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

    // changes reports pendingTransactions and permissionReadiness = BELUM_PASTI
    const chgPending = runCli(['changes', '--dir', dir, '--space', 'cli-e2e']);
    assert.equal(chgPending.pendingTransactions.length, 1);
    assert.equal(chgPending.permissionReadiness, 'BELUM_PASTI');

    // Recover via CLI `record --recover`
    const recRes = runCli(['record', '--dir', dir, '--space', 'cli-e2e', '--recover']);
    assert.equal(recRes.ok, true);
    assert.equal(recRes.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.equal(recRes.recoveredCount, 1);
    assert.equal(recRes.recovered[0].topicDuplicated, false);

    // Verify AKTIF.md updated to Revisi = 2 and topik/desain.md has exactly one D2
    const activeAfter = runCli(['read', '--dir', dir, '--space', 'cli-e2e', '--path', 'AKTIF.md']);
    assert.equal(activeAfter.revision, 2);
    assert.ok(activeAfter.content.includes('Batas pesan 4 KiB (D2).'));

    // Stale evidence hash rejected on review --mode shared
    const staleEv = runCli(
      [
        'review',
        '--dir',
        dir,
        '--space',
        'cli-e2e',
        '--mode',
        'shared',
        '--verdict',
        'LAYAK',
        '--handled-all-changes',
        '--evidence',
        `topik/desain.md@${readDesain.version}`,
      ],
      { expectFail: true }
    );
    assert.equal(staleEv.ok, false);
    assert.equal(staleEv.code, ERROR_CODES.VERSI_BERUBAH);

    // Stale expected-baseline rejected with KONFLIK_REVISI
    const staleBase = runCli(
      [
        'review',
        '--dir',
        dir,
        '--space',
        'cli-e2e',
        '--mode',
        'shared',
        '--verdict',
        'LAYAK',
        '--handled-all-changes',
        '--expected-baseline',
        'base-999',
      ],
      { expectFail: true }
    );
    assert.equal(staleBase.ok, false);
    assert.equal(staleBase.code, ERROR_CODES.KONFLIK_REVISI);

    // Writer lock contention rejected cleanly with KONFLIK_PENULIS
    const lockPath = path.join(dir, '.ctx-fold', 'write.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, spaceId: 'cli-e2e' }), 'utf8');
    const locked = runCli(
      [
        'review',
        '--dir',
        dir,
        '--space',
        'cli-e2e',
        '--mode',
        'shared',
        '--verdict',
        'LAYAK',
        '--handled-all-changes',
      ],
      { expectFail: true }
    );
    fs.unlinkSync(lockPath);
    assert.equal(locked.ok, false);
    assert.equal(locked.code, ERROR_CODES.KONFLIK_PENULIS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UTF-8 mid-character offset and sub-character maxBytes rejected cleanly', () => {
  const dir = makeTempDir();
  try {
    initWorkspace({ dir, space: 'utf8-edge' });
    fs.writeFileSync(path.join(dir, 'emoji.txt'), '🌤️halo', 'utf8');

    // Byte 1 is inside the 4-byte UTF-8 sequence of 🌤 (F0 9F 8C A4)
    assert.throws(
      () => opRead({ dir, space: 'utf8-edge', path: 'emoji.txt', byteOffset: 1, maxBytes: 10 }),
      (err) => err.code === ERROR_CODES.RENTANG_TIDAK_SAH
    );

    // maxBytes = 2 is too small for a 4-byte character at offset 0
    assert.throws(
      () => opRead({ dir, space: 'utf8-edge', path: 'emoji.txt', byteOffset: 0, maxBytes: 2 }),
      (err) => err.code === ERROR_CODES.RENTANG_TIDAK_SAH
    );

    // Deleting archive metadata makes archive copy fail integrity (cannot bypass access revocation)
    initWorkspace({ dir, space: 'utf8-edge', allowArchive: true, overwrite: true });
    const folded = runCli([
      'fold',
      '--dir',
      dir,
      '--space',
      'utf8-edge',
      '--path',
      'emoji.txt',
      '--archive',
    ]);
    fs.unlinkSync(path.join(dir, '.ctx-fold', 'archive', `${folded.version}.meta.json`));
    const badUnfold = runCli(
      ['unfold', '--dir', dir, '--space', 'utf8-edge', '--version', folded.version],
      { expectFail: true }
    );
    assert.equal(badUnfold.ok, false);
    assert.equal(badUnfold.code, ERROR_CODES.SALINAN_RUSAK);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
