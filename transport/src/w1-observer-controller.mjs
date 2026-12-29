// C1-A Windows — Single Native-Style Owner W1 ETW Observer Controller (133 §1-3 + A134-01)
import crypto from 'node:crypto'
import { ALLOWED_PARSER_REASONS, ERROR_SUCCESS, ERROR_MORE_DATA } from './etw-parser.mjs'

export const W1_SESSION_NAME = 'CtxFoldW1ObserverSession'
export const W1_PROBE_PROVIDER_GUID = '7c3f4a19-9e84-4b2d-a611-1409c1a00001'
export const TRACE_LEVEL_INFORMATION = 4
export const ERROR_ALREADY_EXISTS = 183
export const ERROR_TIMEOUT = 1460
export const ERROR_CANCELLED = 1223
export const ERROR_CTX_CLOSE_PENDING = 7007
export const INVALID_PROCESSTRACE_HANDLE = 0xFFFFFFFFFFFFFFFFn
export const WAIT_OBJECT_0 = 0
export const WAIT_TIMEOUT = 258
export const WAIT_FAILED = 0xFFFFFFFF

export const SLOT_STATE = Object.freeze({
  NONE: 'NONE',
  IN_CALL: 'IN_CALL',
  OWNED: 'OWNED',
  RELEASING: 'RELEASING',
  RELEASED: 'RELEASED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
})

const ALLOWED_PRIMARY_REASONS = new Set([
  ...ALLOWED_PARSER_REASONS,
  'OWNER_INIT_FAILED', 'NATIVE_RESULT_DELIVERY_FAILED', 'PROBE_NONCE_GEN_THREW',
  'SESSION_NAME_OR_GUID_COLLISION', 'OWN_SESSION_START_FAILED', 'OWN_SESSION_START_THREW_AMBIGUOUS',
  'OWN_CONSUMER_OPEN_FAILED', 'OWN_CONSUMER_OPEN_THREW_AMBIGUOUS', 'OWN_CONSUMER_THREAD_START_FAILED',
  'SESSION_QUERY_FAILED', 'SESSION_QUERY_THREW', 'SESSION_IDENTITY_CHANGED_OR_LOST', 'SESSION_MODE_INVALID',
  'QUERY_ALL_TRACES_MORE_DATA_EXCEEDED', 'QUERY_ALL_TRACES_FAILED', 'QUERY_ALL_TRACES_THREW', 'SESSION_NOT_UNIQUE_IN_QUERY_ALL',
  'PROBE_CONSUMER_NOT_ACTIVE', 'PROBE_CAPTURE_ARM_THREW',
  'PROBE_REGISTER_FAILED', 'PROBE_REGISTER_THREW_AMBIGUOUS', 'PROBE_REGISTER_NONZERO_ON_ERROR_AMBIGUOUS',
  'PROBE_ENABLE_FAILED', 'PROBE_ENABLE_TIMEOUT_AMBIGUOUS', 'PROBE_ENABLE_THREW_AMBIGUOUS',
  'PROBE_ENUM_AMBIGUOUS', 'PROBE_LOGGER_ID_AMBIGUOUS', 'PROBE_ENABLE_INFO_MISMATCH',
  'PROBE_EVENT_DESC_INIT_THREW', 'PROBE_EVENT_WRITE_FAILED', 'PROBE_EVENT_WRITE_THREW',
  'PROBE_FLUSH_FAILED', 'PROBE_FLUSH_TIMEOUT_AMBIGUOUS', 'PROBE_FLUSH_THREW',
  'PROBE_WAIT_THREW', 'PROBE_CONSUMER_STOPPED_EARLY', 'PROBE_EVENT_NOT_OBSERVED',
  'PROBE_NONCE_MISMATCH', 'PROBE_CONSUMER_LOGGER_ID_MISMATCH',
  'CONSUMER_EXITED_EARLY', 'CONSUMER_CANCELLED', 'OBSERVATION_INCOMPLETE',
  'SOURCE_CHECK_FAILED', 'HARNESS_ABORTED', 'UNEXPECTED_INTERNAL_REASON',
])

const ALLOWED_SECONDARY_REASONS = new Set([
  'PROBE_DISABLE_FAILED', 'PROBE_DISABLE_TIMEOUT_AMBIGUOUS', 'PROBE_DISABLE_THREW_AMBIGUOUS',
  'PROBE_UNREGISTER_FAILED', 'PROBE_UNREGISTER_THREW_AMBIGUOUS', 'PROBE_REG_OWNERSHIP_AMBIGUOUS',
  'OWN_SESSION_STOP_FAILED', 'OWN_SESSION_STOP_THREW_AMBIGUOUS', 'SESSION_OWNERSHIP_UNCERTAIN',
  'OWN_CONSUMER_CLOSE_FAILED', 'OWN_CONSUMER_CLOSE_THREW_AMBIGUOUS', 'CONSUMER_OWNERSHIP_UNCERTAIN',
  'OWN_CONSUMER_THREAD_EXIT_TIMEOUT', 'OWN_CONSUMER_PROCESSTRACE_FAILED', 'OWN_CONSUMER_THREAD_JOIN_AMBIGUOUS',
  'THREAD_OWNERSHIP_UNCERTAIN', 'THREAD_HANDLE_CLOSE_FAILED', 'DRAIN_UNCONFIRMED',
  'UNEXPECTED_CLEANUP_REASON',
])

