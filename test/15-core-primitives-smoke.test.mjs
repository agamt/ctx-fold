import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES,
  initWorkspace,
  opChanges,
  opFind,
  opFold,
  opPurge,
  opRead,
  opRecord,
  opRestore,
  opReview,
  opUnfold,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTmp(prefix = 'ctx-p15-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliJson(args, { expectFail = false, env = {} } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (expectFail) assert.fail(`Expected CLI failure for: ${args.join(' ')}`);
    return JSON.parse(out);
  } catch (err) {
    if (!expectFail) throw new Error(`CLI failed: ${err.stdout}\n${err.stderr}`);
    return JSON.parse(err.stdout || '{}');
  }
}

test('all 10 v0.8 core primitives work end-to-end (init, read, find, fold, unfold, restore, changes, record+correction+recover, review, purge)', () => {
  const dir = makeTmp();
  try {
    // 1. init
    const initRes = initWorkspace({ dir, space: 'smoke-v08', allowArchive: true, allowWrite: true });
    assert.equal(initRes.ok, true);

    fs.mkdirSync(path.join(dir, 'topik'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Smoke\n\nRuang = smoke-v08 · Revisi = 1\n\n**Batas** — Cek [N2](topik/aturan.md#n2).\n\n**Yang berlaku** — Awal.\n\n**Rujukan** — [Aturan](topik/aturan.md) revisi 1.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'topik', 'aturan.md'),
      '# Aturan\n\nRuang = smoke-v08 · Topik = aturan · Revisi = 1\n\n## N2 · Batasan · 2026-12-22\n\n- Pernyataan dan pihak yang menyampaikan — Pemilik: Tahan distribusi eksternal.\n- Sumber — rapat#1\n',
      'utf8'
    );
    const logBuf = Buffer.from('\uFEFFBaris 1\r\nERROR: timeout pada langkah 2\r\nBaris 3', 'utf8');
    fs.writeFileSync(path.join(dir, 'uji.log'), logBuf);

    // 2. read + find
    const rN2 = opRead({ dir, space: 'smoke-v08', path: 'topik/aturan.md', heading: 'N2' });
    assert.equal(rN2.ok, true);
    assert.ok(rN2.content.includes('Tahan distribusi eksternal'));

    const fRes = opFind({ dir, space: 'smoke-v08', query: 'distribusi' });
    assert.equal(fRes.ok, true);
    assert.equal(fRes.totalMatches, 1);

    // 3. fold --archive + unfold + restore byte-exact + purge
    const folded = opFold({ dir, space: 'smoke-v08', path: 'uji.log', archive: true });
    assert.equal(folded.ok, true);
    assert.deepEqual(folded.errorLines, [2]);
    assert.equal(folded.archived, true);

    const unfolded = opUnfold({ dir, space: 'smoke-v08', version: folded.version, from: 2, to: 2 });
    assert.equal(unfolded.ok, true);
    assert.ok(unfolded.content.includes('ERROR: timeout'));

    const restored = opRestore({ dir, space: 'smoke-v08', version: folded.version, to: 'uji-pulih.log' });
    assert.equal(restored.verified, true);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'uji-pulih.log')), logBuf);

    // 4. review shared baseline + task review + check-reuse
    opFold({ dir, space: 'smoke-v08', path: 'topik/aturan.md', archive: true });
    const base = opReview({
      dir,
      space: 'smoke-v08',
      mode: 'shared',
      id: 'base-1',
      verdict: 'BELUM_PASTI',
    });
    assert.equal(base.sharedBaselineAdvanced, true);

    const taskRev = opReview({
      dir,
      space: 'smoke-v08',
      mode: 'task',
      id: 't-1',
      task: 'cek-ui',
      actor: 'qa',
      action: 'cek-ui',
      target: 'halaman-a',
      evalTime: '2026-12-22T10:00:00Z',
      verdict: 'TIDAK_TERKAIT',
    });
    assert.equal(taskRev.saved, true);

    const reuseOk = opReview({
      dir,
      space: 'smoke-v08',
      checkReuse: 't-1',
      actor: 'qa',
      action: 'cek-ui',
      target: 'halaman-a',
      evalTime: '2026-12-22T10:00:00Z',
    });
    assert.equal(reuseOk.reusable, true);

    // 5. record + interrupt + recover + correction + changes + shared advance
    const inter = runCliJson(
      [
        'record', '--dir', dir, '--space', 'smoke-v08',
        '--id', 'D1', '--topic', 'topik/aturan.md', '--expected-topic-revision', '1',
        '--active', 'AKTIF.md', '--expected-active-revision', '1',
        '--author', 'Pemilik', '--statement', 'Pakai retry 3x.', '--source', 'rapat#2',
        '--active-update', 'Pakai retry 3x (D1).',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

    const recov = opRecord({ dir, space: 'smoke-v08', recover: true });
    assert.equal(recov.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.equal(recov.recovered[0].topicDuplicated, false);

    const corr = opRecord({
      dir,
      space: 'smoke-v08',
      id: 'D1',
      correction: true,
      topic: 'topik/aturan.md',
      expectedTopicRevision: 2,
      active: 'AKTIF.md',
      expectedActiveRevision: 2,
      author: 'Pemilik',
      statement: 'Naikkan retry menjadi 5x.',
      source: 'rapat#3',
      activeUpdate: 'Retry dinaikkan ke 5x (D1-K1).',
    });
    assert.equal(corr.effectiveEntryId, 'D1-K1');

    const chg = opChanges({ dir, space: 'smoke-v08' });
    assert.equal(chg.ok, true);
    assert.equal(chg.coverageStatus, 'LENGKAP');
    assert.ok(chg.reviewStateDigest);

    const adv = opReview({
      dir,
      space: 'smoke-v08',
      mode: 'shared',
      id: 'base-2',
      verdict: 'BELUM_PASTI',
      handledAllChanges: true,
      expectedState: chg.reviewStateDigest,
    });
    assert.equal(adv.sharedBaselineAdvanced, true);

    // 6. purge
    const purged = opPurge({ dir, space: 'smoke-v08', version: folded.version });
    assert.equal(purged.ok, true);
    assert.equal(purged.sourceFilesTouched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
