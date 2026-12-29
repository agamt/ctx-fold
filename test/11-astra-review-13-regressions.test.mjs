import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '../src/errors.mjs';
import { openWorkspace, resolveWorkspacePath } from '../src/workspace.mjs';
import { samePhysicalFile } from '../src/ops/record.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'ctx-fold.mjs');

function makeTmpDir(prefix = 'ctx-fold-r13-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function shaFile(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function runCli(args, { expectError = false, envExtra = {} } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (expectError) {
      throw new Error(`Expected CLI failure but exited 0:\n${out}`);
    }
    return JSON.parse(out);
  } catch (err) {
    if (!expectError) {
      throw new Error(
        `Unexpected CLI failure (status=${err.status}):\nstdout=${err.stdout}\nstderr=${err.stderr}`
      );
    }
    const raw = (err.stdout || err.stderr || '').toString();
    return JSON.parse(raw);
  }
}

function setupBoardWorkspace(batasLine, riwayatLine = '**Riwayat** — ARSIP', eol = '\n') {
  const dir = makeTmpDir();
  const header = `# Demo${eol}${eol}Ruang = demo · Revisi = 1${eol}${eol}`;
  fs.writeFileSync(
    path.join(dir, 'catatan.md'),
    `${header}## N2${eol}${eol}HOLD_VENDOR${eol}`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    `${header}${batasLine}${eol}${riwayatLine}${eol}`,
    'utf8'
  );
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  return dir;
}

function readSingleJournal(dir) {
  const jDir = path.join(dir, '.ctx-fold', 'journal');
  const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, `Expected 1 journal file, found ${files.length}`);
  return {
    file: path.join(jDir, files[0]),
    data: JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8')),
  };
}

