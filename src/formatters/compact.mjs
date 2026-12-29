import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { boardHistory, createFenceTracker, parseDocMetadata } from '../utf8.mjs';
import { guardPlan } from '../guards/render.mjs';
import { canonical } from '../guards/order.mjs';

const bytes = Buffer.byteLength;
const deferred = '[...seksi non-Batas ditunda; buka dengan load --format brief...]\n';
const overflow = 'WARN: MUATAN_WAJIB_MELEBIHI_PLAFON\n';
const order = ['tujuan', 'belum diputuskan', 'titik lanjut', 'yang berlaku', 'rujukan'];
const terminated = text => !text || text.endsWith('\n') ? text : text + '\n';

export function compactLimit(value) {
  if (value === undefined) return undefined;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, '--max-bytes harus bilangan bulat positif.');
  }
  return n;
}

// Keep the original line endings. The ranges come from the shared Batas scanner.
function partition(text, ranges) {
  const lines = text.split(/(?<=\n)/);
  const prose = createFenceTracker();
  const groups = order.map(() => []);
  const required = [];
  const archivedRows = new Set();
  let index = 0, section, history = false;
  for (const [i, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/, '');
    const visible = prose(line);
    // Classify at source, before list packing can detach a row from its heading.
    if (visible) history = boardHistory(line, history);
    const block = ranges[index];
    if (block && i + 1 >= block.startLine) {
      required.push(raw);
      // P0 keeps even nested Batas. Its original archive heading may not survive.
      if (history) archivedRows.add(required.length);
      section = undefined;
      if (i + 1 === block.endLine) index++;
      continue;
    }
    if (history) {
      section = undefined;
      continue;
    }
    if (visible) {
      const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
      const bold = /^\s*\*\*(.+?)\*\*[ \t]*[—–:-]/.exec(line);
      const label = (heading ? heading[2].trim().replace(/[ \t]+#+$/, '') : bold?.[1])?.trim().toLowerCase();
      const group = groups[order.indexOf(label)];
      const boundary = group || /^(riwayat|arsip|pembaruan terakhir|perubahan lintas topik|topik lain)$/.test(label);
      if (heading && section && heading[1].length > section.level && !boundary) {
        // The whole nested block, including its lists, belongs to the preceding unit.
        section.nested = true;
      } else if (heading || boundary) {
        section = undefined;
        if (group) {
          const eol = raw.slice(line.length) || '\n';
          section = {
            title: heading ? raw : bold[0]+eol, bold: !heading, level: heading?.[1].length ?? 2,
            units: [], list: group === groups[3] || group === groups[4],
          };
          group.push(section);
          if (bold && line.slice(bold[0].length).trim()) {
            // Keep the original inline line when selected, otherwise use the bare title.
            section.inline = [raw];
            section.indent = 0;
            section.units.push(section.inline);
          }
        }
        continue;
      } else if (section?.bold && !section.list && !section.nested && !line.trim()) {
        section = undefined;
      }
    }
    if (!section) continue;
    const units = section.units;
    const item = section.list && visible && !section.nested && /^( {0,3})(?:[-*+]|\d+[.)])\s+/.exec(line);
    const peer = item && item[1].length <= (section.indent ?? 3);
    if (peer) section.indent = item[1].length;
    // Prose anchors its children at column zero. Leading blanks do not set a list depth.
    else if (section.indent === undefined && line.trim()) section.indent = 0;
    if (!units.length || peer) units.push([]);
    units.at(-1).push(raw);
  }
  return { mandatory: terminated(required.join('')), groups, archivedRows };
}

function packOptional(groups, remaining) {
  const output = [];
  const refs = new Set();
  for (const [rank, sections] of groups.entries()) {
    const tail = order[rank] === 'yang berlaku';
    const chosen = [];
    let gap = false;
    for (const section of tail ? sections.reverse() : sections) {
      let title = terminated(section.title);
      const parts = [];
      for (const unit of tail ? section.units.reverse() : section.units) {
        const body = terminated(unit.join(''));
        if (!body.trim()) continue;
        const ref = order[rank] === 'rujukan' && body.trim();
        if (ref && refs.has(ref)) continue;
        const inline = unit === section.inline;
        // An inline unit replaces any already reserved standalone title.
        const cost = bytes(body) + (parts.length ? 0 : bytes(title)) - (inline ? bytes(title) : 0);
        if (cost > remaining) {
          if (tail) { gap = true; break; }
          continue;
        }
        if (ref) refs.add(ref);
        if (inline) title = '';
        remaining -= cost;
        parts.push(body);
      }
      if (parts.length) chosen.push(title + (tail ? parts.reverse() : parts).join(''));
      if (gap) break;
    }
    for (const part of tail ? chosen.reverse() : chosen) output.push(part);
  }
  return output.join('');
}

export function renderCompact(data) {
  const board = data.activeBoard;
  if (board.truncated) {
    throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH, 'Compact memerlukan papan utuh. Jalankan load --format compact.');
  }
  const {limit,ranges,graph,quota,detail} = data._compact ?? {};
  const content = board.content.replace(/^\uFEFF/, '');
  const budget = limit ?? (detail ? Infinity : 6400);
  const slugs = data.topics.map(t => t.path.slice('topik/'.length, -3));
  const names = graph ? canonical(slugs) : slugs.sort();
  const receipt = state => `RX: ${data.space} rev=${board.revision ?? '-'} batas=${board.batasBlocksCount} ${state}\n`;
  const header = [
    `TOPIK[${names.join(', ')}]\n`,
    !board.exists ? 'WARN: PAPAN_TIDAK_ADA\n' : '',
    data.pendingTransactionsCount ? `WARN: TRANSAKSI_TERTUNDA ${data.pendingTransactionsCount}\n` : '',
    ...[...new Set(data.warnings.map(w => w.code))].sort().map(code => `WARN: ${code}\n`),
  ].join('');
  const plan = graph && guardPlan(graph,quota,detail);
  function finish(prefix,board,guards,marker='') {
    if (guards) {
      const {text,selected,...summary} = guards;
      data.guardSummary = {...summary,visited:graph.visited.length,edges:graph.edges.length};
      if (summary.incomplete) prefix = prefix.replace(/ UTUH\n/,' TUNDA\n');
    }
    return prefix + board + (guards?.text ?? '') + marker;
  }
  const whole = terminated(content);
  const full = finish(receipt('UTUH') + header,whole,plan?.(whole));
  if (bytes(full) <= budget) return full;

  const {mandatory, groups, archivedRows} = partition(content,
    ranges ?? parseDocMetadata(board.content,{compact:true}).batasBlocks);
  const prefix = receipt('TUNDA') + header;
  // Reserve obligations first, then freeze the selected board before masking.
  let guards = plan?.(mandatory,undefined,archivedRows);
  let minimum = bytes(prefix)+bytes(mandatory)+bytes(guards?.text ?? '');
  if (minimum > budget && guards && !detail && quota!==Infinity) {
    const alerts = plan(mandatory,new Set(),archivedRows);
    if (bytes(alerts.text)<bytes(guards.text)) {
      minimum += bytes(alerts.text)-bytes(guards.text);
      guards = alerts;
    }
  }
  if (minimum > budget) {
    if (limit !== undefined) {
      const needed = Math.min(bytes(full), minimum);
      throw new CtxFoldError(ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `--max-bytes ${limit} terlalu kecil. Minimum ${needed} B.`, {limit, minimum: needed});
    }
    return finish(receipt('TUNDA') + overflow + header,mandatory,guards);
  }
  const marker = minimum + bytes(deferred) <= budget ? deferred : '';
  const boardText = mandatory + packOptional(groups,budget-minimum-bytes(marker));
  return finish(prefix,boardText,plan?.(boardText,guards?.selected,archivedRows),marker);
}
