import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {opSetup, opLoad} from '../src/index.mjs';
import {formatLoadOutput} from '../src/formatters/load-formatters.mjs';

const cli = fileURLToPath(new URL('../bin/ctx-fold.mjs',import.meta.url));
const header = '# Uji\nRuang = audit · Revisi = 1\n';
const bytes = Buffer.byteLength;
const filler = 'z'.repeat(7000);
const baseCost = bytes('RX: audit rev=1 batas=0 TUNDA\nTOPIK[umum]\n') + 65;
function render(load,limit=6400) {
  const source = load({maxBytes:20000});
  const out = formatLoadOutput({...source,_compact:{...source._compact,limit}},'compact');
  assert.ok(bytes(out)<=limit);
  return out;
}

for (const inline of [false,true]) test('N18-01 bold tail inline='+inline,t=>{
  const {write,load,run}=fixture(t);
  const title='**Yang berlaku** —';
  const newest='- Baru\n';
  write('**Belum diputuskan** — Kapan\n'+title+(inline?' ':'\n- ')+filler+'\n'+newest);
  const text=render(load);
  assert.ok(text.includes(title+'\n'+newest));
  assert.ok(!text.includes(filler));
  assert.deepEqual(run().stdout,Buffer.from(text));
  write(title+(inline?' ':'\n- ')+filler+'\n'+newest);
  const exact=baseCost+bytes(title+'\n'+newest);
  assert.doesNotMatch(render(load,exact-1),/Yang berlaku|Baru/);
  assert.ok(render(load,exact).includes(title+'\n'+newest));
});

test('N18-02 nested conditions stay with the parent in all five sections',t=>{
  const {write,load,run}=fixture(t);
  for (const label of ['Tujuan','Belum diputuskan','Titik lanjut','Yang berlaku','Rujukan']) {
    const section='## '+label+'\n- Klaim\n### Syarat\n#### Lingkungan\n- Hanya uji\n';
    write(section+'## Lain\nrahasia\n# Bagian 2\n'+filler);
    const text=render(load);
    assert.ok(text.includes(section),text);
    assert.doesNotMatch(text,/rahasia|Bagian 2/);
    assert.doesNotMatch(render(load,baseCost+bytes(section)-1),/Klaim|Syarat|Hanya uji/);
    assert.deepEqual(run().stdout,Buffer.from(text));
  }
});