// =========================================================================
// Review 13 P1 #1 & P1 #2: Full 24-cell matrix (6 scenarios x 4 paths)
// =========================================================================
test('Review 13 P1 #1 & #2: full 24-cell matrix (empty Batas & partial statements x 4 paths) updates Batas accurately', () => {
  const rows = [
    {
      label: 'Empty Batas with trailing space + ARSIP',
      batasIn: '**Batas** — ',
      riwayatIn: '**Riwayat** — ARSIP',
      update: 'PENTING_101',
      expectedBatas: '**Batas** — PENTING_101',
    },
    {
      label: 'Empty Batas with trailing space + Riwayat containing PENTING_101',
      batasIn: '**Batas** — ',
      riwayatIn: '**Riwayat** — PENTING_101',
      update: 'PENTING_101',
      expectedBatas: '**Batas** — PENTING_101',
    },
    {
      label: 'Non-ASCII suffix PENTING_101β',
      batasIn: '**Batas** — PENTING_101β',
      riwayatIn: '**Riwayat** — ARSIP',
      update: 'PENTING_101',
      expectedBatas: '**Batas** — PENTING_101β. PENTING_101',
    },
    {
      label: 'Symbol suffix Pakai C++ vs Pakai C',
      batasIn: '**Batas** — Pakai C++',
      riwayatIn: '**Riwayat** — ARSIP',
      update: 'Pakai C',
      expectedBatas: '**Batas** — Pakai C++. Pakai C',
    },
    {
      label: 'Version suffix Tahan rilis 1.20.3 vs Tahan rilis 1.20',
      batasIn: '**Batas** — Tahan rilis 1.20.3',
      riwayatIn: '**Riwayat** — ARSIP',
      update: 'Tahan rilis 1.20',
      expectedBatas: '**Batas** — Tahan rilis 1.20.3. Tahan rilis 1.20',
    },
    {
      label: 'Control Tahan vendor AB-12 vs Tahan vendor AB-1',
      batasIn: '**Batas** — Tahan vendor AB-12',
      riwayatIn: '**Riwayat** — ARSIP',
      update: 'Tahan vendor AB-1',
      expectedBatas: '**Batas** — Tahan vendor AB-12. Tahan vendor AB-1',
    },
  ];

  const paths = ['normal', 'ulang', 'recover', 'rekonsiliasi'];

  for (const row of rows) {
    const expectedAktif =
      `# Demo\n\nRuang = demo · Revisi = 2\n\n${row.expectedBatas}\n${row.riwayatIn}\n`;
    const expectedSha = createHash('sha256').update(Buffer.from(expectedAktif, 'utf8')).digest('hex');

    for (const mode of paths) {
      const dir = setupBoardWorkspace(row.batasIn, row.riwayatIn, '\n');
      const backupDir = makeTmpDir('ctx-fold-r13-jbak-');
      try {
        const d1Args = [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', row.update,
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ];

        if (mode === 'normal') {
          const res = runCli(d1Args);
          assert.equal(res.status, 'TERSIMPAN', `${row.label} [${mode}]`);
        } else {
          const aktifBeforeSha = shaFile(path.join(dir, 'AKTIF.md'));
          const intr = runCli(d1Args, {
            expectError: true,
            envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' },
          });
          assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA, `${row.label} [${mode}] interrupt`);
          assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktifBeforeSha, `${row.label} [${mode}] AKTIF untouched`);

          const pendingJournal = readSingleJournal(dir);
          assert.equal(pendingJournal.data.status, 'IN_PROGRESS');
          assert.equal(pendingJournal.data.steps.topic, 'DONE');
          assert.equal(pendingJournal.data.steps.active, 'PENDING');

          if (mode === 'ulang') {
            const res = runCli(d1Args);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI', `${row.label} [ulang]`);
            assert.equal(res.transactionId, pendingJournal.data.txId);
          } else if (mode === 'recover') {
            const res = runCli(['record', '--dir', dir, '--space', 'demo', '--recover']);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI', `${row.label} [recover]`);
            assert.equal(res.recovered[0].txId, pendingJournal.data.txId);
          } else if (mode === 'rekonsiliasi') {
            fs.renameSync(path.join(dir, '.ctx-fold', 'journal'), path.join(backupDir, 'journal'));
            const topicNowSha = shaFile(path.join(dir, 'catatan.md'));
            const aktifNowSha = shaFile(path.join(dir, 'AKTIF.md'));

            // Plain retry without --reconcile-active MUST reject KONFLIK_PEMULIHAN
            const plainFail = runCli(
              [
                'record', '--dir', dir, '--space', 'demo',
                '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
                '--statement', 'KEPUTUSAN_101', '--source', 'S1',
                '--active-section', 'Batas', '--active-update', row.update,
              ],
              { expectError: true }
            );
            assert.equal(
              plainFail.code,
              ERROR_CODES.KONFLIK_PEMULIHAN,
              `${row.label} [rekonsiliasi] plain retry must not claim idempotency`
            );
            assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktifNowSha);

            const rec = runCli([
              'record', '--dir', dir, '--space', 'demo',
              '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
              '--statement', 'KEPUTUSAN_101', '--source', 'S1',
              '--active-section', 'Batas', '--active-update', row.update,
              '--expected-active-revision', '1',
              '--expected-topic-version', topicNowSha,
              '--expected-active-version', aktifNowSha,
              '--reconcile-active',
            ]);
            assert.equal(rec.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT', `${row.label} [rekonsiliasi]`);
          }
        }

        // Exact byte & SHA-256 verification of AKTIF.md
        const actualAktif = fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8');
        assert.equal(actualAktif, expectedAktif, `${row.label} [${mode}] exact AKTIF.md`);
        assert.equal(shaFile(path.join(dir, 'AKTIF.md')), expectedSha, `${row.label} [${mode}] SHA-256`);

        // Single D1 in catatan.md
        const topicText = fs.readFileSync(path.join(dir, 'catatan.md'), 'utf8');
        assert.equal((topicText.match(/^## D1\b/gm) || []).length, 1, `${row.label} [${mode}] single D1`);

        // Journal COMMITTED with DONE/DONE
        const finalJournal = readSingleJournal(dir);
        assert.equal(finalJournal.data.status, 'COMMITTED', `${row.label} [${mode}] journal status`);
        assert.equal(finalJournal.data.steps.topic, 'DONE');
        assert.equal(finalJournal.data.steps.active, 'DONE');

        // Identical repeat MUST be IDEMPOTEN_TIDAK_DIUBAH with zero writes
        const topicShaBefore = shaFile(path.join(dir, 'catatan.md'));
        const journalShaBefore = shaFile(finalJournal.file);
        const repeat = runCli([
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', row.update,
        ]);
        assert.equal(repeat.status, 'IDEMPOTEN_TIDAK_DIUBAH', `${row.label} [${mode}] repeat`);
        assert.equal(repeat.written, false);
        assert.equal(shaFile(path.join(dir, 'AKTIF.md')), expectedSha);
        assert.equal(shaFile(path.join(dir, 'catatan.md')), topicShaBefore);
        assert.equal(shaFile(finalJournal.file), journalShaBefore);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }
  }
});

// =========================================================================
// Review 13 P1 #1 & P1 #2 Extra Edge Cases + Positive No-Duplication Controls
// =========================================================================
test('Review 13 P1 #1 & #2 edge cases: LF/CRLF empty delimiters, Unicode/combining/hyphen/dot/sentence fragments, multiline guard, and no-duplication controls', () => {
  // 1. P1 #1 empty Batas across LF & CRLF with em dash (with/without trailing space), colon, and hyphen
  const emptyCases = [
    { eol: '\n', inLine: '**Batas** —', expectedOut: '**Batas** — PENTING_101' },
    { eol: '\n', inLine: '**Batas** — ', expectedOut: '**Batas** — PENTING_101' },
    { eol: '\r\n', inLine: '**Batas** —', expectedOut: '**Batas** — PENTING_101' },
    { eol: '\r\n', inLine: '**Batas** — ', expectedOut: '**Batas** — PENTING_101' },
    { eol: '\n', inLine: '**Batas**:', expectedOut: '**Batas**: PENTING_101' },
    { eol: '\r\n', inLine: '**Batas**: ', expectedOut: '**Batas**: PENTING_101' },
    { eol: '\n', inLine: '**Batas** -', expectedOut: '**Batas** - PENTING_101' },
    { eol: '\r\n', inLine: '**Batas** - ', expectedOut: '**Batas** - PENTING_101' },
  ];
  for (const c of emptyCases) {
    const dir = setupBoardWorkspace(c.inLine, '**Riwayat** — ARSIP', c.eol);
    try {
      const res = runCli([
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'PENTING_101',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ]);
      assert.equal(res.status, 'TERSIMPAN');
      const expected =
        `# Demo${c.eol}${c.eol}Ruang = demo · Revisi = 2${c.eol}${c.eol}${c.expectedOut}${c.eol}**Riwayat** — ARSIP${c.eol}`;
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. P1 #2 extra partial/substring cases that MUST append instead of false match
  const partialCases = [
    {
      batasIn: '**Batas** — éPENTING_101',
      update: 'PENTING_101',
      expectedOut: '**Batas** — éPENTING_101. PENTING_101',
    },
    {
      batasIn: '**Batas** — PENTING_101\u0301',
      update: 'PENTING_101',
      expectedOut: '**Batas** — PENTING_101\u0301. PENTING_101',
    },
    {
      batasIn: '**Batas** — PENTING_101-2',
      update: 'PENTING_101',
      expectedOut: '**Batas** — PENTING_101-2. PENTING_101',
    },
    {
      batasIn: '**Batas** — PENTING_101.2',
      update: 'PENTING_101',
      expectedOut: '**Batas** — PENTING_101.2. PENTING_101',
    },
    {
      batasIn: '**Batas** — Jangan izinkan rilis.',
      update: 'izinkan rilis.',
      expectedOut: '**Batas** — Jangan izinkan rilis. izinkan rilis.',
    },
    {
      batasIn: '**Batas** — Izinkan rilis?',
      update: 'Izinkan rilis',
      expectedOut: '**Batas** — Izinkan rilis?. Izinkan rilis',
    },
  ];
  for (const c of partialCases) {
    const dir = setupBoardWorkspace(c.batasIn, '**Riwayat** — ARSIP', '\n');
    try {
      const res = runCli([
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', c.update,
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ]);
      assert.equal(res.status, 'TERSIMPAN');
      const expected = `# Demo\n\nRuang = demo · Revisi = 2\n\n${c.expectedOut}\n**Riwayat** — ARSIP\n`;
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. No-journal conflict on contradicting sentence fragment ("Jangan izinkan rilis." vs "izinkan rilis.")
  const dirNeg = setupBoardWorkspace('**Batas** — Jangan izinkan rilis.', '**Riwayat** — ARSIP', '\n');
  try {
    runCli(
      [
        'record', '--dir', dirNeg, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'izinkan rilis.',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ],
      { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    fs.rmSync(path.join(dirNeg, '.ctx-fold', 'journal'), { recursive: true, force: true });
    const conflict = runCli(
      [
        'record', '--dir', dirNeg, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'izinkan rilis.',
      ],
      { expectError: true }
    );
    assert.equal(conflict.code, ERROR_CODES.KONFLIK_PEMULIHAN);
  } finally {
    fs.rmSync(dirNeg, { recursive: true, force: true });
  }

  // 4. Positive controls: complete statement ALREADY present MUST NOT duplicate (both normal & no-journal retry)
  const alreadyPresentCases = [
    { batasIn: '**Batas** — Tahan rilis 1.20', update: 'Tahan rilis 1.20' },
    { batasIn: '**Batas** — Cek [N2](catatan.md#n2). Tahan rilis 1.20. Lainnya.', update: 'Tahan rilis 1.20' },
    { batasIn: '**Batas** — Pakai C. Pakai C++', update: 'Pakai C' },
    { batasIn: '**Batas** — Jangan izinkan rilis. izinkan rilis.', update: 'izinkan rilis.' },
  ];
  for (const c of alreadyPresentCases) {
    const dir = setupBoardWorkspace(c.batasIn, '**Riwayat** — ARSIP', '\n');
    try {
      const res = runCli([
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', c.update,
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ]);
      assert.equal(res.status, 'TERSIMPAN');
      const expected = `# Demo\n\nRuang = demo · Revisi = 2\n\n${c.batasIn}\n**Riwayat** — ARSIP\n`;
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), expected);

      // Even after deleting .ctx-fold/journal, retrying D1 stays IDEMPOTEN_TIDAK_DIUBAH without duplication
      fs.rmSync(path.join(dir, '.ctx-fold', 'journal'), { recursive: true, force: true });
      const idemp = runCli([
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', c.update,
      ]);
      assert.equal(idemp.status, 'IDEMPOTEN_TIDAK_DIUBAH');
      assert.equal(idemp.written, false);
      assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5. Multiline --active-update / --active-section rejected cleanly before any writes
  const dirMulti = setupBoardWorkspace('**Batas** — Cek.', '**Riwayat** — ARSIP', '\n');
  try {
    const aktBefore = shaFile(path.join(dirMulti, 'AKTIF.md'));
    const catBefore = shaFile(path.join(dirMulti, 'catatan.md'));
    const badUpd = runCli(
      [
        'record', '--dir', dirMulti, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'Baris1\n**Riwayat** — Palsu',
      ],
      { expectError: true }
    );
    assert.equal(badUpd.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    assert.equal(shaFile(path.join(dirMulti, 'AKTIF.md')), aktBefore);
    assert.equal(shaFile(path.join(dirMulti, 'catatan.md')), catBefore);
  } finally {
    fs.rmSync(dirMulti, { recursive: true, force: true });
  }
});

// =========================================================================
// Review 13 P2 #1: Target change after COMMITTED must reject KONFLIK_ID
// =========================================================================
test('Review 13 P2 #1: changing --active-section or --active target after COMMITTED rejects KONFLIK_ID with zero writes', () => {
  const dir = setupBoardWorkspace(
    '**Batas** — Cek [N2](catatan.md#n2).',
    '**Batas lama** — ARSIP',
    '\n'
  );
  try {
    fs.writeFileSync(
      path.join(dir, 'AKTIF2.md'),
      '# Demo 2\n\nRuang = demo · Revisi = 1\n\n**Batas lama** — ARSIP\n',
      'utf8'
    );

    const first = runCli([
      'record', '--dir', dir, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1',
      '--active-section', 'Batas lama', '--active-update', 'PENTING_101',
      '--expected-topic-revision', '1', '--expected-active-revision', '1',
    ]);
    assert.equal(first.status, 'TERSIMPAN');

    const catSha = shaFile(path.join(dir, 'catatan.md'));
    const aktSha = shaFile(path.join(dir, 'AKTIF.md'));
    const akt2Sha = shaFile(path.join(dir, 'AKTIF2.md'));
    const jInfo = readSingleJournal(dir);
    const jSha = shaFile(jInfo.file);

    // 1. Different --active-section (without revisions/versions) -> KONFLIK_ID
    const diffSecNoVer = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'PENTING_101',
      ],
      { expectError: true }
    );
    assert.equal(diffSecNoVer.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir, 'catatan.md')), catSha);
    assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktSha);
    assert.equal(shaFile(jInfo.file), jSha);

    // 2. Different --active-section WITH current revisions (2/2) & both SHA-256 versions -> KONFLIK_ID
    const diffSecWithVer = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'PENTING_101',
        '--expected-topic-revision', '2', '--expected-active-revision', '2',
        '--expected-topic-version', catSha, '--expected-active-version', aktSha,
      ],
      { expectError: true }
    );
    assert.equal(diffSecWithVer.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir, 'catatan.md')), catSha);
    assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktSha);
    assert.equal(shaFile(jInfo.file), jSha);

    // 3. Different --active file (AKTIF2.md) -> KONFLIK_ID
    const diffFile = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF2.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas lama', '--active-update', 'PENTING_101',
      ],
      { expectError: true }
    );
    assert.equal(diffFile.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir, 'AKTIF2.md')), akt2Sha);

    // 4. Positive control: identical --active-section "Batas lama" -> IDEMPOTEN_TIDAK_DIUBAH
    const sameSec = runCli([
      'record', '--dir', dir, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1',
      '--active-section', 'Batas lama', '--active-update', 'PENTING_101',
    ]);
    assert.equal(sameSec.status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(sameSec.written, false);
    assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktSha);

    // 5. Transaction committed WITHOUT --active, then retried WITH --active -> KONFLIK_ID
    const d2 = runCli([
      'record', '--dir', dir, '--space', 'demo',
      '--id', 'D2', '--topic', 'catatan.md',
      '--statement', 'KEPUTUSAN_202', '--source', 'S2',
      '--expected-topic-revision', '2',
    ]);
    assert.equal(d2.status, 'TERSIMPAN');
    const d2WithActive = runCli(
      [
        'record', '--dir', dir, '--space', 'demo',
        '--id', 'D2', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_202', '--source', 'S2',
        '--active-section', 'Batas', '--active-update', 'PENTING_202',
      ],
      { expectError: true }
    );
    assert.equal(d2WithActive.code, ERROR_CODES.KONFLIK_ID);
    assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktSha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// Review 13 P2 #2: Full-precision BigInt file identity on Windows NTFS
