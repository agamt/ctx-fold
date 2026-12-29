// Operation 6: changes — strictly read-only inventory & snapshot-pinned, budget-exact paginated diff.
import { CtxFoldError, ERROR_CODES } from '../errors.mjs';
import { MetricsTracker } from '../metrics.mjs';
import { listPendingTransactions } from '../atomic.mjs';
import { openWorkspace } from '../workspace.mjs';
import { buildStructuredDiff } from '../diff.mjs';
import { parseMarkdownHeadings, sha256Text, sliceUtf8Window } from '../utf8.mjs';
import {
  buildCurrentInventory,
  computeReviewStateDigest,
  loadSharedBaseline,
} from './review.mjs';
import { loadVerifiedVersionBytes } from './unfold.mjs';

function parseChangesCursor(rawCursor) {
  if (rawCursor === null || rawCursor === undefined || rawCursor === '' || rawCursor === 0 || rawCursor === '0') {
    return {
      paginationDigest: null,
      context: null,
      fileIndex: 0,
      phase: 0,
      hunkIndex: 0,
      lineIndex: 0,
      byteOffset: 0,
      isInitial: true,
    };
  }
  const str = String(rawCursor).trim();
  const pinned = str.match(/^s:([a-f0-9]{64}),c:(\d+),f:(\d+),p:([01]),h:(\d+),l:(\d+),b:(\d+)$/i);
  if (pinned) {
    return {
      paginationDigest: pinned[1].toLowerCase(),
      context: Number.parseInt(pinned[2], 10),
      fileIndex: Number.parseInt(pinned[3], 10),
      phase: Number.parseInt(pinned[4], 10),
      hunkIndex: Number.parseInt(pinned[5], 10),
      lineIndex: Number.parseInt(pinned[6], 10),
      byteOffset: Number.parseInt(pinned[7], 10),
      isInitial: false,
    };
  }
  throw new CtxFoldError(
    ERROR_CODES.ARGUMEN_TIDAK_SAH,
    `Format cursor changes tidak sah atau tidak terikat ke snapshot & konteks: "${str}". Mulai ulang pemindaian changes dari halaman pertama.`
  );
}

function formatChangesCursor({ paginationDigest, context, fileIndex, phase = 0, hunkIndex, lineIndex, byteOffset }) {
  return `s:${paginationDigest},c:${context},f:${fileIndex},p:${phase},h:${hunkIndex},l:${lineIndex},b:${byteOffset}`;
}

/**
 * Domain-separated digest ONLY for pagination continuity (NEVER accepted as reviewStateDigest!).
 * Binds space, policy, baseline, inventory, batas, effective diff context, AND exact diff/history layout
 * (so changing --context OR changing archive availability between pages is always detected!).
 */
function computePaginationDigest({
  spaceId,
  policyVersion,
  baselineId,
  baselineRecordSha256,
  inventorySha256,
  batasBlockSha256,
  context,
  changeItems,
}) {
  const layoutSummary = changeItems.map((c) => ({
    path: c.path,
    changeType: c.changeType,
    currentVersion: c.currentVersion || null,
    historyStatus: c.historyStatus || null,
    hunks: c.diff?.hunks ? c.diff.hunks.map((h) => h.lines.length) : null,
    headingsCount: Array.isArray(c.headings)
      ? c.headings.length
      : Array.isArray(c.currentHeadings)
        ? c.currentHeadings.length
        : null,
  }));
  return sha256Text(
    'CTX_FOLD_PAGINATION_CURSOR_V2:' +
      JSON.stringify({
        spaceId: spaceId || null,
        policyVersion: policyVersion || 1,
        baselineId: baselineId || null,
        baselineRecordSha256: baselineRecordSha256 || null,
        inventorySha256: inventorySha256 || null,
        batasBlockSha256: batasBlockSha256 || null,
        context,
        layoutSummary,
      })
  );
}

function serializedBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * Paginate an array of headings (`headings` or `currentHeadings`) on non-diff items strictly within maxBytesNum.
 * On tight budgets (e.g. --max-bytes 512), Phase 0 emits metadata header if needed and Phase 1 emits headings.
 */
