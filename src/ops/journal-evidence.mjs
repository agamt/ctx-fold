// Evidence in this file is scoped to one operation. No persistent index.
import fs from 'node:fs';
import path from 'node:path';
import { CtxFoldError, ERROR_CODES as E } from '../errors.mjs';
import { resolveWorkspacePath, assertFileSpaceHeader } from '../workspace.mjs';
import { topicEntrySections, findTopicEntrySection, matchTopicEntryHeading, sha256Bytes } from '../utf8.mjs';
import {
  canonicalEntryFingerprint as fingerprint, samePhysicalFile, entryMatchesExistingSection,
  computeActiveUnchangedLinesProof, activeSectionHasExactUpdate, hasSameLineTopicRef, hasLastUpdateMarker,
} from './record-content.mjs';

const hex = v => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const nonempty = v => typeof v === 'string' && !!v.trim();
const clean = v => nonempty(v) && v === v.trim() && !v.includes('\0');
const portable = s => !!s && !/[:\0]|[. ]$/.test(s) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s);

export function isValidWorkspaceRelPath(v) {
  return clean(v) && v.split(/[\\/]/).every(s => portable(s) && s.toLowerCase() !== '.ctx-fold');
}

function stripPrefix(v) {
  return v.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

export function isFullyQualifiedPhysicalPath(v, platform = process.platform) {
  if (!clean(v)) return false;
  if (platform !== 'win32') return v.startsWith('/') &&
    v.slice(1).split('/').every(s => s && s !== '.' && s !== '..');
  if (v.startsWith('\\\\?\\') && v.includes('/')) return false;
  const normal = stripPrefix(v);
  if (/^[a-z]:[\\/]/i.test(normal)) return normal.slice(3).split(/[\\/]/).every(portable);
  if (!/^\\\\[^?.\\/]/.test(normal)) return false;
  const parts = normal.slice(2).split(/[\\/]/);
  return parts.length >= 3 && parts.every(portable);
}

export function isWithinWorkspace(root, file, platform = process.platform) {
  if (!isFullyQualifiedPhysicalPath(file, platform)) return false;
  const win = platform === 'win32';
  const api = win ? path.win32 : path.posix;
  const rel = api.relative(win ? stripPrefix(root) : root, win ? stripPrefix(file) : file);
  return !!rel && !api.isAbsolute(rel) && rel.split(api.sep).every(s => s !== '..' && s.toLowerCase() !== '.ctx-fold');
}

export function targetKey(resolved) {
  const name = resolved.realPath || resolved.fullPath;
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function fail(reason, code = E.KONFLIK_ID) {
  throw new CtxFoldError(code, 'Bukti jurnal tidak konsisten (' + reason + '). Periksa jurnal dan berkas sasaran.', { reason });
}

function add(index, key, value) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

function hasBoard(t) {
  // v3 sometimes persisted a stray activeUpdate on a genuinely solo operation.
  return t.explicitReconciliation === true || t.activePreWriteVerified === true || t.activeGrewAtEnd === true ||
    ['activePath','activeRealPath','previousActiveVersion','expectedNewActiveVersion','newActiveVersion',
      'expectedActiveRevision','targetActiveRevision','newActiveRevision','activeBeforeLineCount',
      'activeUnchangedLinesDigest'].some(k => t[k] != null);
}

function validEntry(t) {
  const f = t.entryFields;
  if (!nonempty(t.entryId) || !nonempty(t.effectiveEntryId) || !hex(t.fingerprint) ||
      !f || f.id !== t.effectiveEntryId || !nonempty(f.statement) || !nonempty(f.source) ||
      !nonempty(f.kind) || !['author','date','reason','scope','relation'].every(k =>
        Object.hasOwn(f,k) && (f[k] === null || typeof f[k] === 'string'))) return false;
  if (t.entryId === f.id) return fingerprint(f) === t.fingerprint.toLowerCase();
  const prefix = 'Mengoreksi ' + t.entryId;
  if (f.relation !== prefix && !f.relation?.startsWith(prefix + '; ')) return false;
  const relation = f.relation === prefix ? null : f.relation.slice(prefix.length + 2);
  const kinds = f.kind === 'Koreksi' ? ['Koreksi','Keputusan pemilik'] : [f.kind];
  return kinds.some(kind => fingerprint({ ...f, relation, kind }) === t.fingerprint.toLowerCase());
}

function canceled(t) {
  return t.resolution === 'BATAL_SEBELUM_TULIS_TOPIK' && t.steps?.topic === 'PENDING' &&
    t.steps.active === (hasBoard(t) ? 'PENDING' : 'SKIPPED') && !t.explicitReconciliation &&
    topicShape(t,false) && boardShape(t,false) && !t.activeIntegrityFailed && !t.conflictReason &&
    ['newTopicVersion','newActiveVersion','newTopicRevision','newActiveRevision'].every(k => t[k] == null);
}

function boardShape(t, done) {
  if (!hasBoard(t)) return t.steps?.active === 'SKIPPED' && t.activePreWriteVerified === false &&
    (t.activeUpdate == null || typeof t.activeUpdate === 'string');
  return t.steps?.active === (done ? 'DONE' : 'PENDING') &&
    t.activePreWriteVerified === true && hex(t.previousActiveVersion) &&
    hex(t.expectedNewActiveVersion) && t.previousActiveVersion !== t.expectedNewActiveVersion &&
    hex(t.activeUnchangedLinesDigest) && Number.isSafeInteger(t.activeBeforeLineCount) && t.activeBeforeLineCount >= 0 &&
    nonempty(t.activeSection) && (t.activeUpdate === null || typeof t.activeUpdate === 'string') &&
    (t.expectedActiveRevision === null || (Number.isSafeInteger(t.expectedActiveRevision) && t.expectedActiveRevision >= 0)) &&
    t.targetActiveRevision === (t.expectedActiveRevision ?? 0) + 1 &&
    (done ? t.newActiveVersion === t.expectedNewActiveVersion && t.newActiveRevision === t.targetActiveRevision
          : t.newActiveVersion == null && t.newActiveRevision == null);
}

function topicShape(t, done) {
  if (!Number.isSafeInteger(t.targetTopicRevision) || t.targetTopicRevision < 0) return false;
  if (t.explicitReconciliation === true) {
    return t.previousTopicVersion === null && hex(t.newTopicVersion) && t.steps?.topic === 'DONE' &&
      (t.expectedNewTopicVersion === undefined || t.newTopicVersion === t.expectedNewTopicVersion);
  }
  if (!(t.expectedTopicRevision === null || (Number.isSafeInteger(t.expectedTopicRevision) && t.expectedTopicRevision >= 0)) ||
      !hex(t.previousTopicVersion) || !hex(t.expectedNewTopicVersion) ||
      t.targetTopicRevision !== (t.expectedTopicRevision ?? 0) + 1) return false;
  if (t.steps?.topic === 'PENDING') return !done && t.newTopicVersion == null && t.newTopicRevision == null;
  return t.steps?.topic === 'DONE' &&
    (t.newTopicRevision === t.targetTopicRevision || (done && t.recovered === true && t.newTopicRevision === undefined)) &&
    (t.newTopicVersion === t.expectedNewTopicVersion || (done && t.recovered === true && t.newTopicVersion === undefined));
}

function signature(file) {
  const s = fs.lstatSync(file, { bigint:true });
  if (!s.isFile()) fail('INVALID_JOURNAL_FILE', E.SALINAN_RUSAK);
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');
}

export class JournalSnapshot {
  constructor(ws) {
    this.ws = ws;
    this.dir = path.join(ws.internalDir, 'journal');
    this.files = new Map();
    this.targets = new Map();
    this.byId = new Map();
    this.pending = [];
    this.committed = [];
    this.boards = new Map();
    for (const file of this.names()) this.load(file);
  }

  names() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter(n => n.endsWith('.json')).sort().map(n => path.join(this.dir,n));
  }

  load(file) {
    const stamp = signature(file);
    let t;
    try {
      t = JSON.parse(fs.readFileSync(file,'utf8'));
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw Error();
    } catch {
      t = { status:'CORRUPT_JOURNAL', txId:path.basename(file) };
    }
    if (signature(file) !== stamp) fail('JOURNAL_CHANGED');
    t._journalPath = file;
    this.files.set(file, stamp);
    if (t.status !== 'COMMITTED') this.pending.push(t);
    else {
      this.committed.push(t);
      add(this.byId, t.effectiveEntryId || t.entryId, t);
      if (t.entryId !== t.effectiveEntryId && t.entryId) add(this.byId, t.entryId, t);
    }
    return t;
  }

  // A lock serializes cooperative writers only. Reject changed dependencies
  // rather than silently downgrading a previously matched entry to MISSING.
  checkStable() {
    const files = this.names();
    for (const f of files) {
      if (!this.files.has(f)) {
        const tx = this.load(f);
        if (tx.status !== 'COMMITTED') this.block(tx);
        fail('JOURNAL_ADDED');
      }
      if (this.files.get(f) !== signature(f)) {
        const tx = this.load(f);
        if (tx.status !== 'COMMITTED') this.block(tx);
        fail('JOURNAL_CHANGED');
      }
    }
    if (files.length !== this.files.size) fail('JOURNAL_REMOVED');
  }

  appended(id) {
    this.targets.clear();
    this.boards.clear();
    const tx = this.load(path.join(this.dir, id + '.json'));
    if (tx.status !== 'COMMITTED' || tx.txId !== id) fail('COMMIT_NOT_VISIBLE');
  }

  target(t, kind) {
    const rel = t[kind+'Path'], real = t[kind+'RealPath'];
    if (!isValidWorkspaceRelPath(rel) || !isWithinWorkspace(this.ws.root,real)) return null;
    const key = JSON.stringify([rel,real]);
    if (!this.targets.has(key)) {
      let result = null;
      try {
        const logical = resolveWorkspacePath(this.ws,rel,{mustExist:true,checkExtension:true});
        const physical = fs.realpathSync(real);
        if (isWithinWorkspace(this.ws.root,physical) &&
            samePhysicalFile(logical,{ realPath:physical, stat:fs.statSync(physical,{bigint:true}) })) result = logical;
      } catch { /* missing or inaccessible evidence cannot establish identity */ }
      this.targets.set(key,result);
    }
    return this.targets.get(key);
  }

  block(t) {
    throw new CtxFoldError(E.TRANSAKSI_TERTUNDA,
      'Transaksi tertunda. Jalankan "record --recover" sebelum melanjutkan.',
      { blockingTransactionId:t?.txId, blockingStatus:t?.status, fixHint:'Jalankan record --recover.' });
  }

  checkPending(targets, except = null) {
    for (const t of this.pending) {
      if (t === except) continue;
      if (!['IN_PROGRESS','CONFLICT'].includes(t.status) || t.schemaVersion !== 3 ||
          t.spaceId !== this.ws.spaceId || !validEntry(t)) this.block(t);
      const topic = this.target(t,'topic'), board = hasBoard(t) && this.target(t,'active');
      if (!topic || !topicShape(t,false) || !boardShape(t,false) ||
          (hasBoard(t) ? !board : t.steps?.active !== 'SKIPPED') ||
          targets.some(r => r?.exists && (samePhysicalFile(r,topic) || (board && samePhysicalFile(r,board))))) this.block(t);
    }
  }

  recovery(t) {
    const reject = () => fail('INVALID_RECOVERY_EVIDENCE', E.KONFLIK_PEMULIHAN);
    if (t.status === 'CORRUPT_JOURNAL') fail('CORRUPT_JOURNAL', E.SALINAN_RUSAK);
    if (t.status !== 'IN_PROGRESS' || t.spaceId !== this.ws.spaceId ||
        ![2,3].includes(t.schemaVersion) || !validEntry(t) || !topicShape(t,false)) reject();
    const topic = this.target(t,'topic'), board = hasBoard(t) && this.target(t,'active');
    if (!topic || (hasBoard(t) && (!board || samePhysicalFile(topic,board)))) reject();
    if (t.schemaVersion === 2) {
      // Only the historical post-write case in test/13 can be quarantined.
      if (!board || t.steps.active !== 'PENDING' || t.steps.topic !== 'DONE' ||
          t.activePreWriteVerified !== undefined || t.activeUnchangedLinesDigest !== undefined ||
          t.activeBeforeLineCount !== undefined || t.activeGrewAtEnd !== undefined ||
          !hex(t.previousActiveVersion) || t.previousActiveVersion === t.expectedNewActiveVersion ||
          t.explicitReconciliation || t.newActiveVersion != null) reject();
      const tb = fs.readFileSync(topic.realPath), ab = fs.readFileSync(board.realPath);
      assertFileSpaceHeader(this.ws,topic.relPath,tb);
      assertFileSpaceHeader(this.ws,board.relPath,ab);
      const section = findTopicEntrySection(tb.toString(),t.effectiveEntryId);
      if (!section || !entryMatchesExistingSection(section,t.entryFields) ||
          sha256Bytes(tb) !== t.newTopicVersion || sha256Bytes(ab) !== t.expectedNewActiveVersion) reject();
      return 'quarantine';
    }
    if (!boardShape(t,false)) reject();
    return 'valid';
  }

  boardIndex(active) {
    const key = targetKey(active);
    if (!this.boards.has(key)) {
      const edges = new Map(), claims = new Map();
      let history = false;
      const sections = new Map();
      for (const t of this.committed) {
        if (!hasBoard(t) || canceled(t)) continue;
        const board = this.target(t,'active');
        if (!board) {
          if (t.activePath === active.relPath || t.activeRealPath === active.realPath) history = true;
          continue;
        }
        if (!samePhysicalFile(board,active)) continue;
        history = true;
        if (t.spaceId !== this.ws.spaceId || t.schemaVersion !== 3 || t.resolution ||
            !validEntry(t) || !topicShape(t,true) || !boardShape(t,true) || !this.target(t,'topic')) continue;
        if (t.activeIntegrityFailed || t.conflictReason) continue;
        const topic = this.target(t,'topic');
        const name = targetKey(topic);
        if (!sections.has(name)) {
          const buf = fs.readFileSync(topic.realPath);
          assertFileSpaceHeader(this.ws,topic.relPath,buf);
          const index = new Map();
          for (const section of topicEntrySections(buf.toString())) {
            index.set(section.id,index.has(section.id) ? null : section);
          }
          sections.set(name,index);
        }
        const section = sections.get(name).get(t.effectiveEntryId);
        if (!section || section.kind !== t.entryFields.kind ||
            !entryMatchesExistingSection(section,t.entryFields)) continue;
        add(edges,t.previousActiveVersion,t);
        if (t.activeUpdate?.trim()) add(claims,claimKey(t),t);
      }
      this.boards.set(key,{edges,claims,history});
    }
    return this.boards.get(key);
  }

  boardProof(t, board, topic) {
    const {edges,claims} = this.boardIndex(board);
    const update = t.activeUpdate?.trim();
    if (update && claims.get(claimKey(t))?.some(other =>
        other.effectiveEntryId !== t.effectiveEntryId || !samePhysicalFile(this.target(other,'topic'),topic))) {
      return 'AMBIGUOUS_SHARED_ACTIVE_UPDATE';
    }
    const buf = fs.readFileSync(board.realPath);
    const rev = assertFileSpaceHeader(this.ws,board.relPath,buf)?.revision ?? null;
    const version = sha256Bytes(buf), text = buf.toString('utf8');
    const bad = 'AMBIGUOUS_BOARD_HISTORY';
    if (update && !activeSectionHasExactUpdate(text,t.activeSection,update)) return bad;
    // v3 records a logical target of 1 for every write without a Revisi header.
    // Only the hash advances in that case. Never bridge the two revision modes.
    const unnumbered = rev === null;
    if (unnumbered !== (t.expectedActiveRevision === null)) return bad;
    if (!unnumbered && (!Number.isSafeInteger(rev) || rev < t.newActiveRevision)) return bad;

    const marker = !update && (hasSameLineTopicRef(text,t.topicPath,t.targetTopicRevision) ||
      hasLastUpdateMarker(text,t.topicPath,t.targetTopicRevision,t.effectiveEntryId));
    const queue = [[t,Boolean(update || marker)]], visited = new Set();
    for (let i=0; i<queue.length; i++) {
      const [cur,found] = queue[i];
      if (cur.newActiveVersion === version) {
        if (!found || (!unnumbered && cur.newActiveRevision !== rev)) continue;
        const lastUpdate = cur.activeUpdate?.trim();
        if (lastUpdate && !activeSectionHasExactUpdate(text,cur.activeSection,lastUpdate)) return bad;
        const proof = computeActiveUnchangedLinesProof(text,{
          sectionName:cur.activeSection, activeUpdate:lastUpdate, topicRelPath:cur.topicPath,
          lineCountLimit:cur.activeBeforeLineCount, grewAtEnd:cur.activeGrewAtEnd,
        });
        return proof.ok && proof.digest === cur.activeUnchangedLinesDigest ? null : bad;
      }
      const id = [cur.newActiveVersion,cur.newActiveRevision,found].join('/');
      if (visited.has(id)) continue;
      visited.add(id);
      for (const next of edges.get(cur.newActiveVersion) || []) {
        if (next.expectedActiveRevision !== (unnumbered ? null : cur.newActiveRevision)) continue;
        if (!unnumbered && next.newActiveRevision > rev) continue;
        const advanced = !found && samePhysicalFile(this.target(next,'topic'),topic) &&
          next.targetTopicRevision > t.targetTopicRevision &&
          hasSameLineTopicRef(text,next.topicPath,next.targetTopicRevision);
        queue.push([next,found || advanced]);
      }
    }
    return bad;
  }

  lookup({ topic, active, id, base, fields, section, duplicate = false }) {
    const conflict = reason => ({status:'CONFLICT',reason});
    const matches = [];
    for (const t of new Set(this.byId.get(id))) {
      const target = this.target(t,'topic');
      if (target && !samePhysicalFile(target,topic)) continue;
      if (!target || t.spaceId !== this.ws.spaceId || t.schemaVersion !== 3 || !validEntry(t)) {
        return conflict('INVALID_ENTRY_EVIDENCE');
      }
      if (canceled(t) && (!hasBoard(t) || this.target(t,'active'))) continue;
      if (t.resolution || !topicShape(t,true) || !boardShape(t,true) ||
          t.activeIntegrityFailed || t.conflictReason) return conflict('INCOMPLETE_STEPS');
      if (t.effectiveEntryId !== id) continue; // verified correction of the requested base
      if ((!duplicate && (base !== t.entryId || fingerprint(fields) !== fingerprint(t.entryFields))) ||
          !section || !entryMatchesExistingSection(section,t.entryFields) ||
          matchTopicEntryHeading(section.headingLine)?.kind !== t.entryFields.kind) return conflict('ENTRY_CONTENT_MISMATCH');
      const board = hasBoard(t) ? this.target(t,'active') : null;
      if (hasBoard(t) && (!board || samePhysicalFile(target,board))) return conflict('INVALID_BOARD');
      if (active && (!board || !samePhysicalFile(board,active))) return conflict('BOARD_TARGET_MISMATCH');
      if (board) {
        const reason = this.boardProof(t,board,target);
        if (reason) return conflict(reason);
      }
      matches.push({ ...t, activeUpdate:board ? t.activeUpdate?.trim() || null : null,
        source:'journal', activeTargetMatches:true });
    }
    if (matches.length > 1 && matches.some(t => t.txId !== matches[0].txId ||
        claimKey(t) !== claimKey(matches[0]) || t.newActiveVersion !== matches[0].newActiveVersion ||
        t.newTopicVersion !== matches[0].newTopicVersion)) return conflict('MULTIPLE_DISAGREEING_EVIDENCE');
    if (matches.length) return {status:'MATCHED',evidence:matches[0],activeTargetMatches:true};
    if (active && this.boardIndex(active).history) return conflict('MISSING_ENTRY_IN_PARTIAL_JOURNAL_HISTORY');
    return {status:'MISSING'};
  }
}

function claimKey(t) {
  return JSON.stringify([t.activeSection?.trim().toLowerCase(), t.activeUpdate?.trim() || null]);
}

export function requireEvidence(result, required = true) {
  if (result.status === 'CONFLICT' || (required && result.status === 'MISSING')) {
    fail(result.reason || 'NO_COMMITTED_EVIDENCE');
  }
  return result.evidence;
}

