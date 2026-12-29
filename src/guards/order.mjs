// Stable counting passes. Insert shorter keys only when their last byte is reached.
function pass(rows, size, key) {
  const offsets = new Uint32Array(size);
  for (const row of rows) offsets[key(row)]++;
  let start = 0;
  for (let i=0; i<size; i++) {
    const count = offsets[i];
    offsets[i] = start;
    start += count;
  }
  const result = new Array(rows.length);
  for (const row of rows) result[offsets[key(row)]++] = row;
  return result;
}

export function canonical(keys) {
  const lengths = [];
  for (const key of new Set(keys)) {
    const bytes = Buffer.from(key);
    (lengths[bytes.length] ??= []).push({key,bytes});
  }
  let rows = [];
  for (let i=lengths.length-1; i>0; i--) {
    if (lengths[i]) rows = lengths[i].concat(rows);
    rows = pass(rows,256,row=>row.bytes[i-1]);
  }
  return (lengths[0] ?? []).concat(rows).map(row=>row.key);
}

export const tags = ['SUPERSEDED_BY','CORRECTED_BY','EXCEPTED_BY','DANGLING_GUARD_ALERT'];

export function orderedEdges(rows, ranks) {
  // Each tag has its own priority, so the final tag tie-break is implicit.
  rows = pass(rows,ranks.size,row=>ranks.get(row.targetQid));
  rows = pass(rows,ranks.size,row=>ranks.get(row.guardQid));
  return pass(rows,tags.length,row=>tags.indexOf(row.tag));
}
