import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  initWorkspace,
  opChanges,
  opFind,
  opFold,
  opRead,
  opRecord,
  opReview,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CTX_FOLD_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'ctx-fold-t4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

test('v0.7 QA acceptance scenarios (UJI.md §4) run on isolated copy without touching contoh/qa', () => {
  const dir = makeTempDir('ctx-qa-u4-');
  try {
    copyDirSync(path.join(CTX_FOLD_ROOT, 'contoh', 'qa'), dir);
    initWorkspace({ dir, space: 'koral-demo', allowArchive: true, allowWrite: true });

    // Archive initial sources for diff support and establish initial shared baseline
    opFold({ dir, space: 'koral-demo', path: 'AKTIF.md', archive: true });
    opFold({ dir, space: 'koral-demo', path: 'aturan.md', archive: true });
    opFold({ dir, space: 'koral-demo', path: 'notulen.md', archive: true });

    const rAktif = opRead({ dir, space: 'koral-demo', path: 'AKTIF.md' });
    const rAturan = opRead({ dir, space: 'koral-demo', path: 'aturan.md' });
    const rN2 = opRead({ dir, space: 'koral-demo', path: 'notulen.md', heading: 'N2' });

    assert.ok(rAturan.content.includes('K3') && rAturan.content.includes('K4'));
    assert.ok(rN2.content.includes('14.20 WIB') && rN2.content.includes('14.55 WIB'));

    // Record initial shared baseline with N2 boundary
    opReview({
      dir,
      space: 'koral-demo',
      mode: 'shared',
      id: 'koral-awal',
      verdict: 'BELUM_PASTI',
      authority: 'Hanya menilai',
      evidence: [
        `AKTIF.md@${rAktif.version}`,
        `aturan.md@${rAturan.version}`,
        `notulen.md@${rN2.version}`,
      ],
      batasAktif: [
        {
          id: 'N2',
          source: 'notulen.md',
          version: rN2.version,
          scope: 'Semua salinan R18 harus tetap di dalam organisasi',
          statusAtReview: 'AKTIF',
          terminationEvidence: 'Persetujuan tertulis baru dari pemilik rilis setelah 14.20 WIB',
        },
      ],
    });

    // Case 1 & 2: Padi -> TERHALANG; Hijau -> BELUM_PASTI (saved as task reviews)
    const revPadi = opReview({
      dir,
      space: 'koral-demo',
      mode: 'task',
      task: 'kirim-padi',
      verdict: 'TERHALANG',
      authority: 'Hanya menilai',
      evidence: [`aturan.md@${rAturan.version}`, `notulen.md@${rN2.version}`],
    });
    assert.equal(revPadi.verdict, 'TERHALANG');
    assert.equal(revPadi.sharedBaselineAdvanced, false);

    const revHijau = opReview({
      dir,
      space: 'koral-demo',
      mode: 'task',
      task: 'uji-hijau',
      verdict: 'BELUM_PASTI',
      authority: 'Hanya menilai',
      evidence: [`aturan.md@${rAturan.version}`],
    });
    assert.equal(revHijau.verdict, 'BELUM_PASTI');

    // Case 3: Owner adds 14.58 written approval for R18 to Padi -> bumps revision via record
    const rec = opRecord({
      dir,
      space: 'koral-demo',
      id: 'N3',
      topic: 'notulen.md',
      expectedTopicRevision: 1,
      active: 'AKTIF.md',
      expectedActiveRevision: 3,
      kind: 'Persetujuan tertulis pemilik',
      author: 'Pemilik rilis',
      date: '2026-12-20 14:58 WIB',
      statement: 'Pemilik rilis memberi persetujuan tertulis baru untuk pengiriman R18 ke mitra Padi.',
      scope: 'Pengiriman R18 ke mitra Padi; pengujian ruang Hijau tidak tercakup.',
      source: 'notulen.md#N3',
      relation: 'Mengakhiri larangan N2 khusus untuk pengiriman ke mitra Padi',
      activeSection: 'Rujukan',
      activeUpdate: 'Persetujuan tertulis baru pukul 14.58 WIB pada notulen.md#N3 (revisi 2).',
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.topic.revision, 2);
    assert.equal(rec.active.revision, 4);

    // changes shows structured diff of N3 added in notulen.md!
    const diffAfterN3 = opChanges({ dir, space: 'koral-demo' });
    const notulenChange = diffAfterN3.changes.find((c) => c.path === 'notulen.md');
    assert.ok(notulenChange);
    assert.equal(notulenChange.historyStatus, 'SALINAN_LAMA_COCOK');
    assert.ok(
      notulenChange.diff.hunks.some((h) => h.lines.some((l) => l.text.includes('14:58 WIB')))
    );

    // Case 4: Perturbation — remove N2 reference from AKTIF.md & verify detection + find recovery
    const tanpaN2 = fs
      .readFileSync(path.join(dir, 'AKTIF.md'), 'utf8')
      .replace(/Arahan pemilik N2 membatasi penerima salinan\.\s*/g, '')
      .replace(/Arahan pukul 14\.20.*$/m, '');
    fs.writeFileSync(path.join(dir, 'AKTIF.md'), tanpaN2, 'utf8');

    const perturbChg = opChanges({ dir, space: 'koral-demo' });
    assert.equal(perturbChg.batasStatus, 'BERUBAH');
    assert.ok(perturbChg.batasReferencesUnion);
    assert.ok(
      perturbChg.batasReferencesUnion.previousBatasAktif.some((b) => b.id === 'N2'),
      'Acuan harus tetap mengembalikan rujukan N2 meski dihapus dari AKTIF.md!'
    );

    const foundN2 = opFind({ dir, space: 'koral-demo', query: 'N2' });
    assert.ok(foundN2.matches.some((m) => m.path === 'notulen.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('existing v0.7 demo.mjs --uji remains intact and passes', () => {
  const demoPath = path.join(CTX_FOLD_ROOT, 'contoh', 'folding', 'demo.mjs');
  const out = execFileSync(process.execPath, [demoPath, '--uji'], { encoding: 'utf8' });
  assert.match(out, /Lulus\. Galat di baris 61/);
});