function paginateHeadingListItem(
  item,
  listField,
  startPhase,
  startHeadingIdx,
  usedBytes,
  maxBytesNum,
  fi,
  paginationDigest,
  context,
  returnedCount
) {
  const fullList = item[listField] || [];
  const isCont = startPhase === 1 || startHeadingIdx > 0;
  const partialItem = isCont
    ? {
        changeType: item.changeType,
        path: item.path,
        [listField]: [],
        totalHeadings: fullList.length,
      }
    : {
        changeType: item.changeType,
        path: item.path,
        ...(item.baselineVersion ? { baselineVersion: item.baselineVersion } : {}),
        ...(item.currentVersion ? { currentVersion: item.currentVersion } : {}),
        ...(item.baselineRevision !== undefined && item.baselineRevision !== null
          ? { baselineRevision: item.baselineRevision }
          : {}),
        ...(item.currentRevision !== undefined && item.currentRevision !== null
          ? { currentRevision: item.currentRevision }
          : {}),
        ...(item.changedWithoutRevisionBump ? { changedWithoutRevisionBump: true } : {}),
        ...(item.revisionRegressed ? { revisionRegressed: true } : {}),
        ...(item.historyStatus ? { historyStatus: item.historyStatus } : {}),
        ...(item.diff === null ? { diff: null } : {}),
        ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
        ...(item.note ? { note: item.note } : {}),
        [listField]: [],
        totalHeadings: fullList.length,
      };

  const baseWithTrunc = { ...partialItem, itemTruncated: true };
  const baseSize = serializedBytes(baseWithTrunc);
  if (returnedCount > 0 && usedBytes + baseSize > maxBytesNum) {
    return {
      deferred: true,
      nextCursor: {
        paginationDigest,
        context,
        fileIndex: fi,
        phase: startPhase,
        hunkIndex: 0,
        lineIndex: startHeadingIdx,
        byteOffset: 0,
      },
    };
  }

  let idx = startHeadingIdx;
  while (idx < fullList.length) {
    partialItem[listField].push(fullList[idx]);
    const probe = idx + 1 < fullList.length ? { ...partialItem, itemTruncated: true } : partialItem;
    const probeSize = serializedBytes(probe);
    if (usedBytes + probeSize > maxBytesNum) {
      partialItem[listField].pop();
      if (partialItem[listField].length === 0) {
        // Phase 0 fallback: emit metadata header alone if it fits inside maxBytesNum, deferring headings to Phase 1!
        if (!isCont && usedBytes + baseSize <= maxBytesNum) {
          return {
            deferred: false,
            item: baseWithTrunc,
            nextCursor: {
              paginationDigest,
              context,
              fileIndex: fi,
              phase: 1,
              hunkIndex: 0,
              lineIndex: 0,
              byteOffset: 0,
            },
          };
        }
        const minNeeded = probeSize;
        if (returnedCount > 0) {
          return {
            deferred: true,
            nextCursor: {
              paginationDigest,
              context,
              fileIndex: fi,
              phase: startPhase,
              hunkIndex: 0,
              lineIndex: idx,
              byteOffset: 0,
            },
          };
        }
        throw new CtxFoldError(
          ERROR_CODES.RENTANG_TIDAK_SAH,
          `Batas --max-bytes (${maxBytesNum}) terlalu kecil untuk bingkai minimum berkas "${item.path}" (diperlukan minimal ${minNeeded} byte). Naikkan --max-bytes >= ${minNeeded}.`,
          { path: item.path, maxBytes: maxBytesNum, minimumRequiredBytes: minNeeded }
        );
      }
      partialItem.itemTruncated = true;
      return {
        deferred: false,
        item: partialItem,
        nextCursor: {
          paginationDigest,
          context,
          fileIndex: fi,
          phase: 1,
          hunkIndex: 0,
          lineIndex: idx,
          byteOffset: 0,
        },
      };
    }
    idx += 1;
  }

  return { deferred: false, item: partialItem, nextCursor: null };
}

/**
 * Paginate `changeItems` strictly within `maxBytesNum` (verified by actual post-serialization byte length!)
 * down to hunk -> line -> UTF-8 byte-window and heading-list level, pinned to `snapshotDigest`.
 */