export function sanitizePrimary(code) {
  return (typeof code === 'string' && ALLOWED_PRIMARY_REASONS.has(code)) ? code : 'UNEXPECTED_INTERNAL_REASON'
}

export function sanitizeSecondary(code) {
  return (typeof code === 'string' && ALLOWED_SECONDARY_REASONS.has(code)) ? code : 'UNEXPECTED_CLEANUP_REASON'
}

/**
 * Simulates the single native owner context (133 §1-3) for deterministic W01-W13 execution
 * and bridges to either a mock Win32 backend or the compiled W1ObserverNative.exe.
 */
export function runW1ObserverSession({
  ownSessionGuid = crypto.randomUUID(),
  ownPid = process.pid,
  nativeApi,
  nonceGen = () => crypto.randomBytes(16),
  checkFourProvidersPoint1 = () => ({ ok: true }),
  harnessCreateAndVerifyRoot = () => ({ ok: true, rootCreated: true, pid: 1000 }),
  checkFourProvidersPoint2 = () => ({ ok: true }),
  harnessResumeAndWait = () => ({ ok: true, positiveViolation: false, treeMatched: true, totalProcessesMatched: true, afdMatched: true }),
  checkFourProvidersPoint3 = () => ({ ok: true, eventsLost: 0, logBuffersLost: 0, realTimeBuffersLost: 0 }),
  harnessTerminateRoot = () => ({ ok: true, confirmed: true }),
}) {
  // Single native owner slots (state updated atomically before JS delivery)
  const slots = {
    session: { state: SLOT_STATE.NONE, handle: 0n, name: W1_SESSION_NAME, guid: ownSessionGuid },
    consumer: { state: SLOT_STATE.NONE, handle: INVALID_PROCESSTRACE_HANDLE },
    thread: { state: SLOT_STATE.NONE, handle: 0n, gateReleased: false, enteredProcessTrace: false, exited: false, exitStatus: null },
    reg: { state: SLOT_STATE.NONE, handle: 0n },
    probeEnable: { state: SLOT_STATE.NONE, disableObligated: false },
  }

  let healthFailed = false
  let positiveViolation = false
  let rootCreated = false
  let resumed = false
  let epilogExecuted = false
  let probeCleanupExecuted = false
  let observationRequired = false
  let treeAndAttributionComplete = false

  // 27 sanitized fields (131 L134-137 & 133 §3)
  const diag = {
    sessionStartOutcome: 'not-applicable',
    consumerOpenOutcome: 'not-applicable',
    registrationAttempted: false,
    registrationOutcome: 'not-applicable',
    enableAttempted: false,
    enableOutcome: 'not-applicable',
    probeIdentityVerified: null,
    eventWriteConfirmed: null,
    flushConfirmed: null,
    probeEventObserved: null,
    readyAllowed: false,
    disableAttempted: false,
    disableOutcome: 'not-applicable',
    unregisterAttempted: false,
    unregisterOutcome: 'not-applicable',
    probeCleanupComplete: null,
    sessionTeardownOutcome: 'not-applicable',
    sessionTeardownComplete: null,
    consumerCloseRequestOutcome: 'not-applicable',
    consumerQueueDrained: null,
    processTraceThreadExited: null,
    processTraceFinalStatus: 'not-applicable',
    consumerTeardownComplete: null,
    cleanupComplete: null, // stays null until final epilog (133 §3)
    cleanupAmbiguous: false,
    primaryFailureReason: null,
    cleanupFailureReasons: [],
  }

  const setPrimary = (code) => {
    if (diag.primaryFailureReason === null) diag.primaryFailureReason = sanitizePrimary(code)
  }
  const addSecondary = (code) => {
    const c = sanitizeSecondary(code)
    if (!diag.cleanupFailureReasons.includes(c)) diag.cleanupFailureReasons.push(c)
  }
  const isHealthy = () => {
    if (healthFailed) return false
    if (nativeApi.isConsumerHealthy && !nativeApi.isConsumerHealthy()) {
      healthFailed = true
      return false
    }
    if (slots.thread.exited) {
      healthFailed = true
      return false
    }
    return true
  }

  function verifyDirectSessionIdentity() {
    let q
    try {
      q = nativeApi.controlTraceQuery(slots.session.handle)
    } catch {
      return { ok: false, reason: 'SESSION_QUERY_THREW' }
    }
    if (!q || q.status !== ERROR_SUCCESS) return { ok: false, reason: 'SESSION_QUERY_FAILED' }
    if (q.loggerName !== W1_SESSION_NAME || q.guid !== ownSessionGuid || q.historicalContext !== slots.session.handle) {
      return { ok: false, reason: 'SESSION_IDENTITY_CHANGED_OR_LOST' }
    }
    if (q.isPrivate || !q.isRealTime) return { ok: false, reason: 'SESSION_MODE_INVALID' }
    return { ok: true, reason: null }
  }

  function verifyGlobalInventory() {
    let cap = 64
    for (let retry = 0; retry <= 5; retry++) {
      let r
      try {
        r = nativeApi.queryAllTraces(cap)
      } catch {
        return { ok: false, reason: 'QUERY_ALL_TRACES_THREW' }
      }
      if (r.status === ERROR_SUCCESS) {
        const matches = (r.sessions || []).filter(
          (s) => s.loggerName === W1_SESSION_NAME && s.guid === ownSessionGuid && s.historicalContext === slots.session.handle
        )
        return matches.length === 1 ? { ok: true, reason: null } : { ok: false, reason: 'SESSION_NOT_UNIQUE_IN_QUERY_ALL' }
      }
      if (r.status === ERROR_MORE_DATA) {
        if (cap >= 1024 || retry === 5) return { ok: false, reason: 'QUERY_ALL_TRACES_MORE_DATA_EXCEEDED' }
        cap = Math.min(cap * 2, 1024)
        continue
      }
      return { ok: false, reason: 'QUERY_ALL_TRACES_FAILED' }
    }
    return { ok: false, reason: 'QUERY_ALL_TRACES_MORE_DATA_EXCEEDED' }
  }

  function runProbeCleanupOnce() {
    if (probeCleanupExecuted) return
    probeCleanupExecuted = true

    if (slots.probeEnable.disableObligated) {
      diag.disableAttempted = true
      try {
        const rDis = nativeApi.enableTraceDisable(slots.session.handle, W1_PROBE_PROVIDER_GUID)
        if (rDis.status === ERROR_SUCCESS) {
          diag.disableOutcome = 'confirmed'
          slots.probeEnable.state = SLOT_STATE.RELEASED
        } else if (rDis.status === ERROR_TIMEOUT) {
          diag.disableOutcome = 'ambiguous'
          slots.probeEnable.state = SLOT_STATE.UNKNOWN
          diag.cleanupAmbiguous = true
          addSecondary('PROBE_DISABLE_TIMEOUT_AMBIGUOUS')
        } else {
          diag.disableOutcome = 'failed'
          slots.probeEnable.state = SLOT_STATE.FAILED
          addSecondary('PROBE_DISABLE_FAILED')
        }
      } catch {
        diag.disableOutcome = 'ambiguous'
        slots.probeEnable.state = SLOT_STATE.UNKNOWN
        diag.cleanupAmbiguous = true
        addSecondary('PROBE_DISABLE_THREW_AMBIGUOUS')
      }
    }

    // Native owner reads reg slot directly (never relies on JS getState)
    if (slots.reg.state === SLOT_STATE.OWNED && slots.reg.handle !== 0n) {
      diag.unregisterAttempted = true
      const h = slots.reg.handle
      slots.reg.handle = 0n
      slots.reg.state = SLOT_STATE.RELEASING
      try {
        const rUnreg = nativeApi.eventUnregister(h)
        if (rUnreg.status === ERROR_SUCCESS) {
          slots.reg.state = SLOT_STATE.RELEASED
          diag.unregisterOutcome = 'confirmed'
        } else {
          slots.reg.state = SLOT_STATE.FAILED
          diag.unregisterOutcome = 'failed'
          addSecondary('PROBE_UNREGISTER_FAILED')
        }
      } catch {
        slots.reg.state = SLOT_STATE.UNKNOWN
        diag.unregisterOutcome = 'ambiguous'
        diag.cleanupAmbiguous = true
        addSecondary('PROBE_UNREGISTER_THREW_AMBIGUOUS')
      }
    } else if (slots.reg.state === SLOT_STATE.UNKNOWN || slots.reg.state === SLOT_STATE.IN_CALL) {
      diag.unregisterOutcome = 'ambiguous'
      diag.cleanupAmbiguous = true
      addSecondary('PROBE_REG_OWNERSHIP_AMBIGUOUS')
    }

    const disOk = !diag.disableAttempted || diag.disableOutcome === 'confirmed'
    const unregOk = (slots.reg.state === SLOT_STATE.NONE || slots.reg.state === SLOT_STATE.RELEASED) &&
      (diag.unregisterOutcome === 'not-applicable' || diag.unregisterOutcome === 'confirmed')
    diag.probeCleanupComplete = (disOk && unregOk && !diag.cleanupAmbiguous && diag.cleanupFailureReasons.length === 0)
  }

  function runFinalEpilogOnce() {
    if (epilogExecuted) return
    epilogExecuted = true
    runProbeCleanupOnce()

    // 1. STOP session only if owned and direct QUERY proves identity (133 §1)
    if (slots.session.state === SLOT_STATE.NONE) {
      diag.sessionTeardownOutcome = 'not-applicable'
      diag.sessionTeardownComplete = true
    } else if (slots.session.state === SLOT_STATE.UNKNOWN || slots.session.state === SLOT_STATE.IN_CALL) {
      diag.sessionTeardownOutcome = 'ambiguous'
      diag.sessionTeardownComplete = false
      diag.cleanupAmbiguous = true
      addSecondary('SESSION_OWNERSHIP_UNCERTAIN')
    } else if (slots.session.state === SLOT_STATE.OWNED) {
      const idDirect = verifyDirectSessionIdentity()
      if (!idDirect.ok) {
        diag.sessionTeardownOutcome = 'ambiguous'
        diag.sessionTeardownComplete = false
        diag.cleanupAmbiguous = true
        addSecondary('SESSION_OWNERSHIP_UNCERTAIN')
      } else {
        slots.session.state = SLOT_STATE.RELEASING
        try {
          const rStop = nativeApi.controlTraceStop(slots.session.handle)
          if (rStop.status === ERROR_SUCCESS) {
            slots.session.state = SLOT_STATE.RELEASED
            diag.sessionTeardownOutcome = 'confirmed'
            diag.sessionTeardownComplete = true
          } else {
            slots.session.state = SLOT_STATE.FAILED
            diag.sessionTeardownOutcome = 'failed'
            diag.sessionTeardownComplete = false
            addSecondary('OWN_SESSION_STOP_FAILED')
          }
        } catch {
          slots.session.state = SLOT_STATE.UNKNOWN
          diag.sessionTeardownOutcome = 'ambiguous'
          diag.sessionTeardownComplete = false
          diag.cleanupAmbiguous = true
          addSecondary('OWN_SESSION_STOP_THREW_AMBIGUOUS')
        }
      }
    }

    // 2. CloseTrace independent of STOP result (133 §3 Step 2)
    let closeAccepted = false
    if (slots.consumer.state === SLOT_STATE.NONE) {
      diag.consumerCloseRequestOutcome = 'not-applicable'
      closeAccepted = true
    } else if (slots.consumer.state === SLOT_STATE.UNKNOWN || slots.consumer.state === SLOT_STATE.IN_CALL) {
      diag.consumerCloseRequestOutcome = 'ambiguous'
      diag.cleanupAmbiguous = true
      addSecondary('CONSUMER_OWNERSHIP_UNCERTAIN')
    } else if (slots.consumer.state === SLOT_STATE.OWNED) {
      slots.consumer.state = SLOT_STATE.RELEASING
      try {
        const rClose = nativeApi.closeTrace(slots.consumer.handle)
        if (rClose.status === ERROR_SUCCESS) {
          slots.consumer.state = SLOT_STATE.RELEASED
          diag.consumerCloseRequestOutcome = 'confirmed'
          closeAccepted = true
        } else if (rClose.status === ERROR_CTX_CLOSE_PENDING) {
          slots.consumer.state = SLOT_STATE.RELEASED
          diag.consumerCloseRequestOutcome = 'accepted-pending-drain'
          closeAccepted = slots.thread.enteredProcessTrace // Pending without ProcessTrace started is contradictory!
          if (!closeAccepted) {
            diag.cleanupAmbiguous = true
            addSecondary('OWN_CONSUMER_CLOSE_FAILED')
          }
        } else {
          slots.consumer.state = SLOT_STATE.FAILED
          diag.consumerCloseRequestOutcome = 'failed'
          addSecondary('OWN_CONSUMER_CLOSE_FAILED')
        }
      } catch {
        slots.consumer.state = SLOT_STATE.UNKNOWN
        diag.consumerCloseRequestOutcome = 'ambiguous'
        diag.cleanupAmbiguous = true
        addSecondary('OWN_CONSUMER_CLOSE_THREW_AMBIGUOUS')
      }
    }

    // 3. Thread gate cancel (if not released), WaitForSingleObject(3000), CloseHandle (133 §3 Step 3-4)
    let threadCleanupOk = false
    if (slots.thread.state === SLOT_STATE.NONE) {
      diag.processTraceThreadExited = null
      diag.processTraceFinalStatus = 'not-applicable'
      diag.consumerQueueDrained = null
      threadCleanupOk = true
    } else if (slots.thread.state === SLOT_STATE.UNKNOWN || slots.thread.state === SLOT_STATE.IN_CALL) {
      diag.processTraceThreadExited = false
      diag.processTraceFinalStatus = 'ambiguous'
      diag.consumerQueueDrained = false
      diag.cleanupAmbiguous = true
      addSecondary('THREAD_OWNERSHIP_UNCERTAIN')
    } else if (slots.thread.state === SLOT_STATE.OWNED) {
      if (!slots.thread.gateReleased) {
        try { nativeApi.cancelThreadGate(slots.thread.handle) } catch {}
      }
      try {
        const w = nativeApi.waitForThread(slots.thread.handle, 3000)
        if (w.waitResult === WAIT_OBJECT_0) {
          diag.processTraceThreadExited = true
          slots.thread.exited = true
          // CloseHandle once after WAIT_OBJECT_0
          let closeH = { ok: true }
          try { closeH = nativeApi.closeThreadHandle(slots.thread.handle) } catch { closeH = { ok: false } }
          if (!closeH.ok) {
            addSecondary('THREAD_HANDLE_CLOSE_FAILED')
          }
          slots.thread.state = closeH.ok ? SLOT_STATE.RELEASED : SLOT_STATE.FAILED

          if (!slots.thread.enteredProcessTrace) {
            diag.processTraceFinalStatus = 'not-applicable'
            diag.consumerQueueDrained = null
            threadCleanupOk = closeH.ok
          } else if (w.processTraceStatus === ERROR_SUCCESS) {
            diag.processTraceFinalStatus = 'confirmed-ok'
            const drainOk = Boolean(w.decoderQueueEmpty !== false && w.pendingCallbacks === 0 && !w.callbackError)
            diag.consumerQueueDrained = drainOk
            if (!drainOk && observationRequired) addSecondary('DRAIN_UNCONFIRMED')
            threadCleanupOk = closeH.ok
          } else if (w.processTraceStatus === ERROR_CANCELLED) {
            // A132-02: ERROR_CANCELLED NEVER proves queue drained!
            diag.processTraceFinalStatus = 'cancelled'
            diag.consumerQueueDrained = false
            addSecondary('DRAIN_UNCONFIRMED')
            threadCleanupOk = closeH.ok // physical thread release may complete, but DRAIN_UNCONFIRMED forces cleanupComplete=false
          } else {
            diag.processTraceFinalStatus = 'failed'
            diag.consumerQueueDrained = false
            addSecondary('OWN_CONSUMER_PROCESSTRACE_FAILED')
            if (observationRequired) addSecondary('DRAIN_UNCONFIRMED')
          }
        } else if (w.waitResult === WAIT_TIMEOUT) {
          // Do NOT free context/buffers/handle while thread may still be running!
          diag.processTraceThreadExited = false
          diag.processTraceFinalStatus = 'timeout-still-running'
          diag.consumerQueueDrained = false
          diag.cleanupAmbiguous = true
          addSecondary('OWN_CONSUMER_THREAD_EXIT_TIMEOUT')
        } else {
          diag.processTraceThreadExited = false
          diag.processTraceFinalStatus = 'ambiguous'
          diag.consumerQueueDrained = false
          diag.cleanupAmbiguous = true
          addSecondary('OWN_CONSUMER_THREAD_JOIN_AMBIGUOUS')
        }
      } catch {
        diag.processTraceThreadExited = false
        diag.processTraceFinalStatus = 'ambiguous'
        diag.consumerQueueDrained = false
        diag.cleanupAmbiguous = true
        addSecondary('OWN_CONSUMER_THREAD_JOIN_AMBIGUOUS')
      }
    }

    diag.consumerTeardownComplete = (closeAccepted && threadCleanupOk)

    // Final single calculation of cleanupComplete AFTER all epilog steps (133 §3)
    diag.cleanupComplete = (
      diag.probeCleanupComplete === true &&
      diag.sessionTeardownComplete === true &&
      diag.consumerTeardownComplete === true &&
      diag.cleanupAmbiguous === false &&
      diag.cleanupFailureReasons.length === 0
    )
  }

  let tentativeLoggerId = null
  try {
    // 0. Prepare nonce & native context
    let probeNonce
    try {
      probeNonce = nonceGen()
      if (!Buffer.isBuffer(probeNonce) || probeNonce.byteLength !== 16) throw new Error('BAD_NONCE')
    } catch {
      setPrimary('PROBE_NONCE_GEN_THREW')
      throw new Error('STOP_FLOW')
    }

    // 1. Acquire session (native atomic slot recording BEFORE delivery)
    slots.session.state = SLOT_STATE.IN_CALL
    try {
      const rStart = nativeApi.startTrace(W1_SESSION_NAME, ownSessionGuid, slots.session)
      if (slots.session.state === SLOT_STATE.OWNED) {
        diag.sessionStartOutcome = 'confirmed'
      } else if (rStart && rStart.status === ERROR_ALREADY_EXISTS) {
        slots.session.state = SLOT_STATE.NONE
        diag.sessionStartOutcome = 'failed'
        setPrimary('SESSION_NAME_OR_GUID_COLLISION')
        throw new Error('STOP_FLOW')
      } else if (slots.session.state === SLOT_STATE.UNKNOWN) {
        diag.sessionStartOutcome = 'ambiguous'
        setPrimary('OWN_SESSION_START_THREW_AMBIGUOUS')
        throw new Error('STOP_FLOW')
      } else {
        slots.session.state = SLOT_STATE.NONE
        diag.sessionStartOutcome = 'failed'
        setPrimary('OWN_SESSION_START_FAILED')
        throw new Error('STOP_FLOW')
      }
    } catch (e) {
      if (e.message !== 'STOP_FLOW') {
        if (slots.session.state === SLOT_STATE.OWNED) {
          diag.sessionStartOutcome = 'confirmed'
          setPrimary('NATIVE_RESULT_DELIVERY_FAILED')
        } else {
          slots.session.state = SLOT_STATE.UNKNOWN
          diag.sessionStartOutcome = 'ambiguous'
          setPrimary('OWN_SESSION_START_THREW_AMBIGUOUS')
        }
      }
      throw new Error('STOP_FLOW')
    }

    // 2. Acquire consumer (only after StartTraceW confirmed)
    slots.consumer.state = SLOT_STATE.IN_CALL
    try {
      nativeApi.openTrace(W1_SESSION_NAME, slots.consumer)
      if (slots.consumer.state === SLOT_STATE.OWNED) {
        diag.consumerOpenOutcome = 'confirmed'
      } else if (slots.consumer.state === SLOT_STATE.UNKNOWN) {
        diag.consumerOpenOutcome = 'ambiguous'
        setPrimary('OWN_CONSUMER_OPEN_THREW_AMBIGUOUS')
        throw new Error('STOP_FLOW')
      } else {
        slots.consumer.state = SLOT_STATE.NONE
        diag.consumerOpenOutcome = 'failed'
        setPrimary('OWN_CONSUMER_OPEN_FAILED')
        throw new Error('STOP_FLOW')
      }
    } catch (e) {
      if (e.message !== 'STOP_FLOW') {
        if (slots.consumer.state === SLOT_STATE.OWNED) {
          diag.consumerOpenOutcome = 'confirmed'
          setPrimary('NATIVE_RESULT_DELIVERY_FAILED')
        } else {
          slots.consumer.state = SLOT_STATE.UNKNOWN
          diag.consumerOpenOutcome = 'ambiguous'
          setPrimary('OWN_CONSUMER_OPEN_THREW_AMBIGUOUS')
        }
      }
      throw new Error('STOP_FLOW')
    }

    // 3. Create worker thread with pre-allocated gate & release gate (FI-03 closed!)
    slots.thread.state = SLOT_STATE.IN_CALL
    try {
      nativeApi.createConsumerThread(slots.consumer.handle, slots.thread)
      if (slots.thread.state !== SLOT_STATE.OWNED) {
        slots.thread.state = SLOT_STATE.NONE
        setPrimary('OWN_CONSUMER_THREAD_START_FAILED')
        throw new Error('STOP_FLOW')
      }
      nativeApi.releaseThreadGateAndConfirmStart(slots.thread)
      if (!slots.thread.enteredProcessTrace || !isHealthy()) {
        setPrimary('OWN_CONSUMER_THREAD_START_FAILED')
        throw new Error('STOP_FLOW')
      }
    } catch (e) {
      if (e.message !== 'STOP_FLOW') {
        setPrimary(slots.thread.state === SLOT_STATE.OWNED ? 'NATIVE_RESULT_DELIVERY_FAILED' : 'OWN_CONSUMER_THREAD_START_FAILED')
      }
      throw new Error('STOP_FLOW')
    }

    // 4. Local Probe (with inner try/finally for DISABLE + EventUnregister)
    try {
      const idDirect = verifyDirectSessionIdentity()
      if (!idDirect.ok) { setPrimary(idDirect.reason); throw new Error('PROBE_FAIL') }
      const inv = verifyGlobalInventory()
      if (!inv.ok) { setPrimary(inv.reason); throw new Error('PROBE_FAIL') }
      if (!isHealthy()) { setPrimary('PROBE_CONSUMER_NOT_ACTIVE'); throw new Error('PROBE_FAIL') }

      try { nativeApi.armProbeCapture(W1_PROBE_PROVIDER_GUID, ownPid, probeNonce) } catch {
        setPrimary('PROBE_CAPTURE_ARM_THREW'); throw new Error('PROBE_FAIL')
      }

      // EventRegister atomic into slots.reg
      diag.registrationAttempted = true
      slots.reg.state = SLOT_STATE.IN_CALL
      try {
        const rReg = nativeApi.eventRegister(W1_PROBE_PROVIDER_GUID, slots.reg)
        if (slots.reg.state === SLOT_STATE.OWNED) {
          diag.registrationOutcome = 'confirmed'
        } else if (slots.reg.state === SLOT_STATE.UNKNOWN) {
          diag.registrationOutcome = 'ambiguous'
          setPrimary('PROBE_REGISTER_NONZERO_ON_ERROR_AMBIGUOUS')
          throw new Error('PROBE_FAIL')
        } else {
          slots.reg.state = SLOT_STATE.NONE
          diag.registrationOutcome = 'failed'
          setPrimary(rReg?.status === ERROR_SUCCESS ? 'PROBE_REGISTER_NONZERO_ON_ERROR_AMBIGUOUS' : 'PROBE_REGISTER_FAILED')
          throw new Error('PROBE_FAIL')
        }
      } catch (e) {
        if (e.message !== 'PROBE_FAIL') {
          if (slots.reg.state === SLOT_STATE.OWNED) {
            diag.registrationOutcome = 'confirmed'
            setPrimary('NATIVE_RESULT_DELIVERY_FAILED')
          } else {
            slots.reg.state = SLOT_STATE.UNKNOWN
            diag.registrationOutcome = 'ambiguous'
            setPrimary('PROBE_REGISTER_THREW_AMBIGUOUS')
          }
        }
        throw new Error('PROBE_FAIL')
      }

      // EnableTraceEx2(ENABLE)
      diag.enableAttempted = true
      slots.probeEnable.state = SLOT_STATE.IN_CALL
      try {
        const rEn = nativeApi.enableTraceEnable(slots.session.handle, W1_PROBE_PROVIDER_GUID)
        if (rEn.status === ERROR_SUCCESS) {
          slots.probeEnable.state = SLOT_STATE.OWNED
          slots.probeEnable.disableObligated = true
          diag.enableOutcome = 'confirmed'
        } else if (rEn.status === ERROR_TIMEOUT) {
          slots.probeEnable.state = SLOT_STATE.UNKNOWN
          slots.probeEnable.disableObligated = true
          diag.enableOutcome = 'ambiguous'
          setPrimary('PROBE_ENABLE_TIMEOUT_AMBIGUOUS')
          throw new Error('PROBE_FAIL')
        } else {
          slots.probeEnable.state = SLOT_STATE.NONE
          slots.probeEnable.disableObligated = false
          diag.enableOutcome = 'failed'
          setPrimary('PROBE_ENABLE_FAILED')
          throw new Error('PROBE_FAIL')
        }
      } catch (e) {
        if (e.message !== 'PROBE_FAIL') {
          slots.probeEnable.state = SLOT_STATE.UNKNOWN
          slots.probeEnable.disableObligated = true
          diag.enableOutcome = 'ambiguous'
          setPrimary('PROBE_ENABLE_THREW_AMBIGUOUS')
        }
        throw new Error('PROBE_FAIL')
      }

      // EnumerateTraceGuidsEx for probe
      const parsed = nativeApi.enumerateProbeProvider(W1_PROBE_PROVIDER_GUID)
      if (!parsed || !parsed.ok || !parsed.layoutValid) {
        setPrimary(parsed?.reason || 'ETW_ENUM_FAILED'); throw new Error('PROBE_FAIL')
      }
      if (parsed.activeInstances.length !== 1 || parsed.preEnableCount !== 0) {
        setPrimary('PROBE_ENUM_AMBIGUOUS'); throw new Error('PROBE_FAIL')
      }
      const inst = parsed.activeInstances[0]
      if (inst.Pid !== ownPid || inst.enableInfos.length !== 1) {
        setPrimary('PROBE_LOGGER_ID_AMBIGUOUS'); throw new Error('PROBE_FAIL')
      }
      const eInfo = inst.enableInfos[0]
      if (eInfo.IsEnabled === 0 || eInfo.Level !== TRACE_LEVEL_INFORMATION || eInfo.MatchAnyKeyword !== 1n || eInfo.MatchAllKeyword !== 0n || eInfo.EnableProperty !== 0 || eInfo.LoggerId < 1 || eInfo.LoggerId > 0xFFFF) {
        setPrimary('PROBE_ENABLE_INFO_MISMATCH'); throw new Error('PROBE_FAIL')
      }
      tentativeLoggerId = eInfo.LoggerId

      // EventWrite (16B nonce)
      diag.eventWriteConfirmed = false
      const rWr = nativeApi.eventWrite(slots.reg.handle, probeNonce)
      if (rWr.status !== ERROR_SUCCESS) { setPrimary('PROBE_EVENT_WRITE_FAILED'); throw new Error('PROBE_FAIL') }
      diag.eventWriteConfirmed = true

      // FLUSH
      diag.flushConfirmed = false
      const rFl = nativeApi.controlTraceFlush(slots.session.handle)
      if (rFl.status === ERROR_TIMEOUT) { setPrimary('PROBE_FLUSH_TIMEOUT_AMBIGUOUS'); throw new Error('PROBE_FAIL') }
      if (rFl.status !== ERROR_SUCCESS) { setPrimary('PROBE_FLUSH_FAILED'); throw new Error('PROBE_FAIL') }
      diag.flushConfirmed = true

      // Wait for probe event
      diag.probeEventObserved = false
      const rec = nativeApi.waitForProbeEvent(1500)
      if (!rec) {
        setPrimary(!isHealthy() ? 'PROBE_CONSUMER_STOPPED_EARLY' : 'PROBE_EVENT_NOT_OBSERVED')
        throw new Error('PROBE_FAIL')
      }
      if (rec.providerId !== W1_PROBE_PROVIDER_GUID || rec.processId !== ownPid || !Buffer.isBuffer(rec.userData) || rec.userData.byteLength !== 16 || !crypto.timingSafeEqual(rec.userData, probeNonce)) {
        setPrimary('PROBE_NONCE_MISMATCH'); throw new Error('PROBE_FAIL')
      }
      if (rec.loggerId !== tentativeLoggerId) {
        setPrimary('PROBE_CONSUMER_LOGGER_ID_MISMATCH'); throw new Error('PROBE_FAIL')
      }
      diag.probeEventObserved = true
      diag.probeIdentityVerified = true
    } finally {
      runProbeCleanupOnce()
    }

    if (diag.primaryFailureReason !== null || diag.probeIdentityVerified !== true || diag.probeCleanupComplete !== true) {
      throw new Error('STOP_FLOW')
    }

    // 5. Titik 1 (Pre-READY): check 4 providers + session + health latch BEFORE authorizing READY (W08!)
    const p1 = checkFourProvidersPoint1(tentativeLoggerId)
    const id1 = verifyDirectSessionIdentity()
    const inv1 = verifyGlobalInventory()
    if (!p1?.ok || !id1.ok || !inv1.ok || !isHealthy()) {
      setPrimary(!isHealthy() ? 'CONSUMER_EXITED_EARLY' : (!id1.ok ? id1.reason : (!inv1.ok ? inv1.reason : 'SOURCE_CHECK_FAILED')))
      throw new Error('STOP_FLOW')
    }

    // Authorize READY once (historical decision preserved even if later steps fail!)
    diag.readyAllowed = true

    // 6. Harness creates suspended root + Job + primary token (W2)
    const rootRes = harnessCreateAndVerifyRoot()
    rootCreated = Boolean(rootRes?.rootCreated)
    if (!rootRes?.ok || !isHealthy()) {
      setPrimary(!isHealthy() ? 'CONSUMER_EXITED_EARLY' : 'HARNESS_ABORTED')
      throw new Error('STOP_FLOW')
    }

    // 7. Titik 2 (Pre-Resume): re-check 4 providers + session + health latch BEFORE resume (W08!)
    const p2 = checkFourProvidersPoint2(tentativeLoggerId)
    const id2 = verifyDirectSessionIdentity()
    const inv2 = verifyGlobalInventory()
    if (!p2?.ok || !id2.ok || !inv2.ok || !isHealthy()) {
      setPrimary(!isHealthy() ? 'CONSUMER_EXITED_EARLY' : 'SOURCE_CHECK_FAILED')
      throw new Error('STOP_FLOW')
    }

    // 8. Resume & observe target until Job completes
    resumed = true
    observationRequired = true
    const obsRes = harnessResumeAndWait()
    if (obsRes?.positiveViolation) positiveViolation = true
    treeAndAttributionComplete = Boolean(obsRes?.ok && obsRes?.treeMatched && obsRes?.totalProcessesMatched && obsRes?.afdMatched)

    // 9. Titik 3 (End): FLUSH + re-check 4 providers + session + loss counters
    const rFl3 = nativeApi.controlTraceFlush(slots.session.handle)
    const p3 = checkFourProvidersPoint3(tentativeLoggerId)
    const id3 = verifyDirectSessionIdentity()
    const inv3 = verifyGlobalInventory()
    const losses = (p3?.eventsLost || 0) + (p3?.logBuffersLost || 0) + (p3?.realTimeBuffersLost || 0)
    if (rFl3?.status !== ERROR_SUCCESS || !p3?.ok || !id3.ok || !inv3.ok || losses > 0 || !isHealthy()) {
      setPrimary('OBSERVATION_INCOMPLETE')
    }
  } catch (e) {
    if (e && e.message !== 'STOP_FLOW' && e.message !== 'PROBE_FAIL') {
      setPrimary('UNEXPECTED_INTERNAL_REASON')
    }
  } finally {
    if (rootCreated && !resumed) {
      try {
        const term = harnessTerminateRoot()
        if (!term?.confirmed) addSecondary('OBSERVATION_INCOMPLETE')
      } catch {
        addSecondary('UNEXPECTED_CLEANUP_REASON')
      }
    }
    runFinalEpilogOnce()
  }

  // Hierarchy: GAGAL > BELUM TERVERIFIKASI > LULUS (133 §3 Step 5, W12-W13)
  let verdict
  if (positiveViolation) {
    verdict = 'GAGAL'
  } else if (
    diag.readyAllowed === true &&
    resumed === true &&
    diag.primaryFailureReason === null &&
    diag.cleanupComplete === true &&
    diag.consumerQueueDrained === true &&
    diag.processTraceFinalStatus === 'confirmed-ok' &&
    treeAndAttributionComplete === true
  ) {
    verdict = 'LULUS'
  } else {
    verdict = 'BELUM TERVERIFIKASI'
  }

  return {
    verdict,
    loggerId: diag.readyAllowed ? tentativeLoggerId : null,
    rootCreated,
    resumed,
    diag,
  }
}
