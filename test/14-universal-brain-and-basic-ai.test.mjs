import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES,
  opLoad,
  opSave,
  opSetup,
  opStatus,
  parseMiniAdr,
  resolveWorkspaceTarget,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTmp(prefix = 'ctx-u14-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hashTree(rootDir) {
  const out = {};
  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (ent.isDirectory()) walk(full);
      else out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  walk(rootDir);
  return out;
}

function withTempHome(fn) {
  const prev = process.env.CTX_FOLD_HOME;
  const fakeHome = makeTmp('ctx-home-');
  process.env.CTX_FOLD_HOME = fakeHome;
  try {
    return fn(fakeHome);
  } finally {
    if (prev === undefined) delete process.env.CTX_FOLD_HOME;
    else process.env.CTX_FOLD_HOME = prev;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function runCli(args, { cwd = process.cwd(), env = {}, expectFail = false, input = undefined } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (expectFail) assert.fail(`Expected CLI failure for args: ${args.join(' ')}\nstdout=${out}`);
    return out;
  } catch (err) {
    if (!expectFail) {
      throw new Error(`Unexpected CLI failure (code=${err.status}):\nstdout=${err.stdout}\nstderr=${err.stderr}`);
    }
    return err.stdout || '';
  }
}

test('parseMiniAdr validates valid 4 types, code fences, and returns fixHint on malformed blocks', () => {
  const validRaw = [
    'Berikut hasil penyaringan:',
    '```markdown',
    '- [TYPE: DECISION]',
    '  - ID: D1',
    '  - Klaim: Gunakan brankas pusat ctx-brain untuk semua proyek.',
    '  - Syarat: Semua repo lokal.',
    '  - Alasan: Mencegah folder proyek bercampur folder memori.',
    '  - Target: topik/arsitektur.md',
    '  - Relasi:',
    '',
    '- [TYPE: CONSTRAINT]',
    '  - ID: C1',
    '  - Klaim: Jangan menulis langsung ke AKTIF.md tanpa lewat topik.',
    '  - Target: topik/arsitektur.md',
    '',
    '- [TYPE: OPEN-LOOP]',
    '  - ID: O1',
    '  - Klaim: Apakah mode clipboard perlu dukungan WSL?',
    '  - Target: topik/arsitektur.md',
    '',
    '- [TYPE: SUPERSEDE]',
    '  - ID: S1',
    '  - Klaim: Ganti awalan /load dengan cf:load.',
    '  - Target: topik/arsitektur.md',
    '  - Relasi: Menggantikan D0',
    '```',
  ].join('\n');

  const okRes = parseMiniAdr(validRaw);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.entries.length, 4);
  assert.equal(okRes.entries[1].activeSection, 'Batas');
  assert.equal(okRes.entries[2].activeSection, 'Belum diputuskan');
  assert.equal(okRes.entries[3].activeSection, 'Yang berlaku');
  assert.equal(okRes.entries[3].supersededTargetId, 'D0');

  const bad = parseMiniAdr([
    '- [TYPE: RANDOM]',
    '  - Klaim: ' + 'x'.repeat(280),
    '  - Target: AKTIF.md',
    '- [TYPE: SUPERSEDE]',
    '  - ID: S2',
    '  - Klaim: Penggantian tanpa relasi.',
    '  - Target: topik/umum.md',
  ].join('\n'));
  assert.equal(bad.ok, false);
  const codes = new Set(bad.errors.map((e) => e.code));
  assert.ok(codes.has('TYPE_TIDAK_SAH'));
  assert.ok(codes.has('ID_WAJIB'));
  assert.ok(codes.has('KLAIM_TERLALU_PANJANG'));
  assert.ok(codes.has('TARGET_PAPAN_AKTIF_DITOLAK'));
  assert.ok(codes.has('RELASI_WAJIB_SUPERSEDE'));
  for (const err of bad.errors) assert.ok(err.fixHint && err.fixHint.length > 5);
});

