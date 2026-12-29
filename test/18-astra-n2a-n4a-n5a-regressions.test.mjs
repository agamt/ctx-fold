// Regression tests locking N2a, N4a, N5a from REVIEW-N1-N5-ASTRA-UNTUK-NEON.md (GPT Astra).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, opLoad } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTmp(prefix = 'ctx-n18-') {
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

function runCli(dir, home, args, { input = undefined, env = {}, timeout = 12000 } = {}) {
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

function adr(type, id, claim, rel = '', batas = false, topic = 'topik/umum.md', extra = '') {
  return `- [TYPE: ${type}]\n  - ID: ${id}\n  - Klaim: ${claim}\n  - Target: ${topic}${batas ? ' | papan: Batas' : ''}\n  - Relasi: ${rel}\n${extra}`;
}

test('N2a: dual predecessor relations (both line orders) & duplicate ID with different origins rejected without modifying disk; controls still work', () => {
  const root = makeTmp('ctx-n2a-');
  const home = path.join(root, 'home');
  try {
    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const d1 = adr('DECISION', 'D1', 'Pertama');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    const s2Out = adr('SUPERSEDE', 'S2', 'Aturan lain', 'Menggantikan S1', false);

    // 1. Both line orders: (C1 then D1) AND (D1 then C1) must fail on preview & commit with 0 changes
    for (const order of ['C1_then_D1', 'D1_then_C1']) {
      const dir = path.join(root, order);
      fs.mkdirSync(dir, { recursive: true });
      assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);
      for (const seed of [c1, d1, s1]) {
        assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: seed }).exit, 0);
      }

      const topicPath = path.join(dir, 'topik', 'umum.md');
      const raw = fs.readFileSync(topicPath, 'utf8');
      const relLine = raw.split(/\r?\n/).find((l) => l.includes('Menggantikan C1'));
      const d1Line = relLine.replace('C1', 'D1');
      const patched =
        order === 'C1_then_D1'
          ? raw.replace(relLine, `${relLine}\n${d1Line}`)
          : raw.replace(relLine, `${d1Line}\n${relLine}`);
      fs.writeFileSync(topicPath, patched);

      const before = hashDir(dir);
      // load warns with path & ID without altering Markdown
      const loaded = opLoad({ cwd: dir, format: 'json' });
      assert.equal(hashDir(dir), before);
      assert.ok(loaded.warnings.some((w) => w.path === 'topik/umum.md' && w.id === 'S1'));

      // preview AND commit MUST fail with 0 changes to AKTIF, topik, or journal
      const prev = runCli(dir, home, ['save', '--stdin'], { input: s2Out });
      const comm = runCli(dir, home, ['save', '--stdin', '-y'], { input: s2Out });
      assert.equal(prev.exit, 1, `${order} preview must fail`);
      assert.equal(comm.exit, 1, `${order} commit must fail`);
      assert.equal(hashDir(dir), before, `${order} must not mutate any file`);
    }

    // 2. Duplicate heading ID (two ## S1 entries with different origins C1 vs D1)
    const dupDir = path.join(root, 'dup-id');
    fs.mkdirSync(dupDir, { recursive: true });
    assert.equal(runCli(dupDir, home, ['setup', '--local']).exit, 0);
    for (const seed of [c1, d1, s1]) {
      assert.equal(runCli(dupDir, home, ['save', '--stdin', '-y'], { input: seed }).exit, 0);
    }
    const dupTopicPath = path.join(dupDir, 'topik', 'umum.md');
    const secondS1 = [
      '',
      '## S1 · Penggantian keputusan · 2026-12-23',
      '- Pernyataan dan pihak yang menyampaikan — Pemilik: Ganti D1 saja',
      '- Sumber — sesi-manual',
      '- Hubungan — Menggantikan D1',
      '',
    ].join('\n');
    fs.writeFileSync(dupTopicPath, fs.readFileSync(dupTopicPath, 'utf8') + secondS1);

    const dupBefore = hashDir(dupDir);
    const dupLoaded = opLoad({ cwd: dupDir, format: 'json' });
    assert.ok(dupLoaded.warnings.some((w) => w.path === 'topik/umum.md' && w.id === 'S1'));
    assert.equal(runCli(dupDir, home, ['save', '--stdin'], { input: s2Out }).exit, 1);
    assert.equal(runCli(dupDir, home, ['save', '--stdin', '-y'], { input: s2Out }).exit, 1);
    assert.equal(hashDir(dupDir), dupBefore);

    // 3. Controls: single valid relation on Batas works (Batas protected, in-Batas succeeds); ordinary decision chain works
    const ctrlDir = path.join(root, 'ctrl');
    fs.mkdirSync(ctrlDir, { recursive: true });
    assert.equal(runCli(ctrlDir, home, ['setup', '--local']).exit, 0);
    for (const seed of [c1, d1, s1]) {
      assert.equal(runCli(ctrlDir, home, ['save', '--stdin', '-y'], { input: seed }).exit, 0);
    }
    assert.equal(runCli(ctrlDir, home, ['save', '--stdin', '-y'], { input: s2Out }).exit, 1);
    assert.equal(runCli(ctrlDir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S2', 'Batas v3', 'Menggantikan S1', true) }).exit, 0);
    assert.equal(runCli(ctrlDir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'SD1', 'Biasa v2', 'Menggantikan D1', false) }).exit, 0);
    assert.equal(runCli(ctrlDir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'SD2', 'Biasa v3', 'Menggantikan SD1', false) }).exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N4a: lock conflict during journal or board rename leaves zero orphan topic file or directory; retry saves exactly one D2', () => {
  const root = makeTmp('ctx-n4a-');
  const home = path.join(root, 'home');
  // Local package.json stops Node from searching outside sandbox when loading --require CJS hook
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}\n');
  try {
    for (const phase of ['journal', 'board']) {
      const dir = path.join(root, phase);
      fs.mkdirSync(dir, { recursive: true });
      assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);

      const aktifPath = path.join(dir, 'AKTIF.md');
      fs.writeFileSync(
        aktifPath,
        fs.readFileSync(aktifPath, 'utf8').replace(/(\*\*Yang berlaku\*\*[^\r\n]*)/, '$1Belum ada keputusan tercatat.')
      );

      const aInput = adr('DECISION', 'D1', 'Pertama');
      const bInput = adr('DECISION', 'D2', 'Kedua', '', false, 'topik/subbaru/lain.md');

      const hookPath = path.join(root, `${phase}.cjs`);
      fs.writeFileSync(
        hookPath,
        `const fs=require('fs'), old=fs.renameSync;
let fired=false;
fs.renameSync=function(src,dst){
  const match=${JSON.stringify(phase)}==='journal' ? String(dst).endsWith('.json') : String(dst).endsWith('AKTIF.md');
  if(!fired && match && fs.existsSync('.ctx-fold/write.lock')){
    fired=true;
    const r=require('child_process').spawnSync(process.execPath,[process.argv[1],'save','--stdin','-y'],{
      input:${JSON.stringify(bInput)}, encoding:'utf8', timeout:5000
    });
    console.log('B_RESULT', r.status, (r.stdout+r.stderr).trim());
  }
  return old(src,dst);
};`
      );

      const rA = spawnSync(process.execPath, ['--require', hookPath, CLI, 'save', '--stdin', '-y'], {
        cwd: dir,
        env: { ...process.env, CTX_FOLD_HOME: home },
        input: aInput,
        encoding: 'utf8',
        timeout: 12000,
      });
      assert.equal(rA.status, 0, rA.stdout + rA.stderr);
      assert.match(rA.stdout + rA.stderr, /KONFLIK_PENULIS|TRANSAKSI_TERTUNDA/);

      // Zero orphan file AND zero orphan parent directory!
      assert.equal(fs.existsSync(path.join(dir, 'topik', 'subbaru', 'lain.md')), false, `${phase}: orphan file must not exist`);
      assert.equal(fs.existsSync(path.join(dir, 'topik', 'subbaru')), false, `${phase}: orphan dir must not exist`);

      // Retry B succeeds cleanly
      const retryB = runCli(dir, home, ['save', '--stdin', '-y'], { input: bInput });
      assert.equal(retryB.exit, 0, retryB.out);

      const aktifFinal = fs.readFileSync(aktifPath, 'utf8');
      assert.ok(aktifFinal.includes('Pertama (D1).'));
      assert.ok(aktifFinal.includes('Kedua (D2).'));
      assert.equal(aktifFinal.includes('Belum ada keputusan tercatat.'), false);
      const topicB = fs.readFileSync(path.join(dir, 'topik', 'subbaru', 'lain.md'), 'utf8');
      assert.equal((topicB.match(/^## D2\b/gm) || []).length, 1);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N5a: SUPERSEDE retry rejects changed summary only, changed section only, and both; exact identical retry still succeeds before and after S2', () => {
  const root = makeTmp('ctx-n5a-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'proj');
  try {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);
    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: c1 }).exit, 0);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);

    const before = hashDir(dir);
    const variants = [
      ['summary-only', adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true, 'topik/umum.md', '  - Ringkasan papan: Isi berbeda.\n')],
      ['section-only', adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false)],
      ['both-changed', adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false, 'topik/umum.md', '  - Ringkasan papan: Isi berbeda.\n')],
    ];

    for (const [label, payload] of variants) {
      const prev = runCli(dir, home, ['save', '--stdin', '--format', 'json'], { input: payload });
      const comm = runCli(dir, home, ['save', '--stdin', '-y', '--format', 'json'], { input: payload });
      assert.equal(prev.exit, 1, `${label} preview must fail`);
      assert.equal(comm.exit, 1, `${label} commit must fail`);
      assert.equal(JSON.parse(comm.stdout).code, ERROR_CODES.KONFLIK_ID);
      assert.equal(hashDir(dir), before, `${label} must not change disk`);
    }

    // Exact identical retry still returns IDEMPOTEN_TIDAK_DIUBAH (0 writes)
    const okPrev = runCli(dir, home, ['save', '--stdin', '--format', 'json'], { input: s1 });
    const okComm = runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 });
    assert.equal(okPrev.exit, 0);
    assert.equal(JSON.parse(okPrev.stdout).items[0].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(okComm.exit, 0);
    assert.ok(okComm.stdout.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(dir), before);

    // After valid S2 supersedes S1, exact retry of S1 STILL succeeds idempotently without reactivating S1
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S2', 'Wajib cek v3', 'Menggantikan S1', true) }).exit, 0);
    const afterS2 = hashDir(dir);
    const retryS1 = runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 });
    assert.equal(retryS1.exit, 0);
    assert.ok(retryS1.stdout.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(dir), afterS2);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S3', 'Coba aktifkan S1', 'Menggantikan S1', true) }).exit, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function readCommittedJournals(dir) {
  const jDir = path.join(dir, '.ctx-fold', 'journal');
  if (!fs.existsSync(jDir)) return [];
  return fs
    .readdirSync(jDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, data: JSON.parse(fs.readFileSync(path.join(jDir, f), 'utf8')) }));
}

