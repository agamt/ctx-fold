import { activeLines, fail } from './graph.mjs';

const bytes = Buffer.byteLength;
const norm = text=>text.trim().replace(/[ \t]+/g,' ');
const heading = 'WAJIB_CEK\n';
const caution = 'WARN: TIDAK_LENGKAP — jangan simpulkan keputusan sebelum bukti diperiksa.\n';

// Only a complete, single-line, attributed assertion counts as board evidence.
function evidence(text, archivedRows) {
  const pairs = new Map();
  for (const {line,n} of activeLines(text)) {
    if (archivedRows?.has(n)) continue;
    const m = /^(?:- )?(\S+ \S+ \S+) — (.+)$/.exec(norm(line));
    if (m) {
      if (!pairs.has(m[1])) pairs.set(m[1],new Set());
      pairs.get(m[1]).add(m[2]);
    }
  }
  return pairs;
}

export function guardPlan(graph, quota, detail) {
  const {nodes,edges,warnings} = graph;
  const diagnostics = warnings.map(w=>'WARN: '+w+'\n').join('');
  const claims = new Map();
  for (const qid of graph.visited) {
    const n = nodes.get(qid);
    const text = (n.claim || '[klaim kosong]')+' | Berlaku ketika — '+(n.scope || '[tidak tercatat]');
    claims.set(qid,{text,key:n.claim && n.scope ? norm(text) : null,size:bytes(text)});
  }
  const rows = edges.map(edge=>{
    const {targetQid,tag,guardQid} = edge;
    const key = targetQid+' '+tag+' '+guardQid;
    const node = nodes.get(guardQid);
    const status = (node.active!==node?' [USANG]':'')+(node.batas?' [BATAS]':'');
    return {edge,key,status,claim:claims.get(guardQid)};
  });
  if (detail) {
    const blocks = graph.visited.map(qid=>{
      const n = nodes.get(qid);
      const status = !n.active ? 'KARANTINA' : n.active===n ? 'AKTIF' : 'USANG → '+n.active.qid;
      return qid+' '+status+(n.batas?' BATAS':'')+'\n'+[n.raw,...(n.duplicates ?? [])].join('\n')+'\n';
    });
    const text = diagnostics+(warnings.length?caution:'')+rows.map(r=>r.key+'\n').join('')+blocks.join('');
    return ()=>({text,claimsRenderedCount:graph.visited.filter(q=>nodes.get(q).active && nodes.get(q).claim).length,
      hasOverflowBanner:false,incomplete:!!warnings.length,deferred:[],masked:0});
  }

  return (board, frozen, archivedRows)=>{
    const pairs = evidence(board, archivedRows);
    const shown = [], deferred = [], selected = new Set();
    let used = bytes(heading), masked = 0, claimsRenderedCount = 0;
    for (const {edge,key,status,claim} of rows) {
      if (!status && claim.key && pairs.get(key)?.has(claim.key)) {
        masked++;
        continue;
      }
      const prefix = key+status+' — ';
      const cost = bytes(prefix)+claim.size+1;
      if (frozen ? frozen.has(key) : used+cost<=quota) {
        if (used+cost>32*1024*1024) fail('Teks penjaga melebihi 32 MiB.');
        shown.push(prefix+claim.text+'\n');
        selected.add(key);
        used += cost;
        if (edge.text) claimsRenderedCount++;
      } else deferred.push(edge);
    }
    const hasOverflowBanner = deferred.length>0;
    const incomplete = hasOverflowBanner || !!warnings.length;
    const banner = hasOverflowBanner
      ? 'PENJAGA_TERTUNDA — buka tiap target dengan load --format compact --c-fixed --id <targetQid>\n'
        +deferred.map(e=>e.targetQid+' '+e.tag+' '+e.guardQid+'\n').join('')
      : '';
    const text = diagnostics+(incomplete?caution:'')+banner+(shown.length?heading+shown.join(''):'');
    return {text,selected,claimsRenderedCount,hasOverflowBanner,incomplete,deferred,masked};
  };
}