test('central vault setup, registry isolation, subfolder resolution, and --link existing memori-*', () => {
  withTempHome(() => {
    const vault = makeTmp('ctx-vault-');
    const projQek = makeTmp('qek-next-');
    const projQa = makeTmp('qa-agent-kit-');
    const oldMem = makeTmp('memori-lama-');
    try {
      fs.writeFileSync(
        path.join(oldMem, 'AKTIF.md'),
        '# Memori Lama\n\nRuang = qek-lama · Revisi = 2\n\n**Batas** — Simpan lokal saja.\n',
        'utf8'
      );

      const vRes = opSetup({ vault });
      assert.equal(vRes.status, 'BRANKAS_DISIMPAN');

      const sQek = opSetup({ link: oldMem, cwd: projQek, name: 'qek-next' });
      assert.equal(sQek.space, 'qek-lama');
      assert.ok(fs.readFileSync(path.join(oldMem, 'AKTIF.md'), 'utf8').includes('Simpan lokal saja.'));

      const sQa = opSetup({ cwd: projQa, name: 'qa-agent-kit' });
      assert.equal(sQa.space, 'qa-agent-kit');
      assert.ok(sQa.memoryDir.startsWith(fs.realpathSync(vault)));

      const subDir = path.join(projQa, 'src', 'tests');
      fs.mkdirSync(subDir, { recursive: true });
      const resolvedSub = resolveWorkspaceTarget({ cwd: subDir });
      assert.equal(resolvedSub.space, 'qa-agent-kit');
      assert.equal(resolvedSub.source, 'registry');

      const resolvedFlag = resolveWorkspaceTarget({ project: 'qek-next', cwd: subDir });
      assert.equal(resolvedFlag.space, 'qek-lama');
      assert.equal(resolvedFlag.source, 'project-flag');

      const st = opStatus({ cwd: projQa, format: 'json' });
      assert.equal(st.projects.length, 2);
      assert.equal(st.activeWorkspace.space, 'qa-agent-kit');
    } finally {
      fs.rmSync(vault, { recursive: true, force: true });
      fs.rmSync(projQek, { recursive: true, force: true });
      fs.rmSync(projQa, { recursive: true, force: true });
      fs.rmSync(oldMem, { recursive: true, force: true });
    }
  });
});

