import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { opSetup, opRecord, opSave, opLoad, previewRecord, extractLastEntryId } from '../src/index.mjs';
import { findTopicEntrySection, parseTopicEntriesIndex, findDuplicateClaimInTopic } from '../src/ops/preview-record.mjs';
import { parseMarkdownHeadings, sha256Bytes } from '../src/utf8.mjs';
import { JournalSnapshot } from '../src/ops/journal-evidence.mjs';

const cli = fileURLToPath(new URL('../bin/ctx-fold.mjs',import.meta.url));
const topic = 'topik/umum.md', active = 'AKTIF.md', space = 'audit';
const adr = (id='D1',text='Awal',rel='',target=topic,type='DECISION',extra='') =>
  '- [TYPE: '+type+']\n  - ID: '+id+'\n  - Klaim: '+text+'\n  - Target: '+target+
  (type==='SUPERSEDE'?' | papan: Batas':'')+'\n  - Relasi: '+rel+'\n  - Sumber: audit\n'+extra;
const A = adr(), B = adr('D2','Kedua'), X = adr('X8','Awal');
const read = f => fs.readFileSync(f,'utf8');
const code = value => e => e.code === value;
function files(dir) {
  return Object.fromEntries(fs.readdirSync(dir,{recursive:true}).sort()
    .filter(f=>fs.statSync(path.join(dir,f)).isFile())
    .map(f=>[f,fs.readFileSync(path.join(dir,f)).toString('base64')]));
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ctx19-'));
  const dir = path.join(root,'space');
  const old = process.env.CTX_FOLD_HOME;
  process.env.CTX_FOLD_HOME = path.join(root,'home');
  t.after(()=>{
    if (old===undefined) delete process.env.CTX_FOLD_HOME;
    else process.env.CTX_FOLD_HOME=old;
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(dir);
  opSetup({local:true,cwd:dir,space});
  const file = name => path.join(dir,name);
  const folder = file('.ctx-fold/journal');
  const journals = () => fs.readdirSync(folder).filter(n=>n.endsWith('.json')).map(n=>{
    const f=path.join(folder,n);
    return { f, tx:JSON.parse(read(f)) };
  });
  const journal = (id='D1') => journals().find(({tx})=>tx.effectiveEntryId===id);
  const change = (id,edit) => {
    const {f,tx}=journal(id);
    edit(tx);
    fs.writeFileSync(f,JSON.stringify(tx));
  };
  const stable = fn => {
    const before=files(dir);
    const result=fn();
    assert.deepEqual(files(dir),before);
    return result;
  };
  const save = (adrText=A,commit=true)=>opSave({cwd:dir,adrText,commit,format:'json'});
  const reject = (input,err='KONFLIK_ID') => stable(()=>{
    for (const commit of [false,true]) assert.throws(()=>save(input,commit),code(err));
  });
  const args = {dir,space,id:'D1',statement:'Awal',source:'audit',topic,active,activeUpdate:'Awal (D1).'};
  const record = opts=>opRecord({...args,...opts});
  const recover = ()=>opRecord({dir,space,recover:true});
  const cut = ()=>assert.throws(()=>record({_simulateInterruptAfter:'after-topic'}),code('TRANSAKSI_TERTUNDA'));
  return {dir,file,folder,journal,journals,change,stable,save,reject,args,record,recover,cut};
}
function onRename(fn, body) {
  const original=fs.renameSync;
  fs.renameSync=function(a,b) {
    const value=original(a,b);
    if (String(b).endsWith('.json') && String(b).includes('journal')) fn(JSON.parse(read(b)),b);
    return value;
  };
  try { return body(); } finally { fs.renameSync=original; }
}

test('A1: pre-transform fingerprint binds the same correction in both APIs',t=>{
  const w=fixture(t);
  w.save();
  const correction={author:'Pemilik',statement:'Revisi',correction:true,activeUpdate:'Revisi (D1-K1).'};
  const input=adr('D1','Revisi','Mengoreksi D1');
  w.record(correction);
  w.stable(()=>{
    assert.equal(w.save(input).items[0].status,'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(w.record(correction).written,false);
  });
  w.change('D1-K1',tx=>tx.fingerprint='0'.repeat(64));
  w.reject(input);
});

test('A1/C6-4: base retry ignores earlier correction, stale revisions fail',t=>{
  const w=fixture(t);
  w.save(A+adr('D1','Revisi','Mengoreksi D1'));
  fs.renameSync(w.journal('D1-K1').f,path.join(w.folder,'00.json'));
  w.stable(()=>{
    assert.equal(w.record({author:'Pemilik'}).written,false);
    for(const key of ['expectedTopicRevision','expectedActiveRevision','expectedTopicVersion','expectedActiveVersion']){
      for (const fn of [opRecord,previewRecord]) assert.throws(()=>fn({...w.args,author:'Pemilik',[key]:999}),code('KONFLIK_REVISI'));
    }
  });
});

test('A1/A3: marker remains valid on later same-topic revision but not on another board',t=>{
  const w=fixture(t);
  w.record({activeUpdate:null});
  fs.copyFileSync(w.file(active),w.file('AKTIF2.md'));
  w.stable(()=>assert.throws(()=>previewRecord({...w.args,active:'AKTIF2.md',activeUpdate:null}),code('KONFLIK_ID')));
  w.record({id:'D2',statement:'Lanjut',activeUpdate:null});
  w.stable(()=>assert.equal(w.record({activeUpdate:null}).written,false));
});

for(const stage of ['PENDING','DONE']) test('A1/A2: interrupted solo '+stage,t=>{
  const w=fixture(t);
  const opts={active:null,activeUpdate:'Argumen yatim'};
  onRename(tx=>{
    if(tx.status==='IN_PROGRESS' && tx.steps.topic===stage) throw Error('interrupted');
  },()=>assert.throws(()=>w.record(opts),/interrupted/));
  assert.equal(w.journal().tx.activeUpdate,null);
  assert.equal(w.journal().tx.steps.active,'SKIPPED');
  w.recover();
  if(stage==='PENDING') {
    assert.equal(w.journal().tx.resolution,'BATAL_SEBELUM_TULIS_TOPIK');
    fs.renameSync(w.journal().f,path.join(w.folder,'00.json'));
    w.record(opts);
  } else w.change('D1',tx=>tx.activeUpdate='Argumen yatim');
  w.stable(()=>assert.equal(w.record(opts).written,false));
});

for(const [label,edit] of Object.entries({
  status:t=>t.status='UNKNOWN_STATUS',space:t=>t.spaceId='other',old:t=>t.schemaVersion=2,
  future:t=>t.schemaVersion=99,steps:t=>t.steps={topic:'PENDING',active:'DONE'},
  skipped:t=>t.steps.active='SKIPPED',path:t=>t.topicPath='../umum.md',
  physical:t=>t.topicRealPath=t.activeRealPath
})) test('A2/C6-1: reject without journal mutation '+label,t=>{
  const w=fixture(t);
  w.cut();
  w.change('D1',edit);
  w.stable(()=>assert.throws(w.recover,code('KONFLIK_PEMULIHAN')));
});

test('A3/K2: supersession does not authorize an absent summary',t=>{
  const w=fixture(t);
  const s=adr('S1','Cek ulang','Menggantikan C1',topic,'SUPERSEDE');
  w.save(adr('C1','Cek','',topic,'CONSTRAINT'));
  w.save(s);
  w.save(adr('S2','Cek lagi','Menggantikan S1',topic,'SUPERSEDE'));
  w.stable(()=>assert.equal(w.save(s).written,false));
  w.change('S1',tx=>tx.activeUpdate='Tidak ada.');
  w.reject(s+'  - Ringkasan papan: Tidak ada.\n');
});

test('A3: identical custom summaries have ambiguous ownership',t=>{
  const w=fixture(t);
  const custom='  - Ringkasan papan: Sama.\n';
  w.save(A+custom); w.save(B+custom);
  w.reject(A+custom);
  w.stable(()=>assert.throws(()=>w.save(B+custom),/AMBIGUOUS_SHARED_ACTIVE_UPDATE/));
});

test('A4/C6-2: empty history differs from partial history on the same board',t=>{
  const w=fixture(t);
  w.record();
  fs.renameSync(w.folder,w.file('old'));
  const run=dry=>spawnSync(process.execPath,[cli,'record','--dir',w.dir,'--space',space,'--topic',topic,
    '--active',active,'--id','D1','--statement','Awal','--source','audit','--active-update','Awal (D1).',
    ...(dry?['--dry-run']:[])],{cwd:w.dir,encoding:'utf8'});
  for(const dry of [true,false])assert.equal(run(dry).status,0);
  w.record({id:'D2',statement:'Kedua',activeUpdate:'Kedua.'});
  w.stable(()=>{
    for(const dry of [true,false]){
      const r=run(dry);
      assert.equal(r.status,1);
      assert.match(r.stdout,/MISSING_ENTRY_IN_PARTIAL_JOURNAL_HISTORY/);
    }
  });
});

test('A4: require an unbroken cross-topic chain',t=>{
  const w=fixture(t);
  w.save(A+adr('D2','Kedua','','topik/b.md')+adr('D3','Ketiga'));
  w.stable(()=>assert.equal(w.save().written,false));
  w.change('D2',tx=>tx.previousActiveVersion='1'.repeat(64));
  w.reject(A);
});

for(const second of ['N1','N2']) test('A5: new topic changed before skip '+second,t=>{
  const w=fixture(t);
  const input=id=>adr(id,'Baru','','topik/baru.md');
  let fired=false;
  onRename(tx=>{
    if(tx.status==='COMMITTED'&&!fired){
      fired=true;
      fs.appendFileSync(w.file('topik/baru.md'),'edit\n');
    }
  },()=>assert.throws(()=>w.save(input('N1')+input(second)),e=>
    e.code==='KONFLIK_REVISI' && e.details.batchReport[0].outcome==='completed'));
  assert.ok(fired);
  assert.equal(w.journals().length,1);
});

test('A5: partial report identifies the exact recoverable transaction',t=>{
  const w=fixture(t);
  try{
    onRename(tx=>{
      if(tx.status==='COMMITTED')process.env.CTX_FOLD_SIMULATE_INTERRUPT='after-topic';
    },()=>assert.throws(()=>w.save(A+B),e=>e.code==='TRANSAKSI_TERTUNDA' &&
      e.details.batchReport[1].transactionId===w.journal('D2').tx.txId));
  } finally { delete process.env.CTX_FOLD_SIMULATE_INTERRUPT; }
  w.recover();
  w.stable(()=>assert.equal(w.save(A+B).written,false));
});

test('A6/K1: skip and recovery respect existing locks',t=>{
  const w=fixture(t);
  w.save();
  for(const value of ['','{',JSON.stringify({pid:99999999,acquiredAt:'1970-01-01'})]){
    fs.writeFileSync(w.file('.ctx-fold/write.lock'),value);
    w.stable(()=>{
      for(const fn of [w.recover,()=>w.save(A),()=>w.save(X)]) assert.throws(fn,code('KONFLIK_PENULIS'));
    });
  }
});

test('A6: detect a changed later target before first write',t=>{
  const w=fixture(t),other=w.file('topik/b.md'),orig=fs.openSync;
  fs.copyFileSync(w.file(topic),other);
  const before=read(w.file(active));
  let fired=false;
  try {
    fs.openSync=function(f,...a){
      if(!fired&&String(f).endsWith('write.lock')){ fired=true; fs.appendFileSync(other,'edit\n'); }
      return orig.call(fs,f,...a);
    };
    assert.throws(()=>w.save(A+adr('N1','Baru','','topik/b.md')),code('KONFLIK_REVISI'));
  }finally{ fs.openSync=orig; }
  assert.ok(fired);
  assert.equal(read(w.file(active)),before);
  assert.doesNotMatch(read(w.file(topic)),/^## D1 /m);
});

test('A6/K3: duplicate source must be consistent or genuinely absent',t=>{
  const w=fixture(t);
  w.save();
  const skip=()=>assert.equal(w.save(X).items[0].duplicateOfId,'D1');
  w.stable(skip);
  w.change('D1',tx=>tx.fingerprint='0'.repeat(64));
  w.reject(X);
  w.change('D1',tx=>tx.status='IN_PROGRESS');
  w.reject(X,'TRANSAKSI_TERTUNDA');
  fs.renameSync(w.journal().f,w.file('archived'));
  w.stable(skip);
});

test('A7/C6-4: literal IDs, inline backticks, mixed fences, H2 prose',()=>{
  const q=String.fromCharCode(96).repeat(3);
  const txt=['\uFEFF## D1-K1 · Koreksi',q+'inline'+q,'## D1 · Awal',q+'~md','~~~',q+'js',
    '## D9 · Contoh',q,'akhir','## Catatan Prosa Tanpa ID','- Hubungan — Menggantikan D999',
    '- Pernyataan dan pihak yang menyampaikan — Bocor'].join('\r\n');
  assert.deepEqual(parseMarkdownHeadings(Buffer.from(txt)).map(h=>h.title),['D1-K1 · Koreksi','D1 · Awal','Catatan Prosa Tanpa ID']);
  const idx=parseTopicEntriesIndex(txt);
  assert.deepEqual([...idx.entries.keys()],['D1-K1','D1']);
  assert.deepEqual(idx.entries.get('D1').relations,[]);
  assert.equal(findDuplicateClaimInTopic(txt,'Bocor'),null);
  assert.equal(findTopicEntrySection(txt,'D1').bodyLines.at(-1),'akhir');
  assert.equal(extractLastEntryId(txt),'D1');
});

test('N11-04/A7: legacy IDs survive exact retry',t=>{
  const w=fixture(t);
  for(const id of ['D-1','N'.repeat(50),'Catatan Lama','X9:2']){
    w.record({id,statement:id,activeUpdate:id+'.'});
    w.stable(()=>assert.equal(w.record({id,statement:id,activeUpdate:id+'.'}).written,false));
    assert.ok(parseTopicEntriesIndex(read(w.file(topic))).entries.has(id));
    assert.equal(extractLastEntryId(read(w.file(topic))),id);
    assert.equal(findDuplicateClaimInTopic(read(w.file(topic)),id)?.id,id);
  }
});

const dry = (w,opts={})=>previewRecord({...w.args,requireCommittedJournal:false,...opts});
const unnumber = f=>fs.writeFileSync(f,read(f).replace(/ · Revisi = \d+/,''));

test('N11-01: virtual duplicate, full, partial and empty board history',t=>{
  const w=fixture(t);
  w.save();
  const batch=adr('N1','Baru')+adr('X8','Baru');
  const check=commit=>assert.equal(w.save(batch,commit).items[1].duplicateOfId,'N1');
  w.stable(()=>check(false));
  check(true);
  w.stable(()=>assert.equal(w.save(X).items[0].duplicateOfId,'D1'));
  fs.unlinkSync(w.journal().f);
  w.stable(()=>{
    for(const commit of [false,true]) assert.throws(()=>w.save(X,commit),e=>
      e.code==='KONFLIK_ID' && e.details.reason==='MISSING_ENTRY_IN_PARTIAL_JOURNAL_HISTORY');
  });
  fs.unlinkSync(w.journal('N1').f);
  w.stable(()=>assert.equal(w.save(X).items[0].duplicateOfId,'D1'));
});

for(const correction of [false,true]) test('N11-02: kind without journal, correction='+correction,t=>{
  const w=fixture(t);
  w.record();
  const opts=correction?{correction,correctionId:'D1-K1',statement:'Baru',activeUpdate:'Baru.'}:{};
  if(correction) w.record(opts);
  for(const {f} of w.journals()) fs.unlinkSync(f);
  w.stable(()=>{
    const wrong={...opts,kind:'Lain'};
    assert.throws(()=>dry(w,wrong),code('KONFLIK_ID'));
    assert.throws(()=>w.record(wrong),code('KONFLIK_ID'));
  });
});

test('N11-03: null board revision, direct and chained retry',t=>{
  const w=fixture(t);
  unnumber(w.file(active));
  w.record();
  const retry=()=>w.stable(()=>{
    assert.equal(dry(w).status,'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(w.record().activeRevision,null);
  });
  assert.equal(w.journal().tx.expectedActiveRevision,null);
  retry();
  w.record({id:'D2',statement:'Kedua',activeUpdate:'Kedua.'});
  retry();
  w.change('D2',tx=>{tx.expectedActiveRevision=1;tx.targetActiveRevision=tx.newActiveRevision=2;});
  w.stable(()=>assert.throws(()=>w.record(),code('KONFLIK_ID')));
});

test('N11-03: numbered endpoint cannot regress even with matching hash',t=>{
  const w=fixture(t);
  w.record();
  const f=w.file(active);
  fs.writeFileSync(f,read(f).replace('Revisi = 2','Revisi = 1'));
  w.change('D1',tx=>tx.newActiveVersion=tx.expectedNewActiveVersion=sha256Bytes(fs.readFileSync(f)));
  w.stable(()=>assert.throws(()=>w.record(),code('KONFLIK_ID')));
});

test('N11-03: unnumbered topic reconciliation leaves no pending journal',t=>{
  const w=fixture(t);
  unnumber(w.file(topic));
  w.record({active:null,activeUpdate:null});
  fs.unlinkSync(w.journal().f);
  const hash=name=>sha256Bytes(fs.readFileSync(w.file(name)));
  w.stable(()=>assert.throws(()=>w.record({reconcileActive:true,expectedTopicVersion:hash(topic),
    expectedActiveVersion:hash(active),expectedActiveRevision:1}),code('ARGUMEN_TIDAK_SAH')));
  assert.equal(w.record({id:'D2',statement:'Kedua',activeUpdate:'Kedua.'}).written,true);
});

test('N11-04: prose closes an entry without inventing another',()=>{
  for(const heading of ['Ringkasan','Catatan: Hasil Rapat','Referensi - Eksternal']){
    const text=['## D1 · Awal','isi','## '+heading,'- Pernyataan dan pihak yang menyampaikan — Bocor'].join('\n');
    assert.deepEqual([...parseTopicEntriesIndex(text).entries.keys()],['D1']);
    assert.equal(findDuplicateClaimInTopic(text,'Bocor'),null);
    assert.equal(extractLastEntryId(text),'D1');
    assert.deepEqual(findTopicEntrySection(text,'D1').bodyLines,['isi']);
  }
});

test('N11-05: final edge needs both unchanged lines and actual update',t=>{
  const w=fixture(t);
  w.save(A+B);
  const original=w.journal('D2').tx;
  for(const change of [{activeUnchangedLinesDigest:'0'.repeat(64)},{activeUpdate:'Hilang.'}]){
    w.change('D2',tx=>Object.assign(tx,original,change));
    w.reject(A);
  }
});

test('N11-06: damaged cancellation cannot be ignored',t=>{
  const w=fixture(t);
  onRename(tx=>{if(tx.steps.topic==='PENDING') throw Error('cut');},
    ()=>assert.throws(()=>w.record(),/cut/));
  w.recover();
  const {f,tx:original}=w.journal();
  assert.equal(original.resolution,'BATAL_SEBELUM_TULIS_TOPIK');
  w.record();
  w.stable(()=>assert.equal(w.record().written,false));
  for(const change of [{targetTopicRevision:9},{activePreWriteVerified:false},
      {activeIntegrityFailed:true},{conflictReason:'rusak'}]){
    fs.writeFileSync(f,JSON.stringify({...original,...change}));
    w.stable(()=>assert.throws(()=>w.record(),code('KONFLIK_ID')));
  }
});

test('N11-07: normalized section for ordinary, marker, correction and pending retries',t=>{
  const w=fixture(t), section={activeSection:'  YANG BERLAKU '};
  w.record();
  const retry=opts=>w.stable(()=>{
    assert.equal(dry(w,{...opts,...section}).status,'IDEMPOTEN_TIDAK_DIUBAH');
    assert.equal(w.record({...opts,...section}).written,false);
  });
  retry({});
  const marker={id:'D2',statement:'Kedua',activeUpdate:null};
  w.record(marker);
  retry(marker);
  const corr={statement:'Baru',correction:true,activeUpdate:'Baru.',kind:''};
  w.record(corr);
  retry(corr);
  const pending={id:'D3',statement:'Lanjut',activeUpdate:'Lanjut.'};
  assert.throws(()=>w.record({...pending,_simulateInterruptAfter:'after-topic'}),code('TRANSAKSI_TERTUNDA'));
  w.record({...pending,...section});
  assert.equal(w.journal('D3').tx.status,'COMMITTED');
});

test('N11-08: multiple Batas warning and pending transaction identity',t=>{
  const w=fixture(t);
  fs.appendFileSync(w.file(active),'\n## Batas\nA\n## Batas\nB\n');
  assert.match(opLoad({cwd:w.dir,format:'brief'})._rendered,/\[BATAS_GANDA\]/);
  const ws={internalDir:w.file('.ctx-fold')};
  const before=new JournalSnapshot(ws);
  w.record();
  const after=new JournalSnapshot(ws);
  w.change('D1',tx=>tx.status='IN_PROGRESS');
  for(const snapshot of [before,after]) assert.throws(()=>snapshot.checkStable(),e=>
    e.code==='TRANSAKSI_TERTUNDA' && e.details.blockingTransactionId===w.journal().tx.txId &&
    e.details.blockingStatus==='IN_PROGRESS');
});

test('P1-3/C6-5: complete Batas across window, JSON copy, no load metrics',t=>{
  const w=fixture(t),f=w.file(active),q=String.fromCharCode(96).repeat(3);
  const header=read(f).split('\n').slice(0,3).join('\n');
  const data=[header,'**Batas** — '+ 'ü'.repeat(200),q+'bash','# komentar',q,'**Penting:** lanjut',
    '**Riwayat** — lain','## Batas','Wajib kedua 👋'].join('\r\n');
  fs.writeFileSync(f,data);
  const opts={cwd:w.dir,logMetrics:true,maxActiveBytes:256};
  for(const log of [false,true]){
    if(log)fs.writeFileSync(w.file('.ctx-fold/metrics.jsonl'),'{}\n');
    w.stable(()=>{
      for(const format of ['brief','bundle']){
        const x=opLoad({...opts,format});
        assert.equal(x.activeBoard.batasBlocksCount,2);
        assert.ok(x.activeBoard.batasOutsideWindow);
        assert.match(x._rendered,/BATAS WAJIB \(UTUH\)[\s\S]*# komentar[\s\S]*Penting:[\s\S]*Wajib kedua/);
        assert.equal(Buffer.byteLength(x.activeBoard.content),x.activeBoard.returnedBytes);
      }
      for(const pretty of [true,false]){
        let clip;
        const x=opLoad({...opts,pretty,format:'json',copy:true,_clipboardWriter:s=>clip=s});
        assert.equal(JSON.parse(clip).copiedToClipboard,false);
        assert.equal(JSON.parse(x._rendered).copiedToClipboard,true);
        assert.equal(x.size.outputBytes,Buffer.byteLength(x._rendered));
      }
      assert.throws(()=>opLoad({...opts,copy:true,_clipboardWriter(){throw Error('offline');}}),/offline/);
    });
  }
});

test('A8: evidence changed without changing file size during batch',t=>{
  const w=fixture(t);
  let fired=false;
  onRename((tx,file)=>{
    if(!fired&&tx.status==='COMMITTED'){
      fired=true;
      fs.writeFileSync(file,read(file).replace(tx.fingerprint,'0'.repeat(64)));
    }
  },()=>assert.throws(()=>w.save(A+A),code('KONFLIK_ID')));
  assert.ok(fired);
});

test('A8: journal scan is shared by a batch of ten retries',t=>{
  const w=fixture(t);
  const batch=Array.from({length:10},(_,i)=>adr('Q'+i,'Isi '+i)).join('');
  w.save(batch);
  const orig=fs.readFileSync;
  for(const commit of [false,true]){
    let count=0;
    try{
      fs.readFileSync=function(f,...a){
        if(String(f).includes('journal')&&String(f).endsWith('.json'))count++;
        return orig.call(fs,f,...a);
      };
      assert.equal(w.save(batch,commit).items.length,10);
    }finally{fs.readFileSync=orig;}
    assert.ok(count>=10&&count<=(commit?30:10),'reads='+count);
  }
});

test('A9: reject foreign UNC before filesystem calls',t=>{
  const w=fixture(t);
  w.save();
  w.change('D1',tx=>tx.topicRealPath='\\\\invalid.invalid\\share\\t.md');
  const saved={},calls=[];
  try{
    for(const k of ['realpathSync','statSync','lstatSync','existsSync','openSync','readFileSync']){
      saved[k]=fs[k];
      fs[k]=function(f,...a){
        if(String(f).includes('invalid.invalid')){calls.push(k);throw Error('unexpected UNC');}
        return saved[k].call(fs,f,...a);
      };
    }
    w.reject(A);
  }finally{Object.assign(fs,saved);}
  assert.deepEqual(calls,[]);
});

test('A9: lexical forms are checked without OS calls',async()=>{
  const {isValidWorkspaceRelPath:rel,isFullyQualifiedPhysicalPath:abs,isWithinWorkspace:inside}=await import('../src/ops/journal-evidence.mjs');
  for(const s of ['a:ads','a/CON.md','NUL','AUX.txt','a/COM9','LPT1','PRN','a/..','./a','x.','x ','x//y','a/.ctx-fold/x','/x','\\x','a\0.md','x/','x\\','x/ /a',' C','D:y'])assert.equal(rel(s),false,s);
  for(const s of ['D:a','\\\\host\\share','\\\\?\\D:/x','D:\\a\\\\b','D:\\a\\NUL.md','D:\\a:ads','\\\\.\\D:\\x'])assert.equal(abs(s,'win32'),false,s);
  for(const s of ['D:\\x','\\\\host\\share\\x','\\\\?\\D:\\x','\\\\?\\UNC\\server\\share\\a'])assert.ok(abs(s,'win32'),s);
  assert.ok(inside('/work','/work/a.md','linux'));
  assert.equal(inside('/work','/work2/a.md','linux'),false);
});

test('A9: case aliases follow the local filesystem',t=>{
  const w=fixture(t),alias='TOPIK/UMUM.md';
  const same=fs.existsSync(w.file(alias));
  assert.equal(w.save(A+adr('D2','Kedua','',alias)).writtenCount,2);
  assert.equal(read(w.file(topic)).includes('## D2 '),same);
  assert.match(read(w.file(alias)),/^## D2 /m);
});

test('A5: unrelated pending journal is not attributed to the next item',t=>{
  const w=fixture(t);
  onRename((tx,f)=>{
    if(tx.status!=='COMMITTED') return;
    const other={...tx,status:'IN_PROGRESS',txId:'other',effectiveEntryId:'Q1',entryId:'Q1'};
    fs.writeFileSync(path.join(path.dirname(f),'other.json'),JSON.stringify(other));
  },()=>assert.throws(()=>w.save(A+B),e=>{
    assert.equal(e.code,'TRANSAKSI_TERTUNDA');
    assert.equal(e.details.needsRecovery,false);
    assert.deepEqual(e.details.batchReport.map(r=>r.outcome),['completed','failed_before_write']);
    return true;
  }));
});

test('A4/A8: 40 real cross-topic links, mixed retry, duplicate and append',t=>{
  const w=fixture(t);
  for(let i=0;i<40;i++) {
    const item=adr('R'+i,'Riwayat '+i,'',i%2?'topik/dua.md':topic);
    assert.equal(w.save(item).writtenCount,1);
  }
  const input=adr('R0','Riwayat 0')+adr('X1','Riwayat 0')+B;
  const result=w.save(input);
  assert.equal(result.writtenCount,1);
  assert.equal(result.skippedCount,2);
  assert.equal(result.items[1].duplicateOfId,'R0');
  w.stable(()=>assert.equal(w.save(input).skippedCount,3));
});
