// Replay the archived instruments without changing the archive or the baseline.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const candidate = fileURLToPath(new URL('../',import.meta.url));
const archive = path.resolve(candidate,'../memori-ctx-fold-v09/diskusi/07-audit-fase1a');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'replay-07-'));
try {
  const location = path.join(tmp,'review','discussion','07');
  fs.mkdirSync(location,{recursive:true});
  fs.cpSync(candidate,path.join(tmp,'ctx-fold-v0.8.5-full'),{recursive:true});
  const hook = fs.readFileSync(path.join(candidate,'src/ops/save.mjs'),'utf8')
    .split(/\r?\n/).findIndex(line=>line.includes('const buf = target.exists ? fs.readFileSync'))+1;
  assert.ok(hook);
  for(const file of ['suite.mjs','audit.mjs']) {
    const script = fs.readFileSync(path.join(archive,file),'utf8');
    const copy = path.join(location,file);
    fs.writeFileSync(copy,script.replace('save\\.mjs:450:', 'save\\.mjs:'+hook+':'));
    const run=spawnSync(process.execPath,[copy],{cwd:tmp,encoding:'utf8',timeout:300000,
      env:{...process.env,CTX_FOLD_HOME:path.join(tmp,'home'),TMP:tmp,TEMP:tmp,TMPDIR:tmp}});
    if(run.error) throw run.error;
    assert.equal(run.status,0,run.stderr+run.stdout.slice(-700));
    if(file==='suite.mjs') {
      console.error(run.stdout.split(/\r?\n/).slice(-10).join('\n'));
      continue;
    }
    const data=JSON.parse(run.stdout);
    assert.equal(data.before,data.after);
    for(const key of ['foreign','skipped','schema99']) {
      assert.equal(data[key].recover.status,'KONFLIK_PEMULIHAN');
      assert.ok(data[key].recover.unchanged);
    }
    assert.equal(data.crash.again.status,'KONFLIK_PENULIS');
    assert.ok(data.crash.sameBoard);
    assert.equal(data.skip.length,8);
    for(const row of data.skip) {
      assert.ok(row.locked);
      assert.equal(row.answer.error,({pending:'TRANSAKSI_TERTUNDA',journal:'KONFLIK_ID'})[row.change] || 'KONFLIK_REVISI');
    }
    for(const row of [...data.interruptions,...data.recoveryMatrix]){
      assert.equal(row.recover,'DIPULIHKAN_DARI_INTERUPSI');
      assert.equal(row.entries,1);
      assert.ok(row.retry.unchanged && row.again.unchanged);
    }
    assert.deepEqual(data.batch.counts,[1,1,1]);
    assert.equal(data.chain.gap.commit.status,'KONFLIK_ID');
    assert.equal(data.chain.invalidHash.commit.status,'KONFLIK_ID');
    assert.equal(data.supersede.afterManualRemoval.commit.status,'KONFLIK_ID');
    console.log(JSON.stringify(data,null,2));
  }
} finally {
  fs.rmSync(tmp,{recursive:true,force:true});
}