test('zero-write-on-read for load (brief/bundle), status, and save dry-run + 2-stage commit + Batas protection + duplicate claim', () => {
  withTempHome(() => {
    const proj = makeTmp('ctx-local-');
    try {
      opSetup({ local: true, cwd: proj, name: 'uji-brain' });
      const beforeTree = hashTree(proj);

      const brief = opLoad({ cwd: proj, format: 'brief' });
      assert.ok(brief.receipt.startsWith('[ctx-fold: loaded | ruang=uji-brain |'));
      const bundle = opLoad({ cwd: proj, format: 'bundle' });
      assert.ok(bundle._rendered.includes('cf:save'));
      opStatus({ cwd: proj });
      assert.deepEqual(hashTree(proj), beforeTree);

      const adrBatch = [
        '- [TYPE: DECISION]',
        '  - ID: D1',
        '  - Klaim: Gunakan dua pintu fasad load dan save.',
        '  - Alasan: Ramah untuk AI basic tanpa membatasi AI top.',
        '  - Target: topik/desain.md',
        '',
        '- [TYPE: CONSTRAINT]',
        '  - ID: B1',
        '  - Klaim: Jangan menimpa isi Batas lama.',
        '  - Target: topik/desain.md',
      ].join('\n');

      const dry = opSave({ cwd: proj, adrText: adrBatch, commit: false });
      assert.equal(dry.ok, true);
      assert.equal(dry.committed, false);
      assert.equal(dry.items.length, 2);
      assert.equal(dry.items[0].topicWillBeCreated, true);
      assert.ok(dry.planHash && dry.planHash.length === 64);
      assert.equal(fs.existsSync(path.join(proj, 'topik', 'desain.md')), false);
      assert.deepEqual(hashTree(proj), beforeTree);

      const saved = opSave({ cwd: proj, adrText: adrBatch, commit: true, confirmPlan: dry.planHash });
      assert.equal(saved.ok, true);
      assert.equal(saved.committed, true);
      assert.equal(saved.writtenCount, 2);

      const aktifAfter = fs.readFileSync(path.join(proj, 'AKTIF.md'), 'utf8');
      assert.ok(aktifAfter.includes('Sesi hanya mencatat keputusan yang sudah disepakati.'));
      assert.ok(aktifAfter.includes('Jangan menimpa isi Batas lama. (B1).'));
      assert.ok(aktifAfter.includes('Gunakan dua pintu fasad load dan save. (D1).'));

      const repeat = opSave({ cwd: proj, adrText: adrBatch, commit: true });
      assert.equal(repeat.writtenCount, 0);
      assert.equal(repeat.skippedCount, 2);

      const dupClaim = opSave({
        cwd: proj,
        adrText: [
          '- [TYPE: DECISION]',
          '  - ID: D99',
          '  - Klaim: gunakan dua pintu fasad load dan save',
          '  - Target: topik/desain.md',
        ].join('\n'),
        commit: true,
      });
      assert.equal(dupClaim.writtenCount, 0);
      assert.equal(dupClaim.items[0].status, 'DUPLIKAT_KLAIM_DILEWATI');
      assert.equal(dupClaim.items[0].duplicateOfId, 'D1');

      const treeBeforeBan = hashTree(proj);
      assert.throws(
        () =>
          opSave({
            cwd: proj,
            adrText: [
              '- [TYPE: DECISION]',
              '  - ID: D5',
              '  - Klaim: Ubah aturan tanpa tipe constraint.',
              '  - Target: topik/desain.md | papan: Batas',
            ].join('\n'),
            commit: true,
          }),
        (err) => err.code === ERROR_CODES.IZIN_TULIS_DITOLAK
      );
      assert.deepEqual(hashTree(proj), treeBeforeBan);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

test('CLI end-to-end: --help (4 commands), --help-all, setup, load, save --stdin, record --dry-run', () => {
  withTempHome((fakeHome) => {
    const proj = makeTmp('ctx-cli14-');
    try {
      const env = { CTX_FOLD_HOME: fakeHome };
      const help = runCli(['--help'], { cwd: proj, env });
      assert.ok(help.includes('setup') && help.includes('load') && help.includes('save') && help.includes('status'));
      assert.ok(!help.includes('unfold     Buka'));

      const helpAll = runCli(['--help-all'], { cwd: proj, env });
      assert.ok(helpAll.includes('unfold') && helpAll.includes('changes') && helpAll.includes('record'));

      runCli(['setup', '--local', '--name', 'cli-demo'], { cwd: proj, env });
      const loaded = runCli(['load'], { cwd: proj, env });
      assert.ok(loaded.includes('[ctx-fold: loaded | ruang=cli-demo |'));

      const badSave = runCli(['save', '--stdin'], { cwd: proj, env, input: 'bukan adr', expectFail: true });
      assert.ok(badSave.includes('GAGAL') && badSave.includes('Perbaikan:'));

      const goodAdr = [
        '- [TYPE: DECISION]',
        '  - ID: C1',
        '  - Klaim: Mode CLI harian lulus uji.',
        '  - Target: topik/umum.md',
      ].join('\n');

      const dryOut = runCli(['save', '--stdin'], { cwd: proj, env, input: goodAdr });
      assert.ok(dryOut.includes('DRY-RUN (0 byte diubah)'));
      assert.ok(!fs.readFileSync(path.join(proj, 'AKTIF.md'), 'utf8').includes('Mode CLI harian lulus uji.'));

      const commitOut = runCli(['save', '--stdin', '-y'], { cwd: proj, env, input: goodAdr });
      assert.ok(commitOut.includes('TERSIMPAN'));
      assert.ok(fs.readFileSync(path.join(proj, 'AKTIF.md'), 'utf8').includes('Mode CLI harian lulus uji. (C1).'));

      const beforeTree = hashTree(proj);
      const dryRecJson = JSON.parse(
        runCli(
          [
            'record', '--dir', proj, '--space', 'cli-demo',
            '--id', 'C2', '--topic', 'topik/umum.md', '--active', 'AKTIF.md',
            '--statement', 'Uji dry run primitif.', '--source', 'test', '--dry-run',
          ],
          { cwd: proj, env }
        )
      );
      assert.equal(dryRecJson.dryRun, true);
      assert.equal(dryRecJson.written, false);
      assert.deepEqual(hashTree(proj), beforeTree);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});
