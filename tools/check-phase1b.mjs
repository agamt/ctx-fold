import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const source = fileURLToPath(new URL('../',import.meta.url));
const historical = path.resolve(source,'../astra-n5a-2412');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'fold-gate-'));
try {
  const cwd = path.join(root,'candidate');
  fs.cpSync(source,cwd,{recursive:true});
  const env = {...process.env,CTX_FOLD_HOME:path.join(root,'home'),TEMP:root,TMP:root,TMPDIR:root};
  delete env.CTX_FOLD_SIMULATE_INTERRUPT;
  console.log(process.platform,process.version);
  function run(label,args,input) {
    const r=spawnSync(process.execPath,args,{cwd,env,input,timeout:300000,encoding:'utf8'});
    if (r.error) throw r.error;
    const count=r.stdout.match(/^PASS /gm)?.length ?? Number(r.stdout.match(/(?:ℹ|#) pass (\d+)/)?.[1]);
    const expected = {original:66,regression:44,verify:54}[label];
    console.log(label,'exit',r.status,'PASS',count || '-');
    if (r.status !== 0 || (expected && count!==expected)) {
      console.error(r.stdout,r.stderr);
      process.exitCode=1;
    }
  }
  const list=fs.readdirSync(path.join(cwd,'test')).filter(n=>n.endsWith('.test.mjs')).sort();
  const tests=list.filter(n=>/^((0[1-9])|(1[0-8]))-/.test(n));
  if(tests.length!==18)throw Error('Expected 18 original test files');
  run('original',['--test',...tests.map(n=>'test/'+n)]);
  const extra=list.filter(n=>!tests.includes(n));
  if(!extra.length) throw Error('Missing Phase 1B tests');
  run('regression',['--test',...extra.map(n=>'test/'+n)]);
  for(let i=1;i<=4;i++){
    const ps=fs.readFileSync(path.join(historical,i+'.ps1'),'utf8');
    const code=ps.match(/@'\r?\n([\s\S]+?)\r?\n'@ \| node --input-type=module/);
    if(!code)throw Error('Unexpected historical wrapper '+i);
    run('historical-'+i,['--input-type=module'],code[1]);
  }
  run('verify',[path.join(historical,'verify.mjs')]);
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
