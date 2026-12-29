// Regression tests locking N1, N2, N3, N4, N5 from REVIEW-HARDENING-v0.8.5-UNTUK-NEON.md (GPT Astra).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, opLoad, opRecord, opSave } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTmp(prefix = 'ctx-n17-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hashDir(rootDir) {
  const h = createHash('sha256');
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      h.update(JSON.stringify(rel));
      if (ent.isDirectory()) walk(full);
      else h.update(fs.readFileSync(full));
    }
  };
  walk(rootDir);
  return h.digest('hex');
}

function runCli(dir, home, args, { input = undefined, env = {}, timeout = 10000 } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, CTX_FOLD_HOME: home, ...env },
    input,
    encoding: 'utf8',
    timeout,
  });
  if (r.error || r.status === null) throw r.error || new Error(r.signal);
  return { exit: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: (r.stdout + r.stderr).trim() };
}

function adr(type, id, claim, rel = '', batas = false, topic = 'topik/umum.md') {
  return `- [TYPE: ${type}]\n  - ID: ${id}\n  - Klaim: ${claim}\n  - Target: ${topic}${batas ? ' | papan: Batas' : ''}\n  - Relasi: ${rel}\n`;
}

test('N1: non-SUPERSEDE operational Menggantikan rejected (preview & commit), ordinary word in claim allowed, legacy invalid relation ignored with warning', () => {
  const root = makeTmp('ctx-n1-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'proj');
  try {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: adr('CONSTRAINT', 'C1', 'Wajib cek') }).exit, 0);

    const before = hashDir(dir);
    for (const rel of ['Menggantikan C1', 'menggantikan C1', 'MENGGANTIKAN C1']) {
      const bad = adr('DECISION', 'D9', 'Keputusan biasa', rel);
      assert.equal(runCli(dir, home, ['save', '--stdin'], { input: bad }).exit, 1);
      assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: bad }).exit, 1);
      assert.equal(hashDir(dir), before);
    }

    // Control: ordinary word "menggantikan" inside Klaim is allowed
    const okClaim = runCli(dir, home, ['save', '--stdin', '-y'], {
      input: adr('DECISION', 'D2', 'Modul ini menggantikan skrip lama secara bertahap.'),
    });
    assert.equal(okClaim.exit, 0);

    // Control: valid SUPERSEDE S1 to C1 in Batas succeeds
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);

    // Legacy fixture containing invalid DECISION D9 with "Hubungan — Menggantikan C1" MUST NOT deactivate C1
    const legDir = path.join(root, 'legacy');
    fs.mkdirSync(legDir, { recursive: true });
    assert.equal(runCli(legDir, home, ['setup', '--local']).exit, 0);
    assert.equal(runCli(legDir, home, ['save', '--stdin', '-y'], { input: adr('CONSTRAINT', 'C1', 'Wajib cek') }).exit, 0);
    const topicPath = path.join(legDir, 'topik', 'umum.md');
    const legacyEntry = [
      '',
      '## D9 · Keputusan pemilik · 2026-01-01',
      '- Pernyataan dan pihak yang menyampaikan — Pemilik: Keputusan lama',
      '- Sumber — sesi-lama',
      '- Hubungan — Menggantikan C1',
      '',
    ].join('\n');
    fs.writeFileSync(topicPath, fs.readFileSync(topicPath, 'utf8') + legacyEntry);
    const legBeforeLoad = hashDir(legDir);

    // load warns with path & ID without rewriting history
    const loaded = opLoad({ cwd: legDir, format: 'json' });
    assert.equal(hashDir(legDir), legBeforeLoad);
    assert.ok(loaded.warnings.some((w) => w.path === 'topik/umum.md' && w.id === 'D9'));

    // Valid SUPERSEDE S1 to C1 in Batas STILL succeeds despite legacy D9!
    assert.equal(runCli(legDir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N2: Batas protection inherited across multi-generation SUPERSEDE chain (separate processes & single batch), ordinary decision chain allowed', () => {
  const root = makeTmp('ctx-n2-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'multi');
  const batchDir = path.join(root, 'batch');
  const decDir = path.join(root, 'dec');
  try {
    for (const d of [dir, batchDir, decDir]) {
      fs.mkdirSync(d, { recursive: true });
      assert.equal(runCli(d, home, ['setup', '--local']).exit, 0);
    }

    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    const s2Bad = adr('SUPERSEDE', 'S2', 'Aturan lain', 'Menggantikan S1', false);
    const s2Good = adr('SUPERSEDE', 'S2', 'Wajib cek v3', 'Menggantikan S1', true);

    // Separate processes: C1 -> S1 (Batas) -> S2 outside Batas MUST fail with 0 writes
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: c1 }).exit, 0);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);
    const beforeBad = hashDir(dir);
    assert.equal(runCli(dir, home, ['save', '--stdin'], { input: s2Bad }).exit, 1);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s2Bad }).exit, 1);
    assert.equal(hashDir(dir), beforeBad);

    // S2 inside Batas succeeds
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s2Good }).exit, 0);

    // Single batch containing C1 + S1(Batas) + S2(outside Batas) MUST fail with 0 writes across entire workspace
    const batchBefore = hashDir(batchDir);
    const badBatch = c1 + s1 + s2Bad;
    assert.equal(runCli(batchDir, home, ['save', '--stdin'], { input: badBatch }).exit, 1);
    assert.equal(runCli(batchDir, home, ['save', '--stdin', '-y'], { input: badBatch }).exit, 1);
    assert.equal(hashDir(batchDir), batchBefore);

    // Ordinary DECISION chain D1 -> S1 -> S2 in Yang berlaku still succeeds
    const d1 = adr('DECISION', 'D1', 'Aturan biasa 1');
    const ds1 = adr('SUPERSEDE', 'S1', 'Aturan biasa 2', 'Menggantikan D1', false);
    const ds2 = adr('SUPERSEDE', 'S2', 'Aturan biasa 3', 'Menggantikan S1', false);
    assert.equal(runCli(decDir, home, ['save', '--stdin', '-y'], { input: d1 + ds1 + ds2 }).exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N5: identical SUPERSEDE retry returns IDEMPOTEN_TIDAK_DIUBAH (0 writes), conflicting retry fails, retry after S2 does not reactivate S1', () => {
  const root = makeTmp('ctx-n5-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'proj');
  try {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);
    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    const s2 = adr('SUPERSEDE', 'S2', 'Wajib cek v3', 'Menggantikan S1', true);

    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: c1 }).exit, 0);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);

    const beforeRetry = hashDir(dir);
    const dryRetry = runCli(dir, home, ['save', '--stdin', '--format', 'json'], { input: s1 });
    assert.equal(dryRetry.exit, 0);
    const dryJson = JSON.parse(dryRetry.stdout);
    assert.equal(dryJson.items[0].entryId, 'S1');
    assert.equal(dryJson.items[0].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(dryJson.items[0].topicDiff, null);

    const commitRetry = runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 });
    assert.equal(commitRetry.exit, 0);
    assert.ok(commitRetry.stdout.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(dir), beforeRetry);

    // Same ID S1 with different claim or different board section MUST fail
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S1', 'Klaim beda', 'Menggantikan C1', true) }).exit, 1);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false) }).exit, 1);
    assert.equal(hashDir(dir), beforeRetry);

    // Retry S1 AFTER valid S2 supersedes S1: still idempotent, 0 writes, and S1 stays superseded (S3 -> S1 rejected)
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s2 }).exit, 0);
    const afterS2 = hashDir(dir);
    const retryAfterS2 = runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 });
    assert.equal(retryAfterS2.exit, 0);
    assert.ok(retryAfterS2.stdout.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(dir), afterS2);

    const trySupersedeS1Again = runCli(dir, home, ['save', '--stdin', '-y'], {
      input: adr('SUPERSEDE', 'S3', 'Coba ganti S1 lagi', 'Menggantikan S1', true),
    });
    assert.equal(trySupersedeS1Again.exit, 1);
    assert.equal(hashDir(dir), afterS2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N3: malformed confirmPlan values (empty, spaces, null, false, number, array, wrong length, non-hex) rejected with ARGUMEN_TIDAK_SAH and 0 writes', () => {
  const root = makeTmp('ctx-n3-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'proj');
  try {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);
    const data = adr('DECISION', 'D1', 'Satu');
    const before = hashDir(dir);

    for (const badVal of ['', '   ', null, false, 12345, ['abc'], 'a'.repeat(63), 'g'.repeat(64)]) {
      const pFile = path.join(dir, 'p.json');
      fs.writeFileSync(pFile, JSON.stringify({ adrText: data, commit: true, confirmPlan: badVal }));
      const r = runCli(dir, home, ['save', '--input', pFile, '--format', 'json']);
      fs.unlinkSync(pFile);
      assert.equal(r.exit, 1, `Expected reject for confirmPlan=${JSON.stringify(badVal)}`);
      assert.equal(JSON.parse(r.stdout).code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
      assert.equal(hashDir(dir), before);
    }

    // Stale valid 64-hex hash rejected with VERSI_BERUBAH
    const stale = '0'.repeat(64);
    const rStale = runCli(dir, home, ['save', '--stdin', '-y', '--confirm-plan', stale, '--format', 'json'], { input: data });
    assert.equal(rStale.exit, 1);
    assert.equal(JSON.parse(rStale.stdout).code, ERROR_CODES.VERSI_BERUBAH);
    assert.equal(hashDir(dir), before);

    // Valid hash from preview succeeds; conflicting CLI vs JSON confirmPlan rejected
    const dry = JSON.parse(runCli(dir, home, ['save', '--stdin', '--format', 'json'], { input: data }).stdout);
    const conflictFile = path.join(dir, 'c.json');
    fs.writeFileSync(conflictFile, JSON.stringify({ adrText: data, commit: true, confirmPlan: stale }));
    const rConf = runCli(dir, home, ['save', '--input', conflictFile, '--confirm-plan', dry.planHash, '--format', 'json']);
    fs.unlinkSync(conflictFile);
    assert.equal(rConf.exit, 1);
    assert.equal(JSON.parse(rConf.stdout).code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.equal(hashDir(dir), before);

    const rOk = runCli(dir, home, ['save', '--stdin', '-y', '--confirm-plan', dry.planHash], { input: data });
    assert.equal(rOk.exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N4: transactional legacy placeholder cleanup (LF & CRLF), custom text preserved, crash recovery 2x matches normal bytes & journal', () => {
  const root = makeTmp('ctx-n4-');
  const home = path.join(root, 'home');
  try {
    for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
      const normalDir = path.join(root, `normal-${eolName}`);
      const postTopicDir = path.join(root, `post-topic-${eolName}`);
      const postActiveDir = path.join(root, `post-active-${eolName}`);
      const customDir = path.join(root, `custom-${eolName}`);

      for (const d of [normalDir, postTopicDir, postActiveDir, customDir]) {
        fs.mkdirSync(d, { recursive: true });
        assert.equal(runCli(d, home, ['setup', '--local', '--name', 'n4-space']).exit, 0);
        const aktifPath = path.join(d, 'AKTIF.md');
        const base = fs.readFileSync(aktifPath, 'utf8').replace(/\r?\n/g, eol);
        const body = d === customDir
          ? base.replace('**Yang berlaku** — ', '**Yang berlaku** — Aturan kustom lama.')
          : base.replace('**Yang berlaku** — ', '**Yang berlaku** — Belum ada keputusan tercatat.');
        fs.writeFileSync(aktifPath, body);
        const topicPath = path.join(d, 'topik', 'umum.md');
        fs.writeFileSync(topicPath, fs.readFileSync(topicPath, 'utf8').replace(/\r?\n/g, eol));
      }

      const input = adr('DECISION', 'D1', 'Aturan baru pertama');

      // 1. Normal execution: preview planHash & final AKTIF.md match journal expectedNewActiveVersion
      const dryNormal = JSON.parse(runCli(normalDir, home, ['save', '--stdin', '--format', 'json'], { input }).stdout);
      const commitNormal = JSON.parse(
        runCli(normalDir, home, ['save', '--stdin', '-y', '--confirm-plan', dryNormal.planHash, '--format', 'json'], { input }).stdout
      );
      assert.equal(commitNormal.ok, true);
      const normalAktifBuf = fs.readFileSync(path.join(normalDir, 'AKTIF.md'));
      const normalAktifStr = normalAktifBuf.toString('utf8');
      assert.ok(!normalAktifStr.includes('Belum ada keputusan tercatat.'));
      assert.ok(normalAktifStr.includes('Aturan baru pertama (D1).'));
      assert.equal(normalAktifStr.includes('\r\n'), eolName === 'CRLF');

      // Verify journal expectedNewActiveVersion equals actual disk SHA-256!
      const txId = commitNormal.items[0].transactionId;
      const normalJournal = JSON.parse(
        fs.readFileSync(path.join(normalDir, '.ctx-fold', 'journal', `${txId}.json`), 'utf8')
      );
      const actualSha = createHash('sha256').update(normalAktifBuf).digest('hex');
      assert.equal(normalJournal.expectedNewActiveVersion, actualSha);
      assert.equal(normalJournal.newActiveVersion, actualSha);
      assert.equal(normalJournal.status, 'COMMITTED');

      // 2. Custom text control: custom text is preserved (NOT stripped)
      assert.equal(runCli(customDir, home, ['save', '--stdin', '-y'], { input }).exit, 0);
      const customAktif = fs.readFileSync(path.join(customDir, 'AKTIF.md'), 'utf8');
      assert.ok(customAktif.includes('Aturan kustom lama.'));
      assert.ok(customAktif.includes('Aturan baru pertama (D1).'));

      // 3. Crash after topic write -> recover 2x -> final AKTIF.md is byte-identical to normal!
      const rCrashTopic = runCli(postTopicDir, home, ['save', '--stdin', '-y'], {
        input,
        env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic-before-journal' },
      });
      assert.equal(rCrashTopic.exit, 1);
      const recT1 = JSON.parse(runCli(postTopicDir, home, ['record', '--dir', postTopicDir, '--space', 'n4-space', '--recover']).stdout);
      assert.equal(recT1.ok, true);
      const recT2 = JSON.parse(runCli(postTopicDir, home, ['record', '--dir', postTopicDir, '--space', 'n4-space', '--recover']).stdout);
      assert.equal(recT2.ok, true);
      assert.equal(recT2.recoveredCount, 0);
      assert.deepEqual(fs.readFileSync(path.join(postTopicDir, 'AKTIF.md')), normalAktifBuf);

      // 4. Crash after active write before COMMITTED -> recover 2x -> byte-identical to normal!
      const rCrashActive = runCli(postActiveDir, home, ['save', '--stdin', '-y'], {
        input,
        env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-active-before-journal' },
      });
      assert.equal(rCrashActive.exit, 1);
      const recA1 = JSON.parse(runCli(postActiveDir, home, ['record', '--dir', postActiveDir, '--space', 'n4-space', '--recover']).stdout);
      assert.equal(recA1.ok, true);
      const recA2 = JSON.parse(runCli(postActiveDir, home, ['record', '--dir', postActiveDir, '--space', 'n4-space', '--recover']).stdout);
      assert.equal(recA2.ok, true);
      assert.equal(recA2.recoveredCount, 0);
      assert.deepEqual(fs.readFileSync(path.join(postActiveDir, 'AKTIF.md')), normalAktifBuf);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
