import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTempDir(prefix = 'ctx-astra07-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function setupBase(dir) {
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
  fs.writeFileSync(path.join(dir, 'catatan.md'), header + '## N2\nHOLD_VENDOR\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    header + '**Batas** — Cek [N2](catatan.md#n2).\n',
    'utf8'
  );
  return header;
}

function extractAddedDeletedLines(changesArray) {
  const out = [];
  for (const ch of changesArray) {
    for (const h of ch.diff?.hunks || []) {
      for (const l of h.lines || []) {
        if (l.kind === 'add' || l.kind === 'delete') {
          out.push(`${l.kind}:${l.oldLine ?? ''}:${l.newLine ?? ''}:${l.text}`);
        }
      }
    }
  }
  return out;
}

test('Review 07 P0 #1: changes preserves --context on omitted continuation, rejects changed --context (larger/smaller), and detects archive availability change', () => {
  const dir = makeTempDir('ctx-07-p0-1-');
  try {
    const header = setupBase(dir);
    const rows = Array.from({ length: 30 }, (_, i) => `row${i}`);
    fs.writeFileSync(
      path.join(dir, 'catatan.md'),
      header + '## N2\n' + rows.join('\n'), // without trailing LF, matching Astra repro
      'utf8'
    );
    const folded = runCli(['fold', '--dir', dir, '--space', 'demo', '--path', 'catatan.md', '--archive']);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    const modRows = [...rows];
    modRows[10] = 'HOLD_VENDOR';
    modRows[24] = 'second';
    fs.writeFileSync(path.join(dir, 'catatan.md'), header + '## N2\n' + modRows.join('\n'), 'utf8');

    // Full reference scan with --context 6
    const fullScan = runCli([
      'changes', '--dir', dir, '--space', 'demo', '--context', '6', '--max-bytes', '20000',
    ]);
    const expectedChangeLines = extractAddedDeletedLines(fullScan.changes);
    assert.ok(expectedChangeLines.some((s) => s.includes('HOLD_VENDOR')));
    assert.ok(expectedChangeLines.some((s) => s.includes('second')));

    // 1. Exact Astra repro: page 1 with --context 6 --max-bytes 710, then continue OMITTING --context!
    const p1 = runCli([
      'changes', '--dir', dir, '--space', 'demo', '--context', '6', '--max-bytes', '710',
    ]);
    assert.equal(p1.truncated, true);
    assert.equal(p1.context, 6);

    const collected = [...p1.changes];
    let cursor = p1.continuation.cursor;
    let guard = 0;
    while (guard++ < 30) {
      // Omit --context on continuation -> MUST inherit context=6 automatically!
      const page = runCli([
        'changes', '--dir', dir, '--space', 'demo', '--max-bytes', '710', '--cursor', cursor,
      ]);
      assert.equal(page.context, 6);
      collected.push(...page.changes);
      if (!page.truncated) break;
      cursor = page.continuation.cursor;
    }

    const paginatedChangeLines = extractAddedDeletedLines(collected);
    assert.deepEqual(
      paginatedChangeLines,
      expectedChangeLines,
      'Paginated diff lines with omitted --context must match full --context 6 scan (including HOLD_VENDOR)!'
    );

    // 2. Explicitly enlarging --context (6 -> 8) on continuation MUST be rejected!
    const largerCtx = runCli(
      ['changes', '--dir', dir, '--space', 'demo', '--context', '8', '--cursor', p1.continuation.cursor],
      { expectFail: true }
    );
    assert.equal(largerCtx.ok, false);
    assert.equal(largerCtx.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);

    // 3. Explicitly reducing --context (6 -> 0, Astra 650-byte variation) MUST be rejected!
    const p1Small = runCli([
      'changes', '--dir', dir, '--space', 'demo', '--context', '6', '--max-bytes', '650',
    ]);
    assert.equal(p1Small.truncated, true);
    const smallerCtx = runCli(
      ['changes', '--dir', dir, '--space', 'demo', '--context', '0', '--cursor', p1Small.continuation.cursor],
      { expectFail: true }
    );
    assert.equal(smallerCtx.ok, false);
    assert.equal(smallerCtx.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);

    // 4. Purging old archive copy between page 1 and page 2 changes diff layout -> MUST fail with VERSI_BERUBAH!
    runCli(['purge', '--dir', dir, '--space', 'demo', '--version', folded.version]);
    const afterPurge = runCli(
      ['changes', '--dir', dir, '--space', 'demo', '--cursor', p1.continuation.cursor],
      { expectFail: true }
    );
    assert.equal(afterPurge.ok, false);
    assert.equal(afterPurge.code, ERROR_CODES.VERSI_BERUBAH);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Review 07 P0 #2: truncated cursor s:<digest> is NEVER accepted as --expected-state (multi-file & mid-file)', () => {
  // Part A: Multi-file exact Astra repro (note1..note5, --max-bytes 512)
  const dirA = makeTempDir('ctx-07-p0-2a-');
  try {
    const header = setupBase(dirA);
    runCli(['review', '--dir', dirA, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(dirA, `note${i}.md`), header + 'ok\n', 'utf8');
    }

    let cursor = '0';
    let finalDigest = null;
    let nonFinalPages = 0;
    const cursorDigests = [];

    for (let guard = 0; guard < 20; guard++) {
      const page = runCli([
        'changes', '--dir', dirA, '--space', 'demo', '--max-bytes', '512', '--cursor', cursor,
      ]);
      if (page.truncated) {
        nonFinalPages++;
        assert.equal(page.eligibleForSharedCommit, false);
        assert.equal(page.reviewStateDigest, null);
        const sMatch = page.continuation.cursor.match(/^s:([a-f0-9]{64}),/i);
        assert.ok(sMatch, 'Cursor must contain s:<64-hex>');
        const sVal = sMatch[1];
        cursorDigests.push(sVal);

        // Using cursor's s:<digest> directly as --expected-state MUST BE REJECTED!
        const rejected = runCli(
          [
            'review', '--dir', dirA, '--space', 'demo',
            '--mode', 'shared', '--id', `bad-${nonFinalPages}`,
            '--handled-all-changes', '--verdict', 'LAYAK',
            '--expected-state', sVal,
          ],
          { expectFail: true }
        );
        assert.equal(rejected.ok, false);
        assert.equal(rejected.code, ERROR_CODES.VERSI_BERUBAH);
        cursor = page.continuation.cursor;
      } else {
        assert.equal(page.eligibleForSharedCommit, true);
        assert.ok(page.reviewStateDigest);
        finalDigest = page.reviewStateDigest;
        break;
      }
    }

    assert.ok(nonFinalPages >= 1);
    assert.ok(finalDigest);
    for (const cd of cursorDigests) {
      assert.notEqual(cd, finalDigest, 'Pagination cursor digest MUST be distinct from commit reviewStateDigest!');
    }

    // All 5 changes against base are STILL present before genuine commit
    const verifyBefore = runCli(['changes', '--dir', dirA, '--space', 'demo']);
    assert.equal(verifyBefore.baselineId, 'base');
    assert.equal(verifyBefore.totalChanges, 5);

    // Positive control: genuine final reviewStateDigest DOES advance shared baseline!
    const okCommit = runCli([
      'review', '--dir', dirA, '--space', 'demo',
      '--mode', 'shared', '--id', 'next',
      '--handled-all-changes', '--verdict', 'LAYAK',
      '--expected-state', finalDigest,
    ]);
    assert.equal(okCommit.ok, true);
    assert.equal(okCommit.reviewId, 'next');
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Part B: Mid-file truncated page cursor s:<digest> also rejected
  const dirB = makeTempDir('ctx-07-p0-2b-');
  try {
    const header = setupBase(dirB);
    fs.writeFileSync(path.join(dirB, 'catatan.md'), header + '## N2\nrow1\nrow2\nrow3\n', 'utf8');
    runCli(['fold', '--dir', dirB, '--space', 'demo', '--path', 'catatan.md', '--archive']);
    runCli(['review', '--dir', dirB, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    fs.writeFileSync(
      path.join(dirB, 'catatan.md'),
      header + '## N2\n' + 'x'.repeat(900) + '\nrow2\nHOLD_VENDOR\n',
      'utf8'
    );
    const p1 = runCli(['changes', '--dir', dirB, '--space', 'demo', '--max-bytes', '512']);
    assert.equal(p1.truncated, true);
    const p2 = runCli([
      'changes', '--dir', dirB, '--space', 'demo', '--max-bytes', '512', '--cursor', p1.continuation.cursor,
    ]);
    assert.equal(p2.truncated, true);
    const midSVal = p2.continuation.cursor.match(/^s:([a-f0-9]{64}),/i)[1];
    const rejectedMid = runCli(
      [
        'review', '--dir', dirB, '--space', 'demo',
        '--mode', 'shared', '--id', 'bad-mid',
        '--handled-all-changes', '--verdict', 'LAYAK',
        '--expected-state', midSVal,
      ],
      { expectFail: true }
    );
    assert.equal(rejectedMid.ok, false);
    assert.equal(rejectedMid.code, ERROR_CODES.VERSI_BERUBAH);
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Review 07 P1 #3: completed record rejects stale --expected-active-version & changed activeUpdate; no-journal recovery requires matching version & pre-crash revisions', () => {
  // Case A + B + C: Completed D1 followed by external edit, stale version, changed update, and identical repeat
  const dirA = makeTempDir('ctx-07-p1-3a-');
  try {
    setupBase(dirA);
    const d1Done = runCli([
      'record', '--dir', dirA, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(d1Done.status, 'TERSIMPAN');
    const staleAktifSha = d1Done.active.version;
    assert.equal(d1Done.active.revision, 2);

    // Positive control: identical repeat after success -> IDEMPOTEN_TIDAK_DIUBAH (zero writes!)
    const bytesBeforeIdemp = fs.readFileSync(path.join(dirA, 'AKTIF.md'));
    const idemp = runCli([
      'record', '--dir', dirA, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(idemp.status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(idemp.written, false);
    assert.deepEqual(fs.readFileSync(path.join(dirA, 'AKTIF.md')), bytesBeforeIdemp);

    // Completed D1 with matching version BUT different activeUpdate NEW_TEXT -> KONFLIK_ID (zero writes!)
    const diffUpdateRes = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'NEW_TEXT',
        '--expected-active-revision', '2', '--expected-active-version', staleAktifSha,
      ],
      { expectFail: true }
    );
    assert.equal(diffUpdateRes.ok, false);
    assert.equal(diffUpdateRes.code, ERROR_CODES.KONFLIK_ID);
    assert.deepEqual(fs.readFileSync(path.join(dirA, 'AKTIF.md')), bytesBeforeIdemp);

    // Exact Astra repro: external edit adds "external" to AKTIF.md (still Revisi = 2), repeat D1 with stale version!
    fs.appendFileSync(path.join(dirA, 'AKTIF.md'), 'external\n', 'utf8');
    const bytesAfterExternal = fs.readFileSync(path.join(dirA, 'AKTIF.md'));

    const staleRetry = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'NEW_TEXT',
        '--expected-active-revision', '2', '--expected-active-version', staleAktifSha,
      ],
      { expectFail: true }
    );
    assert.equal(staleRetry.ok, false);
    assert.equal(staleRetry.code, ERROR_CODES.KONFLIK_REVISI);
    assert.deepEqual(
      fs.readFileSync(path.join(dirA, 'AKTIF.md')),
      bytesAfterExternal,
      'AKTIF.md bytes must remain completely unchanged on stale version conflict!'
    );
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Case D: Genuine no-journal recovery (journal deleted after interrupt): rejects stale version, recovers with matching version!
  const dirB = makeTempDir('ctx-07-p1-3b-');
  try {
    setupBase(dirB);
    const aktifRev1Sha = runCli(['read', '--dir', dirB, '--space', 'demo', '--path', 'AKTIF.md']).version;

    // Simulate interruption after writing catatan.md, then delete journal directory externally!
    const inter = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
    fs.rmSync(path.join(dirB, '.ctx-fold', 'journal'), { recursive: true, force: true });

    const aktifBytesBefore = fs.readFileSync(path.join(dirB, 'AKTIF.md'));

    // 1. No-journal automatic write (without --reconcile-active) MUST be halted (KONFLIK_PEMULIHAN),
    // and stale --expected-active-version MUST reject KONFLIK_REVISI!
    const staleNoJournal = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', '0'.repeat(64),
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(staleNoJournal.ok, false);
    assert.equal(staleNoJournal.code, ERROR_CODES.KONFLIK_REVISI);
    assert.deepEqual(fs.readFileSync(path.join(dirB, 'AKTIF.md')), aktifBytesBefore);

    const autoHalted = runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--expected-active-version', aktifRev1Sha,
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(autoHalted.ok, false);
    assert.equal(autoHalted.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    assert.deepEqual(fs.readFileSync(path.join(dirB, 'AKTIF.md')), aktifBytesBefore);

    // 2. Positive control: Explicit --reconcile-active with BOTH matching topic & active SHA-256 versions succeeds cleanly!
    const catatanRev2Sha = runCli(['read', '--dir', dirB, '--space', 'demo', '--path', 'catatan.md']).version;
    const okNoJournal = runCli([
      'record', '--dir', dirB, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--reconcile-active',
      '--expected-topic-version', catatanRev2Sha,
      '--expected-active-revision', '1',
      '--expected-active-version', aktifRev1Sha,
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(okNoJournal.ok, true);
    assert.equal(okNoJournal.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT');
    assert.equal(okNoJournal.topicDuplicated, false);
    assert.ok(fs.readFileSync(path.join(dirB, 'AKTIF.md'), 'utf8').includes('PENTING_101'));
    const d1Count = (fs.readFileSync(path.join(dirB, 'catatan.md'), 'utf8').match(/^## D1\b/gm) || []).length;
    assert.equal(d1Count, 1);
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
