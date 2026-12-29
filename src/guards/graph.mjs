import { boardHistory, createFenceTracker, topicEntrySections } from '../utf8.mjs';
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { canonical, orderedEdges } from './order.mjs';

export function fail(message) {
  throw new CtxFoldError(ERROR_CODES.CAKUPAN_TIDAK_LENGKAP,message);
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/;
const operations = new Map([
  ['menggantikan','SUPERSEDED_BY'], ['mengoreksi','CORRECTED_BY'], ['mengecualikan','EXCEPTED_BY'],
]);

function parseEntry(slug, block, limits) {
  const qid = slug+'#'+block.id;
  const entry = {qid,slug,id:block.id,raw:block.fullText,relations:[],edges:[],parents:[],successors:new Set(),
    replaces:/^(penggantian keputusan|supersede)$/i.test(block.kind),
    batas:/batasan|^batas$|^constraint$/i.test(block.kind)};
  const visible = createFenceTracker();
  for (const line of block.bodyLines) {
    if (!visible(line)) continue;
    const field = /^-\s*(Pernyataan(?: dan pihak yang menyampaikan)?|Berlaku ketika|Hubungan)\s*[—–:-]\s*(.*)$/i.exec(line);
    if (!field) continue;
    const name = field[1].toLowerCase(), value = field[2].trim();
    if (name === 'hubungan') {
      if (entry.replaces && (!/^menggantikan\s+\S+$/i.test(value) || value.includes(';'))) entry.invalid = true;
      if (value.length>65536) fail('Hubungan terlalu panjang: '+qid);
      for (const clause of value.split(';')) {
        const match = /^(menggantikan|mengoreksi|mengecualikan)\b(.*)$/i.exec(clause.trim());
        if (!match) continue;
        const tag = operations.get(match[1].toLowerCase());
        const ref = /^\s+(\S+)/.exec(match[2])?.[1] ?? '';
        if (++limits.relations>100000) fail('Lebih dari 100000 relasi.');
        if (tag==='SUPERSEDED_BY') {
          const targets = match[2].trim().split(/[,\s]+/);
          limits.relations += targets.length-1;
          if (limits.relations>100000) fail('Lebih dari 100000 relasi.');
          if (targets.length!==1) entry.invalid = true;
          for (const target of targets) entry.relations.push({tag,ref:target});
        } else {
          const malformed = !/^\s+[^,\s]+$/.test(match[2]);
          entry.relations.push({tag,ref,malformed});
        }
      }
    } else {
      const key = name.startsWith('pernyataan') ? 'claim' : 'scope';
      if (key in entry) entry.invalid = true;
      entry[key] = value;
    }
  }
  return entry;
}

// Keep all replacement dependencies, including those of malformed entries.
function terminals(nodes, warn) {
  const blocked = new Set(), constraints = new Set(), queue = [];
  for (const node of nodes.values()) {
    node.branch = node.successors.size>1;
    if (node.invalid || node.branch) blocked.add(node);
    if (node.batas) constraints.add(node);
  }
  // Each worklist visits a node once. A constraint survives even in quarantine.
  for (const node of constraints) {
    for (const next of node.successors) {
      next.batas = true;
      constraints.add(next);
    }
  }
  for (const node of blocked) {
    for (const next of node.successors) blocked.add(next);
    for (const parent of node.parents) blocked.add(parent);
  }
  // Resolve only clean chains from their leaves. Cycles have no leaf.
  for (const node of nodes.values()) {
    if (!blocked.has(node) && !node.successors.size) {
      node.active = node;
      queue.push(node);
    }
  }
  for (const node of queue) {
    for (const parent of node.parents) {
      parent.active = node.active;
      queue.push(parent);
    }
  }
  for (const node of nodes.values()) {
    if (!node.active) warn('KARANTINA',node.qid,node.branch?'CABANG':node.invalid?'INVALID':blocked.has(node)?'RANTAI_RUSAK':'SIKLUS_ATAU_PENDAHULU');
  }
}

// Roots and masking must agree on the same visible, current board lines.
export function* activeLines(board) {
  const visible = createFenceTracker();
  let history = false, n = 0;
  for (const line of board.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    n++;
    if (!visible(line)) continue;
    history = boardHistory(line,history);
    if (!history) yield {line,n};
  }
}

function boardRefs(board, resolve, slugs) {
  const roots = new Set();
  for (const {line,n} of activeLines(board)) {
    const prose = line.replace(/https?:\/\/[^\s<>)]*/gi,' ');
    for (const [token] of prose.matchAll(/[\p{L}\p{N}._/-]+(?:#[A-Za-z0-9._-]+)?/gu)) {
      const hash = token.indexOf('#');
      const link = /^topik\/.+\.md#/.test(token);
      if (hash>=0 && !link && !slugs.has(token.slice(0,hash))) continue;
      const refs = link ? [token.slice(6).replace(/\.md#/, '#')] : hash>=0 ? [token] : token.split('/');
      for (const ref of refs) {
        if (!ref) continue;
        const node = resolve(ref,null,'papan:'+n,true);
        if (node) roots.add(node);
      }
    }
  }
  return roots;
}

export function guardGraph(topics, board, requested = []) {
  const nodes = new Map(), global = new Map(), warnings = new Set();
  const warn = (...parts)=>{
    if (warnings.size>=50000) fail('Lebih dari 50000 peringatan.');
    warnings.add(parts.join(' '));
  };
  const limits = {relations:0}, entries = [], slugs = new Set();
  for (const {slug,text} of topics) {
    if (!/^[\p{L}\p{N}._/-]+$/u.test(slug) || Buffer.byteLength(slug)>512) fail('Slug topik tidak sah: '+slug);
    slugs.add(slug);
    for (const block of topicEntrySections(text)) {
      if (!idPattern.test(block.id)) fail('ID tidak sah: '+slug+'#'+block.id);
      if (entries.length >= 50000) fail('Lebih dari 50000 entri.');
      const node = parseEntry(slug,block,limits);
      entries.push(node);
      if (nodes.has(node.qid)) {
        const first = nodes.get(node.qid);
        first.invalid = true;
        first.batas ||= node.batas;
        (first.duplicates ??= []).push(node.raw);
        warn('ID_GANDA',node.qid);
        continue;
      }
      nodes.set(node.qid,node);
      global.set(node.id,global.has(node.id)?null:node);
    }
  }
  function resolve(ref,slug,source,prose=false,strip=true) {
    const qualified = ref.includes('#');
    if (ref.length>564) {
      if (qualified || !prose) fail('Rujukan terlalu panjang pada '+source);
      return;
    }
    const node = qualified ? nodes.get(ref) : (slug && nodes.get(slug+'#'+ref)) || global.get(ref);
    if (strip && node === undefined && ref.endsWith('.')) return resolve(ref.slice(0,-1),slug,source,prose,false);
    if (node) return node;
    if (!prose || qualified || node===null) {
      warn(node===null?'AMBIGU':'PUTUS',source,ref || '-');
    }
  }

  const modifiers = [];
  for (const entry of entries) {
    const node = nodes.get(entry.qid);
    if (entry.replaces && (entry.relations.length!==1 || entry.relations[0].tag!=='SUPERSEDED_BY')) {
      node.invalid = true;
    }
    for (const {tag,ref,malformed} of entry.relations) {
      if (malformed) {
        warn('RELASI_TIDAK_SAH',node.qid,tag);
        continue;
      }
      const target = resolve(ref,node.slug,node.qid);
      if (tag==='SUPERSEDED_BY') {
        if (!entry.replaces || !target) {
          node.invalid = true;
          warn('PENGGANTIAN_TIDAK_SAH',node.qid,ref);
          continue;
        }
        target.successors.add(node);
        node.parents.push(target);
      } else if (target) modifiers.push({node,target,tag});
    }
  }
  terminals(nodes,warn);
  const keys = canonical(nodes.keys());
  const ranks = new Map(keys.map((key,i)=>[key,i]));
  const seen = new Set();
  function link(target,node,tag) {
    if (!target.active || !node.active) return;
    const key = [ranks.get(target.qid),ranks.get(node.qid),tag].join(':');
    if (seen.has(key)) return;
    seen.add(key);
    target.edges.push({guardQid:node.qid,targetQid:target.qid,tag,text:node.claim});
  }
  for (const node of nodes.values()) for (const next of node.successors) link(node,next,'SUPERSEDED_BY');
  for (const {node,target,tag} of modifiers) {
    if (target.active && target.active!==target) {
      if (node.active) link(target.active,node.active,'DANGLING_GUARD_ALERT');
    } else link(target,node,tag);
  }

  const roots = boardRefs(board,resolve,slugs), visited = new Set();
  for (const ref of requested) {
    const node = resolve(ref,null,'permintaan');
    if (!node) fail('Target hilang atau ambigu: '+ref);
    roots.add(node);
    visited.add(node);
  }
  const edges = [], degree = new Map();
  for (const node of roots) {
    if (node.active) visited.add(node);
    if (!node.claim) warn('KLAIM_KOSONG',node.qid);
  }
  for (const node of visited) {
    for (const edge of node.edges) {
      edges.push(edge);
      const guard = nodes.get(edge.guardQid);
      visited.add(guard);
      degree.set(guard,(degree.get(guard)??0)+1);
      if (!guard.claim) warn('KLAIM_KOSONG',guard.qid);
      if (edge.tag==='DANGLING_GUARD_ALERT') warn(edge.tag,node.qid,guard.qid);
    }
  }
  // A shared guard in a diamond is not a cycle.
  const queue = [...visited].filter(node=>!degree.has(node));
  for (const node of queue) {
    for (const edge of node.edges) {
      const guard = nodes.get(edge.guardQid);
      degree.set(guard,degree.get(guard)-1);
      if (!degree.get(guard)) queue.push(guard);
    }
  }
  if (queue.length!==visited.size) warn('SIKLUS_PENJAGA');
  return {nodes,keys,edges:orderedEdges(edges,ranks),warnings:canonical(warnings),
    visited:keys.filter(key=>visited.has(nodes.get(key))),relationCount:limits.relations};
}