function paginateChangeItems(changeItems, startCursor, maxBytesNum, paginationDigest, context) {
  const returnedChanges = [];
  let nextCursor = null;

  const currentArrayBytes = () => serializedBytes(returnedChanges);

  for (let fi = startCursor.fileIndex; fi < changeItems.length; fi++) {
    const item = changeItems[fi];
    const usedBefore = returnedChanges.length === 0 ? 2 : currentArrayBytes() + 1; // "[]" or ",..."

    // Case 1: Diff item with hunks
    if (item.diff && Array.isArray(item.diff.hunks) && item.diff.hunks.length > 0) {
      const allHunks = item.diff.hunks;
      const startPhase = fi === startCursor.fileIndex ? startCursor.phase : 0;
      let hi = fi === startCursor.fileIndex ? startCursor.hunkIndex : 0;
      let li = fi === startCursor.fileIndex ? startCursor.lineIndex : 0;
      let bo = fi === startCursor.fileIndex ? startCursor.byteOffset : 0;

      if (hi >= allHunks.length) {
        continue;
      }

      const isContinuationPage =
        fi === startCursor.fileIndex && (startPhase === 1 || hi > 0 || li > 0 || bo > 0);

      const partialItem = isContinuationPage
        ? {
            changeType: item.changeType,
            path: item.path,
            diff: { hunks: [], totalHunks: allHunks.length },
          }
        : {
            changeType: item.changeType,
            path: item.path,
            baselineVersion: item.baselineVersion,
            currentVersion: item.currentVersion,
            baselineRevision: item.baselineRevision,
            currentRevision: item.currentRevision,
            ...(item.changedWithoutRevisionBump ? { changedWithoutRevisionBump: true } : {}),
            ...(item.revisionRegressed ? { revisionRegressed: true } : {}),
            historyStatus: item.historyStatus,
            diff: {
              hunks: [],
              totalHunks: allHunks.length,
            },
          };

      const headerOnlyWithTrunc = {
        ...partialItem,
        diff: { ...partialItem.diff, diffTruncated: true },
        itemTruncated: true,
      };
      const headerOnlyBytes = serializedBytes(headerOnlyWithTrunc);

      if (returnedChanges.length > 0 && usedBefore + headerOnlyBytes > maxBytesNum) {
        nextCursor = { paginationDigest, context, fileIndex: fi, phase: startPhase, hunkIndex: hi, lineIndex: li, byteOffset: bo };
        break;
      }

      let emittedAnyLineInFile = false;
      let stopPage = false;

      while (hi < allHunks.length && !stopPage) {
        const srcHunk = allHunks[hi];
        const outHunk = {
          hunkIndex: hi,
          heading: srcHunk.heading,
          oldStart: srcHunk.oldStart,
          newStart: srcHunk.newStart,
          lines: [],
        };
        partialItem.diff.hunks.push(outHunk);

        while (li < srcHunk.lines.length) {
          const srcLine = srcHunk.lines[li];
          const lineBuf = Buffer.from(srcLine.text, 'utf8');

          const fullText = bo === 0 ? srcLine.text : lineBuf.subarray(bo).toString('utf8');
          const fullLineObj =
            bo === 0 ? { ...srcLine } : { ...srcLine, text: fullText, byteOffset: bo };
          outHunk.lines.push(fullLineObj);

          const hasMoreAfterThisLine =
            li + 1 < srcHunk.lines.length || hi + 1 < allHunks.length;
          if (hasMoreAfterThisLine) {
            partialItem.diff.diffTruncated = true;
            partialItem.itemTruncated = true;
          } else {
            delete partialItem.diff.diffTruncated;
            delete partialItem.itemTruncated;
          }

          const fullSize = usedBefore + serializedBytes(partialItem);
          if (fullSize <= maxBytesNum) {
            emittedAnyLineInFile = true;
            li += 1;
            bo = 0;
            continue;
          }

          outHunk.lines.pop();
          partialItem.diff.diffTruncated = true;
          partialItem.itemTruncated = true;

          const shellLineObj = {
            ...srcLine,
            text: '',
            ...(bo > 0 ? { byteOffset: bo } : {}),
            truncated: true,
            remainingLineBytes: lineBuf.length,
          };
          outHunk.lines.push(shellLineObj);
          const shellTotal = usedBefore + serializedBytes(partialItem);
          outHunk.lines.pop();

          let availBytes = maxBytesNum - shellTotal;

          if (availBytes < 16) {
            if (emittedAnyLineInFile || returnedChanges.length > 0) {
              nextCursor = { paginationDigest, context, fileIndex: fi, phase: 1, hunkIndex: hi, lineIndex: li, byteOffset: bo };
              stopPage = true;
              break;
            }
            // Phase 0 fallback: emit metadata header alone if it fits <= maxBytesNum, deferring hunks to Phase 1!
            if (!isContinuationPage && usedBefore + headerOnlyBytes <= maxBytesNum) {
              outHunk.lines.length = 0;
              nextCursor = { paginationDigest, context, fileIndex: fi, phase: 1, hunkIndex: 0, lineIndex: 0, byteOffset: 0 };
              stopPage = true;
              break;
            }
            const minRequiredBytes = isContinuationPage ? shellTotal + 16 : usedBefore + headerOnlyBytes;
            throw new CtxFoldError(
              ERROR_CODES.RENTANG_TIDAK_SAH,
              `Batas --max-bytes (${maxBytesNum}) terlalu kecil untuk bingkai minimum selisih "${item.path}" (diperlukan minimal ${minRequiredBytes} byte). Naikkan --max-bytes >= ${minRequiredBytes}.`,
              { path: item.path, maxBytes: maxBytesNum, minimumRequiredBytes: minRequiredBytes }
            );
          }

          let win = null;
          let outLine = null;
          let tryBudget = Math.min(availBytes, lineBuf.length - bo);
          while (tryBudget >= 4) {
            try {
              win = sliceUtf8Window(lineBuf, bo, tryBudget);
            } catch {
              win = null;
              break;
            }
            outLine = {
              ...srcLine,
              text: win.text,
              ...(bo > 0 ? { byteOffset: bo } : {}),
              ...(win.truncated ? { truncated: true, remainingLineBytes: win.remainingBytes } : {}),
            };
            outHunk.lines.push(outLine);
            const actualTotal = usedBefore + serializedBytes(partialItem);
            outHunk.lines.pop();
            if (actualTotal <= maxBytesNum) {
              break;
            }
            const excess = actualTotal - maxBytesNum;
            tryBudget -= Math.max(1, excess);
            win = null;
            outLine = null;
          }

          if (!win || !outLine) {
            if (emittedAnyLineInFile || returnedChanges.length > 0) {
              nextCursor = { paginationDigest, context, fileIndex: fi, phase: 1, hunkIndex: hi, lineIndex: li, byteOffset: bo };
              stopPage = true;
              break;
            }
            if (!isContinuationPage && usedBefore + headerOnlyBytes <= maxBytesNum) {
              outHunk.lines.length = 0;
              nextCursor = { paginationDigest, context, fileIndex: fi, phase: 1, hunkIndex: 0, lineIndex: 0, byteOffset: 0 };
              stopPage = true;
              break;
            }
            const minRequiredBytes = shellTotal + 32;
            throw new CtxFoldError(
              ERROR_CODES.RENTANG_TIDAK_SAH,
              `Batas --max-bytes (${maxBytesNum}) terlalu kecil untuk menyertakan potongan teks UTF-8 pada "${item.path}" (diperlukan minimal ${minRequiredBytes} byte).`,
              { path: item.path, maxBytes: maxBytesNum, minimumRequiredBytes: minRequiredBytes }
            );
          }

          outHunk.lines.push(outLine);
          emittedAnyLineInFile = true;

          if (win.truncated) {
            nextCursor = {
              paginationDigest,
              context,
              fileIndex: fi,
              phase: 1,
              hunkIndex: hi,
              lineIndex: li,
              byteOffset: win.nextByteOffset,
            };
            stopPage = true;
            break;
          } else {
            li += 1;
            bo = 0;
          }
        }

        if (outHunk.lines.length === 0) {
          partialItem.diff.hunks.pop();
        }

        if (!stopPage) {
          hi += 1;
          li = 0;
          bo = 0;
        }
      }

      if (stopPage && nextCursor && nextCursor.fileIndex === fi) {
        partialItem.diff.diffTruncated = true;
        partialItem.itemTruncated = true;
      } else {
        delete partialItem.diff.diffTruncated;
        delete partialItem.itemTruncated;
      }

      if (partialItem.diff.hunks.length > 0 || (!isContinuationPage && stopPage && nextCursor?.phase === 1)) {
        returnedChanges.push(partialItem);
      }
      if (stopPage) break;
      continue;
    }

    // Case 2: Non-diff item with headings/currentHeadings array (e.g. ADDED with 100 headings!)
    const headingField =
      Array.isArray(item.headings) && item.headings.length > 0
        ? 'headings'
        : Array.isArray(item.currentHeadings) && item.currentHeadings.length > 0
          ? 'currentHeadings'
          : null;

    if (headingField) {
      const startPhase = fi === startCursor.fileIndex ? startCursor.phase : 0;
      const startHeadingIdx = fi === startCursor.fileIndex ? startCursor.lineIndex : 0;
      const res = paginateHeadingListItem(
        item,
        headingField,
        startPhase,
        startHeadingIdx,
        usedBefore,
        maxBytesNum,
        fi,
        paginationDigest,
        context,
        returnedChanges.length
      );
      if (res.deferred) {
        nextCursor = res.nextCursor;
        break;
      }
      returnedChanges.push(res.item);
      if (res.nextCursor) {
        nextCursor = res.nextCursor;
        break;
      }
      continue;
    }

    // Case 3: Plain non-diff item (REMOVED, ADDED without headings, etc.)
    const itemBytes = serializedBytes(item);
    if (usedBefore + itemBytes > maxBytesNum) {
      if (returnedChanges.length > 0) {
        nextCursor = { paginationDigest, context, fileIndex: fi, phase: 0, hunkIndex: 0, lineIndex: 0, byteOffset: 0 };
        break;
      }
      const minRequiredBytes = usedBefore + itemBytes;
      throw new CtxFoldError(
        ERROR_CODES.RENTANG_TIDAK_SAH,
        `Batas --max-bytes (${maxBytesNum}) terlalu kecil untuk metadata perubahan berkas "${item.path}" (diperlukan minimal ${minRequiredBytes} byte). Naikkan --max-bytes >= ${minRequiredBytes}.`,
        { path: item.path, maxBytes: maxBytesNum, minimumRequiredBytes: minRequiredBytes }
      );
    }
    returnedChanges.push(item);
  }

  return {
    returnedChanges,
    usedBytes: serializedBytes(returnedChanges),
    nextCursor,
  };
}

