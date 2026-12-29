import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ERROR_CODES } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTempDir(prefix = 'ctx-astra09-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function shaFile(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runCli(args, { expectFail = false, env = {} } = {}) {
  try {
    const raw = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    if (expectFail) assert.fail(`Expected CLI failure for args: ${args.join(' ')}`);
    return JSON.parse(raw);
  } catch (err) {
    if (!expectFail) throw err;
    return JSON.parse(err.stdout || '{}');
  }
}

function setupFixture(dir, extraAktifLine = '') {
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
  fs.writeFileSync(path.join(dir, 'catatan.md'), header + '## N2\nHOLD_VENDOR\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    header + '**Batas** — Cek [N2](catatan.md#n2).\n' + extraAktifLine,
    'utf8'
  );
}

function readSingleJournal(dir) {
  const jDir = path.join(dir, '.ctx-fold', 'journal');
  const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, `Expected 1 journal file, found ${files.length}`);
  return JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8'));
}

test('Review 09 P1 #1: without journal, completed tx & unverified interrupt halt automatic write; explicit --reconcile-active requires both SHA-256 versions and ignores other-topic revisi 2', () => {
  // Part A: Exact Astra repro — D1 completed, journal moved away, mixed revisions 1/2 + NEW_TEXT MUST be rejected!
  const dirA = makeTempDir('ctx-09-p1-1a-');
  const backupA = makeTempDir('ctx-09-p1-1a-bak-');
  try {
    setupFixture(dirA);
    const done = runCli([
      'record', '--dir', dirA, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(done.status, 'TERSIMPAN');

    // Move .ctx-fold/journal outside workspace
    fs.renameSync(path.join(dirA, '.ctx-fold', 'journal'), path.join(backupA, 'journal'));

    const catShaBefore = shaFile(path.join(dirA, 'catatan.md'));
    const aktShaBefore = shaFile(path.join(dirA, 'AKTIF.md'));

    // Identical repeat without extra options -> IDEMPOTEN_TIDAK_DIUBAH (zero writes)
    const idemp = runCli([
      'record', '--dir', dirA, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(idemp.status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(shaFile(path.join(dirA, 'catatan.md')), catShaBefore);
    assert.equal(shaFile(path.join(dirA, 'AKTIF.md')), aktShaBefore);

    // Astra Step 3: mixed revisions (topic 1, active 2) + matching current active SHA + NEW_TEXT -> MUST BE REJECTED!
    const mixedRejected = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1',
        '--expected-active-revision', '2',
        '--expected-active-version', aktShaBefore,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'NEW_TEXT',
      ],
      { expectFail: true }
    );
    assert.equal(mixedRejected.ok, false);
    assert.equal(mixedRejected.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    assert.equal(shaFile(path.join(dirA, 'catatan.md')), catShaBefore);
    assert.equal(shaFile(path.join(dirA, 'AKTIF.md')), aktShaBefore);
    assert.ok(!fs.readFileSync(path.join(dirA, 'AKTIF.md'), 'utf8').includes('NEW_TEXT'));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(backupA, { recursive: true, force: true });
  }

  // Part B: Astra variation — real interrupt, journal moved away, external edit to AKTIF.md, omitted version
  const dirB = makeTempDir('ctx-09-p1-1b-');
  const backupB = makeTempDir('ctx-09-p1-1b-bak-');
  try {
    setupFixture(dirB);
    const preExtAktSha = shaFile(path.join(dirB, 'AKTIF.md'));

    runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    fs.renameSync(path.join(dirB, '.ctx-fold', 'journal'), path.join(backupB, 'journal'));
    fs.appendFileSync(path.join(dirB, 'AKTIF.md'), 'external\n', 'utf8');

    const catShaAfterInt = shaFile(path.join(dirB, 'catatan.md'));
    const aktShaAfterExt = shaFile(path.join(dirB, 'AKTIF.md'));

    // 1. Omitted version without --reconcile-active -> MUST NOT auto-write!
    const noVerAuto = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(noVerAuto.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    assert.equal(shaFile(path.join(dirB, 'catatan.md')), catShaAfterInt);
    assert.equal(shaFile(path.join(dirB, 'AKTIF.md')), aktShaAfterExt);

    // 2. Explicit --reconcile-active with MISSING SHA-256 versions -> rejected ARGUMEN_TIDAK_SAH
    const missingVersions = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--reconcile-active', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(missingVersions.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.equal(shaFile(path.join(dirB, 'AKTIF.md')), aktShaAfterExt);

    // 3. Explicit --reconcile-active with STALE active SHA (pre-external) -> rejected KONFLIK_REVISI
    const staleReconcile = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--reconcile-active',
        '--expected-topic-version', catShaAfterInt,
        '--expected-active-revision', '1',
        '--expected-active-version', preExtAktSha,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(staleReconcile.code, ERROR_CODES.KONFLIK_REVISI);
    assert.equal(shaFile(path.join(dirB, 'AKTIF.md')), aktShaAfterExt);
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(backupB, { recursive: true, force: true });
  }

  // Part C: Positive control — "Lihat topik lain revisi 2." in AKTIF.md MUST NOT falsely block explicit --reconcile-active!
  const dirC = makeTempDir('ctx-09-p1-1c-');
  const backupC = makeTempDir('ctx-09-p1-1c-bak-');
  try {
    setupFixture(dirC, 'Lihat topik lain revisi 2.\n');
    const aktShaRev1 = shaFile(path.join(dirC, 'AKTIF.md'));

    runCli(
      [
        'record', '--dir', dirC, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    fs.renameSync(path.join(dirC, '.ctx-fold', 'journal'), path.join(backupC, 'journal'));
    const catShaRev2 = shaFile(path.join(dirC, 'catatan.md'));

    const recOk = runCli([
      'record', '--dir', dirC, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--reconcile-active',
      '--expected-topic-version', catShaRev2,
      '--expected-active-revision', '1',
      '--expected-active-version', aktShaRev1,
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(recOk.ok, true);
    assert.equal(recOk.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT');
    assert.equal(shaFile(path.join(dirC, 'catatan.md')), catShaRev2);
    const aktText = fs.readFileSync(path.join(dirC, 'AKTIF.md'), 'utf8');
    assert.ok(aktText.includes('Revisi = 2'));
    assert.ok(aktText.includes('PENTING_101'));
    assert.ok(aktText.includes('Lihat topik lain revisi 2.'));
  } finally {
    fs.rmSync(dirC, { recursive: true, force: true });
    fs.rmSync(backupC, { recursive: true, force: true });
  }
});

test('Review 09 P1 #2: pending journal retry rejects stale active version (KONFLIK_REVISI) and different activeUpdate/section (KONFLIK_ID), keeping journal IN_PROGRESS until identical retry or --recover', () => {
  // Sub-case 1: Stale version A rejected -> journal stays IN_PROGRESS -> identical retry with B succeeds!
  const dir1 = makeTempDir('ctx-09-p1-2a-');
  try {
    setupFixture(dir1);
    const shaA = shaFile(path.join(dir1, 'AKTIF.md'));
    fs.appendFileSync(path.join(dir1, 'AKTIF.md'), 'Keterangan tambahan.\n', 'utf8');
    const shaB = shaFile(path.join(dir1, 'AKTIF.md'));
    assert.notEqual(shaA, shaB);

    const inter = runCli(
      [
        'record', '--dir', dir1, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', shaB,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
    const catShaPending = shaFile(path.join(dir1, 'catatan.md'));

    // Retry with STALE version A -> MUST reject KONFLIK_REVISI, bytes unchanged, journal still IN_PROGRESS!
    const staleRetry = runCli(
      [
        'record', '--dir', dir1, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', shaA,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(staleRetry.ok, false);
    assert.equal(staleRetry.code, ERROR_CODES.KONFLIK_REVISI);
    assert.equal(shaFile(path.join(dir1, 'catatan.md')), catShaPending);
    assert.equal(shaFile(path.join(dir1, 'AKTIF.md')), shaB);
    assert.equal(readSingleJournal(dir1).status, 'IN_PROGRESS');

    // Positive control: identical retry with matching version B & PENTING_101 succeeds cleanly!
    const okRetry = runCli([
      'record', '--dir', dir1, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--expected-topic-revision', '1', '--expected-active-revision', '1',
      '--expected-active-version', shaB,
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(okRetry.ok, true);
    assert.equal(okRetry.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.equal(readSingleJournal(dir1).status, 'COMMITTED');
    const aktFinal = fs.readFileSync(path.join(dir1, 'AKTIF.md'), 'utf8');
    assert.ok(aktFinal.includes('Revisi = 2'));
    assert.ok(aktFinal.includes('PENTING_101'));
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // Sub-case 2: Matching version B with DIFFERENT activeUpdate (NEW_TEXT) & different activeSection rejected -> journal stays IN_PROGRESS -> --recover succeeds!
  const dir2 = makeTempDir('ctx-09-p1-2b-');
  try {
    setupFixture(dir2);
    fs.appendFileSync(path.join(dir2, 'AKTIF.md'), 'Keterangan tambahan.\n', 'utf8');
    const shaB = shaFile(path.join(dir2, 'AKTIF.md'));

    runCli(
      [
        'record', '--dir', dir2, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', shaB,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    const catShaPending = shaFile(path.join(dir2, 'catatan.md'));

    // Retry with version B + NEW_TEXT -> MUST reject KONFLIK_ID!
    const diffText = runCli(
      [
        'record', '--dir', dir2, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', shaB,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'NEW_TEXT',
      ],
      { expectFail: true }
    );
    assert.equal(diffText.ok, false);
    assert.equal(diffText.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir2, 'catatan.md')), catShaPending);
    assert.equal(shaFile(path.join(dir2, 'AKTIF.md')), shaB);
    assert.equal(readSingleJournal(dir2).status, 'IN_PROGRESS');

    // Retry with version B + PENTING_101 + DIFFERENT --active-section -> MUST reject KONFLIK_ID!
    const diffSec = runCli(
      [
        'record', '--dir', dir2, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', shaB,
        '--active-section', 'Batas',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(diffSec.ok, false);
    assert.equal(diffSec.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir2, 'AKTIF.md')), shaB);
    assert.equal(readSingleJournal(dir2).status, 'IN_PROGRESS');

    // Positive control: explicit `record --recover` completes pending transaction cleanly!
    const rec = runCli(['record', '--dir', dir2, '--space', 'demo', '--recover']);
    assert.equal(rec.ok, true);
    assert.equal(rec.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.equal(readSingleJournal(dir2).status, 'COMMITTED');
    const aktFinal = fs.readFileSync(path.join(dir2, 'AKTIF.md'), 'utf8');
    assert.ok(aktFinal.includes('PENTING_101'));
    assert.ok(!aktFinal.includes('NEW_TEXT'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
