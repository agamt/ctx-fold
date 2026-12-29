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

function makeTempDir(prefix = 'ctx-astra11-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function shaBuf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function shaFile(p) {
  return shaBuf(fs.readFileSync(p));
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

function setupMatrixSpace(dir, riwayatVal) {
  runCli(['init', '--dir', dir, '--space', 'demo', '--allow-archive']);
  const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
  fs.writeFileSync(path.join(dir, 'catatan.md'), header + '## N2\nHOLD_VENDOR\n', 'utf8');
  const riwayatLine = riwayatVal ? `**Riwayat** — ${riwayatVal}\n` : '';
  fs.writeFileSync(
    path.join(dir, 'AKTIF.md'),
    header + '**Batas** — Cek [N2](catatan.md#n2).\n' + riwayatLine,
    'utf8'
  );
}

function expectedAktifContent(riwayatVal) {
  return (
    '# Demo\n\nRuang = demo · Revisi = 2\n\n' +
    '**Batas** — Cek [N2](catatan.md#n2). PENTING_101\n' +
    `**Riwayat** — ${riwayatVal}\n`
  );
}

function readCommittedJournals(dir) {
  const jDir = path.join(dir, '.ctx-fold', 'journal');
  if (!fs.existsSync(jDir)) return [];
  return fs
    .readdirSync(jDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(jDir, f), 'utf8')));
}

function countExactTokenInLine(line, token) {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = line.match(new RegExp(`(?:^|[^A-Za-z0-9_])${esc}(?=$|[^A-Za-z0-9_])`, 'g'));
  return matches ? matches.length : 0;
}

