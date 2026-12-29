import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '../src/errors.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'ctx-fold.mjs');

function makeTmpDir(prefix = 'ctx-fold-r15-') {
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

function readSingleJournal(dir) {
  const jDir = path.join(dir, '.ctx-fold', 'journal');
  const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, `Expected 1 journal file, found ${files.length}`);
  return {
    file: path.join(jDir, files[0]),
    data: JSON.parse(fs.readFileSync(path.join(jDir, files[0]), 'utf8')),
  };
}

function setupR15Workspace({ eol = '\n', rujukanLine = '**Rujukan** — [N2](catatan.md#n2)', trailingPara = 'revisi 7 milik topik lain. Jangan ubah.' } = {}) {
  const dir = makeTmpDir();
  const header = `# Demo${eol}${eol}Ruang = demo · Revisi = 1${eol}${eol}`;
  fs.writeFileSync(
    path.join(dir, 'catatan.md'),
    `${header}## N2${eol}${eol}HOLD_VENDOR${eol}`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    `${header}**Batas** — Cek [N2](catatan.md#n2).${eol}${rujukanLine}${eol}${eol}${trailingPara}${eol}`,
    'utf8'
  );
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  return dir;
}

// =========================================================================
// Review 15 P1: Cross-paragraph `revisi 7` isolation across all paths (LF & CRLF) + inline controls
// =========================================================================
test('Review 15 P1: topic revision replacement stays strictly on the same physical line across LF & CRLF (all 5 paths + inline controls)', () => {
  const eolCases = [
    { label: 'LF', eol: '\n' },
    { label: 'CRLF', eol: '\r\n' },
  ];

  for (const { label, eol } of eolCases) {
    const trailingPara = 'revisi 7 milik topik lain. Jangan ubah.';
    const expectedWithUpdate =
      `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
      `**Batas** — Cek [N2](catatan.md#n2). PENTING_101${eol}` +
      `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}${trailingPara}${eol}`;

    // Paths 1-4: normal, ulang, recover, rekonsiliasi WITH --active-update PENTING_101
    for (const mode of ['normal', 'ulang', 'recover', 'rekonsiliasi']) {
      const dir = setupR15Workspace({ eol, trailingPara });
      const backupDir = makeTmpDir('ctx-fold-r15-jbak-');
      try {
        const d1Args = [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', 'PENTING_101',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ];

        if (mode === 'normal') {
          const res = runCli(d1Args);
          assert.equal(res.status, 'TERSIMPAN', `${label} [normal]`);
        } else {
          const aktifBefore = shaFile(path.join(dir, 'AKTIF.md'));
          const intr = runCli(d1Args, {
            expectError: true,
            envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' },
          });
          assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA, `${label} [${mode}] interrupt`);
          assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktifBefore);

          const pending = readSingleJournal(dir);
          assert.equal(pending.data.status, 'IN_PROGRESS');
          assert.equal(pending.data.steps.topic, 'DONE');
          assert.equal(pending.data.steps.active, 'PENDING');

          if (mode === 'ulang') {
            const res = runCli(d1Args);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI', `${label} [ulang]`);
            assert.equal(res.transactionId, pending.data.txId);
          } else if (mode === 'recover') {
            const res = runCli(['record', '--dir', dir, '--space', 'demo', '--recover']);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI', `${label} [recover]`);
            assert.equal(res.recovered[0].txId, pending.data.txId);
          } else {
            fs.renameSync(path.join(dir, '.ctx-fold', 'journal'), path.join(backupDir, 'journal'));
            const tSha = shaFile(path.join(dir, 'catatan.md'));
            const aSha = shaFile(path.join(dir, 'AKTIF.md'));
            const plainFail = runCli(
              [
                'record', '--dir', dir, '--space', 'demo',
                '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
                '--statement', 'KEPUTUSAN_101', '--source', 'S1',
                '--active-section', 'Batas', '--active-update', 'PENTING_101',
              ],
              { expectError: true }
            );
            assert.equal(plainFail.code, ERROR_CODES.KONFLIK_PEMULIHAN);
            assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aSha);

            const rec = runCli([
              'record', '--dir', dir, '--space', 'demo',
              '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
              '--statement', 'KEPUTUSAN_101', '--source', 'S1',
              '--active-section', 'Batas', '--active-update', 'PENTING_101',
              '--expected-active-revision', '1',
              '--expected-topic-version', tSha,
              '--expected-active-version', aSha,
              '--reconcile-active',
            ]);
            assert.equal(rec.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT', `${label} [rekonsiliasi]`);
          }
        }

        assert.equal(
          fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'),
          expectedWithUpdate,
          `${label} [${mode}] exact AKTIF.md (revisi 7 MUST stay untouched)`
        );
        const j = readSingleJournal(dir);
        assert.equal(j.data.status, 'COMMITTED');
        assert.equal(j.data.steps.topic, 'DONE');
        assert.equal(j.data.steps.active, 'DONE');

        // Identical repeat is pure IDEMPOTEN_TIDAK_DIUBAH
        const repeat = runCli([
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', 'PENTING_101',
        ]);
        assert.equal(repeat.status, 'IDEMPOTEN_TIDAK_DIUBAH');
        assert.equal(fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8'), expectedWithUpdate);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }

    // Path 5: Normal WITHOUT --active-update
    const dirNoUpd = setupR15Workspace({ eol, trailingPara });
    try {
      const res = runCli([
        'record', '--dir', dirNoUpd, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ]);
      assert.equal(res.status, 'TERSIMPAN', `${label} [no-update]`);
      const expectedNoUpd =
        `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
        `**Batas** — Cek [N2](catatan.md#n2).${eol}` +
        `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
        `${trailingPara}${eol}${eol}` +
        `**Pembaruan terakhir** — D1 pada catatan.md revisi 2.${eol}`;
      assert.equal(
        fs.readFileSync(path.join(dirNoUpd, 'AKTIF.md'), 'utf8'),
        expectedNoUpd,
        `${label} [no-update] exact AKTIF.md (revisi 7 MUST stay untouched)`
      );
    } finally {
      fs.rmSync(dirNoUpd, { recursive: true, force: true });
    }

    // Path 5b: No-journal check without --active-update must NOT match cross-paragraph `revisi 2`
    const dirNoJ = setupR15Workspace({ eol, trailingPara: 'revisi 2 milik topik lain. Jangan ubah.' });
    try {
      const intr = runCli(
        [
          'record', '--dir', dirNoJ, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ],
        { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
      );
      assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
      fs.rmSync(path.join(dirNoJ, '.ctx-fold', 'journal'), { recursive: true, force: true });
      const aktBefore = shaFile(path.join(dirNoJ, 'AKTIF.md'));
      const failNoJ = runCli(
        [
          'record', '--dir', dirNoJ, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        ],
        { expectError: true }
      );
      assert.equal(
        failNoJ.code,
        ERROR_CODES.KONFLIK_PEMULIHAN,
        `${label} cross-paragraph 'revisi 2' must NOT trigger false idempotency`
      );
      assert.equal(shaFile(path.join(dirNoJ, 'AKTIF.md')), aktBefore);
    } finally {
      fs.rmSync(dirNoJ, { recursive: true, force: true });
    }

    // Path 6: Positive inline control (`**Rujukan** — [N2](catatan.md#n2) revisi 1.` + other topic on same line & separate paragraph)
    const dirCtrl = setupR15Workspace({
      eol,
      rujukanLine: '**Rujukan** — [N2](catatan.md#n2) revisi 1. [L1](lain.md#l1) revisi 7.',
      trailingPara,
    });
    try {
      const res = runCli([
        'record', '--dir', dirCtrl, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1',
        '--active-section', 'Batas', '--active-update', 'PENTING_101',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
      ]);
      assert.equal(res.status, 'TERSIMPAN', `${label} [inline-control]`);
      const expectedCtrl =
        `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
        `**Batas** — Cek [N2](catatan.md#n2). PENTING_101${eol}` +
        `**Rujukan** — [N2](catatan.md#n2) revisi 2. [L1](lain.md#l1) revisi 7.${eol}${eol}` +
        `${trailingPara}${eol}`;
      assert.equal(
        fs.readFileSync(path.join(dirCtrl, 'AKTIF.md'), 'utf8'),
        expectedCtrl,
        `${label} [inline-control] bumps same-line catatan.md ref ONLY`
      );
    } finally {
      fs.rmSync(dirCtrl, { recursive: true, force: true });
    }
  }
});

// =========================================================================
// Review 15 Defense-in-Depth: --recover MUST NOT commit integrity-failed or invalid-content journals
// =========================================================================
test('Review 15 defense-in-depth: --recover refuses to COMMIT a transaction with activeIntegrityFailed or missing target statement even when active SHA matches expectedNewActiveVersion', () => {
  for (const variant of ['integrity-flag', 'missing-statement']) {
    const dir = setupR15Workspace({ eol: '\n' });
    try {
      const intr = runCli(
        [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', 'PENTING_101',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ],
        { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
      );
      assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

      const jInfo = readSingleJournal(dir);
      const aktPath = path.join(dir, 'AKTIF.md');

      if (variant === 'integrity-flag') {
        // Simulate a board matching expectedNewActiveVersion, but journal marked activeIntegrityFailed
        const tamperedBoard =
          '# Demo\n\nRuang = demo · Revisi = 2\n\n**Batas** — Cek [N2](catatan.md#n2). PENTING_101\n**Rujukan** — [N2](catatan.md#n2)\n\nrevisi 2 milik topik lain. Jangan ubah.\n';
        fs.writeFileSync(aktPath, tamperedBoard, 'utf8');
        jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
        jInfo.data.activeIntegrityFailed = true;
        fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
      } else {
        // Simulate a board matching expectedNewActiveVersion, but target section does NOT contain PENTING_101
        const badBoard =
          '# Demo\n\nRuang = demo · Revisi = 2\n\n**Batas** — Cek [N2](catatan.md#n2).\n**Rujukan** — [N2](catatan.md#n2)\n\nrevisi 7 milik topik lain. Jangan ubah.\n';
        fs.writeFileSync(aktPath, badBoard, 'utf8');
        jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
        fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
      }

      const recFail = runCli(['record', '--dir', dir, '--space', 'demo', '--recover'], {
        expectError: true,
      });
      assert.equal(
        recFail.code,
        ERROR_CODES.KONFLIK_PEMULIHAN,
        `${variant}: --recover MUST reject instead of committing`
      );
      const jAfter = JSON.parse(fs.readFileSync(jInfo.file, 'utf8'));
      assert.equal(jAfter.status, 'CONFLICT', `${variant}: journal MUST become CONFLICT, never COMMITTED`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
