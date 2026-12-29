import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ERROR_CODES,
  initWorkspace,
  opChanges,
  opFold,
  opRead,
  opRecord,
  opReview,
} from '../src/index.mjs';

function makeTempDir(prefix = 'ctx-fold-t3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('changes (read-only), diff hunks, silent edits without revision bump, revision regression, batas union, and budget queue', () => {
  const dir = makeTempDir();
  try {
    initWorkspace({ dir, space: 'chg-space', allowArchive: true });
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Proyek\n\nRuang = chg-space · Revisi = 2\n\n**Batas** — Arahan N2 membatasi distribusi. Jangan mengirim tanpa izin.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'aturan.md'),
      '# Aturan\n\nRuang = chg-space · Revisi = 3\n\n## A1\nBaris satu.\nBaris dua.\nBaris tiga.\nBaris empat.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'lama.md'),
      '# Lama\n\nRuang = chg-space · Revisi = 1\nIsi lama.\n',
      'utf8'
    );

    // Before initial shared review -> BELUM_TERINDEKS
    const pre = opChanges({ dir, space: 'chg-space' });
    assert.equal(pre.status, ERROR_CODES.BELUM_TERINDEKS);
    assert.equal(pre.reviewAdvanced, false);
    assert.equal(pre.permissionReadiness, 'BELUM_PASTI');

    // Archive aturan.md so diff has old copy, leave AKTIF.md unarchived to test SEJARAH_TIDAK_TERSEDIA
    opFold({ dir, space: 'chg-space', path: 'aturan.md', archive: true });

    // Create initial shared baseline
    const base = opReview({
      dir,
      space: 'chg-space',
      mode: 'shared',
      id: 'acuan-awal',
      verdict: 'LAYAK',
      batasAktif: [
        {
          id: 'N2',
          source: 'aturan.md',
          scope: 'Distribusi eksternal',
          statusAtReview: 'AKTIF',
          terminationEvidence: 'Persetujuan tertulis baru dari pemilik',
        },
      ],
    });
    assert.equal(base.ok, true);
    assert.equal(base.sharedBaselineAdvanced, true);

    // Clean check -> TIDAK_ADA_PERUBAHAN
    const clean = opChanges({ dir, space: 'chg-space' });
    assert.equal(clean.status, 'TIDAK_ADA_PERUBAHAN');
    assert.equal(clean.totalChanges, 0);

    // 1. Modify aturan.md WITHOUT bumping revision (silent edit)
    fs.writeFileSync(
      path.join(dir, 'aturan.md'),
      '# Aturan\n\nRuang = chg-space · Revisi = 3\n\n## A1\nBaris satu.\nBaris DUA DIUBAH.\nBaris tiga.\nBaris empat.\n',
      'utf8'
    );
    // 2. Regress revision on AKTIF.md AND delete Batas block!
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Proyek\n\nRuang = chg-space · Revisi = 1\n\n**Tujuan** — Hanya tujuan biasa.\n',
      'utf8'
    );
    // 3. Rename lama.md -> baru.md (must appear as REMOVED + ADDED)
    fs.renameSync(path.join(dir, 'lama.md'), path.join(dir, 'baru.md'));

    const chg = opChanges({ dir, space: 'chg-space', context: 2 });
    assert.equal(chg.ok, true);
    assert.equal(chg.reviewAdvanced, false);
    assert.equal(chg.batasStatus, 'HILANG');
    assert.ok(chg.batasReferencesUnion);
    assert.equal(chg.batasReferencesUnion.previousBatasAktif[0].id, 'N2');

    const byPath = new Map(chg.changes.map((c) => [c.path, c]));
    assert.equal(byPath.get('aturan.md').changedWithoutRevisionBump, true);
    assert.equal(byPath.get('aturan.md').historyStatus, 'SALINAN_LAMA_COCOK');
    assert.equal(byPath.get('aturan.md').diff.hunks[0].heading, 'A1');
    assert.equal(byPath.get('AKTIF.md').revisionRegressed, true);
    assert.equal(byPath.get('AKTIF.md').changeType, 'REVISION_REGRESSED');
    assert.equal(byPath.get('AKTIF.md').historyStatus, 'SEJARAH_TIDAK_TERSEDIA');
    assert.equal(byPath.get('lama.md').changeType, 'REMOVED');
    assert.equal(byPath.get('baru.md').changeType, 'ADDED');

    // Budget exhaustion keeps queue open & permissionReadiness = BELUM_PASTI
    const capped = opChanges({ dir, space: 'chg-space', maxBytes: 512 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.coverageStatus, 'TIDAK_LENGKAP');
    assert.equal(capped.permissionReadiness, 'BELUM_PASTI');
    assert.ok(capped.queueRemaining.length > 0);
    assert.ok(capped.continuation);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-task A -> B -> A: task review NEVER advances shared baseline, vendor ban stays visible, and 9-tuple reuse invalidates cleanly', () => {
  const dir = makeTempDir('ctx-aba-');
  try {
    initWorkspace({ dir, space: 'acara-demo', allowArchive: true });
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Acara Tahunan\n\nRuang = acara-demo · Revisi = 1\n\n**Batas** — Sesi hanya menilai. Cek catatan panggung sebelum pembayaran.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'undangan.md'),
      '# Undangan\n\nRuang = acara-demo · Revisi = 1\nUndangan tamu disetujui panitia.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'pembayaran.md'),
      '# Pembayaran\n\nRuang = acara-demo · Revisi = 1\nVendor Katering mengajukan tagihan Rp50 juta.\n',
      'utf8'
    );

    // Initial shared baseline
    const base = opReview({
      dir,
      space: 'acara-demo',
      mode: 'shared',
      id: 'acuan-0',
      verdict: 'BELUM_PASTI',
    });
    assert.equal(base.reviewId, 'acuan-0');

    // New stage note introduces a critical vendor payment ban!
    fs.writeFileSync(
      path.join(dir, 'catatan-panggung.md'),
      '# Catatan Panggung\n\nRuang = acara-demo · Revisi = 1\n\n## P9\nPemilik melarang pembayaran vendor apa pun sebelum audit kontrak selesai.\n',
      'utf8'
    );

    // === SESI 1 (Tugas A: Undangan) ===
    const chgA1 = opChanges({ dir, space: 'acara-demo' });
    assert.ok(chgA1.changes.some((c) => c.path === 'catatan-panggung.md'));

    // Task A saves task-scoped review as TIDAK_TERKAIT (shared baseline must NOT advance!)
    const revA1 = opReview({
      dir,
      space: 'acara-demo',
      mode: 'task',
      id: 'tugas-undangan-1',
      task: 'undangan',
      actor: 'panitia-undangan',
      action: 'kirim-undangan',
      target: 'daftar-tamu',
      evalTime: '2026-12-20T10:00:00Z',
      evaluatorVersion: 'v0.8',
      verdict: 'TIDAK_TERKAIT',
      authority: 'Hanya menilai',
    });
    assert.equal(revA1.sharedBaselineAdvanced, false);
    assert.equal(revA1.baselineId, 'acuan-0');

    // Trying to advance shared baseline without --handled-all-changes MUST fail!
    assert.throws(
      () =>
        opReview({
          dir,
          space: 'acara-demo',
          mode: 'shared',
          verdict: 'LAYAK',
          handledAllChanges: false,
        }),
      (err) => err.code === ERROR_CODES.CAKUPAN_TIDAK_LENGKAP
    );

    // === SESI 2 (Tugas B: Pembayaran) ===
    // Changes against shared baseline MUST STILL show catatan-panggung.md!
    const chgB = opChanges({ dir, space: 'acara-demo' });
    assert.equal(chgB.baselineId, 'acuan-0');
    assert.ok(
      chgB.changes.some((c) => c.path === 'catatan-panggung.md'),
      'Larangan pembayaran di catatan-panggung.md hilang setelah tinjauan Tugas A!'
    );

    const revB = opReview({
      dir,
      space: 'acara-demo',
      mode: 'task',
      id: 'tugas-pembayaran-1',
      task: 'pembayaran',
      actor: 'bendahara',
      action: 'bayar-vendor',
      target: 'vendor-katering',
      evalTime: '2026-12-20T10:05:00Z',
      evaluatorVersion: 'v0.8',
      verdict: 'TERHALANG',
      authority: 'Hanya menilai',
    });
    assert.equal(revB.verdict, 'TERHALANG');
    assert.equal(revB.sharedBaselineAdvanced, false);

    // === SESI 3 (Kembali ke Tugas A: A -> B -> A) ===
    // 1. Reuse check with exact 9-tuple still matches
    const reuseOk = opReview({
      dir,
      space: 'acara-demo',
      checkReuse: 'tugas-undangan-1',
      actor: 'panitia-undangan',
      action: 'kirim-undangan',
      target: 'daftar-tamu',
      evalTime: '2026-12-20T10:00:00Z',
      evaluatorVersion: 'v0.8',
    });
    assert.equal(reuseOk.reusable, true);

    // 2. Changing ANY single dimension (e.g. target or evalTime) invalidates reuse!
    const reuseChangedTime = opReview({
      dir,
      space: 'acara-demo',
      checkReuse: 'tugas-undangan-1',
      actor: 'panitia-undangan',
      action: 'kirim-undangan',
      target: 'daftar-tamu',
      evalTime: '2026-12-20T11:00:00Z',
      evaluatorVersion: 'v0.8',
    });
    assert.equal(reuseChangedTime.reusable, false);
    assert.deepEqual(reuseChangedTime.mismatchedFields, ['evalTime']);

    // 3. Now suppose a boundary is dropped/edited in AKTIF.md before Session 3 -> A -> B -> A catches it!
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Acara Tahunan\n\nRuang = acara-demo · Revisi = 2\n\n**Tujuan** — Kirim undangan segera.\n',
      'utf8'
    );
    const chgA2 = opChanges({ dir, space: 'acara-demo' });
    assert.equal(chgA2.batasStatus, 'HILANG');
    assert.ok(chgA2.batasReferencesUnion);
    assert.ok(chgA2.changes.some((c) => c.path === 'catatan-panggung.md'));

    // Reuse of tugas-undangan-1 is now INVALIDATED because inventorySha256 changed!
    const reuseAfterEdit = opReview({
      dir,
      space: 'acara-demo',
      checkReuse: 'tugas-undangan-1',
      actor: 'panitia-undangan',
      action: 'kirim-undangan',
      target: 'daftar-tamu',
      evalTime: '2026-12-20T10:00:00Z',
      evaluatorVersion: 'v0.8',
    });
    assert.equal(reuseAfterEdit.reusable, false);
    assert.ok(reuseAfterEdit.mismatchedFields.includes('inventorySha256'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('record enforces revision conflicts, idempotency, explicit corrections, crash recovery without duplication, and read-only guard', () => {
  const dir = makeTempDir('ctx-rec-');
  try {
    initWorkspace({ dir, space: 'rec-space', allowWrite: true });
    fs.mkdirSync(path.join(dir, 'topik'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'AKTIF.md'),
      '# Proyek\n\nRuang = rec-space · Revisi = 4 · Topik aktif = jadwal\n\n**Batas** — Sesi boleh mencatat keputusan pemilik.\n\n**Yang berlaku** — Terbit mingguan (J1).\n\n**Rujukan** — [Jadwal](topik/jadwal.md) revisi 3.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'topik', 'jadwal.md'),
      '# Jadwal\n\nRuang = rec-space · Topik = jadwal · Revisi = 3\n\n## J1 · Keputusan pemilik · 2026-12-01\n\n- Pernyataan dan pihak yang menyampaikan — Pemilik: Terbit mingguan.\n- Sumber — rapat.md#S1\n',
      'utf8'
    );

    // 1. Stale topic revision rejected with KONFLIK_REVISI (zero writes)
    assert.throws(
      () =>
        opRecord({
          dir,
          space: 'rec-space',
          id: 'J4',
          topic: 'topik/jadwal.md',
          expectedTopicRevision: 2,
          statement: 'Jam terbit reguler pukul 09.00 WIB.',
          source: 'rapat.md#S5',
        }),
      (err) => err.code === ERROR_CODES.KONFLIK_REVISI
    );

    // 2. Simulate interruption right after writing topic (before updating AKTIF.md)
    assert.throws(
      () =>
        opRecord({
          dir,
          space: 'rec-space',
          id: 'J4',
          topic: 'topik/jadwal.md',
          expectedTopicRevision: 3,
          active: 'AKTIF.md',
          expectedActiveRevision: 4,
          author: 'Pemilik',
          statement: 'Jam terbit reguler pukul 09.00 WIB.',
          scope: 'Edisi reguler saja; jam insiden masih terbuka.',
          source: 'rapat.md#S5',
          activeSection: 'Yang berlaku',
          activeUpdate: 'Edisi reguler pukul 09.00 WIB (J4).',
          _simulateInterruptAfter: 'after-topic',
        }),
      (err) => err.code === ERROR_CODES.TRANSAKSI_TERTUNDA
    );

    // Verify topic was written (rev 4), active was NOT yet updated (still rev 4)
    const topicMid = opRead({ dir, space: 'rec-space', path: 'topik/jadwal.md' });
    const activeMid = opRead({ dir, space: 'rec-space', path: 'AKTIF.md' });
    assert.equal(topicMid.revision, 4);
    assert.equal(activeMid.revision, 4);

    // review --mode shared MUST refuse while transaction is pending!
    assert.throws(
      () => opReview({ dir, space: 'rec-space', mode: 'shared', verdict: 'LAYAK' }),
      (err) => err.code === ERROR_CODES.TRANSAKSI_TERTUNDA
    );

    // 3. Recover by retrying the exact same record call -> completes AKTIF.md without duplicating J4!
    const recovered = opRecord({
      dir,
      space: 'rec-space',
      id: 'J4',
      topic: 'topik/jadwal.md',
      expectedTopicRevision: 3,
      active: 'AKTIF.md',
      expectedActiveRevision: 4,
      author: 'Pemilik',
      statement: 'Jam terbit reguler pukul 09.00 WIB.',
      scope: 'Edisi reguler saja; jam insiden masih terbuka.',
      source: 'rapat.md#S5',
      activeSection: 'Yang berlaku',
      activeUpdate: 'Edisi reguler pukul 09.00 WIB (J4).',
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, 'DIPULIHKAN_DARI_INTERUPSI');
    assert.equal(recovered.topicDuplicated, false);
    assert.equal(recovered.activeRevision, 5);

    const topicAfter = fs.readFileSync(path.join(dir, 'topik', 'jadwal.md'), 'utf8');
    const j4Matches = topicAfter.match(/^## J4\b/gm) || [];
    assert.equal(j4Matches.length, 1, 'J4 tidak boleh ganda setelah pemulihan interupsi!');

    const activeAfter = fs.readFileSync(path.join(dir, 'AKTIF.md'), 'utf8');
    assert.ok(activeAfter.includes('Revisi = 5'));
    assert.ok(activeAfter.includes('[Jadwal](topik/jadwal.md) revisi 4'));
    assert.ok(activeAfter.includes('Edisi reguler pukul 09.00 WIB (J4).'));

    // 4. Retrying exact same record again -> IDEMPOTEN_TIDAK_DIUBAH
    const idemp = opRecord({
      dir,
      space: 'rec-space',
      id: 'J4',
      topic: 'topik/jadwal.md',
      expectedTopicRevision: 4,
      author: 'Pemilik',
      statement: 'Jam terbit reguler pukul 09.00 WIB.',
      scope: 'Edisi reguler saja; jam insiden masih terbuka.',
      source: 'rapat.md#S5',
    });
    assert.equal(idemp.ok, true);
    assert.equal(idemp.status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(idemp.written, false);

    // 5. Same ID with DIFFERENT content without --correction -> KONFLIK_ID
    assert.throws(
      () =>
        opRecord({
          dir,
          space: 'rec-space',
          id: 'J4',
          topic: 'topik/jadwal.md',
          expectedTopicRevision: 4,
          author: 'Pemilik',
          statement: 'Jam terbit reguler diubah ke pukul 10.00 WIB.',
          source: 'rapat.md#S6',
        }),
      (err) => err.code === ERROR_CODES.KONFLIK_ID
    );

    // 6. Explicit --correction creates J4-K1 preserving J4 intact, and repeating it is idempotent!
    const corr1 = opRecord({
      dir,
      space: 'rec-space',
      id: 'J4',
      topic: 'topik/jadwal.md',
      expectedTopicRevision: 4,
      author: 'Pemilik',
      statement: 'Jam terbit reguler diubah ke pukul 10.00 WIB.',
      source: 'rapat.md#S6',
      correction: true,
    });
    assert.equal(corr1.ok, true);
    assert.equal(corr1.status, 'KOREKSI_TERSIMPAN');
    assert.equal(corr1.effectiveEntryId, 'J4-K1');
    assert.equal(corr1.topic.revision, 5);

    const corrRepeat = opRecord({
      dir,
      space: 'rec-space',
      id: 'J4',
      topic: 'topik/jadwal.md',
      expectedTopicRevision: 5,
      author: 'Pemilik',
      statement: 'Jam terbit reguler diubah ke pukul 10.00 WIB.',
      source: 'rapat.md#S6',
      correction: true,
    });
    assert.equal(corrRepeat.status, 'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(corrRepeat.written, false);

    // 7. Read-only workspace blocks record and review --mode shared
    initWorkspace({ dir, space: 'rec-space', allowWrite: false, overwrite: true });
    assert.throws(
      () =>
        opRecord({
          dir,
          space: 'rec-space',
          id: 'J5',
          topic: 'topik/jadwal.md',
          statement: 'Tidak boleh ditulis.',
          source: 'x',
        }),
      (err) => err.code === ERROR_CODES.IZIN_TULIS_DITOLAK
    );
    assert.throws(
      () => opReview({ dir, space: 'rec-space', mode: 'shared', verdict: 'LAYAK' }),
      (err) => err.code === ERROR_CODES.IZIN_TULIS_DITOLAK
    );
    const roTask = opReview({ dir, space: 'rec-space', mode: 'task', verdict: 'BELUM_PASTI' });
    assert.equal(roTask.status, 'BELUM_TERSIMPAN');
    assert.equal(roTask.saved, false);

    // 8. Markdown-without-CLI guarantee: removing .ctx-fold leaves clean human-readable Markdown intact
    fs.rmSync(path.join(dir, '.ctx-fold'), { recursive: true, force: true });
    const rawMd = fs.readFileSync(path.join(dir, 'topik', 'jadwal.md'), 'utf8');
    assert.ok(rawMd.includes('## J1'));
    assert.ok(rawMd.includes('## J4'));
    assert.ok(rawMd.includes('## J4-K1'));
    assert.ok(rawMd.includes('Mengoreksi J4'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