test('N5a (follow-up): SUPERSEDE retry ignores matching summary from another entry (D1/C2) and verifies journal state', () => {
  const root = makeTmp('ctx-n5a-d1-');
  const home = path.join(root, 'home');
  const dir = path.join(root, 'case');
  try {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(runCli(dir, home, ['setup', '--local']).exit, 0);

    const summary = '  - Ringkasan papan: Perlu persetujuan.\n';
    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    const changedS1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false, 'topik/umum.md', summary);
    const d1 = adr('DECISION', 'D1', 'Lain', '', false, 'topik/umum.md', summary);

    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: c1 }).exit, 0);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 }).exit, 0);

    // Row 1: S1 changed BEFORE D1 exists -> preview 1, commit 1, KONFLIK_ID, hash & journals unchanged
    const beforeD1Hash = hashDir(dir);
    const jBeforeD1 = readCommittedJournals(dir);
    assert.equal(jBeforeD1.length, 2);
    assert.ok(jBeforeD1.every((j) => j.data.status === 'COMMITTED'));

    const prev1 = runCli(dir, home, ['save', '--stdin'], { input: changedS1 });
    const comm1 = runCli(dir, home, ['save', '--stdin', '-y'], { input: changedS1 });
    assert.equal(prev1.exit, 1);
    assert.equal(comm1.exit, 1);
    assert.ok(prev1.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.ok(comm1.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(dir), beforeD1Hash);

    // Seed D1 in Yang berlaku with the exact custom summary "Perlu persetujuan."
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: d1 }).exit, 0);
    const afterD1Hash = hashDir(dir);
    const jAfterD1 = readCommittedJournals(dir);
    assert.equal(jAfterD1.length, 3);
    assert.ok(jAfterD1.every((j) => j.data.status === 'COMMITTED'));
    const s1Journal = jAfterD1.find((j) => j.data.effectiveEntryId === 'S1');
    const d1Journal = jAfterD1.find((j) => j.data.effectiveEntryId === 'D1');
    assert.ok(s1Journal && d1Journal);
    assert.equal(s1Journal.data.activeSection, 'Batas');
    assert.equal(s1Journal.data.activeUpdate, 'Wajib cek ulang (S1).');
    assert.equal(d1Journal.data.activeSection, 'Yang berlaku');
    assert.equal(d1Journal.data.activeUpdate, 'Perlu persetujuan.');

    // Row 2: S1 changed AFTER D1 exists -> MUST STILL be preview 1, commit 1, KONFLIK_ID, 0 disk changes
    const prev2 = runCli(dir, home, ['save', '--stdin'], { input: changedS1 });
    const comm2 = runCli(dir, home, ['save', '--stdin', '-y'], { input: changedS1 });
    assert.equal(prev2.exit, 1, `after D1 preview must fail: ${prev2.out}`);
    assert.equal(comm2.exit, 1, `after D1 commit must fail: ${comm2.out}`);
    assert.ok(prev2.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.ok(comm2.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(dir), afterD1Hash);

    // Same-section collision control: C2 in Batas with "Perlu persetujuan." must NOT validate S1 in Batas with that summary
    const c2 = adr('CONSTRAINT', 'C2', 'Batas lain', '', true, 'topik/umum.md', summary);
    assert.equal(runCli(dir, home, ['save', '--stdin', '-y'], { input: c2 }).exit, 0);
    const afterC2Hash = hashDir(dir);
    const sameSecChangedS1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true, 'topik/umum.md', summary);
    const prevC2 = runCli(dir, home, ['save', '--stdin'], { input: sameSecChangedS1 });
    const commC2 = runCli(dir, home, ['save', '--stdin', '-y'], { input: sameSecChangedS1 });
    assert.equal(prevC2.exit, 1);
    assert.equal(commC2.exit, 1);
    assert.ok(prevC2.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.ok(commC2.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(dir), afterC2Hash);

    // Row 3: exact original S1 after D1 & C2 -> preview 0, commit 0, IDEMPOTEN_TIDAK_DIUBAH, hash & journals unchanged
    const prev3 = runCli(dir, home, ['save', '--stdin'], { input: s1 });
    const comm3 = runCli(dir, home, ['save', '--stdin', '-y'], { input: s1 });
    assert.equal(prev3.exit, 0);
    assert.equal(comm3.exit, 0);
    assert.ok(prev3.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.ok(comm3.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(dir), afterC2Hash);
    assert.equal(readCommittedJournals(dir).length, 4);

    // Load and preview never write to disk
    opLoad({ cwd: dir, format: 'json' });
    assert.equal(hashDir(dir), afterC2Hash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N5a (evidence guards): custom summary retry, S1 after S2, virtual batch evidence, and missing/foreign/conflicting journals', () => {
  const root = makeTmp('ctx-n5a-ev-');
  const home = path.join(root, 'home');
  try {
    // 1. Custom summary retry on S1 (including after S2) & rejection when summary/section differs
    const customDir = path.join(root, 'custom');
    fs.mkdirSync(customDir, { recursive: true });
    assert.equal(runCli(customDir, home, ['setup', '--local']).exit, 0);
    const customSum = '  - Ringkasan papan: Wajib dua persetujuan.\n';
    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1Custom = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true, 'topik/umum.md', customSum);
    const d1SameText = adr('DECISION', 'D1', 'Catatan biasa', '', false, 'topik/umum.md', customSum);
    const s2 = adr('SUPERSEDE', 'S2', 'Wajib cek v3', 'Menggantikan S1', true);

    for (const x of [c1, s1Custom, d1SameText]) {
      assert.equal(runCli(customDir, home, ['save', '--stdin', '-y'], { input: x }).exit, 0);
    }
    const beforeCustom = hashDir(customDir);
    // Exact retry with custom summary succeeds
    assert.equal(runCli(customDir, home, ['save', '--stdin'], { input: s1Custom }).exit, 0);
    const okCustom = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(okCustom.exit, 0);
    assert.ok(okCustom.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    // Different section even with identical custom summary in Yang berlaku (from D1) -> KONFLIK_ID
    const wrongSec = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false, 'topik/umum.md', customSum);
    assert.equal(runCli(customDir, home, ['save', '--stdin'], { input: wrongSec }).exit, 1);
    const wrongSecComm = runCli(customDir, home, ['save', '--stdin', '-y'], { input: wrongSec });
    assert.equal(wrongSecComm.exit, 1);
    assert.ok(wrongSecComm.out.includes(ERROR_CODES.KONFLIK_ID));
    // Default summary instead of custom summary -> KONFLIK_ID
    const wrongSum = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    assert.equal(runCli(customDir, home, ['save', '--stdin', '-y'], { input: wrongSum }).exit, 1);
    assert.equal(hashDir(customDir), beforeCustom);

    // After S2 supersedes S1, exact retry of S1 with custom summary still succeeds without reactivating S1
    assert.equal(runCli(customDir, home, ['save', '--stdin', '-y'], { input: s2 }).exit, 0);
    const afterS2Hash = hashDir(customDir);
    const retryAfterS2 = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(retryAfterS2.exit, 0);
    assert.ok(retryAfterS2.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
    assert.equal(hashDir(customDir), afterS2Hash);
    assert.equal(runCli(customDir, home, ['save', '--stdin', '-y'], { input: adr('SUPERSEDE', 'S3', 'Aktifkan lagi', 'Menggantikan S1', true) }).exit, 1);

    // 2. Virtual batch evidence: same-batch conflicting retry rejected (0 writes); exact same-batch retry succeeds
    const batchDir = path.join(root, 'batch');
    fs.mkdirSync(batchDir, { recursive: true });
    assert.equal(runCli(batchDir, home, ['setup', '--local']).exit, 0);
    const batchBefore = hashDir(batchDir);
    const badBatch =
      c1 +
      s1Custom +
      d1SameText +
      adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', false, 'topik/umum.md', customSum);
    const badBatchPrev = runCli(batchDir, home, ['save', '--stdin'], { input: badBatch });
    const badBatchComm = runCli(batchDir, home, ['save', '--stdin', '-y'], { input: badBatch });
    assert.equal(badBatchPrev.exit, 1);
    assert.equal(badBatchComm.exit, 1);
    assert.ok(badBatchPrev.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.ok(badBatchComm.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(batchDir), batchBefore);

    const goodBatch = c1 + s1Custom + d1SameText + s1Custom;
    const goodBatchPrev = runCli(batchDir, home, ['save', '--stdin', '--format', 'json'], { input: goodBatch });
    assert.equal(goodBatchPrev.exit, 0);
    assert.equal(JSON.parse(goodBatchPrev.stdout).items[3].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    const goodBatchComm = runCli(batchDir, home, ['save', '--stdin', '-y', '--format', 'json'], { input: goodBatch });
    assert.equal(goodBatchComm.exit, 0);
    assert.equal(JSON.parse(goodBatchComm.stdout).items[3].status, 'IDEMPOTEN_TIDAK_DIUBAH');

    // 3. Missing, mismatched-fingerprint, wrong-space, incomplete, or contradictory journals -> KONFLIK_ID (never match by ID alone!)
    const jDir = path.join(customDir, '.ctx-fold', 'journal');
    const origS1Journal = readCommittedJournals(customDir).find((j) => j.data.effectiveEntryId === 'S1');
    assert.ok(origS1Journal);
    const origS1Path = path.join(jDir, origS1Journal.file);
    const origS1Raw = fs.readFileSync(origS1Path, 'utf8');

    // 3a. Contradictory duplicate COMMITTED journal for S1 (different activeSection) -> KONFLIK_ID
    const conflictPath = path.join(jDir, 'tx-conflict-s1.json');
    fs.writeFileSync(
      conflictPath,
      JSON.stringify({ ...origS1Journal.data, txId: 'tx-conflict-s1', activeSection: 'Yang berlaku' }, null, 2)
    );
    const conflictHash = hashDir(customDir);
    const conflictRes = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(conflictRes.exit, 1);
    assert.ok(conflictRes.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(customDir), conflictHash);
    fs.unlinkSync(conflictPath);

    // 3b. Journal with wrong spaceId (same ID S1) -> KONFLIK_ID (never select by ID alone)
    fs.writeFileSync(origS1Path, JSON.stringify({ ...origS1Journal.data, spaceId: 'ruang-lain' }, null, 2));
    const wrongSpaceRes = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(wrongSpaceRes.exit, 1);
    assert.ok(wrongSpaceRes.out.includes(ERROR_CODES.KONFLIK_ID));

    // 3c. Journal with mismatched fingerprint (same ID S1) -> KONFLIK_ID
    fs.writeFileSync(origS1Path, JSON.stringify({ ...origS1Journal.data, fingerprint: '0'.repeat(64) }, null, 2));
    const wrongFpRes = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(wrongFpRes.exit, 1);
    assert.ok(wrongFpRes.out.includes(ERROR_CODES.KONFLIK_ID));

    // 3d. Journal deleted (insufficient evidence) -> KONFLIK_ID
    fs.unlinkSync(origS1Path);
    const missingHash = hashDir(customDir);
    const missingPrev = runCli(customDir, home, ['save', '--stdin'], { input: s1Custom });
    const missingComm = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(missingPrev.exit, 1);
    assert.equal(missingComm.exit, 1);
    assert.ok(missingPrev.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.ok(missingComm.out.includes(ERROR_CODES.KONFLIK_ID));
    assert.equal(hashDir(customDir), missingHash);

    // Restore original S1 journal -> exact retry succeeds again!
    fs.writeFileSync(origS1Path, origS1Raw);
    const restoredRes = runCli(customDir, home, ['save', '--stdin', '-y'], { input: s1Custom });
    assert.equal(restoredRes.exit, 0);
    assert.ok(restoredRes.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N5a (final audit): pending IN_PROGRESS save blocked until recover; foreign/partial physical paths, missing entryFields, bad entryId/fingerprint, changed correction, and no-journal DECISION all rejected', () => {
  const root = makeTmp('ctx-n5a-final-');
  const home = path.join(root, 'home');
  try {
    const setupSpace = (name) => {
      const d = path.join(root, name);
      fs.mkdirSync(d, { recursive: true });
      assert.equal(runCli(d, home, ['setup', '--local', '--space', 'audit']).exit, 0);
      return d;
    };
    const findJournalFile = (d, id) => {
      const jDir = path.join(d, '.ctx-fold', 'journal');
      return fs
        .readdirSync(jDir)
        .map((f) => path.join(jDir, f))
        .find((f) => JSON.parse(fs.readFileSync(f, 'utf8')).effectiveEntryId === id);
    };
    const assertCheck = (d, label, input, { expectOk = false, expectedCode = null } = {}) => {
      const before = hashDir(d);
      const loadRes = runCli(d, home, ['load']);
      assert.equal(loadRes.exit, 0, `${label}: load must succeed`);
      const prev = runCli(d, home, ['save', '--stdin'], { input });
      assert.equal(hashDir(d), before, `${label}: load/preview must not mutate disk`);
      const comm = runCli(d, home, ['save', '--stdin', '-y'], { input });
      assert.equal(hashDir(d), before, `${label}: commit must not mutate disk`);
      if (expectOk) {
        assert.equal(prev.exit, 0, `${label}: preview expected 0, got ${prev.out}`);
        assert.equal(comm.exit, 0, `${label}: commit expected 0, got ${comm.out}`);
        assert.ok(prev.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
        assert.ok(comm.out.includes('IDEMPOTEN_TIDAK_DIUBAH'));
      } else {
        assert.equal(prev.exit, 1, `${label}: preview expected 1, got ${prev.out}`);
        assert.equal(comm.exit, 1, `${label}: commit expected 1, got ${comm.out}`);
        if (expectedCode) {
          assert.ok(prev.out.includes(expectedCode), `${label}: preview expected ${expectedCode}, got ${prev.out}`);
          assert.ok(comm.out.includes(expectedCode), `${label}: commit expected ${expectedCode}, got ${comm.out}`);
        } else {
          assert.match(prev.out, /KONFLIK_ID|TRANSAKSI_TERTUNDA/);
          assert.match(comm.out, /KONFLIK_ID|TRANSAKSI_TERTUNDA/);
        }
      }
    };

    const c1 = adr('CONSTRAINT', 'C1', 'Wajib cek');
    const s1 = adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true);
    const first = adr('DECISION', 'D1', 'Awal');
    const corr = adr('DECISION', 'D1', 'Revisi', 'Mengoreksi D1');
    const custom = '  - Ringkasan papan: Teks lain.\n';

    // Group 1: Interrupted IN_PROGRESS D1 MUST be rejected with TRANSAKSI_TERTUNDA (never IDEMPOTEN_TIDAK_DIUBAH)
    const crashDir = setupSpace('crash');
    const interrupted = runCli(crashDir, home, ['save', '--stdin', '-y'], {
      input: first,
      env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic-before-journal' },
    });
    assert.equal(interrupted.exit, 1);
    assertCheck(crashDir, 'pending D1', first, { expectOk: false, expectedCode: ERROR_CODES.TRANSAKSI_TERTUNDA });
    assert.equal(JSON.parse(fs.readFileSync(findJournalFile(crashDir, 'D1'), 'utf8')).status, 'IN_PROGRESS');
    assert.equal(fs.readFileSync(path.join(crashDir, 'AKTIF.md'), 'utf8').includes('Awal (D1)'), false);

    // After record --recover, journal is COMMITTED, board & topic contain D1 once, and retry is IDEMPOTEN_TIDAK_DIUBAH
    const rec = runCli(crashDir, home, ['record', '--recover', '--dir', '.', '--space', 'audit']);
    assert.equal(rec.exit, 0, rec.out);
    assert.equal(JSON.parse(fs.readFileSync(findJournalFile(crashDir, 'D1'), 'utf8')).status, 'COMMITTED');
    const aktifRec = fs.readFileSync(path.join(crashDir, 'AKTIF.md'), 'utf8');
    const topicRec = fs.readFileSync(path.join(crashDir, 'topik', 'umum.md'), 'utf8');
    assert.equal((aktifRec.match(/Awal \(D1\)\./g) || []).length, 1);
    assert.equal((topicRec.match(/^## D1\b/gm) || []).length, 1);
    assertCheck(crashDir, 'recovered D1', first, { expectOk: true });

    // Group 2 & 3: Foreign workspace journal (full, topicRealPath-only, activeRealPath-only, missing realPath)
    // and malformed v3 journal (missing entryFields, inconsistent entryId + bad fingerprint, pending/conflict/incomplete)
    const dirA = setupSpace('a');
    const dirB = setupSpace('b');
    for (const x of [c1, s1]) assert.equal(runCli(dirA, home, ['save', '--stdin', '-y'], { input: x }).exit, 0);
    for (const x of [c1, s1 + custom]) assert.equal(runCli(dirB, home, ['save', '--stdin', '-y'], { input: x }).exit, 0);

    const jA = findJournalFile(dirA, 'S1');
    const jB = findJournalFile(dirB, 'S1');
    const origA = fs.readFileSync(jA, 'utf8');
    const dataA = JSON.parse(origA);
    const dataB = JSON.parse(fs.readFileSync(jB, 'utf8'));

    assertCheck(dirA, 'before foreign', s1 + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    // Full foreign journal from B
    fs.copyFileSync(jB, jA);
    assertCheck(dirA, 'foreign full', s1 + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    // Only topicRealPath swapped to B
    fs.writeFileSync(jA, JSON.stringify({ ...dataA, topicRealPath: dataB.topicRealPath, activeUpdate: dataB.activeUpdate }));
    assertCheck(dirA, 'foreign topicRealPath only', s1 + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    // Only activeRealPath swapped to B
    fs.writeFileSync(jA, JSON.stringify({ ...dataA, activeRealPath: dataB.activeRealPath, activeUpdate: dataB.activeUpdate }));
    assertCheck(dirA, 'foreign activeRealPath only', s1 + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    // Missing physical realPaths
    fs.writeFileSync(jA, JSON.stringify({ ...dataA, topicRealPath: null }));
    assertCheck(dirA, 'missing topicRealPath', s1, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    fs.writeFileSync(jA, JSON.stringify({ ...dataA, activeRealPath: null }));
    assertCheck(dirA, 'missing activeRealPath', s1, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });

    // Group 3 malformed v3 journals
    const mutations = [
      ['missingFields', (t) => delete t.entryFields, ERROR_CODES.KONFLIK_ID],
      ['badIdFp', (t) => { t.entryId = 'D9'; t.fingerprint = 'bad'; }, ERROR_CODES.KONFLIK_ID],
      ['pending', (t) => { t.status = 'IN_PROGRESS'; }, ERROR_CODES.TRANSAKSI_TERTUNDA],
      ['conflict', (t) => { t.status = 'CONFLICT'; }, ERROR_CODES.TRANSAKSI_TERTUNDA],
      ['incomplete', (t) => { t.steps.active = 'PENDING'; }, ERROR_CODES.KONFLIK_ID],
    ];
    for (const [label, mutate, code] of mutations) {
      const t = JSON.parse(origA);
      mutate(t);
      fs.writeFileSync(jA, JSON.stringify(t));
      assertCheck(dirA, label, s1, { expectOk: false, expectedCode: code });
    }
    fs.writeFileSync(jA, origA);
    assertCheck(dirA, 'exact S1 restored', s1, { expectOk: true });
    // Windows case-variant alias pointing to the exact same physical file still succeeds
    if (process.platform === 'win32') {
      assertCheck(dirA, 'exact S1 case alias', adr('SUPERSEDE', 'S1', 'Wajib cek ulang', 'Menggantikan C1', true, 'TOPIK/UMUM.md'), { expectOk: true });
    }

    // Group 4a: Correction (D1-K1) exact retry vs changed summary/section + virtual batch correction & new virtual topic
    const corrDir = setupSpace('corr');
    for (const x of [first, corr]) assert.equal(runCli(corrDir, home, ['save', '--stdin', '-y'], { input: x }).exit, 0);
    assertCheck(corrDir, 'exact correction', corr, { expectOk: true });
    assertCheck(corrDir, 'changed correction summary', corr + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    assertCheck(
      corrDir,
      'changed correction section',
      adr('DECISION', 'D1', 'Revisi', 'Mengoreksi D1', false, 'topik/umum.md', '  - Papan: Belum diputuskan\n'),
      { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID }
    );

    const vBatchDir = setupSpace('vbatch');
    const vBadCorr = first + corr + (corr + custom);
    assertCheck(vBatchDir, 'virtual batch changed correction', vBadCorr, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    const vNewTopic = adr('DECISION', 'N1', 'Topik baru', '', false, 'topik/baru.md');
    const vGood = vNewTopic + vNewTopic + first + corr + corr;
    const vPrev = runCli(vBatchDir, home, ['save', '--stdin', '--format', 'json'], { input: vGood });
    assert.equal(vPrev.exit, 0, vPrev.out);
    const vPrevItems = JSON.parse(vPrev.stdout).items;
    assert.equal(vPrevItems[1].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(vPrevItems[4].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(vPrevItems[4].entryId, 'D1-K1');
    const vComm = runCli(vBatchDir, home, ['save', '--stdin', '-y', '--format', 'json'], { input: vGood });
    assert.equal(vComm.exit, 0, vComm.out);
    assert.equal(JSON.parse(vComm.stdout).items[4].status, 'IDEMPOTEN_TIDAK_DIUBAH');

    // Group 4b: Ordinary DECISION D1 with D2 custom text — rejected both WITH and WITHOUT D1 journal
    const ordDir = setupSpace('ordinary');
    for (const x of [first, adr('DECISION', 'D2', 'Kedua') + custom]) {
      assert.equal(runCli(ordDir, home, ['save', '--stdin', '-y'], { input: x }).exit, 0);
    }
    assertCheck(ordDir, 'D1 committed changed summary', first + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
    fs.renameSync(findJournalFile(ordDir, 'D1'), path.join(root, 'held-d1.json'));
    assertCheck(ordDir, 'D1 missing journal with D2 text', first + custom, { expectOk: false, expectedCode: ERROR_CODES.KONFLIK_ID });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
