import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {opSetup,opLoad} from '../src/index.mjs';
import {formatTopicEntry} from '../src/ops/record-content.mjs';
import {guardGraph} from '../src/guards/graph.mjs';
import {guardPlan} from '../src/guards/render.mjs';
import {canonical} from '../src/guards/order.mjs';

const cli=fileURLToPath(new URL('../bin/ctx-fold.mjs',import.meta.url));
const entry=(id,relation='',statement='Klaim '+id,scope='saat uji')=>formatTopicEntry({
  id,statement,scope,source:'sesi sama',date:'2026-12-26',relation,
  kind:relation.startsWith('Menggantikan')?'Penggantian keputusan':id==='C0'?'Batasan':'Keputusan pemilik',
})+'\n';
const build=(text,board='D1')=>guardGraph([{slug:'a',text}],board);
const chain=entry('D1')+entry('E1','Mengecualikan D1')+entry('E1-K1','Mengoreksi E1');

test('nested, negation, two-step history, full tokens and fenced relations',()=>{
  const g=build(chain+entry('X1','Tidak mengoreksi D1; belum mengecualikan D1; tanpa mengoreksi D1; bukan mengoreksi D1','historis E1')+
    entry('X2','tidak mengoreksi D1; mengoreksi E1-K1')+'~~~\n- Hubungan — Mengoreksi D1\n~~~\n'+entry('D10')+entry('Y1','Mengoreksi D10'));
  assert.deepEqual(g.edges.map(e=>e.guardQid),['a#E1-K1','a#X2','a#E1']);
  assert.deepEqual(g.warnings,[]);
  assert.equal(build(chain,'~~~\nD1\n~~~\n## Riwayat\nD1').visited.length,0);
  assert.deepEqual(build(chain+entry('S1','Menggantikan E1')).visited,['a#D1','a#E1','a#E1-K1','a#S1']);
});

test('local first, global unique, qualified cross-topic and broken references',()=>{
  const docs=[{slug:'a',text:chain},{slug:'b',text:entry('D1')+entry('X1','Mengoreksi a#D1')+entry('X2','Mengoreksi E1')}];
  const run=board=>guardGraph(docs,board);
  assert.equal(run('D1').visited.length,0);
  assert.match(run('D1').warnings.join(),/AMBIGU papan:1 D1/);
  assert.deepEqual(run('b#D1').visited,['b#D1']);
  assert.deepEqual(run('a#D1.').visited,['a#D1','a#E1','a#E1-K1','b#X1','b#X2']);
  assert.match(build(entry('D1','Mengoreksi Z9')).warnings.join(),/PUTUS a#D1 Z9/);
  assert.match(build(entry('D1')+entry('D1')).warnings.join(),/ID_GANDA/);
});

test('replacement terminal, inherited Batas and dangling alert',()=>{
  const g=build(entry('C0')+entry('S1','Menggantikan C0')+entry('S2','Menggantikan S1')+
    entry('E0','Mengecualikan C0'),'C0');
  assert.equal(g.nodes.get('a#C0').active.qid,'a#S2');
  assert.equal(g.nodes.get('a#S2').batas,true);
  assert.deepEqual(g.edges.map(e=>e.tag),['SUPERSEDED_BY','SUPERSEDED_BY','DANGLING_GUARD_ALERT']);
  assert.match(guardPlan(g,600)('').text,/a#S2 DANGLING_GUARD_ALERT a#E0/);
});

test('quarantine propagates across replacement branches and cycles',()=>{
  for (const end of [entry('S3','Menggantikan S1'),entry('S3','Menggantikan S2')+entry('S4','Menggantikan S2')]) {
    const g=build(entry('D1')+entry('S1','Menggantikan D1')+entry('S2','Menggantikan S1')+end);
    assert.deepEqual(g.visited,[]);
    assert.match(g.warnings.join(),/KARANTINA a#D1/);
  }
  const cycle=build(entry('X1','Menggantikan X2')+entry('X2','Menggantikan X1'),'X1');
  assert.equal(cycle.visited.length,0);
  assert.match(cycle.warnings.join(),/SIKLUS/);
});

test('shared guards retain both edges, cycles stop and warn',()=>{
  const diamond=entry('D1')+entry('E1','Mengoreksi D1')+entry('E2','Mengoreksi D1')+entry('K1','Mengoreksi E1; Mengoreksi E2');
  assert.equal(build(diamond).edges.length,4);
  assert.deepEqual(build(diamond).warnings,[]);
  const cycle=build(entry('D1','Mengoreksi E1')+entry('E1','Mengoreksi D1'));
  assert.equal(cycle.edges.length,2);
  assert.match(cycle.warnings.join(),/SIKLUS_PENJAGA/);
});

test('UTF-8 radix and reversed discovery produce identical overflow and claims',()=>{
  const keys=['a','a#D10','z','日本','a#D1','café','b','a#D1-K1'];
  assert.deepEqual(canonical(keys),keys.slice().sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))));
  const docs=['z','日本','café'].map((slug,i)=>({slug,text:entry('X'+i,'Mengoreksi a#D1','z'.repeat(400))}));
  const base={slug:'a',text:chain};
  const run=topics=>guardPlan(guardGraph(topics,'a#D1'),600)('');
  const first=run([base,...docs]);
  assert.equal(first.hasOverflowBanner,true);
  assert.deepEqual(first,run([...docs.reverse(),base]));
});

