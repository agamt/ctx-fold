import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ERROR_CODES,
  initWorkspace,
  opFind,
  opFold,
  opRead,
  opRestore,
} from '../src/index.mjs';

function makeTempDir(prefix = 'ctx-fold-t1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('init, workspace identity enforcement, and direct short read', () => {
  const dir = makeTempDir();
  try {
    // Reading before init fails cleanly
    assert.throws(
      () => opRead({ dir, space: 'ruang-a', path: 'AKTIF.md' }),
      (err) => err.code === ERROR_CODES.RUANG_BELUM_DIINISIALISASI
    );

    const initRes = initWorkspace({ dir, space: 'ruang-a' });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.space, 'ruang-a');
    assert.equal(initRes.config.allowArchive, false);

    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Papan\n\nRuang = ruang-a · Revisi = 2\n\n**Tujuan** — Uji baca langsung.\n',
      'utf8'
    );

    // Wrong workspace ID rejected
    assert.throws(
      () => opRead({ dir, space: 'ruang-b', path: 'AKTIF.md' }),
      (err) => err.code === ERROR_CODES.RUANG_TIDAK_COCOK
    );

    // Direct short source read succeeds in 1 call
    const res = opRead({ dir, space: 'ruang-a', path: 'AKTIF.md' });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'OK');
    assert.equal(res.revision, 2);
    assert.equal(res.truncated, false);
    assert.equal(res.continuation, null);
    assert.match(res.version, /^[a-f0-9]{64}$/);
    assert.ok(res.size.outputBytes > 0);
    assert.ok(res.size.diskBytesRead > 0);

    // Expected version match succeeds
    const resMatch = opRead({
      dir,
      space: 'ruang-a',
      path: 'AKTIF.md',
      expectedVersion: res.version,
      expectedRevision: 2,
    });
    assert.equal(resMatch.ok, true);

    // Modify file -> expectedVersion triggers VERSI_BERUBAH without returning stale quote as OK
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Papan\n\nRuang = ruang-a · Revisi = 3\n\n**Tujuan** — Diubah.\n',
      'utf8'
    );
    const resStale = opRead({
      dir,
      space: 'ruang-a',
      path: 'AKTIF.md',
      expectedVersion: res.version,
    });
    assert.equal(resStale.ok, false);
    assert.equal(resStale.status, ERROR_CODES.VERSI_BERUBAH);
    assert.equal(resStale.content, undefined);
    assert.notEqual(resStale.version, res.version);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read supports headings (ignoring code fences), 1-based inclusive lines, and UTF-8 safe byte-window continuation', () => {
  const dir = makeTempDir();
  try {
    initWorkspace({ dir, space: 'utf8-space' });
    const doc = [
      '# Judul Utama',
      '',
      'Ruang = utf8-space · Revisi = 1',
      '',
      '```md',
      '## N2',
      'Bukan judul asli karena di dalam blok kode.',
      '```',
      '',
      '## N2',
      '',
      'Baris emoji panjang: 🌤️—🚀—✅—Halo dunia lintas batas byte UTF-8 berulang! '.repeat(4),
      '',
      '## N3',
      'Bagian lain.',
    ].join('\r\n');

    fs.writeFileSync(path.join(dir, 'notulen.md'), '\uFEFF' + doc, 'utf8');

    // Heading N2 skips the fake one inside code fence
    const sec = opRead({ dir, space: 'utf8-space', path: 'notulen.md', heading: 'N2' });
    assert.equal(sec.ok, true);
    assert.equal(sec.range.startLine, 10);
    assert.equal(sec.range.endLine, 13);
    assert.ok(sec.content.includes('Baris emoji panjang'));
    assert.ok(!sec.content.includes('Bagian lain'));

    // Tiny byte window over multi-byte UTF-8 line reassembles exact original without replacement chars (U+FFFD)
    const parts = [];
    let offset = 0;
    let guard = 0;
    while (guard++ < 100) {
      const chunk = opRead({
        dir,
        space: 'utf8-space',
        path: 'notulen.md',
        from: 12,
        to: 12,
        byteOffset: offset,
        maxBytes: 25,
      });
      assert.equal(chunk.ok, true);
      assert.ok(!chunk.content.includes('\uFFFD'), 'UTF-8 multi-byte character was corrupted!');
      parts.push(chunk.content);
      if (!chunk.truncated) break;
      assert.ok(chunk.continuation && chunk.continuation.byteOffset > offset);
      offset = chunk.continuation.byteOffset;
    }
    const fullLine = opRead({ dir, space: 'utf8-space', path: 'notulen.md', from: 12, to: 12 });
    assert.equal(parts.join(''), fullLine.content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('find enforces workspace isolation, reports truncation & failed files, and clarifies zero matches', () => {
  const dir1 = makeTempDir('ctx-space1-');
  const dir2 = makeTempDir('ctx-space2-');
  try {
    initWorkspace({ dir: dir1, space: 'buletin-1' });
    initWorkspace({ dir: dir2, space: 'buletin-2' });

    fs.mkdirSync(path.join(dir1, 'topik'), { recursive: true });
    fs.mkdirSync(path.join(dir2, 'topik'), { recursive: true });

    fs.writeFileSync(
      path.join(dir1, 'topik', 'jadwal.md'),
      '# Jadwal\nRuang = buletin-1 · Revisi = 1\n## J1\nTerbit mingguan.\n## J2\nTerbit mingguan cadangan.\n## J3\nTerbit mingguan darurat.\n',
      'utf8'
    );
    // File with wrong Ruang header inside dir1 -> must be reported as failed, NOT leaked!
    fs.writeFileSync(
      path.join(dir1, 'topik', 'salah-ruang.md'),
      '# Asing\nRuang = buletin-2 · Revisi = 1\nTerbit bulanan rahasia.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir2, 'topik', 'jadwal.md'),
      '# Jadwal\nRuang = buletin-2 · Revisi = 1\nTerbit bulanan.\n',
      'utf8'
    );

    // Search in dir1 must NOT see "bulanan" from dir2 or wrong-space file
    const zero = opFind({ dir: dir1, space: 'buletin-1', query: 'bulanan' });
    assert.equal(zero.ok, true);
    assert.equal(zero.totalMatches, 0);
    assert.equal(zero.zeroMatchesProvesAbsence, false);
    assert.equal(zero.coverageStatus, 'TIDAK_LENGKAP');
    assert.equal(zero.failedFiles.length, 1);
    assert.equal(zero.failedFiles[0].code, ERROR_CODES.RUANG_TIDAK_COCOK);

    // Search with tiny maxBytes truncates cleanly with continuation cursor
    const page1 = opFind({
      dir: dir1,
      space: 'buletin-1',
      query: 'mingguan',
      maxBytes: 300,
    });
    assert.equal(page1.ok, true);
    assert.equal(page1.truncated, true);
    assert.ok(page1.continuation);
    assert.equal(page1.coverageStatus, 'TIDAK_LENGKAP');

    const page2 = opFind({
      dir: dir1,
      space: 'buletin-1',
      query: 'mingguan',
      maxBytes: 4096,
      cursor: page1.continuation.cursor,
    });
    assert.equal(page2.ok, true);
    assert.equal(page1.returnedCount + page2.returnedCount, page1.totalMatches);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('security boundaries reject traversal, absolute paths, internal .ctx-fold, disallowed extensions, denied paths, and escaping symlinks', () => {
  const outer = makeTempDir('ctx-sec-');
  const wsDir = path.join(outer, 'workspace');
  const secretOutside = path.join(outer, 'outside-secret.md');
  const outsideSubdir = path.join(outer, 'outside-dir');
  try {
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'private'), { recursive: true });
    fs.mkdirSync(outsideSubdir, { recursive: true });

    fs.writeFileSync(secretOutside, 'RAHASIA LUAR RUANG\n', 'utf8');
    fs.writeFileSync(path.join(outsideSubdir, 'leak.md'), 'BOCOR VIA JUNCTION\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', 'ok.md'), 'Aman.\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'private', 'notes.md'), 'Di luar allowedRoots.\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', '.env'), 'API_KEY=123\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', 'revoked.md'), 'Dicabut.\n', 'utf8');

    initWorkspace({
      dir: wsDir,
      space: 'sec-test',
      allowedRoots: ['docs'],
      deniedPaths: ['docs/revoked.md'],
      allowArchive: true,
    });

    // 1. Traversal
    for (const badPath of [
      '../outside-secret.md',
      'docs/../../outside-secret.md',
      secretOutside,
      '.ctx-fold/config.json',
      'docs/.ctx-fold/config.json',
      'docs/ok.md\0.txt',
      'docs/ok.md:ads',
      'private/notes.md',
      'docs/.env',
      'docs/revoked.md',
    ]) {
      assert.throws(
        () => opRead({ dir: wsDir, space: 'sec-test', path: badPath }),
        (err) => err.code === ERROR_CODES.AKSES_DITOLAK,
        `Expected AKSES_DITOLAK for path: ${badPath}`
      );
    }

    // 2. Directory junction / symlink pointing outside workspace
    const escapeLink = path.join(wsDir, 'docs', 'link-out');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSubdir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      assert.throws(
        () => opRead({ dir: wsDir, space: 'sec-test', path: 'docs/link-out/leak.md' }),
        (err) => err.code === ERROR_CODES.AKSES_DITOLAK
      );
      assert.throws(
        () => opFold({ dir: wsDir, space: 'sec-test', path: 'docs/link-out/leak.md' }),
        (err) => err.code === ERROR_CODES.AKSES_DITOLAK
      );
      const findRes = opFind({ dir: wsDir, space: 'sec-test', query: 'BOCOR' });
      assert.equal(findRes.totalMatches, 0);
      assert.ok(findRes.failedFiles.some((f) => f.reason === 'TAUTAN_KELUAR_RUANG'));
    }

    // 3. Symlink/junction pointing to internal .ctx-fold
    const internalLink = path.join(wsDir, 'docs', 'link-internal');
    let internalLinkCreated = false;
    try {
      fs.symlinkSync(
        path.join(wsDir, '.ctx-fold'),
        internalLink,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      internalLinkCreated = true;
    } catch {
      internalLinkCreated = false;
    }
    if (internalLinkCreated) {
      assert.throws(
        () => opRead({ dir: wsDir, space: 'sec-test', path: 'docs/link-internal/config.json' }),
        (err) => err.code === ERROR_CODES.AKSES_DITOLAK
      );
    }

    // 4. Restore cannot write outside workspace or into .ctx-fold
    const folded = opFold({ dir: wsDir, space: 'sec-test', path: 'docs/ok.md', archive: true });
    for (const badTarget of ['../escape.md', '.ctx-fold/evil.md', 'private/out.md', 'docs/bad.sh']) {
      assert.throws(
        () => opRestore({ dir: wsDir, space: 'sec-test', version: folded.version, to: badTarget }),
        (err) => err.code === ERROR_CODES.AKSES_DITOLAK,
        `Expected AKSES_DITOLAK for restore target: ${badTarget}`
      );
    }
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});
