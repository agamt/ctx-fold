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

function makeTempDir(prefix = 'ctx-astra-reg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliRaw(args, { expectFail = false, env = {} } = {}) {
  try {
    const raw = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    if (expectFail) assert.fail(`Expected CLI failure for args: ${args.join(' ')}`);
    return { data: JSON.parse(raw), raw, stdoutBytes: Buffer.byteLength(raw, 'utf8') };
  } catch (err) {
    if (!expectFail) throw err;
    const raw = err.stdout || '{}';
    return { data: JSON.parse(raw), raw, stdoutBytes: Buffer.byteLength(raw, 'utf8') };
  }
}

function runCli(args, opts) {
  return runCliRaw(args, opts).data;
}

function setupBaseWorkspace(dir, extraInit = ['--allow-archive']) {
  runCli(['init', '--dir', dir, '--space', 'demo', ...extraInit]);
  const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
  fs.writeFileSync(path.join(dir, 'catatan.md'), header + '## N2\ndasar\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    header + '**Batas** — Cek [N2](catatan.md#n2).\n',
    'utf8'
  );
}

function hashDirectoryTree(rootDir) {
  const result = {};
  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (ent.isDirectory()) walk(full);
      else result[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  walk(rootDir);
  return result;
}

test('Finding #1: record rejects same physical file for --topic and --active (identical, case-variant, hardlink)', () => {
  const dir = makeTempDir('ctx-f1-');
  try {
    setupBaseWorkspace(dir);
    const beforeAktif = fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8');

    // 1. Exact same path
    const sameRes = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'AKTIF.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(sameRes.ok, false);
    assert.equal(sameRes.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), beforeAktif);

    // 2. Case-variant on Windows
    if (process.platform === 'win32') {
      const caseRes = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'aktif.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
        ],
        { expectFail: true }
      );
      assert.equal(caseRes.ok, false);
      assert.equal(caseRes.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), beforeAktif);
    }

    // 3. Two distinct logical paths pointing to same physical file via in-workspace directory junction
    const subDir = path.join(dir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'papan.md'),
      '# Papan Sub\n\nRuang = demo · Revisi = 1\n\n**Batas** — Cek.\n',
      'utf8'
    );
    const aliasDir = path.join(dir, 'alias-sub');
    let junctionOk = false;
    try {
      fs.symlinkSync(subDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
      junctionOk = true;
    } catch {
      junctionOk = false;
    }
    if (junctionOk) {
      const beforeSub = fs.readFileSync(path.join(subDir, 'papan.md'), 'utf8');
      const juncRes = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'alias-sub/papan.md', '--active', 'sub/papan.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
        ],
        { expectFail: true }
      );
      assert.equal(juncRes.ok, false);
      assert.equal(juncRes.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
      assert.equal(fs.readFileSync(path.join(subDir, 'papan.md'), 'utf8'), beforeSub);
    }

    // 4. Hardlink pointing to same physical file (when permitted by OS/sandbox)
    let hardlinkOk = false;
    try {
      fs.linkSync(path.join(dir, 'AKTIF.md'), path.join(dir, 'aktif-hardlink.md'));
      hardlinkOk = true;
    } catch {
      hardlinkOk = false;
    }
    if (hardlinkOk) {
      const hlRes = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'aktif-hardlink.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
        ],
        { expectFail: true }
      );
      assert.equal(hlRes.ok, false);
      assert.equal(hlRes.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), beforeAktif);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #2: overlapping record blocked during pending tx; recover refuses false success when active diverged OR topic reverted', () => {
  // Case A: Overlapping D2 blocked by pending D1; normal recover succeeds
  const dirA = makeTempDir('ctx-f2a-');
  try {
    setupBaseWorkspace(dirA);
    const inter = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

    // D2 overlapping same files MUST be blocked!
    const d2Blocked = runCli(
      [
        'record', '--dir', dirA, '--space', 'demo',
        '--id', 'D2', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'second', '--source', 'S2', '--active-update', 'NEW_202',
      ],
      { expectFail: true }
    );
    assert.equal(d2Blocked.ok, false);
    assert.equal(d2Blocked.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

    // Recover D1 cleanly -> PENTING_101 is written and D1 is NOT duplicated
    const rec = runCli(['record', '--dir', dirA, '--space', 'demo', '--recover']);
    assert.equal(rec.ok, true);
    assert.equal(rec.status, 'DIPULIHKAN_DARI_INTERUPSI');
    const aktifText = fs.readFileSync(path.join(dirA, 'AKTIF.md'), 'utf8');
    assert.ok(aktifText.includes('PENTING_101'));
    assert.ok(!aktifText.includes('NEW_202'));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Case B: External edit mutates AKTIF.md to Revisi = 2 with NEW_202 -> recover MUST fail with KONFLIK_PEMULIHAN & keep journal open!
  const dirB = makeTempDir('ctx-f2b-');
  try {
    setupBaseWorkspace(dirB);
    runCli(['review', '--dir', dirB, '--space', 'demo', '--mode', 'shared', '--id', 'base']);
    runCli(
      [
        'record', '--dir', dirB, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );

    // Simulate external editor bumping AKTIF.md to Revisi = 2 without PENTING_101
    fs.writeFileSync(
      path.join(dirB, 'AKTIF.md'),
      '# Demo\n\nRuang = demo · Revisi = 2\n\n**Yang berlaku** — NEW_202\n',
      'utf8'
    );

    const recFail = runCli(['record', '--dir', dirB, '--space', 'demo', '--recover'], { expectFail: true });
    assert.equal(recFail.ok, false);
    assert.equal(recFail.code, ERROR_CODES.KONFLIK_PEMULIHAN);

    // Journal MUST stay pending/CONFLICT so changes still surfaces it!
    const chg = runCli(['changes', '--dir', dirB, '--space', 'demo']);
    assert.equal(chg.pendingTransactions.length, 1);
    assert.equal(chg.pendingTransactions[0].status, 'CONFLICT');
    assert.equal(chg.permissionReadiness, 'BELUM_PASTI');
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }

  // Case C: Topic reverted externally after interrupt -> recover MUST NOT write PENTING_101 to AKTIF.md!
  const dirC = makeTempDir('ctx-f2c-');
  try {
    setupBaseWorkspace(dirC);
    const origCatatan = fs.readFileSync(path.join(dirC, 'catatan.md'), 'utf8');
    const origAktif = fs.readFileSync(path.join(dirC, 'AKTIF.md'), 'utf8');

    runCli(
      [
        'record', '--dir', dirC, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );

    // Revert catatan.md externally so D1 is gone
    fs.writeFileSync(path.join(dirC, 'catatan.md'), origCatatan, 'utf8');

    const recFail = runCli(['record', '--dir', dirC, '--space', 'demo', '--recover'], { expectFail: true });
    assert.equal(recFail.ok, false);
    assert.equal(recFail.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    // AKTIF.md MUST remain untouched (PENTING_101 NOT written!)
    assert.equal(fs.readFileSync(path.join(dirC, 'AKTIF.md'), 'utf8'), origAktif);
  } finally {
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('Finding #3: review --check-reuse rejects cross-task reuse, missing scope, conflicting --task/--action, and supports --inspect', () => {
  const dir = makeTempDir('ctx-f3-');
  try {
    setupBaseWorkspace(dir);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    // 1. Astra's exact repro: incomplete scope saved with --task undangan
    runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'task', '--id', 'A', '--task', 'undangan', '--verdict', 'TIDAK_TERKAIT',
    ]);
    const checkPembayaran = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'A', '--task', 'pembayaran',
    ]);
    assert.equal(checkPembayaran.reusable, false);
    assert.equal(checkPembayaran.status, 'PERLU_PERIKSA_ULANG');
    assert.ok(checkPembayaran.mismatchedFields.includes('action'));
    assert.ok(checkPembayaran.missingFields.length > 0);

    // Even checking with same --task undangan fails when 9-tuple scope is incomplete!
    const checkIncomplete = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'A', '--task', 'undangan',
    ]);
    assert.equal(checkIncomplete.reusable, false);
    assert.equal(checkIncomplete.status, 'PERLU_PERIKSA_ULANG');

    // Separate --inspect works for viewing without claiming reuse
    const inspected = runCli(['review', '--dir', dir, '--space', 'demo', '--inspect', 'A']);
    assert.equal(inspected.ok, true);
    assert.equal(inspected.inspectMode, true);
    assert.equal(inspected.review.reviewId, 'A');

    // 2. Full 9-tuple task review: test --task, --action, conflicting --task/--action, missing evalTime, and reverse order
    runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'task', '--id', 'U1',
      '--task', 'undangan',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--eval-time', '2026-12-20T10:00:00Z',
      '--evaluator-version', 'v0.8',
      '--verdict', 'TIDAK_TERKAIT',
    ]);

    // Exact match -> reusable=true
    const okMatch = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'U1',
      '--task', 'undangan',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--eval-time', '2026-12-20T10:00:00Z',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(okMatch.reusable, true);

    // Wrong --task
    const badTask = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'U1',
      '--task', 'pembayaran',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--eval-time', '2026-12-20T10:00:00Z',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(badTask.reusable, false);

    // Wrong --action
    const badAction = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'U1',
      '--action', 'pembayaran',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--eval-time', '2026-12-20T10:00:00Z',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(badAction.reusable, false);

    // Conflicting --task undangan AND --action pembayaran
    const conflictBoth = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'U1',
      '--task', 'undangan',
      '--action', 'pembayaran',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--eval-time', '2026-12-20T10:00:00Z',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(conflictBoth.reusable, false);

    // Missing --eval-time
    const missingTime = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'U1',
      '--task', 'undangan',
      '--actor', 'panitia',
      '--target', 'daftar-tamu',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(missingTime.reusable, false);
    assert.ok(missingTime.missingFields.includes('request.evalTime'));

    // Reverse order: pembayaran saved, undangan checked -> rejected!
    runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'task', '--id', 'P1',
      '--task', 'pembayaran',
      '--actor', 'bendahara',
      '--target', 'vendor-x',
      '--eval-time', '2026-12-20T10:05:00Z',
      '--evaluator-version', 'v0.8',
      '--verdict', 'TIDAK_TERKAIT',
    ]);
    const revOrder = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'P1',
      '--task', 'undangan',
      '--actor', 'bendahara',
      '--target', 'vendor-x',
      '--eval-time', '2026-12-20T10:05:00Z',
      '--evaluator-version', 'v0.8',
    ]);
    assert.equal(revOrder.reusable, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #4: review --mode shared refuses to swallow unseen urgent.md added after changes', () => {
  const dir = makeTempDir('ctx-f4-');
  try {
    setupBaseWorkspace(dir);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    // Modify catatan.md and run changes
    fs.appendFileSync(path.join(dir, 'catatan.md'), 'perubahan pertama\n', 'utf8');
    const chg1 = runCli(['changes', '--dir', dir, '--space', 'demo']);
    assert.equal(chg1.eligibleForSharedCommit, true);
    assert.ok(chg1.reviewStateDigest);
    const catChange = chg1.changes.find((c) => c.path === 'catatan.md');

    // Now urgent.md appears AFTER changes!
    fs.writeFileSync(path.join(dir, 'urgent.md'), '# Urgent\nHOLD_VENDOR\n', 'utf8');

    // 1. Advancing without --expected-state / --expected-inventory MUST fail
    const noBind = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'base-2',
        '--expected-baseline', 'base', '--handled-all-changes', '--verdict', 'LAYAK',
        '--evidence', `catatan.md@${catChange.currentVersion}`,
      ],
      { expectFail: true }
    );
    assert.equal(noBind.ok, false);
    assert.equal(noBind.code, ERROR_CODES.CAKUPAN_TIDAK_LENGKAP);

    // 2. Advancing with stale --expected-state from chg1 MUST fail with VERSI_BERUBAH listing urgent.md!
    const staleBind = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'base-2',
        '--expected-baseline', 'base', '--handled-all-changes',
        '--expected-state', chg1.reviewStateDigest,
        '--verdict', 'LAYAK',
        '--evidence', `catatan.md@${catChange.currentVersion}`,
      ],
      { expectFail: true }
    );
    assert.equal(staleBind.ok, false);
    assert.equal(staleBind.code, ERROR_CODES.VERSI_BERUBAH);
    assert.ok(staleBind.unseenChanges.some((u) => u.path === 'urgent.md'));

    // Verify urgent.md is STILL visible in subsequent changes!
    const chg2 = runCli(['changes', '--dir', dir, '--space', 'demo']);
    assert.ok(chg2.changes.some((c) => c.path === 'urgent.md'));
    assert.equal(chg2.baselineId, 'base');

    // After observing chg2, committing with fresh reviewStateDigest succeeds!
    const okCommit = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'shared', '--id', 'base-2',
      '--expected-baseline', 'base', '--handled-all-changes',
      '--expected-state', chg2.reviewStateDigest,
      '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(okCommit.ok, true);
    assert.equal(okCommit.reviewId, 'base-2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #5: changes paginates long line + second hunk HOLD_VENDOR on last file without dropping anything', () => {
  const dir = makeTempDir('ctx-f5-');
  try {
    setupBaseWorkspace(dir);
    const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
    const rows = Array.from({ length: 50 }, (_, i) => `row${i}`);
    fs.writeFileSync(path.join(dir, 'catatan.md'), header + rows.join('\n') + '\n', 'utf8');

    runCli(['fold', '--dir', dir, '--space', 'demo', '--path', 'catatan.md', '--archive']);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    // Replace row1 with 1200 'x' AND row45 with HOLD_VENDOR without bumping revision!
    const modRows = [...rows];
    modRows[1] = 'x'.repeat(1200);
    modRows[45] = 'HOLD_VENDOR';
    fs.writeFileSync(path.join(dir, 'catatan.md'), header + modRows.join('\n') + '\n', 'utf8');

    // Paginate with tiny --max-bytes 512 until finished
    let cursor = '0';
    let pages = 0;
    let sawHoldVendor = false;
    const seenCursors = new Set();

    while (pages < 50) {
      pages++;
      const res = runCli([
        'changes', '--dir', dir, '--space', 'demo',
        '--max-bytes', '512', '--cursor', cursor,
      ]);
      assert.equal(res.ok, true);

      const serializedHunks = JSON.stringify(res.changes);
      if (serializedHunks.includes('HOLD_VENDOR')) {
        sawHoldVendor = true;
      }

      if (pages === 1) {
        // Page 1 MUST NOT claim LENGKAP or drop HOLD_VENDOR!
        assert.equal(res.truncated, true);
        assert.equal(res.coverageStatus, 'TIDAK_LENGKAP');
        assert.equal(res.permissionReadiness, 'BELUM_PASTI');
        assert.equal(res.eligibleForSharedCommit, false);
        assert.equal(res.reviewStateDigest, null);
        assert.ok(res.queueRemaining.length >= 1);
        assert.equal(res.queueRemaining[0].path, 'catatan.md');
        assert.equal(res.queueRemaining[0].partial, true);
        assert.ok(res.continuation && res.continuation.cursor);
        assert.ok(res.size.returnedBytes <= 512, `Expected strict <= 512, got returnedBytes=${res.size.returnedBytes}`);
      }

      if (!res.truncated) {
        assert.equal(res.coverageStatus, 'LENGKAP');
        assert.equal(res.eligibleForSharedCommit, true);
        break;
      }

      assert.ok(!seenCursors.has(res.continuation.cursor), `Pagination stalled at cursor ${res.continuation.cursor}`);
      seenCursors.add(res.continuation.cursor);
      cursor = res.continuation.cursor;
    }

    assert.ok(pages >= 3 && pages < 50, `Expected multi-page completion, took ${pages} pages`);
    assert.equal(sawHoldVendor, true, 'HOLD_VENDOR hunk must be delivered across pagination!');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #6: review IDs are validated, confined, immutable, namespaced, and bound by baselineRecordSha256', () => {
  const dir = makeTempDir('ctx-f6-');
  try {
    setupBaseWorkspace(dir);

    // 1. Nested / traversal review IDs rejected for both task and shared
    for (const badId of ['group/a', 'a\\b', '../escape', '.hidden']) {
      const rTask = runCli(
        ['review', '--dir', dir, '--space', 'demo', '--mode', 'task', '--id', badId, '--verdict', 'BELUM_PASTI'],
        { expectFail: true }
      );
      assert.equal(rTask.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
      const rShared = runCli(
        ['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', badId, '--verdict', 'BELUM_PASTI'],
        { expectFail: true }
      );
      assert.equal(rShared.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    }

    // 2. Shared X saved once; repeating with identical content is idempotent; different batas is rejected (KONFLIK_ID)!
    const x1 = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'shared', '--id', 'X', '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(x1.ok, true);
    assert.ok(x1.recordSha256);

    const xDupSame = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'shared', '--id', 'X', '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(xDupSame.status, 'IDEMPOTEN_TIDAK_DIUBAH');

    const xDupDiff = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'X', '--verdict', 'LAYAK',
      ],
      { expectFail: true }
    );
    assert.equal(xDupDiff.ok, false);
    assert.equal(xDupDiff.code, ERROR_CODES.KONFLIK_ID);

    // 3. Task ID "X" lives in separate namespace from shared ID "X"
    const taskX = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'task', '--id', 'X',
      '--task', 'undangan', '--actor', 'p', '--target', 't',
      '--eval-time', '2026-12-20T10:00Z', '--verdict', 'TIDAK_TERKAIT',
    ]);
    assert.equal(taskX.ok, true);
    assert.equal(taskX.baselineRecordSha256, x1.recordSha256);

    // Different content for same task ID "X" -> KONFLIK_ID
    const taskXDiff = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'task', '--id', 'X',
        '--task', 'pembayaran', '--actor', 'p', '--target', 't',
        '--eval-time', '2026-12-20T10:00Z', '--verdict', 'TERHALANG',
      ],
      { expectFail: true }
    );
    assert.equal(taskXDiff.code, ERROR_CODES.KONFLIK_ID);

    // 4. Even if shared-latest.json is altered externally keeping ID "X", baselineRecordSha256 invalidates reuse!
    const latestPath = path.join(dir, '.ctx-fold', 'reviews', 'shared-latest.json');
    const latestJson = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
    latestJson.recordSha256 = 'f'.repeat(64);
    fs.writeFileSync(latestPath, JSON.stringify(latestJson, null, 2), 'utf8');

    const reuseAfterTamper = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--check-reuse', 'X',
      '--task', 'undangan', '--actor', 'p', '--target', 't',
      '--eval-time', '2026-12-20T10:00Z',
    ]);
    assert.equal(reuseAfterTamper.reusable, false);
    assert.ok(reuseAfterTamper.mismatchedFields.includes('baselineRecordSha256'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #7: batasAktif validates real source SHA-256, splits fragment, and retains unclosed boundaries', () => {
  const dir = makeTempDir('ctx-f7-');
  try {
    setupBaseWorkspace(dir);
    const catHash = runCli(['read', '--dir', dir, '--space', 'demo', '--path', 'catatan.md']).version;
    const aktifHash = runCli(['read', '--dir', dir, '--space', 'demo', '--path', 'AKTIF.md']).version;
    assert.notEqual(catHash, aktifHash);

    // 1. Auto-extracted [N2](catatan.md#n2) carries catatan.md's REAL SHA-256 and split fragment 'n2'
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'b1', '--verdict', 'BELUM_PASTI']);
    const b1 = runCli(['review', '--dir', dir, '--space', 'demo', '--inspect', 'b1', '--mode', 'shared']).review;
    const n2Entry = b1.batasAktif.find((b) => b.source === 'catatan.md');
    assert.ok(n2Entry, 'Expected batasAktif entry with source catatan.md');
    assert.equal(n2Entry.fragment, 'n2');
    assert.equal(n2Entry.version, catHash, 'batasAktif version must match catatan.md, NOT AKTIF.md!');

    // 2. Fake 64-zero version or absent.md in --batas MUST be rejected!
    const badVer = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'b-bad1',
        '--batas', JSON.stringify([{ id: 'N2', source: 'catatan.md', version: '0'.repeat(64) }]),
      ],
      { expectFail: true }
    );
    assert.equal(badVer.code, ERROR_CODES.VERSI_BERUBAH);

    const badSrc = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'b-bad2',
        '--batas', JSON.stringify([{ id: 'N2', source: 'absent.md' }]),
      ],
      { expectFail: true }
    );
    assert.equal(badSrc.code, ERROR_CODES.VERSI_BERUBAH);

    // 3. Remove Batas from AKTIF.md -> LAYAK without --close-batas MUST fail; BELUM_PASTI carries N2 forward!
    fs.writeFileSync(path.join(dir, 'AKTIF.md'), '# Demo\n\nRuang = demo · Revisi = 2\n\n**Tujuan** — Biasa.\n', 'utf8');
    const chg = runCli(['changes', '--dir', dir, '--space', 'demo']);

    const layakRejected = runCli(
      [
        'review', '--dir', dir, '--space', 'demo',
        '--mode', 'shared', '--id', 'b2-layak',
        '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
        '--verdict', 'LAYAK',
      ],
      { expectFail: true }
    );
    assert.equal(layakRejected.code, ERROR_CODES.CAKUPAN_TIDAK_LENGKAP);

    const b2 = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'shared', '--id', 'b2-belum',
      '--handled-all-changes', '--expected-state', chg.reviewStateDigest,
      '--verdict', 'BELUM_PASTI',
    ]);
    assert.equal(b2.carriedForwardBatasCount, 1);

    // Subsequent changes MUST STILL alert about carried-forward unclosed boundary N2!
    const chgAfterCarry = runCli(['changes', '--dir', dir, '--space', 'demo']);
    assert.ok(chgAfterCarry.batasReferencesUnion);
    assert.equal(chgAfterCarry.batasReferencesUnion.carriedForwardBatas.length, 1);

    // Explicit --close-batas with verified evidence closes N2 cleanly
    const b3 = runCli([
      'review', '--dir', dir, '--space', 'demo',
      '--mode', 'shared', '--id', 'b3-closed',
      '--verdict', 'LAYAK',
      '--close-batas', JSON.stringify([{ id: 'N2', reason: 'Dicabut tertulis', evidence: `catatan.md@${catHash}` }]),
    ]);
    assert.equal(b3.ok, true);
    assert.equal(b3.carriedForwardBatasCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #8: changes enforces unified archive metadata & access-revocation check (missing/partial meta -> SALINAN_LAMA_RUSAK)', () => {
  const dir = makeTempDir('ctx-f8-');
  try {
    setupBaseWorkspace(dir);
    const f = runCli(['fold', '--dir', dir, '--space', 'demo', '--path', 'catatan.md', '--archive']);
    runCli(['review', '--dir', dir, '--space', 'demo', '--mode', 'shared', '--id', 'base']);

    fs.appendFileSync(path.join(dir, 'catatan.md'), 'baris baru\n', 'utf8');

    // 1. Move .meta.json away -> changes MUST report SALINAN_LAMA_RUSAK and diff=null!
    const metaPath = path.join(dir, '.ctx-fold', 'archive', `${f.version}.meta.json`);
    const backupMeta = fs.readFileSync(metaPath, 'utf8');
    fs.unlinkSync(metaPath);

    const chgMissingMeta = runCli(['changes', '--dir', dir, '--space', 'demo']);
    const c1 = chgMissingMeta.changes.find((c) => c.path === 'catatan.md');
    assert.equal(c1.historyStatus, 'SALINAN_LAMA_RUSAK');
    assert.equal(c1.diff, null);

    // 2. Partial metadata (missing originalPath) -> also SALINAN_LAMA_RUSAK!
    fs.writeFileSync(metaPath, JSON.stringify({ spaceId: 'demo', version: f.version }), 'utf8');
    const chgPartialMeta = runCli(['changes', '--dir', dir, '--space', 'demo']);
    const c2 = chgPartialMeta.changes.find((c) => c.path === 'catatan.md');
    assert.equal(c2.historyStatus, 'SALINAN_LAMA_RUSAK');
    assert.equal(c2.diff, null);

    // 3. Restore valid metadata -> diff works again
    fs.writeFileSync(metaPath, backupMeta, 'utf8');
    const chgOk = runCli(['changes', '--dir', dir, '--space', 'demo']);
    const c3 = chgOk.changes.find((c) => c.path === 'catatan.md');
    assert.equal(c3.historyStatus, 'SALINAN_LAMA_COCOK');
    assert.ok(c3.diff && c3.diff.hunks.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #9 & Cost Audit: --read-only guarantees zero disk writes across read/find/changes/fold/task-review and exact outputBytes == stdoutBytes', () => {
  const dir = makeTempDir('ctx-f9-');
  try {
    setupBaseWorkspace(dir, ['--read-only']);
    const treeBefore = hashDirectoryTree(dir);

    for (const cmdArgs of [
      ['read', '--dir', dir, '--space', 'demo', '--path', 'AKTIF.md'],
      ['read', '--dir', dir, '--space', 'demo', '--path', 'AKTIF.md', '--compact'],
      ['find', '--dir', dir, '--space', 'demo', '--query', 'N2'],
      ['changes', '--dir', dir, '--space', 'demo'],
      ['fold', '--dir', dir, '--space', 'demo', '--path', 'catatan.md'],
      ['review', '--dir', dir, '--space', 'demo', '--mode', 'task', '--verdict', 'BELUM_PASTI'],
    ]) {
      const { data, stdoutBytes } = runCliRaw(cmdArgs);
      assert.equal(data.ok, true);
      assert.equal(data.size.diskBytesWritten, 0, `Expected 0 diskBytesWritten for ${cmdArgs[0]}`);
      assert.equal(
        data.size.outputBytes,
        stdoutBytes,
        `Reported outputBytes (${data.size.outputBytes}) must equal actual stdout bytes (${stdoutBytes}) for ${cmdArgs.join(' ')}`
      );
    }

    const treeAfter = hashDirectoryTree(dir);
    assert.deepEqual(treeAfter, treeBefore, 'Read-only operations must not create or mutate any file including .ctx-fold/!');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