test('long replacement chain is iterative, one visit per reachable node',()=>{
  const g=build(entry('C0')+Array.from({length:3000},(_,i)=>entry('C'+(i+1),'Menggantikan C'+i)).join(''),'C0');
  assert.equal(g.visited.length,3001);
  assert.equal(g.edges.length,3000);
  assert.equal(g.nodes.get('a#C3000').batas,true);
});

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cf-'));
  const dir=path.join(root,'space'), space='audit', old=process.env.CTX_FOLD_HOME;
  process.env.CTX_FOLD_HOME=path.join(root,'home');
  t.after(()=>{
    if (old===undefined) delete process.env.CTX_FOLD_HOME; else process.env.CTX_FOLD_HOME=old;
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(dir);
  opSetup({cwd:dir,space,local:true});
  const snapshot=()=>fs.readdirSync(root,{recursive:true}).sort().map(f=>{
    const full=path.join(root,f);
    return [f,fs.statSync(full).isFile()?fs.readFileSync(full):null];
  });
  const stable=fn=>{
    const before=snapshot();
    try { return fn(); } finally { assert.deepEqual(snapshot(),before); }
  };
  const write=(board,text=chain)=>{
    const header='# Uji\nRuang = audit · Revisi = 1\n';
    fs.writeFileSync(path.join(dir,'AKTIF.md'),header+board);
    fs.writeFileSync(path.join(dir,'topik','umum.md'),header+text);
  };
  const load=opts=>stable(()=>opLoad({dir,space,format:'compact',cFixed:true,...opts}));
  const run=(...args)=>stable(()=>spawnSync(process.execPath,[cli,'load','--dir',dir,'--space',space,
    '--format','compact','--c-fixed',...args],{encoding:'utf8'}));
  const withoutGraph=(...args)=>stable(()=>spawnSync(process.execPath,[cli,'load','--dir',dir,'--space',space,
    '--format','compact',...args],{encoding:'utf8'}));
  return {write,load,run,withoutGraph};
}

test('B unchanged by default, C opt-in CLI and hard cap before clipboard',t=>{
  const {write,load,run}=fixture(t);
  write('## Tujuan\nD1\n');
  assert.doesNotMatch(load({cFixed:false})._rendered,/WAJIB_CEK/);
  const out=load();
  assert.equal(out.guardSummary.claimsRenderedCount,2);
  assert.equal(run().stdout,out._rendered);
  const bad=run('--max-bytes','4');
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,'');
  let copied=false;
  assert.throws(()=>load({maxBytes:4,copy:true,_clipboardWriter:()=>{copied=true;}}),/Minimum/);
  assert.equal(copied,false);
});

test('only whole rendered evidence for this exact pair masks a guard',t=>{
  const {write,load}=fixture(t);
  const claim='x'.repeat(45)+' tidak 17.';
  const pair='umum#D1 EXCEPTED_BY umum#E1 — '+claim+' | Berlaku ketika — uji saja';
  const source=entry('D1')+entry('E1','Mengecualikan D1',claim,'uji saja');
  for (const partial of ['E1',pair.replace('tidak ',''),pair.replace('17','18'),pair.replace('uji saja','uji'),
    pair.replace(' | ','\n'),pair.replace('D1','D2'),pair.replace(' tidak 17.',''), '~~~\n'+pair+'\n~~~']) {
    write('## Tujuan\nD1\n'+partial+'\n',source);
    assert.match(load()._rendered,/WAJIB_CEK/);
  }
  write('## Tujuan\r\nD1\r\n- '+pair.replace('uji saja','uji   saja')+'\r\n',source);
  assert.equal(load().guardSummary.masked,1);
  write('## Tujuan\nD1\n- '+pair+'\n## Arsip\n'+'z'.repeat(7000),source);
  assert.equal(load().guardSummary.masked,1);
  write('## Tujuan\nD1\n## Arsip\n'+pair+'\n'+'z'.repeat(7000),source);
  assert.match(load()._rendered,/WAJIB_CEK/);
});

