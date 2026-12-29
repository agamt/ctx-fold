import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES,
  initWorkspace,
  opFold,
  opPurge,
  opRestore,
  opUnfold,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ctx-fold.mjs');

function makeTempDir(prefix = 'ctx-fold-t2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { expectFail = false } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
    });
    if (expectFail) assert.fail(`Expected CLI failure for args: ${args.join(' ')}`);
    return JSON.parse(out);
  } catch (err) {
    if (!expectFail) throw err;
    return JSON.parse(err.stdout || '{}');
  }
}

test('fold respects archive policy: read permission does NOT imply archive permission', () => {
  const dir = makeTempDir();
  try {
    initWorkspace({ dir, space: 'no-archive', allowArchive: false });
    fs.writeFileSync(path.join(dir, 'log.txt'), 'baris 1\nbaris 2\n', 'utf8');

    // Fold without --archive succeeds (SOURCE_ONLY)
    const mapOnly = opFold({ dir, space: 'no-archive', path: 'log.txt', archive: false });
    assert.equal(mapOnly.ok, true);
    assert.equal(mapOnly.archived, false);
    assert.equal(mapOnly.versionAvailable, 'SOURCE_ONLY');

    // Fold WITH --archive rejected
    assert.throws(
      () => opFold({ dir, space: 'no-archive', path: 'log.txt', archive: true }),
      (err) => err.code === ERROR_CODES.ARSIP_DITOLAK
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-process fold, unfold, and byte-exact restore preserve BOM, CRLF, LF, emoji, and no-trailing-newline', () => {
  const dir = makeTempDir();
  try {
    runCli(['init', '--dir', dir, '--space', 'proc-test', '--allow-archive']);

    const lines = Array.from({ length: 121 }, (_, i) =>
      i === 60
        ? 'T41 · ERROR · Respons terlambat setelah 30 detik.'
        : `T41 · Langkah ${i + 1} selesai.`
    );
    const originalBuf = Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
    const logPath = path.join(dir, 'run-t41.log');
    fs.writeFileSync(logPath, originalBuf);

    // Subprocess 1: fold with --archive
    const folded = runCli([
      'fold',
      '--dir',
      dir,
      '--space',
      'proc-test',
      '--path',
      'run-t41.log',
      '--archive',
    ]);
    assert.equal(folded.ok, true);
    assert.deepEqual(folded.errorLines, [61]);
    assert.equal(folded.lines, 121);
    assert.equal(folded.encoding.hasBom, true);
    assert.equal(folded.encoding.eol, 'CRLF');
    assert.equal(folded.encoding.endsWithNewline, false);
    assert.equal(folded.sourceModified, false);
    assert.equal(folded.archived, true);
    // Original source untouched
    assert.deepEqual(fs.readFileSync(logPath), originalBuf);

    // Delete original source to prove true cross-process persistence!
    fs.unlinkSync(logPath);

    // Subprocess 2: unfold lines 60-62 across processes
    const snippet = runCli([
      'unfold',
      '--dir',
      dir,
      '--space',
      'proc-test',
      '--version',
      folded.version,
      '--lines',
      '60-62',
    ]);
    assert.equal(snippet.ok, true);
    assert.equal(snippet.sourceOrigin, 'archive');
    assert.ok(snippet.content.includes('T41 · ERROR · Respons terlambat setelah 30 detik.'));

    // Subprocess 3: unfold --raw every line in chunks & concat matches exact original bytes
    const rawPart1 = execFileSync(
      process.execPath,
      [CLI_PATH, 'unfold', '--dir', dir, '--space', 'proc-test', '--version', folded.version, '--lines', '1-60', '--max-bytes', '65536', '--raw']
    );
    const rawPart2 = execFileSync(
      process.execPath,
      [CLI_PATH, 'unfold', '--dir', dir, '--space', 'proc-test', '--version', folded.version, '--lines', '61-121', '--max-bytes', '65536', '--raw']
    );
    assert.deepEqual(Buffer.concat([rawPart1, rawPart2]), originalBuf);

    // Subprocess 4: restore to a new path
    const restored = runCli([
      'restore',
      '--dir',
      dir,
      '--space',
      'proc-test',
      '--version',
      folded.version,
      '--to',
      'pulih/run-t41-restored.log',
    ]);
    assert.equal(restored.ok, true);
    assert.equal(restored.verified, true);
    assert.equal(restored.preWriteSha256, folded.version);
    assert.equal(restored.postWriteSha256, folded.version);
    assert.deepEqual(
      fs.readFileSync(path.join(dir, 'pulih', 'run-t41-restored.log')),
      originalBuf
    );

    // Subprocess 5: restore to existing path MUST fail with TUJUAN_SUDAH_ADA
    const dupRestore = runCli(
      [
        'restore',
        '--dir',
        dir,
        '--space',
        'proc-test',
        '--version',
        folded.version,
        '--to',
        'pulih/run-t41-restored.log',
      ],
      { expectFail: true }
    );
    assert.equal(dupRestore.ok, false);
    assert.equal(dupRestore.code, ERROR_CODES.TUJUAN_SUDAH_ADA);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing version, corrupted archive copy, revoked access, edge-case buffers, and purge', () => {
  const dir = makeTempDir();
  try {
    initWorkspace({ dir, space: 'edge-archive', allowArchive: true });

    // Edge-case buffers: empty, single LF, BOM+emoji+CRLF, trailing LF
    const samples = [
      ['empty.txt', Buffer.from('')],
      ['single-lf.txt', Buffer.from('\n')],
      ['bom-emoji.txt', Buffer.from('\uFEFFpagi 🌤\r\n\r\nakhir', 'utf8')],
      ['trailing-lf.txt', Buffer.from('a\nb\n', 'utf8')],
    ];

    for (const [name, buf] of samples) {
      fs.writeFileSync(path.join(dir, name), buf);
      const f = opFold({ dir, space: 'edge-archive', path: name, archive: true });
      const r = opRestore({
        dir,
        space: 'edge-archive',
        version: f.version,
        to: `restored-${name}`,
      });
      assert.equal(r.verified, true);
      assert.deepEqual(fs.readFileSync(path.join(dir, `restored-${name}`)), buf);
    }

    // Missing version -> VERSI_HILANG
    const fakeHash = '0'.repeat(64);
    assert.throws(
      () => opUnfold({ dir, space: 'edge-archive', version: fakeHash }),
      (err) => err.code === ERROR_CODES.VERSI_HILANG
    );
    assert.throws(
      () => opRestore({ dir, space: 'edge-archive', version: fakeHash, to: 'missing.txt' }),
      (err) => err.code === ERROR_CODES.VERSI_HILANG
    );

    // Corrupted archive copy -> SALINAN_RUSAK on BOTH unfold and restore!
    const targetFile = path.join(dir, 'corrupt-me.txt');
    fs.writeFileSync(targetFile, 'isi asli penting\n', 'utf8');
    const folded = opFold({ dir, space: 'edge-archive', path: 'corrupt-me.txt', archive: true });
    const binPath = path.join(dir, '.ctx-fold', 'archive', `${folded.version}.bin`);
    const tampered = fs.readFileSync(binPath);
    tampered[0] ^= 1;
    fs.writeFileSync(binPath, tampered);

    assert.throws(
      () => opUnfold({ dir, space: 'edge-archive', version: folded.version }),
      (err) => err.code === ERROR_CODES.SALINAN_RUSAK
    );
    assert.throws(
      () => opRestore({ dir, space: 'edge-archive', version: folded.version, to: 'should-not-exist.txt' }),
      (err) => err.code === ERROR_CODES.SALINAN_RUSAK
    );
    assert.equal(fs.existsSync(path.join(dir, 'should-not-exist.txt')), false);

    // Access revocation blocks unfold & restore of previously archived file
    fs.writeFileSync(path.join(dir, 'secret-later.md'), 'rahasia baru\n', 'utf8');
    const fSec = opFold({ dir, space: 'edge-archive', path: 'secret-later.md', archive: true });
    initWorkspace({
      dir,
      space: 'edge-archive',
      allowArchive: true,
      deniedPaths: ['secret-later.md'],
      overwrite: true,
    });
    assert.throws(
      () => opUnfold({ dir, space: 'edge-archive', version: fSec.version }),
      (err) => err.code === ERROR_CODES.AKSES_DITOLAK
    );
    assert.throws(
      () => opRestore({ dir, space: 'edge-archive', version: fSec.version, to: 'leak-copy.md' }),
      (err) => err.code === ERROR_CODES.AKSES_DITOLAK
    );

    // Purge removes derived archive & map without touching user source
    fs.writeFileSync(path.join(dir, 'purge-me.md'), 'hapus salinan turunan saja\n', 'utf8');
    const fPurge = opFold({ dir, space: 'edge-archive', path: 'purge-me.md', archive: true });
    const purged = opPurge({ dir, space: 'edge-archive', version: fPurge.version });
    assert.equal(purged.ok, true);
    assert.equal(purged.sourceFilesTouched, false);
    assert.equal(fs.existsSync(path.join(dir, 'purge-me.md')), true);
    fs.unlinkSync(path.join(dir, 'purge-me.md'));
    assert.throws(
      () => opUnfold({ dir, space: 'edge-archive', version: fPurge.version }),
      (err) => err.code === ERROR_CODES.VERSI_HILANG
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