test('N18-03 suffix stops across sections only at the first gap',t=>{
  const {write,load,run}=fixture(t);
  const first='## Yang berlaku\n- Lama 1\n- Lama 2\n';
  write(first+'## Yang berlaku\n- '+filler+'\n- Terbaru\n');
  assert.doesNotMatch(render(load),/Lama/);
  assert.match(render(load),/Terbaru/);
  const result=run();
  assert.equal(result.status,0);
  assert.deepEqual(result.stdout,Buffer.from(render(load)));
  write('## Yang berlaku\n- '+filler+'\n- Lama 2\n## Yang berlaku\n- Terbaru\n');
  assert.match(render(load),/Lama 2\n## Yang berlaku\n- Terbaru/);
});

test('N18-01/02 CLI template, inline claim retained once and heading boundaries',t=>{
  const {dir,run,write}=fixture(t);
  const board=path.join(dir,'AKTIF.md');
  const template=fs.readFileSync(board,'utf8');
  fs.writeFileSync(board,template.replace(/^\*\*Yang berlaku\*\*.*$/m,'**Yang berlaku** —\n- '+filler+'\n- Terbaru'));
  const first=run();
  assert.equal(first.status,0);
  assert.match(first.stdout.toString(),/\*\*Yang berlaku\*\* —\n- Terbaru/);
  write('## Tujuan\nMisi\n### Syarat\nCukup\n# Lain\nDilarang\n**Yang berlaku** — Inline\n- Baru\n## Arsip\n'+filler);
  const second=run();
  assert.equal(second.status,0);
  const text=second.stdout.toString();
  assert.match(text,/Misi\n### Syarat\nCukup\n\*\*Yang berlaku\*\* — Inline\n- Baru/);
  assert.doesNotMatch(text,/Dilarang/);
  assert.equal(text.split('**Yang berlaku**').length,2);
});

for (const args of [['extra-pos'],['--dir','other'],['--space','other'],['--copy'],['--format','brief'],['--max-bytes']]) {
  test('N18-04 CLI JSON '+args.join(' '),t=>{
    const r=fixture(t).json({},...args);
    assert.equal(r.status,1);
    assert.equal(r.stdout.length,0);
    assert.match(r.stderr.toString(),/ARGUMEN_TIDAK_SAH/);
  });
}
for (const last of ['compact','brief']) test('N18-04 CLI duplicate format '+last,t=>{
  const r=fixture(t).run('--format='+last);
  assert.equal(r.status,1);
  assert.equal(r.stdout.length,0);
  assert.match(r.stderr.toString(),/ARGUMEN_TIDAK_SAH.*--format/);
});

test('N18-05 no empty label, reserve references only after admission, bold paragraph boundary',t=>{
  const {write,load}=fixture(t);
  write('**Rujukan** —\n- '+filler+'.md\n');
  assert.doesNotMatch(render(load),/Rujukan/);
  write('## Rujukan                    \n- a.md\n## Rujukan\n- a.md\n## Lain\n'+filler);
  assert.match(render(load,baseCost+25),/## Rujukan\n- a.md/);
  write('**Tujuan** — Misi\n~~~\n\n~~~\nLanjut\n\n'+filler);
  assert.match(render(load),/\*\*Tujuan\*\* — Misi\n~~~\n\n~~~\nLanjut/);
});

test('N18-07 strip only opening BOM in compact, both paths',t=>{
  const {dir,load,run}=fixture(t);
  for (const tail of ['',filler]) {
    const text='\uFEFF## Batas\nWajib\n'+header+'## Lain\n'+tail;
    fs.writeFileSync(path.join(dir,'AKTIF.md'),text);
    const out=load();
    assert.equal(out.activeBoard.content,text);
    assert.doesNotMatch(out._rendered,/\uFEFF/);
    assert.match(out._rendered,/## Batas\nWajib/);
    assert.deepEqual(run().stdout,Buffer.from(out._rendered));
  }
});

test('N18-08 ATX, indented peers and nested lists',t=>{
  const {write,load}=fixture(t);
  for (const pad of [' ','  ','   ']) {
    write('## Tujuan ##\nMisi\n## Yang berlaku\n'+pad+'- '+filler+'\n'+pad+'- Baru\n'+pad+'  - Syarat\n');
    assert.match(render(load),/Misi[^]*Baru[^]*Syarat/);
  }
  write('## Yang berlaku\n- '+filler+'\n  - Anak\n');
  assert.doesNotMatch(render(load),/Anak/);
});

test('N18-08 compact-only label boundaries and direct legacy payload',t=>{
  const {write,load}=fixture(t);
  for (const label of ['Perubahan lintas topik','Topik lain']) {
    write('**Batas** — Wajib\n**'+label+'** — Nonbatas\n## Lain\n'+filler);
    const brief=load({format:'brief'});
    assert.match(brief.activeBoard.batasBlock,/Nonbatas/);
    const compact=load();
    assert.doesNotMatch(compact._rendered,/Nonbatas/);
    assert.equal(formatLoadOutput(brief,'compact'),compact._rendered);
    assert.throws(()=>formatLoadOutput(load({format:'brief',maxActiveBytes:256}),'compact'),
      {code:'ARGUMEN_TIDAK_SAH'});
  }
});
for (const [variant,title,parent] of [
  ['A','**Yang berlaku** —',' Klaim inline '],
  ['B','## Yang berlaku','\nKlaim prosa '],
]) test('N20-01 keep indented children with parent '+variant,t=>{
  const {write,load}=fixture(t);
  for (const pad of ['  ',' ','   ']) {
    write(title+parent+filler+'\n'+pad+'- Syarat lama\n- Baru\n');
    const text=render(load);
    assert.ok(text.includes(title+'\n- Baru\n'),text);
    assert.doesNotMatch(text,/Klaim|Syarat lama/);
  }
});

test('N20-01/N18-08 blank lines before indented peers are not claims',t=>{
  const {write,load}=fixture(t);
  for (const title of ['## Yang berlaku','**Yang berlaku** —']) {
    for (const pad of [' ','  ','   ']) {
      write(title+'\n \n'+pad+'- '+filler+'\n'+pad+'- Baru\n');
      assert.ok(render(load).includes(pad+'- Baru\n'));
    }
  }
});

for (const label of ['Tujuan','Belum diputuskan','Titik lanjut','Yang berlaku','Rujukan']) {
  test('N20-02 bold conditions and exact budget for '+label,t=>{
    const {write,load}=fixture(t);
    const claim=label==='Yang berlaku'?'\n- Klaim':' Klaim';
    for (const depth of [3,4,5,6]) {
      const section='**'+label+'** —'+claim+'\n'+'#'.repeat(depth)+' Syarat\n- Uji\n  - Anak\n';
      write(section+'## Arsip\n'+filler);
      const exact=baseCost+bytes(section);
      assert.doesNotMatch(render(load,exact-1),/Klaim|Syarat|Uji|Anak/);
      const text=render(load,exact);
      assert.ok(text.includes(section),text);
      assert.equal(bytes(text),exact);
    }
  });
}

test('N20-02 bold paragraph and heading boundaries, nested list reset at Batas',t=>{
  const {write,load}=fixture(t);
  for (const end of ['\n','# Lain\n','## Lain\n']) {
    write('**Tujuan** — Misi\n'+end+'Rahasia\n## Arsip\n'+filler);
    const text=render(load);
    assert.match(text,/Misi/);
    assert.doesNotMatch(text,/Lain|Rahasia/);
  }
  const section='**Yang berlaku** — Inline\n### Syarat\n\n- Anak\n';
  const mandatory='## Batas\nWajib\n### Rincian\n- Utuh\n';
  write(section+mandatory+'**Yang berlaku** —\n- '+filler+'\n- Baru\n');
  const text=render(load);
  assert.ok(text.includes(mandatory),text);
  assert.match(text,/—\n- Baru\n/);
  assert.doesNotMatch(text,/Inline|Syarat|Anak/);
  write(section+mandatory+'**Tujuan** — Misi\n## Arsip\n'+filler);
  assert.ok(render(load).includes(mandatory+'**Tujuan** — Misi\n'+section));
});

test('N20-03 inline after newest item at costBoth - 1 and costBoth',t=>{
  const {write,load}=fixture(t);
  for (const eol of ['\n','\r\n']) {
    const title='**Yang berlaku** —';
    const newest='- Baru β'+eol;
    const both=title+' Inline 🔒'+eol+newest;
    write(both+'## Arsip'+eol+filler);
    const costBoth=baseCost+bytes(both);
    const under=render(load,costBoth-1);
    assert.ok(under.includes(title+eol+newest));
    assert.equal(bytes(under),baseCost+bytes(title+eol+newest));
    const exact=render(load,costBoth);
    assert.ok(exact.includes(both));
    assert.equal(bytes(exact),costBoth);
  }
});

const p1Labels = ['Tujuan','Belum diputuskan','Titik lanjut'];
const receipt = 'RX: audit rev=1 batas=0 TUNDA\nTOPIK[umum]\n';
const marker = '[...seksi non-Batas ditunda; buka dengan load --format brief...]\n';
for (const label of p1Labels) {
  for (const eol of ['\n','\r\n']) {
    test('N22-01 nested condition budget '+label+(eol==='\n'?' LF':' CRLF'),t=>{
      const {write,load}=fixture(t);
      for (const depth of [3,4,5,6]) {
        const section=['**'+label+'** — Misi 🔒','#'.repeat(depth)+' Syarat','','- Kondisi wajib',''].join(eol);
        write(section+'## Arsip'+eol+filler);
        const full=receipt+section+marker;
        const exact=bytes(full);
        assert.deepEqual([load({maxBytes:exact-1})._rendered,load({maxBytes:exact})._rendered],
          [receipt+marker,full]);
      }
    });
  }
}

test('N22-01 blank before any subheading still ends a bold paragraph',t=>{
  const {write,load}=fixture(t);
  for (const label of p1Labels) {
    const claim='**'+label+'** — Misi\n';
    for (const rest of ['\nRahasia',' \t\n### Syarat\nRahasia']) {
      write(claim+rest+'\n## Arsip\n'+filler);
      assert.equal(load()._rendered,receipt+claim+marker);
    }
  }
});

test('N22-01 real boundaries end nested content and reset paragraph state',t=>{
  const {write,load}=fixture(t);
  const section='**Tujuan** — Misi\n### Syarat\n\n- Kondisi wajib\n';
  const stops=['# Lain','## Arsip'];
  for (const name of ['Riwayat','Pembaruan terakhir','Perubahan lintas topik','Topik lain']) {
    stops.push('**'+name+'** —','### '+name);
  }
  for (const stop of stops) {
    write(section+stop+'\nRahasia\n## Arsip\n'+filler);
    assert.equal(load()._rendered,receipt+section+marker,stop);
  }
  const next='**Titik lanjut** — Baru\n';
  for (const batas of ['','**Batas** — Wajib\n','## Batas\nWajib\n']) {
    write(section+batas+next+'\nRahasia\n## Arsip\n'+filler);
    const prefix=batas?'RX: audit rev=1 batas=1 TUNDA\nTOPIK[umum]\n':receipt;
    assert.equal(load()._rendered,prefix+batas+section+next+marker);
  }
});

test('N22-01 fenced headings and blank lines inside a nested condition',t=>{
  const {write,load}=fixture(t);
  const section='**Tujuan** — Misi\n### Syarat\n\n~~~md\n## Arsip\n\n**Batas** — Semu\n~~~\n\n- Kondisi wajib\n';
  write(section+'## Arsip\n'+filler);
  assert.equal(load()._rendered,receipt+section+marker);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'fold-compact-'));
  const dir = path.join(root,'space');
  const old = process.env.CTX_FOLD_HOME;
  process.env.CTX_FOLD_HOME = path.join(root,'home');
  t.after(()=>{
    if (old === undefined) delete process.env.CTX_FOLD_HOME;
    else process.env.CTX_FOLD_HOME = old;
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(dir);
  opSetup({cwd:dir,space:'audit',local:true});
  const write = body=>fs.writeFileSync(path.join(dir,'AKTIF.md'),header+body);
  const snapshot = ()=>fs.readdirSync(root,{recursive:true}).sort().map(name=>{
    const f = path.join(root,name);
    return [name,fs.statSync(f).isDirectory() ? null : fs.readFileSync(f)];
  });
  const stable = fn=>{
    const before = snapshot();
    try { return fn(); } finally { assert.deepEqual(snapshot(),before); }
  };
  const load = opts=>stable(()=>{
    const result = opLoad({dir,space:'audit',format:'compact',logMetrics:true,...opts});
    if (result._format === 'compact') {
      assert.equal(result.size.outputBytes,bytes(result._rendered));
      assert.equal(result.size.diskBytesWritten,0);
      assert.equal(formatLoadOutput(result,'compact'),result._rendered);
    }
    return result;
  });
  const cliLoad = (...args)=>stable(()=>spawnSync(process.execPath,
    [cli,'load',...args],{cwd:dir,timeout:20000}));
  const run = (...args)=>cliLoad('--dir',dir,'--space','audit','--format','compact',...args);
  const json = (options,...args)=>{
    const file = path.join(root,'opts.json');
    fs.writeFileSync(file,JSON.stringify({dir,space:'audit',format:'compact',copy:false,...options}));
    return cliLoad('--input',file,...args);
  };
  return {write,load,run,dir,json,cliLoad};
}

test('A32-01 archived rows never become live list items after packing',t=>{
  const {write,load}=fixture(t);
  for (const section of ['Yang berlaku','Rujukan']) {
    for (const label of ['## Arsip','## Riwayat','**Arsip** —','**Riwayat** —']) {
      const body='## Tujuan\nD1\n## '+section+'\n- '+filler+'\n'+label+'\n- Klaim usang\n';
      write(body);
      for (const maxBytes of [4800,6400,8000]) {
        const out=load({maxBytes})._rendered;
        assert.ok(bytes(out)<=maxBytes);
        if (maxBytes===8000) assert.ok(out.endsWith(body));
        else assert.doesNotMatch(out,/Klaim usang/);
      }
    }
  }
});

test('A32-01 compact Batas stops at archive labels and preserves fenced content',t=>{
  const {write,load}=fixture(t);
  for (const sep of ['—','–',':','-']) {
    const p0='## Batas\r\nTetap 🔒\r\n~~~\r\n**Arsip** '+sep+'\r\n~~~\r\n';
    write(p0+'  **aRsIp** '+sep+' lama\r\n'+filler+'\r\n### Rujukan\r\n- Usang\r\n**Tujuan** — Aktif\r\n');
    const out=load({maxBytes:4800})._rendered;
    assert.ok(out.includes(p0));
    assert.match(out,/Aktif/);
    assert.doesNotMatch(out,/Usang|lama|MELEBIHI_PLAFON/);
    assert.match(load({format:'brief'}).activeBoard.batasBlock,/lama/);
  }
});

test('B01 small board and all topic slugs, exact CLI and copy',t=>{
  const {dir,write,load,run} = fixture(t);
  fs.copyFileSync(path.join(dir,'topik/umum.md'),path.join(dir,'topik/baru.md'));
  const body = '## Batas\r\n⚡ Wajib\r\n## Lain\r\nDetail\r\n';
  write(body);
  let copied;
  const out = load({copy:true,_clipboardWriter:s=>{copied=s;},maxActiveBytes:1});
  assert.equal(out._format,'compact');
  assert.equal(out.truncated,false);
  assert.match(out._rendered,/^RX: .* UTUH\nTOPIK\[baru, umum\]\n/);
  assert.ok(out._rendered.endsWith(header+body));
  assert.equal(copied,out._rendered);
  const r = run('--max-bytes',String(bytes(copied)));
  assert.equal(r.status,0,r.stderr.toString());
  assert.deepEqual(r.stdout,Buffer.from(copied));
});

test('B02 late repeated Batas, fences, bold, CRLF and UTF-8',t=>{
  const {write,load} = fixture(t);
  const first = '## Batas\r\n🔒 Satu\r\n### Syarat\r\nHanya sore\r\n';
  const second = '**Batas** — Dua\r\n**Penting:** tetap\r\n';
  write('x'.repeat(9600)+'\n~~~\n## Batas\nPALSU\n~~~\n'+first+'## Lain\n'+second+'\n');
  const out = load();
  assert.ok(out.truncated);
  assert.equal(out.activeBoard.batasBlocksCount,2);
  assert.ok(out._rendered.includes(first+second));
  assert.doesNotMatch(out._rendered,/PALSU|\uFFFD/);
  assert.match(out._rendered,/seksi non-Batas ditunda/);
});

for (const n of [6280,6335,6336,6399,6400,6401]) test('B03 N18-06 mandatory floor '+n,t=>{
  const {write,load,run,json} = fixture(t);
  const build = count=>write('x'.repeat(9000)+'\n## Batas\n🔒'+ 'a'.repeat(count)+'\n');
  const rx = 'RX: audit rev=1 batas=1 TUNDA\n';
  const prefix = 'TOPIK[umum]\n## Batas\n🔒';
  const fixed = bytes(rx+prefix+'\n');
  build(n-fixed);
  const normal = load();
  const warn = 'WARN: MUATAN_WAJIB_MELEBIHI_PLAFON\n';
  assert.equal(normal._rendered.includes(warn),n>6400);
  const marker = '[...seksi non-Batas ditunda; buka dengan load --format brief...]\n';
  assert.equal(bytes(marker),65);
  const expected = rx+(n>6400 ? warn : '')+prefix+'a'.repeat(n-fixed)+'\n'+(n<=6335 ? marker : '');
  assert.equal(normal._rendered,expected);
  assert.equal(normal.size.outputBytes,n+(n>6400 ? bytes(warn) : n<=6335 ? 65 : 0));
  assert.ok(normal._rendered.includes('🔒'+'a'.repeat(n-fixed)+'\n'));
  for (const maxBytes of [n,n+1]) assert.equal(load({maxBytes}).size.outputBytes,n);
  const fail = run('--max-bytes',String(n-1),'--copy');
  assert.equal(fail.status,1);
  assert.equal(fail.stdout.length,0);
  assert.match(fail.stderr.toString(),new RegExp((n-1)+'.*Minimum '+n+' B'));
  const pass = run();
  assert.equal(pass.status,0);
  assert.deepEqual(pass.stdout,Buffer.from(normal._rendered));
  const viaJson = json({});
  assert.equal(viaJson.status,0);
  assert.deepEqual(viaJson.stdout,Buffer.from(expected));
  const hard = json({maxBytes:n-1});
  assert.equal(hard.status,1);
  assert.equal(hard.stdout.length,0);
  assert.match(hard.stderr.toString(),new RegExp('Minimum '+n+' B'));
});

test('B04 prioritize P1, newest complete list items, deduplicate references',t=>{
  const {write,load} = fixture(t);
  write('## Yang berlaku\n- lama '+ 'a'.repeat(7100)+'\n  syarat lama\n- kedua\n- terakhir\n  syarat baru\n'+
    '## Rujukan\n- file.md\n- file.md\n## Titik lanjut\nBesok\n## Tujuan\nBelajar\n'+
    '## Belum diputuskan\nKapan\n## Batas\nTetap\n');
  const text = load()._rendered;
  assert.match(text,/Tetap[^]*Belajar[^]*Kapan[^]*Besok[^]*- kedua\n- terakhir\n  syarat baru/);
  assert.doesNotMatch(text,/lama/);
  assert.equal(text.split('file.md').length,2);
});

test('B05 invalid limits and failed copy are zero-write',t=>{
  const {load,run,dir} = fixture(t);
  let calls = 0;
  for (const maxBytes of [1,0,-1,1.5,null,true,'','1e3','9007199254740992']) {
    assert.throws(()=>load({maxBytes,copy:true,_clipboardWriter:()=>calls++}),{code:'ARGUMEN_TIDAK_SAH'});
  }
  assert.equal(calls,0);
  const missing = run('--max-bytes');
  assert.equal(missing.status,1);
  assert.equal(missing.stdout.length,0);
  const input = path.join(dir,'limit.json');
  fs.writeFileSync(input,'{"maxBytes":50}');
  const conflict = run('--max-bytes','45','--input',input);
  assert.equal(conflict.status,1);
  assert.equal(conflict.stdout.length,0);
  assert.match(conflict.stderr.toString(),/Konflik opsi/);
  for (const value of ['0','-1','1.5','abc']) {
    const r = run('--max-bytes',value);
    assert.equal(r.status,1);
    assert.equal(r.stdout.length,0);
    assert.match(r.stderr.toString(),/bilangan bulat positif/);
  }
});

test('B06 absent board, no topics, explicit budget above default',t=>{
  const {dir,write,load} = fixture(t);
  write('## Batas\n'+ 'z'.repeat(8200));
  const whole = load({maxBytes:9000});
  assert.equal(whole.truncated,false);
  assert.ok(whole.size.outputBytes > 8192 && whole.size.outputBytes <= 9000);
  fs.unlinkSync(path.join(dir,'AKTIF.md'));
  fs.unlinkSync(path.join(dir,'topik/umum.md'));
  assert.match(load()._rendered,/TOPIK\[\]\nWARN: PAPAN_TIDAK_ADA/);
});

test('B06 empty sections, pending journal, unchanged legacy formats',t=>{
  const {dir,write,load} = fixture(t);
  write('');
  const journal = path.join(dir,'.ctx-fold/journal');
  fs.mkdirSync(journal,{recursive:true});
  fs.writeFileSync(path.join(journal,'pending.json'),'{"status":"IN_PROGRESS"}');
  assert.match(load()._rendered,/batas=0 UTUH[^]*WARN: TRANSAKSI_TERTUNDA 1/);
  assert.equal(load({format:undefined})._format,'brief');
  for (const format of ['brief','bundle','json']) {
    const legacy = load({format,maxBytes:1});
    assert.equal(legacy._rendered,formatLoadOutput(legacy,format));
  }
});
