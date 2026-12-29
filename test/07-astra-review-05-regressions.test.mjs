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

function makeTempDir(prefix = 'ctx-astra05-') {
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

function setupSpace(dir) {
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

test('P0 #1: changes cursor rejects mid-pagination add (aa.md), delete, modify-already-read, and rename', () => {
  // Variation A: aa.md added between page 1 and page 2 (exact Astra repro)
  const dirA = makeTempDir('ctx-p0-1a-');
  try {
    const header = setupSpace(dirA);
    runCli(['review', '--dir', dirA, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(dirA, `note${i}.md`), header + 'ok\n', 'utf8');
    }

    const p1 = runCli(['changes', '--dir', dirA, '--space', 'demo', '--max-bytes', '512']);
    assert.equal(p1.truncated, true);
    assert.equal(p1.eligibleForSharedCommit, false);
    assert.equal(p1.reviewStateDigest, null);
    assert.ok(p1.continuation.cursor.startsWith('s:'));

    // Add aa.md containing HOLD_VENDOR before page 2!
    fs.writeFileSync(path.join(dirA, 'aa.md'), header + 'HOLD_VENDOR\n', 'utf8');

    const p2 = runCli(
      ['changes', '--dir', dirA, '--space', 'demo', '--baseline', 'base', '--max-bytes', '512', '--cursor', p1.continuation.cursor],
      { expectFail: true }
    );
    assert.equal(p2.ok, false);
    assert.equal(p2.code, ERROR_CODES.VERSI_BERUBAH);
    assert.equal(p2.reviewStateDigest, undefined);
    assert.equal(p2.eligibleForSharedCommit, undefined);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Variation B: modify already-read note1.md, delete note5.md, and rename note3.md -> note3b.md mid-pagination
  for (const mutationKind of ['modify-earlier', 'delete-later', 'rename']) {
    const dirB = makeTempDir(`ctx-p0-1b-${mutationKind}-`);
    try {
      const header = setupSpace(dirB);
      runCli(['review', '--dir', dirB, '--space', 'demo', '--mode', 'shared', '--id', 'base']);
      for (let i = 1; i <= 5; i++) {
        fs.writeFileSync(path.join(dirB, `note${i}.md`), header + 'ok\n', 'utf8');
      }
      const p1 = runCli(['changes', '--dir', dirB, '--space', 'demo', '--max-bytes', '512']);
      assert.equal(p1.truncated, true);

      if (mutationKind === 'modify-earlier') {
        fs.appendFileSync(path.join(dirB, 'note1.md'), 'HOLD_VENDOR\n', 'utf8');
      } else if (mutationKind === 'delete-later') {
        fs.unlinkSync(path.join(dirB, 'note5.md'));
      } else if (mutationKind === 'rename') {
        fs.renameSync(path.join(dirB, 'note3.md'), path.join(dirB, 'note3b.md'));
      }

      const p2 = runCli(
        ['changes', '--dir', dirB, '--space', 'demo', '--max-bytes', '512', '--cursor', p1.continuation.cursor],
        { expectFail: true }
      );
      assert.equal(p2.ok, false);
      assert.equal(p2.code, ERROR_CODES.VERSI_BERUBAH, `Expected VERSI_BERUBAH for ${mutationKind}`);
    } finally {
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  }
});

test('P0 #2: raw --expected-inventory from truncated page CANNOT advance shared baseline; out-of-range cursor & error leak blocked', () => {
  const dir = makeTempDir('ctx-p0-2-');
  try {
    const header = setupSpace(dir);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);
    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(path.join(dir, `note${i}.md`), header + 'ok\n', 'utf8');
    }

    const p1 = runCli(['changes', '--dir', dir, '--space', 'demo', '--max-bytes', '512']);
    assert.equal(p1.truncated, true);
    assert.equal(p1.eligibleForSharedCommit, false);
    assert.equal(p1.reviewStateDigest, null);
    assert.ok(p1.inventorySha256);

    // 1. Attempting to advance shared baseline using raw --expected-inventory MUST FAIL!
    const failInv = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'next',
        '--handled-all-changes', '--verdict', 'LAYAK',
        '--expected-inventory', p1.inventorySha256,
      ],
      { expectFail: true }
    );
    assert.equal(failInv.ok, false);
    assert.equal(failInv.code, ERROR_CODES.CAKUPAN_TIDAK_LENGKAP);
    assert.equal(failInv.currentStateDigest, undefined, 'Error response must NEVER leak currentStateDigest!');

    // 2. Attempting to pass raw inventorySha256 into --expected-state MUST ALSO FAIL (domain-separated)!
    const failFakeState = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'next',
        '--handled-all-changes', '--verdict', 'LAYAK',
        '--expected-state', p1.inventorySha256,
      ],
      { expectFail: true }
    );
    assert.equal(failFakeState.ok, false);
    assert.equal(failFakeState.code, ERROR_CODES.VERSI_BERUBAH);
    assert.equal(failFakeState.actualStateDigest, undefined, 'Error response must NEVER leak actualStateDigest!');

    // 3. Out-of-range cursor cleanly rejected
    const cursorParts = p1.continuation.cursor.split(',');
    const oor = runCli(
      ['changes', '--dir', dir, '--space', 'demo', '--cursor', `${cursorParts[0]},${cursorParts[1]},f:99,p:0,h:0,l:0,b:0`],
      { expectFail: true }
    );
    assert.equal(oor.ok, false);
    assert.equal(oor.code, ERROR_CODES.RENTANG_TIDAK_SAH);
    assert.equal(oor.reviewStateDigest, undefined);

    // 4. Shared baseline is STILL "base" and all 6 notes remain visible!
    const full = runCli(['changes', '--dir', dir, '--space', 'demo', '--max-bytes', '8192']);
    assert.equal(full.baselineId, 'base');
    assert.equal(full.totalChanges, 6);
    assert.equal(full.eligibleForSharedCommit, true);
    assert.ok(full.reviewStateDigest);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 #3: missing authoritative batas source OR plain-text replacement of N2 blocks LAYAK and keeps warning active on BELUM_PASTI', () => {
  // Variation 1: Move catatan.md outside workspace while AKTIF.md keeps [N2](catatan.md#n2)
  const dir1 = makeTempDir('ctx-p0-3a-');
  const outside1 = makeTempDir('ctx-p0-3a-out-');
  try {
    setupSpace(dir1);
    runCli(['review', '--dir', dir1, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    // Move catatan.md outside workspace
    fs.renameSync(path.join(dir1, 'catatan.md'), path.join(outside1, 'catatan.md'));

    const chg = runCli(['changes', '--dir', dir1, '--space', 'demo']);
    assert.equal(chg.eligibleForSharedCommit, true);
    assert.ok(chg.reviewStateDigest);

    // Advancing as LAYAK MUST BE REJECTED!
    const layakFail = runCli(
      [
        'review', '--dir', dir1, '--space', 'demo',
        '--mode', 'shared', '--id', 'next-layak',
        '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
        '--verdict', 'LAYAK',
      ],
      { expectFail: true }
    );
    assert.equal(layakFail.ok, false);
    assert.equal(layakFail.code, ERROR_CODES.CAKUPAN_TIDAK_LENGKAP);

    // Advancing as BELUM_PASTI succeeds, carries N2 forward as missing source, and next changes MUST STILL warn!
    const bp = runCli([
      'review', '--dir', dir1, '--space', 'demo',
      '--mode', 'shared', '--id', 'next-bp',
      '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
      '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(bp.ok, true);

    const chgAfter = runCli(['changes', '--dir', dir1, '--space', 'demo']);
    assert.notEqual(chgAfter.permissionReadiness, 'BERSIH_UNTUK_DINILAI');
    assert.equal(chgAfter.permissionReadiness, 'BELUM_PASTI');
    assert.ok(chgAfter.batasReferencesUnion);
    assert.ok(chgAfter.batasReferencesUnion.unresolvedBatas.length >= 1);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(outside1, { recursive: true, force: true });
  }

  // Variation 2: Keep catatan.md, change AKTIF.md Batas to plain text "N2 sudah selesai" without link or --close-batas
  const dir2 = makeTempDir('ctx-p0-3b-');
  try {
    const header = setupSpace(dir2);
    runCli(['review', '--dir', dir2, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    fs.writeFileSync(path.join(dir2, 'AKTIF.md'), header + '**Batas** — N2 sudah selesai.\n', 'utf8');
    const chg = runCli(['changes', '--dir', dir2, '--space', 'demo']);
    assert.ok(chg.reviewStateDigest);

    // Advancing as LAYAK MUST BE REJECTED because N2's authoritative source changed from catatan.md#n2 to AKTIF.md without --close-batas!
    const layakFail = runCli(
      [
        'review', '--dir', dir2, '--space', 'demo',
        '--mode', 'shared', '--id', 'next-layak',
        '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
        '--verdict', 'LAYAK',
      ],
      { expectFail: true }
    );
    assert.equal(layakFail.ok, false);
    assert.equal(layakFail.code, ERROR_CODES.CAKUPAN_TIDAK_LENGKAP);

    // Advancing as BELUM_PASTI retains prior catatan.md#n2 boundary and keeps changes warning!
    const bp = runCli([
      'review', '--dir', dir2, '--space', 'demo',
      '--mode', 'shared', '--id', 'next-bp',
      '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
      '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(bp.ok, true);
    assert.equal(bp.carriedForwardBatasCount, 1);

    const chgAfter = runCli(['changes', '--dir', dir2, '--space', 'demo']);
    assert.equal(chgAfter.permissionReadiness, 'BELUM_PASTI');
    assert.ok(chgAfter.batasReferencesUnion.unresolvedBatas.some((b) => b.source === 'catatan.md' && b.fragment === 'n2'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('P1 #4: overlapping record blocked across Windows case variants (CATATAN.md / aktif.md) and in-workspace junction', () => {
  const dir = makeTempDir('ctx-p1-4-');
  try {
    setupSpace(dir);
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'topik.md'), '# Topik\n\nRuang = demo · Revisi = 1\n\ndasar\n', 'utf8');

    // Interrupt D1 on catatan.md + AKTIF.md
    const inter = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
    const aktifBefore = fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8');

    // D2 using Windows case variants CATATAN.md and aktif.md MUST be blocked BEFORE any write!
    if (process.platform === 'win32') {
      const d2Case = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D2', '--topic', 'CATATAN.md', '--active', 'aktif.md',
          '--statement', 'second', '--source', 'S2', '--active-update', 'NEW_202',
        ],
        { expectFail: true }
      );
      assert.equal(d2Case.ok, false);
      assert.equal(d2Case.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), aktifBefore);
    }

    // Also test in-workspace directory junction alias blocking overlapping D2
    const aliasDir = path.join(dir, 'alias-sub');
    let juncOk = false;
    try {
      fs.symlinkSync(path.join(dir, 'sub'), aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
      juncOk = true;
    } catch {
      juncOk = false;
    }
    if (juncOk) {
      // Recover D1 first so AKTIF.md is clean, then interrupt on sub/topik.md + AKTIF.md
      runCli(['record', '--dir', dir, '--space', 'demo', '--recover']);
      const interSub = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'S1', '--topic', 'sub/topik.md', '--active', 'AKTIF.md',
          '--statement', 'SUB_101', '--source', 'S1', '--active-update', 'SUB_ACT_101',
        ],
        { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
      );
      assert.equal(interSub.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

      const d2Junc = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'S2', '--topic', 'alias-sub/topik.md',
          '--statement', 'JUNC_OVERLAP', '--source', 'S2',
        ],
        { expectFail: true }
      );
      assert.equal(d2Junc.ok, false);
      assert.equal(d2Junc.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #5: crash window after topic write & BEFORE journal DONE rejects tampered topic and recovers untampered topic', () => {
  // Case A: Tampered topic while journal steps.topic=PENDING -> MUST fail with KONFLIK_PEMULIHAN!
  const dirA = makeTempDir('ctx-p1-5a-');
  try {
    setupSpace(dirA);
    const origAktif = fs.readFileSync(path.join(dirA, 'AKTIF.md'), 'utf8');

    const inter = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic-before-journal' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
    assert.equal(inter.journalTopicStep, 'PENDING');

    // Add a line above D1 in catatan.md without altering D1 itself
    const curCat = fs.readFileSync(path.join(dirA, 'catatan.md'), 'utf8');
    fs.writeFileSync(path.join(dirA, 'catatan.md'), curCat.replace('## D1', 'BARIS_SISIPAN\n\n## D1'), 'utf8');

    const recFail = runCli(['record', '--dir', dirA, '--space', 'demo', '--recover'], { expectFail: true });
    assert.equal(recFail.ok, false);
    assert.equal(recFail.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    assert.equal(fs.readFileSync(path.join(dirA, 'AKTIF.md'), 'utf8'), origAktif);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Case B: Untampered topic after after-topic-before-journal -> recovers cleanly matching expectedNewTopicVersion!
  const dirB = makeTempDir('ctx-p1-5b-');
  try {
    setupSpace(dirB);
    runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic-before-journal' } }
    );
    const recOk = runCli(['record', '--dir', dirB, '--space', 'demo', '--recover']);
    assert.equal(recOk.ok, true);
    assert.equal(recOk.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.ok(fs.readFileSync(path.join(dirB, 'AKTIF.md'), 'utf8').includes('PENTING_101'));
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('P1 #6: review --check-reuse rejects reuse when no shared baseline exists (BELUM_TERINDEKS)', () => {
  const dir = makeTempDir('ctx-p1-6-');
  try {
    setupSpace(dir);
    // NO shared review created!
    const chg = runCli(['changes', '--dir', dir, '--space', 'demo']);
    assert.equal(chg.status, ERROR_CODES.BELUM_TERINDEKS);

    runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'task', '--id', 'A',
      '--actor', 'QA', '--action', 'mail', '--target', 'users',
      '--eval-time', '16', '--evaluator-version', '1',
      '--verdict', 'TIDAK_TERKAIT',
    ]);

    const reuse = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'A',
      '--actor', 'QA', '--action', 'mail', '--target', 'users',
      '--eval-time', '16', '--evaluator-version', '1',
    ]);
    assert.equal(reuse.reusable, false);
    assert.equal(reuse.status, 'PERLU_PERIKSA_ULANG');
    assert.ok(reuse.missingFields.includes('saved.baselineId'));
    assert.ok(reuse.missingFields.includes('current.baselineId'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 #7: strict <= maxBytes on EVERY diff page AND paginated headings on ADDED file with 100 headings', () => {
  // Part A: Strict <= 512 on EVERY page of 1200-char + HOLD_VENDOR diff
  const dirA = makeTempDir('ctx-p2-7a-');
  try {
    setupSpace(dirA);
    const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
    const rows = Array.from({ length: 50 }, (_, i) => `row${i}`);
    fs.writeFileSync(path.join(dirA, 'catatan.md'), header + rows.join('\n') + '\n', 'utf8');
    runCli(['fold', '--dir', dirA, '--space', 'demo', '--path', 'catatan.md', '--archive']);
    runCli(['review', '--dir', dirA, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    const modRows = [...rows];
    modRows[1] = 'x'.repeat(1200);
    modRows[45] = 'HOLD_VENDOR';
    fs.writeFileSync(path.join(dirA, 'catatan.md'), header + modRows.join('\n') + '\n', 'utf8');

    let cursor = '0';
    let pages = 0;
    let sawHoldVendor = false;
    while (pages < 30) {
      pages++;
      const res = runCli(['changes', '--dir', dirA, '--space', 'demo', '--max-bytes', '512', '--cursor', cursor]);
      assert.ok(
        res.size.returnedBytes <= 512,
        `Page ${pages} exceeded max-bytes 512: returnedBytes=${res.size.returnedBytes}`
      );
      if (JSON.stringify(res.changes).includes('HOLD_VENDOR')) sawHoldVendor = true;
      if (!res.truncated) break;
      cursor = res.continuation.cursor;
    }
    assert.equal(sawHoldVendor, true);

    // Impossibly small --max-bytes reports minimumRequiredBytes cleanly
    const tooTiny = runCli(
      ['changes', '--dir', dirA, '--space', 'demo', '--max-bytes', '200'],
      { expectFail: true }
    );
    assert.equal(tooTiny.ok, false);
    assert.equal(tooTiny.code, ERROR_CODES.RENTANG_TIDAK_SAH);
    assert.ok(tooTiny.minimumRequiredBytes > 200);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Part B: ADDED file with 100 headings (# Title 0 .. # Title 99) paginated strictly <= 512!
  const dirB = makeTempDir('ctx-p2-7b-');
  try {
    const header = setupSpace(dirB);
    runCli(['review', '--dir', dirB, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    const addedBody =
      header + Array.from({ length: 100 }, (_, i) => `# Title ${i}\nisi ${i}\n`).join('\n');
    fs.writeFileSync(path.join(dirB, 'added.md'), addedBody, 'utf8');

    let cursor = '0';
    let pages = 0;
    const collectedTitles = [];
    while (pages < 50) {
      pages++;
      const res = runCli(['changes', '--dir', dirB, '--space', 'demo', '--max-bytes', '512', '--cursor', cursor]);
      assert.ok(
        res.size.returnedBytes <= 512,
        `ADDED page ${pages} exceeded 512 bytes: returnedBytes=${res.size.returnedBytes}`
      );
      for (const ch of res.changes) {
        for (const h of ch.headings || []) collectedTitles.push(h.title);
      }
      if (pages === 1) {
        assert.equal(res.truncated, true);
        assert.equal(res.coverageStatus, 'TIDAK_LENGKAP');
        assert.equal(res.permissionReadiness, 'BELUM_PASTI');
      }
      if (!res.truncated) {
        assert.equal(res.coverageStatus, 'LENGKAP');
        break;
      }
      cursor = res.continuation.cursor;
    }
    assert.ok(pages >= 5 && pages < 50, `Expected multi-page heading pagination, got ${pages} pages`);
    assert.ok(collectedTitles.includes('Title 0') && collectedTitles.includes('Title 99'));
    assert.equal(collectedTitles.length, 101); // # Demo + # Title 0..99
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
