// Zero-dependency line diff with Markdown heading annotations and surrounding context lines.
import { indexLines, parseMarkdownHeadings } from './utf8.mjs';

function splitLogicalLines(buf) {
  const text = buf.toString('utf8');
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (clean.length === 0) return [];
  const starts = indexLines(buf);
  const lines = clean.split(/\r?\n/);
  if (lines.length > starts.length && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function headingAt(headings, lineNum) {
  let active = null;
  for (const h of headings) {
    if (h.startLine <= lineNum && lineNum <= h.endLine) active = h.title;
  }
  return active;
}

/**
 * Compute LCS-based line edit operations between oldLines and newLines.
 * For very large files (> 2000 lines changed), falls back to prefix/suffix trimming + chunked diff
 * so execution stays fast and memory-bounded without external libraries.
 */
function computeLineOps(oldLines, newLines) {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  if (midOld.length === 0 && midNew.length === 0) {
    // identical
  } else if (midOld.length * midNew.length <= 2_500_000) {
    // Exact LCS dynamic programming on trimmed middle
    const m = midOld.length;
    const n = midNew.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: 'equal',
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midOld[i],
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({
          type: 'delete',
          oldLine: prefix + i + 1,
          newLine: null,
          text: midOld[i],
        });
        i++;
      } else {
        ops.push({
          type: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: midNew[j],
        });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
      j++;
    }
  } else {
    // Large middle fallback: emit deleted block then added block
    for (let i = 0; i < midOld.length; i++) {
      ops.push({ type: 'delete', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
    }
    for (let j = 0; j < midNew.length; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    ops.push({ type: 'equal', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
  }

  return ops;
}

/**
 * Produce structured diff hunks with heading, line positions, and `context` surrounding lines (default 2).
 */
export function buildStructuredDiff(oldBuf, newBuf, { isMarkdown = true, context = 2 } = {}) {
  const oldLines = splitLogicalLines(oldBuf);
  const newLines = splitLogicalLines(newBuf);
  const oldHeadings = isMarkdown ? parseMarkdownHeadings(oldBuf) : [];
  const newHeadings = isMarkdown ? parseMarkdownHeadings(newBuf) : [];

  const ops = computeLineOps(oldLines, newLines);
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== 'equal') changeIndices.push(i);
  }

  if (changeIndices.length === 0) {
    // Byte-level change only (e.g. CRLF vs LF or BOM)
    return {
      hunks: [],
      addedCount: 0,
      deletedCount: 0,
      whitespaceOrEncodingOnly: !oldBuf.equals(newBuf),
    };
  }

  // Group change indices within 2*context of each other into hunks
  const ranges = [];
  let start = Math.max(0, changeIndices[0] - context);
  let end = Math.min(ops.length - 1, changeIndices[0] + context);
  for (let k = 1; k < changeIndices.length; k++) {
    const nextStart = Math.max(0, changeIndices[k] - context);
    const nextEnd = Math.min(ops.length - 1, changeIndices[k] + context);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      ranges.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  ranges.push([start, end]);

  let addedCount = 0;
  let deletedCount = 0;

  const hunks = ranges.map(([s, e]) => {
    const slice = ops.slice(s, e + 1);
    const firstOld = slice.find((o) => o.oldLine !== null)?.oldLine || null;
    const firstNew = slice.find((o) => o.newLine !== null)?.newLine || null;
    const heading =
      (firstNew ? headingAt(newHeadings, firstNew) : null) ||
      (firstOld ? headingAt(oldHeadings, firstOld) : null) ||
      null;

    const lines = slice.map((o) => {
      if (o.type === 'add') addedCount++;
      if (o.type === 'delete') deletedCount++;
      return {
        kind: o.type === 'equal' ? 'context' : o.type,
        oldLine: o.oldLine,
        newLine: o.newLine,
        text: o.text,
      };
    });

    return {
      heading,
      oldStart: firstOld,
      newStart: firstNew,
      lines,
    };
  });

  return {
    hunks,
    addedCount,
    deletedCount,
    whitespaceOrEncodingOnly: false,
  };
}