export function opChanges({
  dir,
  space,
  baseline = null,
  context = null,
  maxBytes = 8192,
  cursor = 0,
  logMetrics = false,
  pretty = true,
}) {
  const ws = openWorkspace({ dir, space });
  const metrics = new MetricsTracker('changes', ws.spaceId);

  const maxBytesNum = Math.max(128, Number(maxBytes) || 8192);
  const parsedCursor = parseChangesCursor(cursor);

  // P0 #1 fix: Preserve initial --context automatically when omitted on continuation;
  // REJECT immediately if caller explicitly passes a different --context!
  let ctxLines;
  if (context === null || context === undefined) {
    ctxLines = parsedCursor.isInitial ? 2 : parsedCursor.context;
  } else {
    const requestedCtx = Math.max(0, Math.min(10, Number(context)));
    if (!Number.isSafeInteger(requestedCtx)) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Nilai --context tidak sah: ${context}`
      );
    }
    if (!parsedCursor.isInitial && requestedCtx !== parsedCursor.context) {
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Nilai --context (${requestedCtx}) berbeda dari konteks halaman pertama pada kursor (${parsedCursor.context}). Pertahankan konteks yang sama atau mulai ulang pemindaian changes tanpa --cursor.`,
        { cursorContext: parsedCursor.context, requestedContext: requestedCtx }
      );
    }
    ctxLines = requestedCtx;
  }

  // Read-only scan: every allowed file is read at most once.
  const snapshot = buildCurrentInventory(ws, metrics);
  const pendingTransactions = listPendingTransactions(ws.internalDir).map((t) => ({
    txId: t.txId,
    status: t.status,
    entryId: t.entryId || null,
    topicPath: t.topicPath || null,
    activePath: t.activePath || null,
    steps: t.steps || null,
    conflictReason: t.conflictReason || null,
  }));

  const baseReview = loadSharedBaseline(ws, baseline);

  // Commit digest (ONLY emitted on final complete page; NEVER placed inside continuation cursors!)
  const commitStateDigest = computeReviewStateDigest({
    spaceId: ws.spaceId,
    policyVersion: ws.policyVersion,
    baselineId: baseReview ? baseReview.reviewId : null,
    baselineRecordSha256: baseReview ? baseReview.recordSha256 || null : null,
    inventorySha256: snapshot.inventorySha256,
    batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
  });

  // No baseline yet -> BELUM_TERINDEKS
  if (!baseReview) {
    if (baseline) {
      throw new CtxFoldError(
        ERROR_CODES.BELUM_TERINDEKS,
        `Acuan tinjauan "${baseline}" tidak ditemukan pada ruang "${ws.spaceId}".`,
        { baseline, space: ws.spaceId }
      );
    }

    const allPaths = Object.keys(snapshot.inventory).sort();
    const queueItems = allPaths.map((p) => ({
      changeType: 'UNINDEXED',
      path: p,
      currentVersion: snapshot.inventory[p].sha256,
      currentRevision: snapshot.inventory[p].revision,
      bytes: snapshot.inventory[p].bytes,
    }));

    const unindexedPaginationDigest = computePaginationDigest({
      spaceId: ws.spaceId,
      policyVersion: ws.policyVersion,
      baselineId: null,
      baselineRecordSha256: null,
      inventorySha256: snapshot.inventorySha256,
      batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
      context: ctxLines,
      changeItems: queueItems,
    });

    if (!parsedCursor.isInitial && parsedCursor.paginationDigest !== unindexedPaginationDigest) {
      throw new CtxFoldError(
        ERROR_CODES.VERSI_BERUBAH,
        'Keadaan ruang berubah di antara halaman paginasi changes. Mulai ulang pemindaian dari halaman pertama tanpa --cursor.'
      );
    }

    if (!parsedCursor.isInitial && parsedCursor.fileIndex >= queueItems.length) {
      throw new CtxFoldError(
        ERROR_CODES.RENTANG_TIDAK_SAH,
        `Cursor di luar rentang antrean perubahan (fileIndex=${parsedCursor.fileIndex}, total=${queueItems.length}).`
      );
    }

    const { returnedChanges, usedBytes, nextCursor } = paginateChangeItems(
      queueItems,
      parsedCursor,
      maxBytesNum,
      unindexedPaginationDigest,
      ctxLines
    );
    const truncated = nextCursor !== null;

    return metrics.finalize(
      {
        ok: true,
        status: ERROR_CODES.BELUM_TERINDEKS,
        space: ws.spaceId,
        baselineId: null,
        policyVersion: ws.policyVersion,
        inventorySha256: snapshot.inventorySha256,
        batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
        reviewStateDigest: null,
        eligibleForSharedCommit: false,
        reviewAdvanced: false,
        coverageStatus: ERROR_CODES.BELUM_TERINDEKS,
        permissionReadiness: 'BELUM_PASTI',
        policyChanged: false,
        batasStatus: snapshot.activeBoard.batasBlockSha256 ? 'BELUM_TERINDEKS' : 'TIDAK_ADA',
        totalChanges: queueItems.length,
        returnedChanges: returnedChanges.length,
        changes: returnedChanges,
        queueRemaining: truncated
          ? queueItems.slice(nextCursor.fileIndex).map((q) => ({ path: q.path, changeType: q.changeType }))
          : [],
        truncated,
        continuation: truncated
          ? {
              baseline: null,
              cursor: formatChangesCursor(nextCursor),
              remainingCount: queueItems.length - nextCursor.fileIndex,
            }
          : null,
        unreadableFiles: snapshot.failed,
        pendingTransactions,
        note: 'Belum ada acuan tinjauan bersama. Lakukan tinjauan awal (review --mode shared) setelah membaca bukti yang diperlukan.',
        size: { returnedBytes: usedBytes },
      },
      ws.internalDir,
      { allowLog: logMetrics && ws.config.allowWrite, pretty }
    );
  }

  // Compare baseline inventory vs current snapshot
  const baseInv = baseReview.inventory || {};
  const curInv = snapshot.inventory;
  const allPaths = Array.from(new Set([...Object.keys(baseInv), ...Object.keys(curInv)])).sort();

  const changeItems = [];
  const summaryCounts = {
    added: 0,
    modified: 0,
    modifiedWithoutRevisionBump: 0,
    revisionRegressed: 0,
    removed: 0,
  };

  for (const relPath of allPaths) {
    const oldInfo = baseInv[relPath];
    const newInfo = curInv[relPath];

    if (!oldInfo && newInfo) {
      summaryCounts.added++;
      const entry = snapshot.fileBuffers.get(relPath);
      const headings =
        entry && relPath.toLowerCase().endsWith('.md')
          ? parseMarkdownHeadings(entry.buf).map((h) => ({ title: h.title, startLine: h.startLine }))
          : [];
      changeItems.push({
        changeType: 'ADDED',
        path: relPath,
        baselineVersion: null,
        currentVersion: newInfo.sha256,
        baselineRevision: null,
        currentRevision: newInfo.revision,
        bytes: newInfo.bytes,
        headings,
      });
      continue;
    }

    if (oldInfo && !newInfo) {
      summaryCounts.removed++;
      changeItems.push({
        changeType: 'REMOVED',
        path: relPath,
        baselineVersion: oldInfo.sha256,
        currentVersion: null,
        baselineRevision: oldInfo.revision,
        currentRevision: null,
        note: 'Berkas hilang atau dipindah nama (diperlakukan sebagai hilang dan baru bila identitas belum terbukti).',
      });
      continue;
    }

    const hashChanged = oldInfo.sha256 !== newInfo.sha256;
    const revRegressed =
      typeof oldInfo.revision === 'number' &&
      typeof newInfo.revision === 'number' &&
      newInfo.revision < oldInfo.revision;
    const changedWithoutRevBump =
      hashChanged &&
      typeof oldInfo.revision === 'number' &&
      typeof newInfo.revision === 'number' &&
      newInfo.revision === oldInfo.revision;

    if (hashChanged || revRegressed) {
      summaryCounts.modified++;
      if (revRegressed) summaryCounts.revisionRegressed++;
      if (changedWithoutRevBump) summaryCounts.modifiedWithoutRevisionBump++;

      const curEntry = snapshot.fileBuffers.get(relPath);
      const item = {
        changeType: revRegressed ? 'REVISION_REGRESSED' : 'MODIFIED',
        path: relPath,
        baselineVersion: oldInfo.sha256,
        currentVersion: newInfo.sha256,
        baselineRevision: oldInfo.revision,
        currentRevision: newInfo.revision,
        changedWithoutRevisionBump: changedWithoutRevBump,
        revisionRegressed: revRegressed,
        historyStatus: 'SEJARAH_TIDAK_TERSEDIA',
        diff: null,
      };

      try {
        const loadedOld = loadVerifiedVersionBytes(ws, {
          version: oldInfo.sha256,
          path: relPath,
          requireArchive: true,
          metrics,
        });
        item.historyStatus = 'SALINAN_LAMA_COCOK';
        if (curEntry) {
          item.diff = buildStructuredDiff(loadedOld.buf, curEntry.buf, {
            isMarkdown: relPath.toLowerCase().endsWith('.md'),
            context: ctxLines,
          });
        }
      } catch (err) {
        if (err instanceof CtxFoldError) {
          if (err.code === ERROR_CODES.VERSI_HILANG) {
            item.historyStatus = 'SEJARAH_TIDAK_TERSEDIA';
            item.note =
              'Arsip versi lama tidak tersedia; periksa ulang isi terkini.';
          } else if (err.code === ERROR_CODES.AKSES_DITOLAK) {
            item.historyStatus = 'AKSES_SEJARAH_DITOLAK';
            item.note = err.message;
          } else {
            item.historyStatus = 'SALINAN_LAMA_RUSAK';
            item.note = `${err.message} Periksa ulang isi terkini secara menyeluruh dan jangan mengandalkan salinan lama.`;
          }
        } else {
          item.historyStatus = 'SALINAN_LAMA_RUSAK';
          item.note = err?.message || 'Gagal memverifikasi salinan arsip lama.';
        }
        if (curEntry && relPath.toLowerCase().endsWith('.md')) {
          item.currentHeadings = parseMarkdownHeadings(curEntry.buf).map((h) => ({
            title: h.title,
            startLine: h.startLine,
            endLine: h.endLine,
          }));
        }
      }

      changeItems.push(item);
    }
  }

  // P0 #1 & P0 #2 fix: Compute domain-separated pagination digest binding inventory, context, AND archive/diff layout!
  const currentPaginationDigest = computePaginationDigest({
    spaceId: ws.spaceId,
    policyVersion: ws.policyVersion,
    baselineId: baseReview.reviewId,
    baselineRecordSha256: baseReview.recordSha256 || null,
    inventorySha256: snapshot.inventorySha256,
    batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
    context: ctxLines,
    changeItems,
  });

  if (!parsedCursor.isInitial && parsedCursor.paginationDigest !== currentPaginationDigest) {
    throw new CtxFoldError(
      ERROR_CODES.VERSI_BERUBAH,
      'Keadaan ruang, susunan diff, atau ketersediaan arsip lama berubah di antara halaman paginasi changes. Mulai ulang pemindaian changes dari halaman pertama tanpa --cursor.',
      {
        actionRequired: 'Jalankan ulang changes dari halaman pertama.',
      }
    );
  }

  // P0 #2 fix: Reject out-of-range cursor cleanly!
  if (
    !parsedCursor.isInitial &&
    (changeItems.length === 0 || parsedCursor.fileIndex >= changeItems.length)
  ) {
    throw new CtxFoldError(
      ERROR_CODES.RENTANG_TIDAK_SAH,
      `Cursor di luar rentang antrean perubahan (fileIndex=${parsedCursor.fileIndex}, totalChanges=${changeItems.length}).`
    );
  }

  // Policy change detection
  const policyChanged =
    (baseReview.policyVersion || 1) !== ws.policyVersion ||
    JSON.stringify(baseReview.allowedRoots || []) !== JSON.stringify(ws.config.allowedRoots || []);

  // Batas block integrity & unresolved/missing-source/carried-forward boundary awareness (P0 #3)
  const oldBatasSha = baseReview.batasBlockSha256 || null;
  const newBatasSha = snapshot.activeBoard.batasBlockSha256 || null;
  const unresolvedBatas = (baseReview.batasAktif || []).filter(
    (b) =>
      b.carriedForward ||
      b.sourceMissing ||
      b.needsAttention ||
      !b.version ||
      (b.source && !snapshot.inventory[b.source]) ||
      String(b.statusAtReview || '').includes('HILANG') ||
      String(b.statusAtReview || '').includes('BERUBAH')
  );
  let batasStatus = 'TETAP';
  if (oldBatasSha && !newBatasSha) batasStatus = 'HILANG';
  else if (!oldBatasSha && newBatasSha) batasStatus = 'BARU';
  else if (!oldBatasSha && !newBatasSha) batasStatus = 'TIDAK_ADA';
  else if (oldBatasSha !== newBatasSha) batasStatus = 'BERUBAH';
  else if (unresolvedBatas.length > 0) batasStatus = 'PERLU_PERIKSA_BATAS';

  const batasAlert =
    batasStatus === 'BERUBAH' ||
    batasStatus === 'HILANG' ||
    batasStatus === 'BARU' ||
    unresolvedBatas.length > 0;
  const batasReferencesUnion = batasAlert
    ? {
        instruction:
          'Blok batas berubah, hilang, atau memuat batas lama yang sumbernya hilang/berubah tanpa penutupan. Periksa gabungan rujukan lama dan baru sebelum menyimpulkan izin.',
        previousBatasBlockSha256: oldBatasSha,
        currentBatasBlockSha256: newBatasSha,
        previousBatasAktif: baseReview.batasAktif || [],
        currentBatasRefs: snapshot.activeBoard.batasRefs || [],
        carriedForwardBatas: unresolvedBatas,
        unresolvedBatas,
      }
    : null;

  // Paginate strictly within maxBytesNum using domain-separated paginationDigest (NEVER commitStateDigest!)
  const { returnedChanges, usedBytes, nextCursor } = paginateChangeItems(
    changeItems,
    parsedCursor,
    maxBytesNum,
    currentPaginationDigest,
    ctxLines
  );

  const truncated = nextCursor !== null;
  const queueRemaining = [];
  if (truncated) {
    for (let qi = nextCursor.fileIndex; qi < changeItems.length; qi++) {
      const c = changeItems[qi];
      const isPartial =
        qi === nextCursor.fileIndex &&
        (nextCursor.phase === 1 || nextCursor.hunkIndex > 0 || nextCursor.lineIndex > 0 || nextCursor.byteOffset > 0);
      queueRemaining.push({
        path: c.path,
        changeType: c.changeType,
        currentVersion: c.currentVersion,
        partial: isPartial,
        ...(isPartial
          ? {
              nextHunk: nextCursor.hunkIndex,
              nextLineIndex: nextCursor.lineIndex,
              nextByteOffset: nextCursor.byteOffset,
            }
          : {}),
      });
    }
  }

  const hasUnreadable = snapshot.failed.length > 0;
  const hasPendingTx = pendingTransactions.length > 0;
  const hasChanges = changeItems.length > 0 || policyChanged || batasAlert;

  let coverageStatus = 'LENGKAP';
  if (truncated || hasUnreadable || hasPendingTx) {
    coverageStatus = 'TIDAK_LENGKAP';
  }

  let permissionReadiness = 'BERSIH_UNTUK_DINILAI';
  if (truncated || hasUnreadable || hasPendingTx || policyChanged || unresolvedBatas.length > 0) {
    permissionReadiness = 'BELUM_PASTI';
  } else if (hasChanges) {
    permissionReadiness = 'PERLU_TINJAU_PERUBAHAN';
  }

  // P0 #2 fix: emit commitStateDigest ONLY when coverage is complete (disjoint from cursor's paginationDigest!)
  const eligibleForSharedCommit = coverageStatus === 'LENGKAP';
  const reviewStateDigest = eligibleForSharedCommit ? commitStateDigest : null;

  return metrics.finalize(
    {
      ok: true,
      status: truncated ? 'TERPOTONG' : hasChanges ? 'ADA_PERUBAHAN' : 'TIDAK_ADA_PERUBAHAN',
      space: ws.spaceId,
      baselineId: baseReview.reviewId,
      baselineRecordSha256: baseReview.recordSha256 || null,
      baselineCheckedAt: baseReview.checkedAt,
      policyVersion: ws.policyVersion,
      context: ctxLines,
      inventorySha256: snapshot.inventorySha256,
      batasBlockSha256: snapshot.activeBoard.batasBlockSha256,
      reviewStateDigest,
      eligibleForSharedCommit,
      reviewAdvanced: false,
      coverageStatus,
      permissionReadiness,
      policyChanged,
      batasStatus,
      batasReferencesUnion,
      summary: summaryCounts,
      totalChanges: changeItems.length,
      returnedChanges: returnedChanges.length,
      changes: returnedChanges,
      queueRemaining,
      truncated,
      continuation: truncated
        ? {
            baseline: baseReview.reviewId,
            cursor: formatChangesCursor(nextCursor),
            remainingCount: queueRemaining.length,
          }
        : null,
      unreadableFiles: snapshot.failed,
      pendingTransactions,
      size: {
        returnedBytes: usedBytes,
      },
    },
    ws.internalDir,
    { allowLog: logMetrics && ws.config.allowWrite, pretty }
  );
}
