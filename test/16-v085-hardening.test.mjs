// Hardening regression suite locking every P0/P1 finding from REVIEW-KEDUA-v0.8.5.md (GPT Astra).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES,
  findDuplicateClaimInTopic,
  opLoad,
  opSave,
  opSetup,
  opStatus,
  parseMiniAdr,
} from '../src/index.mjs';
import { writeClipboardText } from '../src/io/clipboard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTmp(prefix = 'ctx-h16-') {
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

function runCli(dir, home, args, { input = undefined, timeout = 10000 } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, CTX_FOLD_HOME: home },
    input,
    encoding: 'utf8',
    timeout,
  });
  if (r.error) throw r.error;
  return { exit: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: (r.stdout + r.stderr).trim() };
}

const adr = (id, msg, { type = 'DECISION', rel = '', topic = 'topik/umum.md', section = '' } = {}) => {
  const target = section ? `${topic} | papan: ${section}` : topic;
  return `- [TYPE: ${type}]\n  - ID: ${id}\n  - Klaim: ${msg}\n  - Target: ${target}\n  - Relasi: ${rel}\n`;
};

test('P0 (B1, B3): project basename collision rejected before mutating vault/registry; .git boundary blocks child repo inheritance', () => {
  const root = makeTmp('ctx-p0-iso-');
  const home = path.join(root, 'home');
  const vault = path.join(root, 'vault');
  const projA = path.join(root, 'a', 'app');
  const subNormal = path.join(projA, 'src', 'nested');
  const subGit = path.join(projA, 'sub-repo');
  const projB = path.join(root, 'b', 'app');
  try {
    fs.mkdirSync(subNormal, { recursive: true });
    fs.mkdirSync(path.join(subGit, '.git'), { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    assert.equal(runCli(projA, home, ['setup', '--vault', vault]).exit, 0);
    assert.equal(runCli(projA, home, ['setup']).exit, 0);
    assert.equal(runCli(projA, home, ['save', '--stdin', '-y'], { input: adr('D6', 'MarkerA') }).exit, 0);

    // Regular subfolder inside repo A still resolves to A
    const loadNormal = runCli(subNormal, home, ['load']);
    assert.equal(loadNormal.exit, 0);
    assert.ok(loadNormal.stdout.includes('MarkerA'));

    // Unregistered child repo with .git MUST NOT inherit parent A's brain
    const loadChild = runCli(subGit, home, ['load']);
    assert.notEqual(loadChild.exit, 0);
    assert.ok(!loadChild.stdout.includes('MarkerA'));

    // Also test .git as a regular file (worktree/submodule)
    const subWorktree = path.join(projA, 'wt');
    fs.mkdirSync(subWorktree, { recursive: true });
    fs.writeFileSync(path.join(subWorktree, '.git'), 'gitdir: ../.git/worktrees/wt\n');
    const loadWt = runCli(subWorktree, home, ['load']);
    assert.notEqual(loadWt.exit, 0);
    assert.ok(!loadWt.stdout.includes('MarkerA'));

    // Setup B with same basename MUST fail BEFORE touching vault or registry
    const vaultBefore = hashDir(vault);
    const regBefore = fs.readFileSync(path.join(home, 'registry.json'), 'utf8');
    const setupB = runCli(projB, home, ['setup']);
    assert.notEqual(setupB.exit, 0);
    assert.equal(hashDir(vault), vaultBefore);
    assert.equal(fs.readFileSync(path.join(home, 'registry.json'), 'utf8'), regBefore);

    // Project B load MUST fail and never see MarkerA
    const loadB = runCli(projB, home, ['load']);
    assert.notEqual(loadB.exit, 0);
    assert.ok(!loadB.stdout.includes('MarkerA'));

    // Re-setup of the EXACT same project A is idempotent and allowed
    assert.equal(runCli(projA, home, ['setup']).exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0 (A2, B7): invalid boolean values, conflicting flags, missing value flags, and multi/zero/open-pipe sources rejected with 0 writes', async () => {
  const root = makeTmp('ctx-p0-flags-');
  const home = path.join(root, 'home');
  const proj = path.join(root, 'flags');
  try {
    fs.mkdirSync(proj, { recursive: true });
    assert.equal(runCli(proj, home, ['setup', '--local']).exit, 0);
    const before = hashDir(proj);

    for (const badArgs of [
      ['save', '--stdin', '--commit=0'],
      ['save', '--stdin', '--commit=no'],
      ['save', '--stdin', '--dry-run', '-y'],
      ['save', '--stdin', '-y', '--commit=false'],
      ['save', '--stdin', '--file', 'x.md'], // 2 sources
      ['save', '-f'], // missing short flag value
      ['load', '-p'], // missing short flag value
      ['setup', '--vault'], // missing value flag (must NOT create ./true)
    ]) {
      const r = runCli(proj, home, badArgs, { input: adr('D1', 'Blocked') });
      assert.notEqual(r.exit, 0, `Expected failure for: ${badArgs.join(' ')}`);
      assert.equal(hashDir(proj), before, `Disk mutated for: ${badArgs.join(' ')}`);
    }
    assert.equal(fs.existsSync(path.join(proj, 'true')), false);

    // Control: --commit=false is valid dry-run (0 writes)
    const dryCtrl = runCli(proj, home, ['save', '--stdin', '--commit=false'], { input: adr('D1', 'DryCtrl') });
    assert.equal(dryCtrl.exit, 0);
    assert.equal(hashDir(proj), before);

    // Open stdin pipe WITHOUT EOF and WITHOUT --stdin must fail fast (never hang!)
    const noSrcResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, 'save'], {
        cwd: proj,
        env: { ...process.env, CTX_FOLD_HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('save without source hung on open stdin pipe!'));
      }, 3000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
    assert.notEqual(noSrcResult.code, 0);
    assert.equal(hashDir(proj), before);

    // Control: valid -y commits
    const okCommit = runCli(proj, home, ['save', '--stdin', '-y'], { input: adr('D1', 'ValidCommit') });
    assert.equal(okCommit.exit, 0);
    assert.ok(okCommit.stdout.includes('TERSIMPAN'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1 (A4, B4, B5): preview/commit parity on repeated correction, contradictory correction rejected, non-dir parent rejected before write', () => {
  const root = makeTmp('ctx-p1-par-');
  const home = path.join(root, 'home');
  const corr = path.join(root, 'corr');
  const batch = path.join(root, 'batch');
  try {
    fs.mkdirSync(corr, { recursive: true });
    fs.mkdirSync(batch, { recursive: true });
    assert.equal(runCli(corr, home, ['setup', '--local']).exit, 0);
    assert.equal(runCli(batch, home, ['setup', '--local']).exit, 0);

    // Save D1, then correct D1 -> D1-K1
    assert.equal(runCli(corr, home, ['save', '--stdin', '-y'], { input: adr('D1', 'Satu') }).exit, 0);
    const fix = adr('D1', 'Dua', { rel: 'Mengoreksi D1' });
    const firstFix = runCli(corr, home, ['save', '--stdin', '-y', '--format', 'json'], { input: fix });
    assert.equal(firstFix.exit, 0);
    assert.equal(JSON.parse(firstFix.stdout).items[0].entryId, 'D1-K1');
    // Active board must reference effective ID (D1-K1), not stale (D1)
    assert.ok(fs.readFileSync(path.join(corr, 'AKTIF.md'), 'utf8').includes('Dua (D1-K1).'));

    // Re-preview identical correction MUST report D1-K1 idempotent with 0 diff (NOT D1-K2!)
    const rePrev = runCli(corr, home, ['save', '--stdin', '--format', 'json'], { input: fix });
    assert.equal(rePrev.exit, 0);
    const rePrevJson = JSON.parse(rePrev.stdout);
    assert.equal(rePrevJson.items[0].entryId, 'D1-K1');
    assert.equal(rePrevJson.items[0].status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(rePrevJson.items[0].topicDiff, null);

    // Contradictory correction (ID D1 with Mengoreksi D9) MUST be rejected with 0 writes
    const corrBefore = hashDir(corr);
    const badCorr = runCli(corr, home, ['save', '--stdin', '-y'], { input: adr('D1', 'Tiga', { rel: 'Mengoreksi D9' }) });
    assert.notEqual(badCorr.exit, 0);
    assert.equal(hashDir(corr), corrBefore);

    // Non-directory parent (topik/block is a FILE) MUST be rejected during dry-run & commit with 0 writes (D4 NOT written)
    fs.writeFileSync(path.join(batch, 'topik', 'block'), 'x');
    const batchBefore = hashDir(batch);
    const pair = adr('D4', 'Empat') + adr('D5', 'Lima', { topic: 'topik/block/dua.md' });
    assert.notEqual(runCli(batch, home, ['save', '--stdin', '--format', 'json'], { input: pair }).exit, 0);
    assert.notEqual(runCli(batch, home, ['save', '--stdin', '-y'], { input: pair }).exit, 0);
    assert.equal(hashDir(batch), batchBefore);
    assert.equal(fs.readFileSync(path.join(batch, 'topik', 'umum.md'), 'utf8').includes('D4'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B4.1: --confirm-plan rejects 1-byte topic mutation, active mutation, or input mutation without revision bump', () => {
  const root = makeTmp('ctx-b4-plan-');
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  try {
    fs.mkdirSync(proj, { recursive: true });
    assert.equal(runCli(proj, home, ['setup', '--local']).exit, 0);

    const input1 = adr('D1', 'Aturan pertama');
    const dry = JSON.parse(runCli(proj, home, ['save', '--stdin', '--format', 'json'], { input: input1 }).stdout);
    assert.ok(dry.planHash);

    // 1. Mutate input slightly -> --confirm-plan rejects
    const mutInput = adr('D1', 'Aturan berbeda');
    const rInput = runCli(proj, home, ['save', '--stdin', '-y', '--confirm-plan', dry.planHash], { input: mutInput });
    assert.notEqual(rInput.exit, 0);

    // 2. Mutate 1 byte of topik/umum.md without bumping revision -> --confirm-plan rejects
    const topicPath = path.join(proj, 'topik', 'umum.md');
    const origTopic = fs.readFileSync(topicPath, 'utf8');
    fs.writeFileSync(topicPath, origTopic + ' ');
    const rTopic = runCli(proj, home, ['save', '--stdin', '-y', '--confirm-plan', dry.planHash], { input: input1 });
    assert.notEqual(rTopic.exit, 0);
    fs.writeFileSync(topicPath, origTopic);

    // 3. Mutate 1 byte of AKTIF.md without bumping revision -> --confirm-plan rejects
    const aktifPath = path.join(proj, 'AKTIF.md');
    const origAktif = fs.readFileSync(aktifPath, 'utf8');
    fs.writeFileSync(aktifPath, origAktif + ' ');
    const rAktif = runCli(proj, home, ['save', '--stdin', '-y', '--confirm-plan', dry.planHash], { input: input1 });
    assert.notEqual(rAktif.exit, 0);
    fs.writeFileSync(aktifPath, origAktif);

    // 4. Unmodified state -> --confirm-plan succeeds
    const rOk = runCli(proj, home, ['save', '--stdin', '-y', '--confirm-plan', dry.planHash], { input: input1 });
    assert.equal(rOk.exit, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B1 concurrency: two simultaneous setup processes with different names lose neither mapping in registry.json', async () => {
  const root = makeTmp('ctx-b1-conc-');
  const home = path.join(root, 'home');
  const vault = path.join(root, 'vault');
  const p1 = path.join(root, 'alpha');
  const p2 = path.join(root, 'beta');
  try {
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(p2, { recursive: true });
    assert.equal(runCli(p1, home, ['setup', '--vault', vault]).exit, 0);

    const launch = (dir) =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [CLI, 'setup'], {
          cwd: dir,
          env: { ...process.env, CTX_FOLD_HOME: home },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        c.stdout.on('data', (d) => { out += d; });
        c.stderr.on('data', (d) => { out += d; });
        c.on('error', reject);
        c.on('close', (code) => resolve({ code, out }));
      });

    const [r1, r2] = await Promise.all([launch(p1), launch(p2)]);
    assert.equal(r1.code, 0, r1.out);
    assert.equal(r2.code, 0, r2.out);

    const reg = JSON.parse(fs.readFileSync(path.join(home, 'registry.json'), 'utf8'));
    assert.ok(reg.projects.alpha, 'alpha mapping lost');
    assert.ok(reg.projects.beta, 'beta mapping lost');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B2, B5, B6, A3, A5, A6, A7: setup --link guards, SUPERSEDE strictness, parser bold/backtick/multiline, legacy placeholder, load warnings & copy=bundle', () => {
  const root = makeTmp('ctx-misc-');
  const home = path.join(root, 'home');
  const prevHome = process.env.CTX_FOLD_HOME;
  process.env.CTX_FOLD_HOME = home;
  try {
    // B2: --link missing / empty dir / ambiguous mode / space mismatch all rejected
    const pLink = path.join(root, 'p-link');
    const emptyDir = path.join(root, 'empty-dir');
    const oldMem = path.join(root, 'old-mem');
    fs.mkdirSync(pLink, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.mkdirSync(oldMem, { recursive: true });
    fs.writeFileSync(path.join(oldMem, 'AKTIF.md'), '# Old\n\nRuang = ruang-lama · Revisi = 1\n');

    assert.throws(() => opSetup({ link: path.join(root, 'does-not-exist'), cwd: pLink }), (e) => e.code === ERROR_CODES.BERKAS_TIDAK_DITEMUKAN);
    assert.throws(() => opSetup({ link: emptyDir, cwd: pLink }), (e) => e.code === ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.throws(() => opSetup({ local: true, link: oldMem, cwd: pLink }), (e) => e.code === ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.throws(() => opSetup({ link: oldMem, space: 'ruang-baru', cwd: pLink }), (e) => e.code === ERROR_CODES.RUANG_TIDAK_COCOK);

    // A3 & B6: bold value preserved, multiline rejected, duplicate field rejected, balanced backticks stripped
    const boldParsed = parseMiniAdr('- [TYPE: DECISION]\n  - **Klaim:** **Gunakan X** selalu.\n  - ID: `D1`\n  - Target: `topik/umum.md`\n');
    assert.equal(boldParsed.ok, true);
    assert.equal(boldParsed.entries[0].id, 'D1');
    assert.equal(boldParsed.entries[0].topic, 'topik/umum.md');
    assert.equal(boldParsed.entries[0].statement, '**Gunakan X** selalu.');

    const multiParsed = parseMiniAdr('- [TYPE: DECISION]\n  - ID: D1\n  - Klaim: Baris satu\n    baris dua\n  - Target: topik/umum.md\n');
    assert.equal(multiParsed.ok, false);
    assert.ok(multiParsed.errors.some((e) => e.code === 'MULTI_BARIS_DITOLAK'));

    const dupField = parseMiniAdr('- [TYPE: DECISION]\n  - ID: D1\n  - Klaim: Satu\n  - Claim: Dua\n  - Target: topik/umum.md\n');
    assert.equal(dupField.ok, false);
    assert.ok(dupField.errors.some((e) => e.code === 'FIELD_DUPLIKAT'));

    const badTick = parseMiniAdr('- [TYPE: DECISION]\n  - ID: `D1\n  - Klaim: Test\n  - Target: topik/umum.md\n');
    assert.equal(badTick.ok, false);

    // B5 & B6: empty scaffold on new setup + legacy placeholder cleanup + strict SUPERSEDE
    const pWork = path.join(root, 'p-work');
    fs.mkdirSync(pWork, { recursive: true });
    opSetup({ local: true, cwd: pWork, name: 'p-work' });
    assert.ok(!fs.readFileSync(path.join(pWork, 'AKTIF.md'), 'utf8').includes('Belum ada keputusan tercatat.'));

    // Test legacy placeholder cleanup on an older AKTIF.md
    const legacyBoard = path.join(pWork, 'AKTIF.md');
    fs.writeFileSync(
      legacyBoard,
      fs.readFileSync(legacyBoard, 'utf8').replace('**Yang berlaku** — ', '**Yang berlaku** — Belum ada keputusan tercatat.')
    );
    opSave({ cwd: pWork, adrText: adr('D1', 'Aturan awal'), commit: true });
    const afterFirst = fs.readFileSync(legacyBoard, 'utf8');
    assert.ok(!afterFirst.includes('Belum ada keputusan tercatat.'));
    assert.ok(afterFirst.includes('Aturan awal (D1).'));

    // SUPERSEDE missing target rejected, valid SUPERSEDE accepted, second SUPERSEDE of same target rejected
    assert.throws(() => opSave({ cwd: pWork, adrText: adr('S1', 'Ganti hantu', { type: 'SUPERSEDE', rel: 'Menggantikan D99' }), commit: false }));
    opSave({ cwd: pWork, adrText: adr('S1', 'Ganti D1', { type: 'SUPERSEDE', rel: 'Menggantikan D1' }), commit: true });
    assert.throws(() => opSave({ cwd: pWork, adrText: adr('S2', 'Ganti D1 lagi', { type: 'SUPERSEDE', rel: 'Menggantikan D1' }), commit: false }), (e) => e.code === ERROR_CODES.KONFLIK_ID);

    // B5: CONSTRAINT in Batas cannot be superseded by SUPERSEDE targeting Yang berlaku
    opSave({ cwd: pWork, adrText: adr('B1', 'Larangan keras', { type: 'CONSTRAINT' }), commit: true });
    assert.throws(
      () => opSave({ cwd: pWork, adrText: adr('S3', 'Matikan batas diam-diam', { type: 'SUPERSEDE', rel: 'Menggantikan B1' }), commit: false }),
      (e) => e.code === ERROR_CODES.IZIN_TULIS_DITOLAK
    );

    // A5: load reports wrong-space warning without leaking foreign content & ignores prose ## headings
    fs.writeFileSync(path.join(pWork, 'topik', 'asing.md'), '# Asing\n\nRuang = rahasia-lain · Revisi = 1\n\nRahasia!\n');
    fs.writeFileSync(path.join(pWork, 'topik', 'catatan.md'), '# Catatan\n\nRuang = p-work · Revisi = 1\n\n## D1 · Keputusan\n- Isi\n\n## Ringkasan\n- Prose\n');
    const loaded = opLoad({ cwd: pWork, format: 'json' });
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.warnings[0].path, 'topik/asing.md');
    assert.ok(!JSON.stringify(loaded.warnings).includes('rahasia-lain'));
    assert.equal(loaded.topics.find((t) => t.path === 'topik/catatan.md').lastId, 'D1');

    // A5: status surfaces corrupt config.json instead of hiding it
    const pBadCfg = path.join(root, 'p-badcfg');
    fs.mkdirSync(path.join(pBadCfg, '.ctx-fold'), { recursive: true });
    fs.writeFileSync(path.join(pBadCfg, '.ctx-fold', 'config.json'), '{BROKEN');
    const stBad = opStatus({ cwd: pBadCfg, format: 'json' });
    assert.equal(stBad.ok, false);
    assert.equal(stBad.workspaceError.code, ERROR_CODES.SALINAN_RUSAK);

    // A6: CLI load --copy defaults to bundle (includes cf:save instructions)
    let copiedText = '';
    const loadCopy = opLoad({ cwd: pWork, format: 'bundle', copy: true, _clipboardWriter: (t) => { copiedText = t; } });
    assert.equal(loadCopy.copiedToClipboard, true);
    assert.ok(copiedText.includes('cf:save'));

    // A7: URL claim without author matches accurately
    const dupTopic = '# T\n\nRuang = x · Revisi = 1\n\n## D1 · Keputusan\n- Pernyataan dan pihak yang menyampaikan — URL: https://a.com\n';
    assert.equal(findDuplicateClaimInTopic(dupTopic, 'URL: https://a.com')?.id, 'D1');
    assert.equal(findDuplicateClaimInTopic(dupTopic, 'https://a.com'), null);

    // A7: Windows clipboard empty string uses Set-Clipboard -Value $null (or fails cleanly with AKSES_DITOLAK in headless/sandbox)
    if (process.platform === 'win32') {
      try {
        writeClipboardText('');
      } catch (err) {
        assert.equal(err.code, ERROR_CODES.AKSES_DITOLAK);
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.CTX_FOLD_HOME;
    else process.env.CTX_FOLD_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