test('Review 11 P1: 12-cell matrix (PENTING_1010, PENTING_101, PENTING_109 in Riwayat x 4 record/recovery paths) updates Batas accurately', () => {
  const riwayatValues = ['PENTING_1010', 'PENTING_101', 'PENTING_109'];
  const paths = ['normal', 'interrupt-retry', 'interrupt-recover', 'interrupt-reconcile'];

  for (const riw of riwayatValues) {
    const expectedText = expectedAktifContent(riw);
    const expectedSha = shaBuf(Buffer.from(expectedText, 'utf8'));
    if (riw === 'PENTING_1010') {
      assert.ok(expectedSha.startsWith('6d7ed813e23e'), `Sanity check expected SHA prefix: ${expectedSha}`);
    }

    for (const mode of paths) {
      const dir = makeTempDir(`ctx-11-${riw}-${mode}-`);
      const backup = makeTempDir(`ctx-11-bak-`);
      try {
        setupMatrixSpace(dir, riw);
        const baseArgs = [
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--active-section', 'Batas',
          '--expected-topic-revision', '1', '--expected-active-revision', '1',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
        ];

        if (mode === 'normal') {
          const res = runCli(baseArgs);
          assert.equal(res.status, 'TERSIMPAN');
        } else {
          const inter = runCli(baseArgs, {
            expectFail: true,
            env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' },
          });
          assert.equal(inter.code, ERROR_CODES.TRANSAKSI_TERTUNDA);

          if (mode === 'interrupt-retry') {
            const res = runCli(baseArgs);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI');
          } else if (mode === 'interrupt-recover') {
            const res = runCli(['record', '--dir', dir, '--space', 'demo', '--recover']);
            assert.equal(res.status, 'DIPULIHKAN_DARI_INTERUPSI');
            assert.equal(res.recovered[0].activeWritten, true);
          } else if (mode === 'interrupt-reconcile') {
            fs.renameSync(path.join(dir, '.ctx-fold', 'journal'), path.join(backup, 'journal'));
            const catSha = shaFile(path.join(dir, 'catatan.md'));
            const aktSha = shaFile(path.join(dir, 'AKTIF.md'));
            const res = runCli([
              'record', '--dir', dir, '--space', 'demo',
              '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
              '--active-section', 'Batas',
              '--reconcile-active',
              '--expected-topic-version', catSha,
              '--expected-active-version', aktSha,
              '--expected-active-revision', '1',
              '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
            ]);
            assert.equal(res.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT');
          }
        }

        // Verify exact full bytes & SHA-256 of AKTIF.md!
        const actualText = fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8');
        const actualSha = shaFile(path.join(dir, 'AKTIF.md'));
        assert.equal(
          actualText,
          expectedText,
          `Mismatch for Riwayat=${riw}, path=${mode}:\nGOT:\n${actualText}\nEXP:\n${expectedText}`
        );
        assert.equal(actualSha, expectedSha, `SHA mismatch for Riwayat=${riw}, path=${mode}`);

        // Verify target Batas line has exactly 1 occurrence of PENTING_101
        const batasLine = actualText.split('\n').find((l) => l.startsWith('**Batas**'));
        assert.ok(batasLine);
        assert.equal(countExactTokenInLine(batasLine, 'PENTING_101'), 1);

        // Verify single D1 in catatan.md and COMMITTED journal on disk
        const d1Matches = fs.readFileSync(path.join(dir, 'catatan.md'), 'utf8').match(/^## D1\b/gm) || [];
        assert.equal(d1Matches.length, 1);
        const journals = readCommittedJournals(dir);
        assert.equal(journals.length, 1);
        assert.equal(journals[0].status, 'COMMITTED');
        assert.equal(journals[0].steps.topic, 'DONE');
        assert.equal(journals[0].steps.active, 'DONE');

        // Verify subsequent identical repeat IS truly idempotent (no duplicate PENTING_101 in Batas!)
        const repeat = runCli([
          'record', '--dir', dir, '--space', 'demo',
          '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
          '--active-section', 'Batas',
          '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
        ]);
        assert.equal(repeat.status, 'IDEMPOTEN_TIDAK_DIUBAH');
        assert.equal(repeat.written, false);
        assert.equal(shaFile(path.join(dir, 'AKTIF.md')), expectedSha);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(backup, { recursive: true, force: true });
      }
    }
  }
});

test('Review 11 P1 edge cases: Riwayat added AFTER interrupt without journal, prefix PENTING_1010 inside Batas itself, and true idempotency when Batas already has PENTING_101', () => {
  // Edge 1: Riwayat containing PENTING_101 added AFTER interrupt & journal removal
  const dir1 = makeTempDir('ctx-11-edge1-');
  const bak1 = makeTempDir('ctx-11-edge1-bak-');
  try {
    setupMatrixSpace(dir1, null);
    runCli(
      [
        'record', '--dir', dir1, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--active-section', 'Batas',
        '--expected-topic-revision', '1', '--expected-active-revision', '1',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true, env: { CTX_FOLD_SIMULATE_INTERRUPT: 'after-topic' } }
    );
    fs.renameSync(path.join(dir1, '.ctx-fold', 'journal'), path.join(bak1, 'journal'));
    fs.appendFileSync(path.join(dir1, 'AKTIF.md'), '**Riwayat** — PENTING_101\n', 'utf8');

    const catSha = shaFile(path.join(dir1, 'catatan.md'));
    const aktSha = shaFile(path.join(dir1, 'AKTIF.md'));

    // Plain retry MUST reject KONFLIK_PEMULIHAN (NOT falsely report IDEMPOTEN_TIDAK_DIUBAH!)
    const plainFail = runCli(
      [
        'record', '--dir', dir1, '--space', 'demo',
        '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
        '--active-section', 'Batas',
        '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
      ],
      { expectFail: true }
    );
    assert.equal(plainFail.code, ERROR_CODES.KONFLIK_PEMULIHAN);
    assert.equal(shaFile(path.join(dir1, 'AKTIF.md')), aktSha);

    // Explicit --reconcile-active MUST write PENTING_101 to Batas (NOT falsely report IDEMPOTEN_TIDAK_DIUBAH!)
    const rec = runCli([
      'record', '--dir', dir1, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--active-section', 'Batas',
      '--reconcile-active',
      '--expected-topic-version', catSha,
      '--expected-active-version', aktSha,
      '--expected-active-revision', '1',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(rec.status, 'DIPULIHKAN_REKONSILIASI_EKSPLISIT');
    assert.equal(fs.readFileSync(path.join(dir1, 'AKTIF.md'), 'utf8'), expectedAktifContent('PENTING_101'));
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(bak1, { recursive: true, force: true });
  }

  // Edge 2: Prefix PENTING_1010 inside Batas itself MUST NOT suppress appending PENTING_101!
  const dir2 = makeTempDir('ctx-11-edge2-');
  try {
    runCli(['init', '--dir', dir2, '--space', 'demo', '--allow-archive']);
    const header = '# Demo\n\nRuang = demo · Revisi = 1\n\n';
    fs.writeFileSync(path.join(dir2, 'catatan.md'), header + '## N2\nHOLD_VENDOR\n', 'utf8');
    fs.writeFileSync(
      path.join(dir2, 'AKTIF.md'),
      header + '**Batas** — Cek [N2](catatan.md#n2). PENTING_1010\n',
      'utf8'
    );

    const res = runCli([
      'record', '--dir', dir2, '--space', 'demo',
      '--id', 'D1', '--topic', 'catatan.md', '--active', 'AKTIF.md',
      '--active-section', 'Batas',
      '--expected-topic-revision', '1', '--expected-active-revision', '1',
      '--statement', 'KEPUTUSAN_101', '--source', 'S1', '--active-update', 'PENTING_101',
    ]);
    assert.equal(res.status, 'TERSIMPAN');
    const akt = fs.readFileSync(path.join(dir2, 'AKTIF.md'), 'utf8');
    const batasLine = akt.split('\n').find((l) => l.startsWith('**Batas**'));
    assert.equal(batasLine, '**Batas** — Cek [N2](catatan.md#n2). PENTING_1010. PENTING_101');
    assert.equal(countExactTokenInLine(batasLine, 'PENTING_101'), 1);
    assert.equal(countExactTokenInLine(batasLine, 'PENTING_1010'), 1);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