test('banner is not a claim, quotas, P0, optional deferral and drill-down',t=>{
  const {write,load,run}=fixture(t);
  const text=entry('D1')+entry('E1','Mengecualikan D1','z'.repeat(800));
  write('## Tujuan\nD1\n',text);
  const out=load();
  assert.equal(out.guardSummary.claimsRenderedCount,0);
  assert.equal(out.guardSummary.hasOverflowBanner,true);
  assert.match(out._rendered,/umum#D1 EXCEPTED_BY umum#E1/);
  assert.doesNotMatch(out._rendered,/seksi non-Batas|MELEBIHI_PLAFON/);
  for (const guardBytes of [1200,Infinity]) assert.equal(load({guardBytes}).guardSummary.claimsRenderedCount,1);
  assert.match(run('--id','umum#D1').stdout,/z{800}/);
  assert.throws(()=>load({id:'hilang'}),/Target/);
  write('## Batas\nD1\n'+'a'.repeat(6000)+'\n## Arsip\n'+'x'.repeat(7000),text);
  const packed=load();
  assert.match(packed._rendered,/seksi non-Batas/);
  assert.match(packed._rendered,/PENJAGA_TERTUNDA/);
  const floor=Buffer.byteLength('RX: audit rev=1 batas=1 TUNDA\nTOPIK[umum]\n## Batas\nD1\n'+'a'.repeat(6000)+'\n'
    +'WARN: TIDAK_LENGKAP — jangan simpulkan keputusan sebelum bukti diperiksa.\n'
    +'PENJAGA_TERTUNDA — buka tiap target dengan load --format compact --c-fixed --id <targetQid>\n'
    +'umum#D1 EXCEPTED_BY umum#E1\n');
  assert.equal(load({maxBytes:floor}).size.outputBytes,floor);
  assert.throws(()=>load({maxBytes:floor-1}),/Minimum/);
  write('## Batas\nD1\n'+'a'.repeat(6500)+'\n## Arsip\n'+'x'.repeat(7000),text);
  const overflow=load()._rendered;
  assert.match(overflow,/PENJAGA_TERTUNDA/);
  assert.match(overflow,/MELEBIHI_PLAFON/);
  assert.match(overflow,/a{6500}/);
  assert.throws(()=>load({maxBytes:6400}),/Minimum/);
});

test('input bounds fail explicitly without touching the workspace',t=>{
  const {write,load}=fixture(t);
  write('D1','x'.repeat(4*1024*1024));
  assert.throws(()=>load(),/Batas baca/);
});

test('S1/S3 shared source never pulls a hub or an unrelated incident',()=>{
  const text=entry('M04D2')+entry('M19E1','Mengecualikan M04D2')+entry('M00G1')+
    entry('M04D3')+entry('M14D3');
  const g=build(text,'M04D2 dan M04D3');
  assert.deepEqual(g.visited,['a#M04D2','a#M04D3','a#M19E1']);
  assert.match(guardPlan(g,600)('').text,/Klaim M19E1 \| Berlaku ketika — saat uji/);
});

test('S6 synthetic topic counts and permuted relation order',()=>{
  for (const [count,total] of [[50,256],[125,631]]) {
    const docs=Array.from({length:count},(_,i)=>({slug:'a/'+i,text:''}));
    for (let i=0;i<total;i++) docs[i%count].text+=entry('D'+i,i?'Mengoreksi D'+(i-1):'');
    const g=guardGraph(docs,'D0');
    assert.equal(g.nodes.size,total);
    assert.equal(g.visited.length,total);
    assert.equal(g.relationCount,total-1);
    const forward=guardPlan(g,600)('').text;
    assert.equal(guardPlan(guardGraph(docs.reverse(),'D0'),600)('').text,forward);
  }
  const run=rel=>guardPlan(build(entry('D1')+entry('D2')+entry('X1',rel),'D1 D2'),600)('').text;
  assert.equal(run('Mengoreksi D2; Mengecualikan D1'),run('Mengecualikan D1; Mengoreksi D2'));
});

test('read fresh each call, reject missing CLI targets and malformed replacements',t=>{
  const {write,load,run}=fixture(t);
  write('## Tujuan\nD1\n',entry('D1'));
  assert.equal(load().guardSummary.edges,0);
  write('## Tujuan\nD1\n',chain);
  assert.equal(load().guardSummary.edges,2);
  assert.match(run('--topic','umum','--id','D1').stdout,/Sumber — sesi sama/);
  const bad=run('--id','Z9');
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,'');
  write('## Tujuan\nD1\n',entry('D1')+entry('S1','Menggantikan D1, D2'));
  assert.match(load()._rendered,/KARANTINA umum#S1/);
});

function quarantined(g,ids) {
  for (const id of ids) {
    const qid='a#'+id;
    assert.equal(g.nodes.get(qid).active,undefined);
    assert.ok(g.warnings.some(w=>w.startsWith('KARANTINA '+qid+' ')));
  }
  assert.deepEqual(g.visited,[]);
  assert.deepEqual(g.edges,[]);
}

test('N28-01 all competing successors and later branches are quarantined',()=>{
  const ids=['C0','D1','S1','S2','S1b','S2b'];
  const blocks=[entry('C0'),entry('D1','Menggantikan C0'),entry('S1','Menggantikan D1'),
    entry('S2','Menggantikan D1'),entry('S1b','Menggantikan S1'),entry('S2b','Menggantikan S2')];
  for (const text of [blocks.join(''),blocks.reverse().join('')]) quarantined(build(text,ids.join(' ')),ids);
});

test('N28-02 invalid and duplicate replacements retain dependencies and Batas',()=>{
  const s=entry('S1','Menggantikan C0');
  for (const middle of [s+s,entry('S1')+s,s+entry('S1'),s+'- Pernyataan — duplikat\n']) {
    const g=build(entry('C0')+middle+entry('S2','Menggantikan S1'),'C0 S1 S2');
    quarantined(g,['C0','S1','S2']);
    assert.equal(g.nodes.get('a#S2').batas,true);
  }
  quarantined(build(entry('D1')+entry('D2')+entry('S1','Menggantikan D1, D2')),['D1','D2','S1']);
});

test('N28-03 archived evidence cannot mask a live guard on the whole board',t=>{
  const {write,load}=fixture(t);
  const pair='umum#D1 EXCEPTED_BY umum#E1 — Klaim E1 | Berlaku ketika — saat uji';
  for (const label of ['## Riwayat','## Arsip','**Riwayat** —','**Arsip** —']) {
    write('## Tujuan\nD1\n'+label+'\n**Catatan lama:**\n'+pair+'\n');
    const out=load();
    assert.equal(out.guardSummary.masked,0);
    assert.ok(out._rendered.includes(label));
    assert.match(out._rendered,/WAJIB_CEK/);
  }
});

test('A32-01 masking respects source history across list selection and caps',t=>{
  const {write,load,run}=fixture(t);
  const source=entry('D1')+entry('E1','Mengecualikan D1');
  const ev='- umum#D1 EXCEPTED_BY umum#E1 — Klaim E1 | Berlaku ketika — saat uji';
  for (const section of ['Yang berlaku','Rujukan']) {
    const prefix='## Tujuan\nD1\n## '+section+'\n- '+'z'.repeat(7000)+'\n';
    for (const label of ['## Arsip','## Riwayat','**Arsip** —','**Riwayat** —']) {
      write(prefix+label+'\n'+ev+'\n',source);
      for (const maxBytes of [4800,6400,8000]) {
        const out=load({maxBytes});
        assert.equal(out.guardSummary.masked,0);
        assert.equal(out.guardSummary.claimsRenderedCount,1);
        assert.ok(out._rendered.includes('WAJIB_CEK\n'+ev.slice(2)));
        assert.equal(out._rendered.includes(ev),maxBytes===8000);
        assert.equal(out.size.outputBytes,Buffer.byteLength(out._rendered));
        assert.ok(out.size.outputBytes<=maxBytes);
        const r=run('--max-bytes',String(maxBytes));
        assert.equal(r.status,0);
        assert.equal(r.stdout,out._rendered);
      }
    }
    for (const sep of ['—','–',':','-']) {
      write(prefix+'**Arsip** '+sep+'\n'+ev.replace('Klaim E1','Klaim usang')+'\n',source);
      const out=load();
      assert.doesNotMatch(out._rendered,/usang/);
      assert.equal(out.guardSummary.claimsRenderedCount,1);
      write(prefix+ev+'\n**Arsip** '+sep+'\n- Lama\n',source);
      assert.equal(load().guardSummary.masked,1);
    }
  }
});

test('A32-01 archived nested Batas stays mandatory without certifying a guard',t=>{
  const {write,load}=fixture(t);
  const ev='- umum#D1 EXCEPTED_BY umum#E1 — Klaim E1 | Berlaku ketika — saat uji';
  const p0='### Batas\r\n'+ev+'\r\n';
  write('## Tujuan\r\nD1\r\n## Arsip\r\n'+'z'.repeat(7000)+'\r\n'+p0,
    entry('D1')+entry('E1','Mengecualikan D1'));
  const out=load();
  assert.ok(out._rendered.includes(p0));
  assert.equal(out.guardSummary.masked,0);
  assert.equal(out.guardSummary.claimsRenderedCount,1);
});

test('N28-04 replaced guard alerts the current target and reaches nested corrections',()=>{
  const g=build(entry('D1')+entry('S1','Menggantikan D1')+entry('E1','Mengecualikan D1')+
    entry('E2','Menggantikan E1')+entry('K1','Mengoreksi E2'),'S1');
  assert.ok(g.warnings.includes('DANGLING_GUARD_ALERT a#S1 a#E2'));
  assert.deepEqual(g.visited,['a#E2','a#K1','a#S1']);
  assert.match(guardPlan(g,600)('').text,/a#S1 DANGLING_GUARD_ALERT a#E2 — Klaim E2/);
});

test('N28-05 BOM, ordinary emphasis and fenced headings preserve history',()=>{
  for (const label of ['## Riwayat','## Arsip','**Riwayat** :','**Arsip** –']) {
    const board='\uFEFF'+label+'\r\n**Catatan lama:** D1\n**Catatan** — D1\n~~~\n## Tujuan\n~~~\nD1';
    assert.deepEqual(build(chain,board).visited,[]);
    for (const start of ['## Tujuan','**Rujukan** -','**Batas** —']) {
      assert.equal(build(chain,board+'\n'+start+'\nD1').visited.length,3);
    }
  }
});

test('N28-06 prose and URLs stay quiet while explicit missing and ambiguous IDs warn',()=>{
  const docs=['a','b'].map(slug=>({slug,text:entry('D1')}));
  const g=guardGraph(docs,'P0 S1 V8 R13-01 PR#42 https://example.com/a#D1 http://test/D1');
  assert.deepEqual(g.warnings,[]);
  assert.deepEqual(g.visited,[]);
  assert.deepEqual(guardGraph(docs,'D1 a#Z9 topik/b.md#Z8').warnings,
    ['AMBIGU papan:1 D1','PUTUS papan:1 a#Z9','PUTUS papan:1 b#Z8']);
});

test('N28-07 extra targets invalidate only the malformed clause',()=>{
  for (const verb of ['Mengoreksi','Mengecualikan']) for (const sep of [', ', ',', ' ']) {
    const g=build(entry('D1')+entry('D2')+entry('K1',verb+' D1'+sep+'D2; Mengoreksi D2'),'D1 D2');
    assert.match(g.warnings.join(),/RELASI_TIDAK_SAH a#K1/);
    assert.deepEqual(g.edges.map(e=>e.targetQid),['a#D2']);
  }
});

test('N28-08 quarantined drill-down includes raw evidence without active credit',t=>{
  const {write,load,run}=fixture(t);
  write('D1',entry('D1')+entry('S1','Menggantikan D1')+entry('S2','Menggantikan D1'));
  const out=run('--id','umum#D1');
  assert.equal(out.status,0);
  assert.match(out.stdout,/umum#D1 KARANTINA\n## D1 /);
  assert.ok(out.stdout.includes(entry('D1').trim()));
  assert.doesNotMatch(out.stdout,/umum#D1 AKTIF/);
  assert.equal(load({id:'D1'}).guardSummary.claimsRenderedCount,0);
  write('D1',entry('D1')+entry('D1','','kedua'));
  assert.match(load({id:'D1'})._rendered,/Klaim D1[\s\S]+kedua/);
});

test('N28-09 CLI and API reject id or topic without C-fixed',t=>{
  const {write,load,withoutGraph}=fixture(t);
  write('D1');
  for (const [key,value] of [['id','umum#D1'],['topic','umum']]) {
    assert.throws(()=>load({cFixed:false,[key]:value}),{code:'ARGUMEN_TIDAK_SAH'});
    const out=withoutGraph('--'+key,value);
    assert.equal(out.status,1);
    assert.equal(out.stdout,'');
    assert.match(out.stderr,/ARGUMEN_TIDAK_SAH/);
  }
});