// =========================================================================
test('Review 13 P2 #2: full-precision BigInt (dev, ino) distinguishes 64-bit NTFS IDs that round to the same Number while preserving same-file & hardlink detection', () => {
  // Exact 64-bit NTFS values from Review 13 that collide when converted to IEEE-754 Number
  const inoA = 55450570414006497n;
  const inoB = 55450570414006499n;
  assert.equal(Number(inoA), Number(inoB), 'Precondition: both 64-bit NTFS inodes round to identical Number');

  assert.equal(
    samePhysicalFile(
      { realPath: 'C:\\tmp\\catatan.md', stat: { dev: 416618326n, ino: inoA } },
      { realPath: 'C:\\tmp\\AKTIF.md', stat: { dev: 416618326n, ino: inoB } }
    ),
    false,
    'Distinct 64-bit BigInt inodes MUST NOT be treated as the same physical file'
  );

  // Exact matching BigInt (dev, ino) on different paths (hardlink) MUST still be detected as same physical file
  assert.equal(
    samePhysicalFile(
      { realPath: 'C:\\tmp\\catatan.md', stat: { dev: 416618326n, ino: inoA } },
      { realPath: 'C:\\tmp\\hardlink.md', stat: { dev: 416618326n, ino: inoA } }
    ),
    true,
    'Identical 64-bit BigInt (dev, ino) MUST still detect hardlink'
  );

  // Unsafe Number inodes (> MAX_SAFE_INTEGER) must never falsely collide even if passed directly
  assert.equal(
    samePhysicalFile(
      { realPath: 'C:\\tmp\\catatan.md', stat: { dev: 416618326, ino: Number(inoA) } },
      { realPath: 'C:\\tmp\\AKTIF.md', stat: { dev: 416618326, ino: Number(inoB) } }
    ),
    false
  );

  // Real workspace check: resolveWorkspacePath must supply BigInt dev/ino and distinguish real files
  const dir = setupBoardWorkspace('**Batas** — Cek.', '**Riwayat** — ARSIP', '\n');
  try {
    const ws = openWorkspace({ dir, space: 'demo' });
    const resTopic = resolveWorkspacePath(ws, 'catatan.md', { mustExist: true, checkExtension: true });
    const resActive = resolveWorkspacePath(ws, 'AKTIF.md', { mustExist: true, checkExtension: true });
    assert.equal(typeof resTopic.stat.ino, 'bigint', 'resolveWorkspacePath stat.ino must be BigInt');
    assert.equal(typeof resTopic.stat.dev, 'bigint', 'resolveWorkspacePath stat.dev must be BigInt');
    assert.equal(samePhysicalFile(resTopic, resActive), false);
    assert.equal(samePhysicalFile(resTopic, resTopic), true);

    // Real hardlink control when OS permits fs.linkSync
    let hardlinkCreated = false;
    try {
      fs.linkSync(path.join(dir, 'catatan.md'), path.join(dir, 'catatan-hl.md'));
      hardlinkCreated = true;
    } catch {
      hardlinkCreated = false;
    }
    if (hardlinkCreated) {
      const resHl = resolveWorkspacePath(ws, 'catatan-hl.md', { mustExist: true, checkExtension: true });
      assert.equal(samePhysicalFile(resTopic, resHl), true);
      const hlFail = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'catatan-hl.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        ],
        { expectError: true }
      );
      assert.equal(hlFail.code, ERROR_CODES.ARGUMEN_TIDAK_SAH);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
