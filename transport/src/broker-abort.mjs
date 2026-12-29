// C1-A Windows — Broker Abort, Cancel, & Timing Engine (119 §4, 121 §3, 133 §4-5, A134-02)
import { FATAL, createSafeClock, scheduleAtOrAfter } from './clock.mjs'
import {
  PROMISE_CLASS,
  classifyValue,
  attachStandardPromise,
  attachSafeIntrinsicSink,
  superviseShutdownResult,
  superviseOperation,
} from './promise-policy.mjs'

export const SYNC_ARRIVAL_NS = 50_000_000n
export const CANCEL_BUDGET_NS = 50_000_000n
export const OBS_DEADLINE_NS = 5_050_000_000n

function readOwnPlainDone(obj) {
  if (obj === null || typeof obj !== 'object') return { ok: false, done: false }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, 'done')
    if (!desc || 'get' in desc || 'set' in desc) return { ok: false, done: false }
    return { ok: typeof desc.value === 'boolean', done: desc.value === true }
  } catch {
    return { ok: false, done: false }
  }
}

export function createBrokerAbortController({
  initialCode = 'ABORTED_BY_OWNER',
  attemptSequence = 1,
  requestId = 'req-1',
  originRequestSha256 = '0'.repeat(64),
  clockFn = () => process.hrtime.bigint(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  cancelUnreadImpl = null,
  onSyncPhase1Result = () => {},
  onPublishPending = () => {},
  enqueueTerminal = () => {},
  enqueueNote = () => {},
  onShutdownOnce = () => {},
} = {}) {
  const safeClock = createSafeClock(clockFn)
  const activeTimers = new Set()
  const waiters = new Set()

  let fatal = false
  let fatalReason = null
  let brokerIpcBroken = false
  let shutdownStarted = false
  let shutdownCount = 0

  let phase2Entered = false
  let arrivalLocked = false
  let cancelSettled = false
  let terminalLocked = false
  let terminalState = null
  let slot0Failed = false
  let ledgerClosed = false
  let ackReceived = false
  let pendingNoteCandidate = null
  let noteEnqueued = false

  let tAbortNs = null
  let tArriveNs = null
  let tCancelStartNs = null
  let limitA = null
  let limitO = null
  let limitC = null

  let arrivalTimer = null
  let obsTimer = null
  let cancelTimer = null

  function fatalOnce(reason) {
    if (fatal) return FATAL
    fatal = true
    fatalReason = String(reason || 'FATAL_INTERNAL')
    brokerIpcBroken = true
    pendingNoteCandidate = null
    for (const h of Array.from(activeTimers)) {
      try { clearTimer(h) } catch {}
    }
    activeTimers.clear()
    for (const w of Array.from(waiters)) {
      try { w(FATAL) } catch {}
    }
    waiters.clear()
    if (!shutdownStarted) {
      shutdownStarted = true
      shutdownCount += 1
      try {
        const pShut = onShutdownOnce(fatalReason)
        superviseShutdownResult(pShut)
      } catch {}
    }
    return FATAL
  }

  function commitTerminalOnce(candidateState, cancelMs) {
    if (fatal || terminalLocked) return false
    terminalLocked = true
    terminalState = candidateState
    if (obsTimer) {
      obsTimer.cancel()
      obsTimer = null
    }
    if (fatal) return false
    try {
      const enqRes = enqueueTerminal({
        op: 'LATE_CLEANUP_RESULT',
        attemptSequence,
        requestId,
        originRequestSha256,
        finalState: terminalState,
        cancelMs,
        quotaRestored: false,
        lateAnswerAccepted: false,
        serverComputeStoppedProven: false,
      })
      const ok = superviseOperation('enqueueTerminal', () => enqRes, fatalOnce)
      if (!ok || fatal) {
        slot0Failed = true
        return false
      }
      return true
    } catch {
      slot0Failed = true
      fatalOnce('IPC_TERMINAL_ENQUEUE_FAILED')
      return false
    }
  }

  function tryEmitNoteIfEligible(observedState) {
    if (fatal || slot0Failed || noteEnqueued || terminalState !== 'LATE_UNKNOWN') return
    if (!ackReceived || ledgerClosed) {
      if (pendingNoteCandidate === null) pendingNoteCandidate = observedState
      return
    }
    noteEnqueued = true
    pendingNoteCandidate = null
    try {
      const r = enqueueNote({
        op: 'LATE_POST_UNKNOWN_NOTE',
        attemptSequence,
        requestId,
        originRequestSha256,
        observedState,
      })
      superviseOperation('enqueueNote', () => r, fatalOnce)
    } catch {
      fatalOnce('IPC_NOTE_ENQUEUE_FAILED')
    }
  }

  function onAckReceived({ isLedgerClosed }) {
    if (fatal) return
    ackReceived = true
    ledgerClosed = Boolean(isLedgerClosed)
    if (ledgerClosed) {
      pendingNoteCandidate = null
      return
    }
    if (pendingNoteCandidate !== null && terminalState === 'LATE_UNKNOWN') {
      tryEmitNoteIfEligible(pendingNoteCandidate)
    }
  }

  function masukFase2Sekali() {
    if (fatal || phase2Entered) return
    phase2Entered = true
    const pubOk = superviseOperation('publishPending', () => onPublishPending({
      sync: false,
      code: 'CLEANUP_UNVERIFIED',
      originalCode: initialCode,
      cleanupVerified: false,
      cleanupStatus: 'PENDING_LATE_CLEANUP',
      receiverSpawned: false,
    }), fatalOnce)
    if (!pubOk || fatal) return

    const nowNs = safeClock.read('enterPhase2', fatalOnce)
    if (nowNs === FATAL || fatal) return
    if (nowNs >= limitO) {
      commitTerminalOnce('LATE_UNKNOWN', null)
      return
    }
    obsTimer = scheduleAtOrAfter({
      label: 'obsDeadline',
      targetNs: limitO,
      isDone: () => fatal || terminalLocked,
      onExpire: () => {
        commitTerminalOnce('LATE_UNKNOWN', null)
      },
      safeClock,
      fatalOnce,
      activeTimers,
      setTimer,
      clearTimer,
    })
  }

  function putuskan(kind, cancelMs) {
    if (fatal) return
    if (!phase2Entered) {
      // Phase 1 synchronous decision (A134-02: never becomes LATE_UNKNOWN)
      const verified = (kind === 'NO_BODY' || kind === 'BODY_CANCELLED')
      superviseOperation('syncPhase1Result', () => onSyncPhase1Result({
        sync: true,
        code: verified ? initialCode : 'CLEANUP_UNVERIFIED',
        originalCode: initialCode,
        cleanupVerified: verified,
        cancelMs,
        receiverSpawned: false,
      }), fatalOnce)
      return
    }

    // Phase 2 terminal selection with separate tDecisionNs (133 §5 L230)
    const stateMap = {
      NO_BODY: 'LATE_VERIFIED_NO_BODY',
      BODY_CANCELLED: 'LATE_VERIFIED_BODY_CANCELLED',
      GAGAL: 'LATE_FAILED',
    }
    const observedState = stateMap[kind] || 'LATE_FAILED'
    if (terminalLocked) {
      if (terminalState === 'LATE_UNKNOWN') tryEmitNoteIfEligible(observedState)
      return
    }
    const tDecisionNs = safeClock.read('tDecisionNs', fatalOnce)
    if (tDecisionNs === FATAL || fatal) return
    if (tDecisionNs >= limitO) {
      commitTerminalOnce('LATE_UNKNOWN', null)
      tryEmitNoteIfEligible(observedState)
    } else {
      commitTerminalOnce(observedState, cancelMs)
    }
  }

  function selesaikanCancel(jenis, sampelOpsional = null, nilaiOpsional = undefined) {
    if (fatal || cancelSettled) return
    cancelSettled = true
    if (cancelTimer) {
      cancelTimer.cancel()
      cancelTimer = null
    }
    let tCancelEndNs
    if (typeof sampelOpsional === 'bigint') {
      tCancelEndNs = sampelOpsional
    } else {
      tCancelEndNs = safeClock.read('tCancelEndNs', fatalOnce)
      if (tCancelEndNs === FATAL || fatal) return
    }
    const total = tCancelEndNs - tArriveNs
    let sukses = false
    if (jenis === 'HASIL' && tCancelStartNs !== null && limitC !== null) {
      const doneCheck = readOwnPlainDone(nilaiOpsional)
      const helperDur = tCancelEndNs - tCancelStartNs
      const remCancel = limitC - tCancelStartNs
      sukses = (
        doneCheck.ok &&
        doneCheck.done === true &&
        helperDur >= 0n &&
        helperDur <= remCancel &&
        total >= 0n &&
        total <= CANCEL_BUDGET_NS &&
        tCancelEndNs <= limitC
      )
    }
    const cancelMs = total >= 0n ? Number(total) / 1e6 : null
    putuskan(sukses ? 'BODY_CANCELLED' : 'GAGAL', cancelMs)
  }

  function defaultCancelUnread(body) {
    if (typeof body.cancel === 'function') {
      const r = body.cancel(initialCode)
      const cls = classifyValue(r)
      if (cls === PROMISE_CLASS.STANDAR) {
        return new Promise((resolve, reject) => {
          attachStandardPromise(r, () => resolve({ done: true }), reject, 'body.cancel', fatalOnce)
        })
      }
      if (cls === PROMISE_CLASS.DATA) return { done: true }
      return r
    }
    if (typeof body[Symbol.asyncIterator] === 'function') {
      const it = body[Symbol.asyncIterator]()
      if (typeof it.return === 'function') return it.return()
      return { done: false }
    }
    return { done: false }
  }

  function isBodyCancellable(body) {
    try {
      return (typeof body.cancel === 'function') || (typeof body[Symbol.asyncIterator] === 'function')
    } catch {
      return false
    }
  }

  function handleArrivalOrReject(rejected, res) {
    if (fatal || arrivalLocked) return
    arrivalLocked = true
    const tArr = safeClock.read('tArriveNs', fatalOnce)
    if (tArr === FATAL || fatal) return
    tArriveNs = tArr
    if (arrivalTimer) {
      arrivalTimer.cancel()
      arrivalTimer = null
    }
    if (tArriveNs > limitA) {
      masukFase2Sekali()
      if (fatal) return
    }
    if (rejected) {
      putuskan('NO_BODY', 0)
      return
    }
    limitC = tArriveNs + CANCEL_BUDGET_NS

    // Read res.body once inside operational error guard
    let body
    try {
      body = res.body
    } catch {
      selesaikanCancel('GAGAL')
      return
    }
    if (body === null || body === undefined) {
      putuskan('NO_BODY', 0)
      return
    }
    // Check body.locked once inside operational error guard
    let locked
    try {
      locked = Boolean(body.locked)
    } catch {
      selesaikanCancel('GAGAL')
      return
    }
    if (locked) {
      selesaikanCancel('GAGAL')
      return
    }
    // A134-02: Explicit else branch when non-null unlocked body is not cancellable
    if (!isBodyCancellable(body)) {
      selesaikanCancel('GAGAL')
      return
    }

    const tStart = safeClock.read('tCancelStartNs', fatalOnce)
    if (tStart === FATAL || fatal) return
    tCancelStartNs = tStart
    if (tCancelStartNs > limitC) {
      selesaikanCancel('GAGAL', tCancelStartNs)
      return
    }

    cancelTimer = scheduleAtOrAfter({
      label: 'cancelDeadline',
      targetNs: limitC + 1n,
      isDone: () => fatal || cancelSettled,
      onExpire: (nowNs) => selesaikanCancel('GAGAL', nowNs),
      safeClock,
      fatalOnce,
      activeTimers,
      setTimer,
      clearTimer,
    })
    if (fatal || cancelSettled) return

    // Call cancelUnread once; catch ONLY operational throw
    let cancelRes
    try {
      const fn = cancelUnreadImpl || defaultCancelUnread
      cancelRes = fn(body, initialCode)
    } catch {
      selesaikanCancel('GAGAL')
      return
    }

    // Classify outside operational catch (133 §4-5)
    const cls = classifyValue(cancelRes)
    if (cls === PROMISE_CLASS.DATA) {
      selesaikanCancel('HASIL', null, cancelRes)
      return
    }
    if (cls === PROMISE_CLASS.STANDAR) {
      const ok = attachStandardPromise(
        cancelRes,
        (val) => {
          const valCls = classifyValue(val)
          if (valCls === PROMISE_CLASS.DATA) {
            selesaikanCancel('HASIL', null, val)
          } else if (valCls === PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN) {
            attachSafeIntrinsicSink(val)
            fatalOnce('UNTRUSTED_PROMISE_FULFILL_VALUE:cancelUnread')
          } else {
            fatalOnce('FORBIDDEN_FULFILL_VALUE:cancelUnread')
          }
        },
        () => selesaikanCancel('GAGAL'),
        'cancelUnread',
        fatalOnce
      )
      if (!ok || fatal) return
      // 133 §5 L228: If cancelUnread returned Promise after budget already expired, settle now without waiting
      const postCallNs = safeClock.read('postCancelCall', fatalOnce)
      if (postCallNs === FATAL || fatal) return
      if (postCallNs > limitC && !cancelSettled) {
        selesaikanCancel('GAGAL', postCallNs)
      }
      return
    }
    if (cls === PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN) {
      attachSafeIntrinsicSink(cancelRes)
      fatalOnce('UNTRUSTED_PROMISE_OWN_THEN:cancelUnread')
      return
    }
    fatalOnce('FORBIDDEN_RETURN_CONTRACT:cancelUnread')
  }

  function start(pendingFetch) {
    // Step 0b: Attach intrinsic handlers BEFORE tAbortNs (no sync callback, no orphan rejection)
    const attached = attachStandardPromise(
      pendingFetch,
      (res) => handleArrivalOrReject(false, res),
      () => handleArrivalOrReject(true, null),
      'pendingFetch',
      fatalOnce
    )
    if (!attached || fatal) return { ok: false, fatal: true, fatalReason }

    // Step 1: Read tAbortNs synchronously before pendingFetch microtask can run
    const t0 = safeClock.read('tAbortNs', fatalOnce)
    if (t0 === FATAL || fatal) return { ok: false, fatal: true, fatalReason }
    tAbortNs = t0
    limitA = tAbortNs + SYNC_ARRIVAL_NS
    limitO = tAbortNs + OBS_DEADLINE_NS

    arrivalTimer = scheduleAtOrAfter({
      label: 'arrivalDeadline',
      targetNs: limitA + 1n,
      isDone: () => fatal || arrivalLocked || phase2Entered,
      onExpire: () => masukFase2Sekali(),
      safeClock,
      fatalOnce,
      activeTimers,
      setTimer,
      clearTimer,
    })
    return { ok: !fatal, fatal, fatalReason, tAbortNs, limitA, limitO }
  }

  return {
    start,
    onAckReceived,
    fatalOnce,
    getState: () => ({
      fatal,
      fatalReason,
      brokerIpcBroken,
      shutdownCount,
      phase2Entered,
      arrivalLocked,
      cancelSettled,
      terminalLocked,
      terminalState,
      slot0Failed,
      noteEnqueued,
      pendingNoteCandidate,
      activeTimerCount: activeTimers.size,
    }),
  }
}
