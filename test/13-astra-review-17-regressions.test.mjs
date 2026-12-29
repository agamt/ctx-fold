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

function makeTmpDir(prefix = 'ctx-fold-r17-') {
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

function setupR17Workspace(eol = '\n') {
  const dir = makeTmpDir();
  const header = `# Demo${eol}${eol}Ruang = demo · Revisi = 1${eol}${eol}`;
  fs.writeFileSync(
    path.join(dir, 'catatan.md'),
    `${header}## N2${eol}${eol}HOLD_VENDOR${eol}`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    `${header}**Batas** — Cek [N2](catatan.md#n2).${eol}**Rujukan** — [N2](catatan.md#n2)${eol}${eol}revisi 7 milik topik lain. Jangan ubah.${eol}`,
    'utf8'
  );
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  return dir;
}

// =========================================================================
// Review 17 P1: Full Recovery Hardening Matrix (both LF & CRLF)
// =========================================================================
test('Review 17 P1: recovery matrix rejects legacy v2 pre-written boards, tampered v3 boards, activeIntegrityFailed on initial boards, and invalid states while supporting valid v3 post-write recovery (LF & CRLF)', () => {
  for (const { label, eol } of [
    { label: 'LF', eol: '\n' },
    { label: 'CRLF', eol: '\r\n' },
  ]) {
    const validFinalBoard =
      `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
      `**Batas** — Cek [N2](catatan.md#n2). PENTING_101${eol}` +
      `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
      `revisi 7 milik topik lain. Jangan ubah.${eol}`;

    const corruptR15Board =
      `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
      `**Batas** — Cek [N2](catatan.md#n2). PENTING_101${eol}` +
      `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
      `revisi 2 milik topik lain. Jangan ubah.${eol}`;

    const missingBatasBoard =
      `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
      `**Batas** — Cek [N2](catatan.md#n2).${eol}` +
      `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
      `revisi 7 milik topik lain. Jangan ubah.${eol}`;

    const wrongRev3Board =
      `# Demo${eol}${eol}Ruang = demo · Revisi = 3${eol}${eol}` +
      `**Batas** — Cek [N2](catatan.md#n2). PENTING_101${eol}` +
      `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
      `revisi 7 milik topik lain. Jangan ubah.${eol}`;

    const cases = [
      {
        name: 'A1: legacy schemaVersion 2 corrupt board without activeIntegrityFailed',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, corruptR15Board, 'utf8');
          jInfo.data.schemaVersion = 2;
          delete jInfo.data.activePreWriteVerified;
          delete jInfo.data.activeBeforeLineCount;
          delete jInfo.data.activeGrewAtEnd;
          delete jInfo.data.activeUnchangedLinesDigest;
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'A2: schemaVersion 3 journal whose board was tampered on unrelated paragraph (revisi 7 -> 2)',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, corruptR15Board, 'utf8');
          // Even if expectedNewActiveVersion were rewritten to match corrupt board, unchanged-lines digest MUST catch it!
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'B1: activeIntegrityFailed=true while active board is STILL initial version (previousActiveVersion)',
        expectCommit: false,
        alsoTestIdenticalRetry: true,
        setup(_dir, jInfo) {
          jInfo.data.activeIntegrityFailed = true;
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'C1: activeIntegrityFailed=true with corrupt board matching expectedNewActiveVersion',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, corruptR15Board, 'utf8');
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          jInfo.data.activeIntegrityFailed = true;
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'C2: PENTING_101 missing from Batas',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, missingBatasBoard, 'utf8');
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'C3: active board revision 3 whereas target is 2',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, wrongRev3Board, 'utf8');
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'C4: journal already CONFLICT with activeIntegrityFailed=true',
        expectCommit: false,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, corruptR15Board, 'utf8');
          jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
          jInfo.data.status = 'CONFLICT';
          jInfo.data.activeIntegrityFailed = true;
          jInfo.data.conflictReason = 'PEMBARUAN_BAGIAN_AKTIF_TIDAK_TERVERIFIKASI';
          fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
        },
      },
      {
        name: 'D1: valid schemaVersion 3 post-write crash recovery (SUDAH_SELESAI_TERVERIFIKASI)',
        expectCommit: true,
        setup(dir, jInfo) {
          const aktPath = path.join(dir, 'AKTIF.md');
          fs.writeFileSync(aktPath, validFinalBoard, 'utf8');
          assert.equal(shaFile(aktPath), jInfo.data.expectedNewActiveVersion);
        },
      },
    ];

    for (const tc of cases) {
      const dir = setupR17Workspace(eol);
      try {
        const d1Args = [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--active-section', 'Batas', '--active-update', 'PENTING_101',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ];
        const intr = runCli(d1Args, {
          expectError: true,
          envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' },
        });
        assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

        const jInfo = readSingleJournal(dir);
        assert.equal(jInfo.data.schemaVersion, 3, 'New transaction journals must use schemaVersion 3');
        assert.equal(jInfo.data.activePreWriteVerified, true);
        assert.equal(typeof jInfo.data.activeUnchangedLinesDigest, 'string');

        tc.setup(dir, jInfo);

        const catShaBefore = shaFile(path.join(dir, 'catatan.md'));
        const aktShaBefore = shaFile(path.join(dir, 'AKTIF.md'));

        if (tc.expectCommit) {
          const res = runCli(['record', '--dir', dir, '--space', 'demo', '--recover']);
          assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI', `${label} ${tc.name}`);
          assert.equal(res.recovered[0].action, 'SUDAH_SELESAI_TERVERIFIKASI', `${label} ${tc.name}`);
          const jAfter = JSON.parse(fs.readFileSync(jInfo.file, 'utf8'));
          assert.equal(jAfter.status, 'COMMITTED', `${label} ${tc.name}`);
          assert.equal(jAfter.steps.topic, 'DONE');
          assert.equal(jAfter.steps.active, 'DONE');
          assert.equal(shaFile(path.join(dir, 'catatan.md')), catShaBefore);
          assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktShaBefore);
        } else {
          const fail = runCli(['record', '--dir', dir, '--space', 'demo', '--recover'], {
            expectError: true,
          });
          assert.equal(fail.code, ERROR_CODES.KONFLIK_PEMULIHAN, `${label} ${tc.name}`);
          const jAfter = JSON.parse(fs.readFileSync(jInfo.file, 'utf8'));
          assert.equal(jAfter.status, 'CONFLICT', `${label} ${tc.name} journal must be CONFLICT`);
          assert.equal(shaFile(path.join(dir, 'catatan.md')), catShaBefore, `${label} ${tc.name} topic untouched`);
          assert.equal(shaFile(path.join(dir, 'AKTIF.md')), aktShaBefore, `${label} ${tc.name} active untouched`);
        }

        // Also test identical retry path (`record --id D1 ...`) on B1 in a fresh workspace!
        if (tc.alsoTestIdenticalRetry) {
          const dirRetry = setupR17Workspace(eol);
          try {
            const intr2 = runCli(
              [
                'record', '--dir', dirRetry, '--space', 'demo',
                '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
                '--statement', 'KEPUTUSAN_101', '--source', 'S1',
                '--active-section', 'Batas', '--active-update', 'PENTING_101',
                '--expected-topic-revision', '1', '--expected-active-revision', '1',
              ],
              { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
            );
            assert.equal(intr2.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
            const j2 = readSingleJournal(dirRetry);
            j2.data.activeIntegrityFailed = true;
            fs.writeFileSync(j2.file, JSON.stringify(j2.data, null, 2) + '\n', 'utf8');

            const cBefore = shaFile(path.join(dirRetry, 'catatan.md'));
            const aBefore = shaFile(path.join(dirRetry, 'AKTIF.md'));
            const retryFail = runCli(
              [
                'record', '--dir', dirRetry, '--space', 'demo',
                '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
                '--statement', 'KEPUTUSAN_101', '--source', 'S1',
                '--active-section', 'Batas', '--active-update', 'PENTING_101',
                '--expected-topic-revision', '1', '--expected-active-revision', '1',
              ],
              { expectError: true }
            );
            assert.equal(retryFail.code, ERROR_CODES.KONFLIK_PEMULIHAN, `${label} B1 identical retry`);
            const j2After = JSON.parse(fs.readFileSync(j2.file, 'utf8'));
            assert.equal(j2After.status, 'CONFLICT');
            assert.equal(shaFile(path.join(dirRetry, 'catatan.md')), cBefore);
            assert.equal(shaFile(path.join(dirRetry, 'AKTIF.md')), aBefore);
          } finally {
            fs.rmSync(dirRetry, { recursive: true, force: true });
          }
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Also verify no-active-update branch: valid post-write recovery succeeds AND missing marker rejects
    const dirNoUpdValid = setupR17Workspace(eol);
    try {
      const intr = runCli(
        [
          'record', '--dir', dirNoUpdValid, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ],
        { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
      );
      assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
      const jInfo = readSingleJournal(dirNoUpdValid);
      const expectedNoUpdBoard =
        `# Demo${eol}${eol}Ruang = demo · Revisi = 2${eol}${eol}` +
        `**Batas** — Cek [N2](catatan.md#n2).${eol}` +
        `**Rujukan** — [N2](catatan.md#n2)${eol}${eol}` +
        `revisi 7 milik topik lain. Jangan ubah.${eol}${eol}` +
        `**Pembaruan terakhir** — D1 pada catatan.md revisi 2.${eol}`;
      fs.writeFileSync(path.join(dirNoUpdValid, 'AKTIF.md'), expectedNoUpdBoard, 'utf8');
      assert.equal(shaFile(path.join(dirNoUpdValid, 'AKTIF.md')), jInfo.data.expectedNewActiveVersion);
      const recOk = runCli(['record', '--dir', dirNoUpdValid, '--space', 'demo', '--recover']);
      assert.equal(recOk.status, 'DIPULIHKAN_DARI_INTERUPSI', `${label} no-update valid post-write recovery`);
      assert.equal(recOk.recovered[0].action, 'SUDAH_SELESAI_TERVERIFIKASI');
    } finally {
      fs.rmSync(dirNoUpdValid, { recursive: true, force: true });
    }

    const dirNoUpdBad = setupR17Workspace(eol);
    try {
      const intr = runCli(
        [
          'record', '--dir', dirNoUpdBad, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
        ],
        { expectError: true, envExtra: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
      );
      assert.equal(intr.code, ERROR_CODES.TRANSAKSI_TERTUNDA);
      const jInfo = readSingleJournal(dirNoUpdBad);
      const aktPath = path.join(dirNoUpdBad, 'AKTIF.md');
      fs.writeFileSync(aktPath, missingBatasBoard, 'utf8');
      jInfo.data.expectedNewActiveVersion = shaFile(aktPath);
      fs.writeFileSync(jInfo.file, JSON.stringify(jInfo.data, null, 2) + '\n', 'utf8');
      const recFail = runCli(['record', '--dir', dirNoUpdBad, '--space', 'demo', '--recover'], {
        expectError: true,
      });
      assert.equal(recFail.code, ERROR_CODES.KONFLIK_PEMULIHAN, `${label} no-update missing ref/marker rejected`);
      assert.equal(JSON.parse(fs.readFileSync(jInfo.file, 'utf8')).status, 'CONFLICT');
    } finally {
      fs.rmSync(dirNoUpdBad, { recursive: true, force: true });
    }
  }
});
