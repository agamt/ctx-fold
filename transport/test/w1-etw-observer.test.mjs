// C1-A Windows Runtime Test Suite — W1 ETW Observer, Parser, W01-W13, A134-01, & Native Win32 Helper
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  auditEnableTraceEx2Args,
  parseTraceGuidInfoBuffer,
  enumerateAndParseProvider,
  verifyProviderRegisteredAndEnabled,
  ALLOWED_PARSER_REASONS,
  ERROR_SUCCESS,
  ERROR_MORE_DATA,
  ERROR_WMI_GUID_NOT_FOUND,
  FLAG_IGNORE_KW0,
  FLAG_EXCLUDE_INPRIVATE,
  ENABLE_TRACE_PARAMETERS_VERSION_2,
} from '../src/etw-parser.mjs'
import {
  runW1ObserverSession,
  W1_SESSION_NAME,
  W1_PROBE_PROVIDER_GUID,
  TRACE_LEVEL_INFORMATION,
  SLOT_STATE,
  ERROR_ALREADY_EXISTS,
  ERROR_TIMEOUT,
  ERROR_CANCELLED,
  ERROR_CTX_CLOSE_PENDING,
  WAIT_OBJECT_0,
  WAIT_TIMEOUT,
} from '../src/w1-observer-controller.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const nativeExe = path.resolve(here, '..', 'native', 'W1ObserverNative.exe')

function makeHappyNativeApi(overrides = {}) {
  const calls = { stop: 0, closeTrace: 0, waitThread: 0, closeThreadHandle: 0, disable: 0, unregister: 0, cancelGate: 0 }
  let armedNonce = null
  const api = {
    calls,
    isConsumerHealthy: () => true,
    startTrace: (name, guid, slot) => {
      slot.handle = 1001n; slot.state = SLOT_STATE.OWNED
      return { status: ERROR_SUCCESS }
    },
    openTrace: (name, slot) => {
      slot.handle = 2002n; slot.state = SLOT_STATE.OWNED
      return { status: ERROR_SUCCESS }
    },
    createConsumerThread: (hCons, slot) => {
      slot.handle = 3003n; slot.state = SLOT_STATE.OWNED
    },
    releaseThreadGateAndConfirmStart: (slot) => {
      slot.gateReleased = true; slot.enteredProcessTrace = true
    },
    cancelThreadGate: () => { calls.cancelGate += 1 },
    controlTraceQuery: (h) => ({
      status: ERROR_SUCCESS, loggerName: W1_SESSION_NAME, guid: api.ownGuid, historicalContext: h, isPrivate: false, isRealTime: true,
    }),
    queryAllTraces: () => ({
      status: ERROR_SUCCESS,
      sessions: [{ loggerName: W1_SESSION_NAME, guid: api.ownGuid, historicalContext: 1001n }],
    }),
    armProbeCapture: (guid, pid, nonce) => { armedNonce = Buffer.from(nonce) },
    eventRegister: (guid, slot) => {
      slot.handle = 4004n; slot.state = SLOT_STATE.OWNED
      return { status: ERROR_SUCCESS }
    },
    enableTraceEnable: () => ({ status: ERROR_SUCCESS }),
    enumerateProbeProvider: () => ({
      ok: true, layoutValid: true, preEnableCount: 0,
      activeInstances: [{
        Pid: process.pid,
        enableInfos: [{ IsEnabled: 1, Level: TRACE_LEVEL_INFORMATION, MatchAnyKeyword: 1n, MatchAllKeyword: 0n, EnableProperty: 0, LoggerId: 17 }],
      }],
    }),
    eventWrite: () => ({ status: ERROR_SUCCESS }),
    controlTraceFlush: () => ({ status: ERROR_SUCCESS }),
    waitForProbeEvent: () => ({ providerId: W1_PROBE_PROVIDER_GUID, processId: process.pid, userData: armedNonce, loggerId: 17 }),
    enableTraceDisable: () => { calls.disable += 1; return { status: ERROR_SUCCESS } },
    eventUnregister: () => { calls.unregister += 1; return { status: ERROR_SUCCESS } },
    controlTraceStop: () => { calls.stop += 1; return { status: ERROR_SUCCESS } },
    closeTrace: () => { calls.closeTrace += 1; return { status: ERROR_CTX_CLOSE_PENDING } },
    waitForThread: () => {
      calls.waitThread += 1
      return { waitResult: WAIT_OBJECT_0, processTraceStatus: ERROR_SUCCESS, decoderQueueEmpty: true, pendingCallbacks: 0, callbackError: false }
    },
    closeThreadHandle: () => { calls.closeThreadHandle += 1; return { ok: true } },
    ownGuid: 'guid-run-1',
    ...overrides,
  }
  return api
}

const tests = []
function test(name, fn) {
  fn()
  tests.push(name)
}

// W01: Nonce fail before StartTraceW -> 0 session effects, 0 READY
test('W01: Nonce fail pre-StartTraceW', () => {
  const api = makeHappyNativeApi()
  const r = runW1ObserverSession({ ownSessionGuid: api.ownGuid, nativeApi: api, nonceGen: () => { throw new Error('csprng') } })
  assert.equal(r.verdict, 'BELUM TERVERIFIKASI')
  assert.equal(r.diag.primaryFailureReason, 'PROBE_NONCE_GEN_THREW')
  assert.equal(r.diag.readyAllowed, false)
  assert.equal(api.calls.stop, 0)
  assert.equal(api.calls.closeTrace, 0)
})

// W02: ERROR_ALREADY_EXISTS (0 STOP foreign) vs StartTraceW OWNED then delivery throw (1 STOP own)
test('W02: Session collision vs StartTraceW OWNED then throw', () => {
  const api1 = makeHappyNativeApi({
    startTrace: (_n, _g, slot) => { slot.state = SLOT_STATE.NONE; return { status: ERROR_ALREADY_EXISTS } },
  })
  const r1 = runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(r1.diag.primaryFailureReason, 'SESSION_NAME_OR_GUID_COLLISION')
  assert.equal(api1.calls.stop, 0)

  const api2 = makeHappyNativeApi({
    startTrace: (_n, _g, slot) => { slot.handle = 1001n; slot.state = SLOT_STATE.OWNED; throw new Error('delivery-throw') },
  })
  const r2 = runW1ObserverSession({ ownSessionGuid: api2.ownGuid, nativeApi: api2 })
  assert.equal(r2.diag.primaryFailureReason, 'NATIVE_RESULT_DELIVERY_FAILED')
  assert.equal(r2.diag.sessionStartOutcome, 'confirmed')
  assert.equal(api2.calls.stop, 1)
})

// W03: OpenTraceW fail (STOP only, 0 CloseTrace) vs OpenTraceW OWNED then throw (STOP + 1 CloseTrace)
test('W03: OpenTraceW fail vs OpenTraceW OWNED then throw', () => {
  const api1 = makeHappyNativeApi({ openTrace: (_n, slot) => { slot.state = SLOT_STATE.NONE } })
  runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(api1.calls.stop, 1)
  assert.equal(api1.calls.closeTrace, 0)

  const api2 = makeHappyNativeApi({ openTrace: (_n, slot) => { slot.handle = 2002n; slot.state = SLOT_STATE.OWNED; throw new Error('open-delivery') } })
  runW1ObserverSession({ ownSessionGuid: api2.ownGuid, nativeApi: api2 })
  assert.equal(api2.calls.stop, 1)
  assert.equal(api2.calls.closeTrace, 1)
})

// W04 (FI-03): Thread created then delivery throw before gate release -> cancel gate + join + CloseHandle!
test('W04 (FI-03): Thread created then throw before gate release -> cancel gate + join + CloseHandle', () => {
  const api = makeHappyNativeApi({
    createConsumerThread: (_h, slot) => { slot.handle = 3003n; slot.state = SLOT_STATE.OWNED; throw new Error('thread-delivery') },
    closeTrace: () => { api.calls.closeTrace += 1; return { status: ERROR_SUCCESS } },
  })
  const r = runW1ObserverSession({ ownSessionGuid: api.ownGuid, nativeApi: api })
  assert.equal(r.diag.readyAllowed, false)
  assert.equal(api.calls.cancelGate, 1)
  assert.equal(api.calls.waitThread, 1)
  assert.equal(api.calls.closeThreadHandle, 1)
  assert.equal(r.diag.processTraceFinalStatus, 'not-applicable')
  assert.equal(r.diag.cleanupComplete, true)
})

// W05 (CT-1): EventRegister OWNED then delivery throw -> 1 EventUnregister; UNKNOWN -> 0 guess, cleanupComplete=false
test('W05 (CT-1): EventRegister OWNED+throw -> 1 unregister; UNKNOWN -> 0 guess & cleanupAmbiguous', () => {
  const api1 = makeHappyNativeApi({
    eventRegister: (_g, slot) => { slot.handle = 4004n; slot.state = SLOT_STATE.OWNED; throw new Error('reg-delivery') },
  })
  const r1 = runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(api1.calls.unregister, 1)
  assert.equal(r1.diag.readyAllowed, false)

  const api2 = makeHappyNativeApi({
    eventRegister: (_g, slot) => { slot.state = SLOT_STATE.UNKNOWN; throw new Error('reg-unknown') },
  })
  const r2 = runW1ObserverSession({ ownSessionGuid: api2.ownGuid, nativeApi: api2 })
  assert.equal(api2.calls.unregister, 0)
  assert.equal(r2.diag.cleanupAmbiguous, true)
  assert.equal(r2.diag.cleanupComplete, false)
})

// W06 (CT-2 & S129-01): Enum throw or ENABLE timeout/throw -> DISABLE + unregister still attempted
test('W06 (CT-2 & S129-01): ENABLE throw & enum throw still run DISABLE + unregister', () => {
  const api1 = makeHappyNativeApi({ enableTraceEnable: () => { throw new Error('en-throw') } })
  const r1 = runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(api1.calls.disable, 1)
  assert.equal(api1.calls.unregister, 1)
  assert.equal(r1.diag.enableOutcome, 'ambiguous')
  assert.equal(r1.diag.readyAllowed, false)

  const api2 = makeHappyNativeApi({ enumerateProbeProvider: () => { throw new Error('enum-throw') } })
  const r2 = runW1ObserverSession({ ownSessionGuid: api2.ownGuid, nativeApi: api2 })
  assert.equal(api2.calls.disable, 1)
  assert.equal(api2.calls.unregister, 1)
  assert.equal(api2.calls.stop, 1)
  assert.equal(r2.diag.readyAllowed, false)
})

// W07 (FI-04): Identity mismatch blocks STOP; QueryAllTracesW ERROR_MORE_DATA blocks READY but direct QUERY still STOPs own session
test('W07: Identity mismatch blocks STOP; QueryAllTracesW ERROR_MORE_DATA still STOPs own session', () => {
  const api1 = makeHappyNativeApi({
    controlTraceQuery: (h) => ({ status: ERROR_SUCCESS, loggerName: 'ForeignSession', guid: 'other', historicalContext: h, isPrivate: false, isRealTime: true }),
  })
  const r1 = runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(api1.calls.stop, 0)
  assert.equal(r1.diag.sessionTeardownComplete, false)

  const api2 = makeHappyNativeApi({ queryAllTraces: () => ({ status: ERROR_MORE_DATA }) })
  const r2 = runW1ObserverSession({ ownSessionGuid: api2.ownGuid, nativeApi: api2 })
  assert.equal(r2.diag.readyAllowed, false)
  assert.equal(api2.calls.stop, 1)
})

// W08: Consumer dies after nonce before Titik 1 -> 0 READY, 0 root; dies after root before Titik 2 -> 0 resume, terminated!
test('W08: Consumer death pre-Titik 1 blocks READY; pre-Titik 2 terminates suspended root', () => {
  let healthy = true
  let rootTerminated = false
  const api1 = makeHappyNativeApi({
    isConsumerHealthy: () => healthy,
    eventUnregister: () => { api1.calls.unregister += 1; healthy = false; return { status: ERROR_SUCCESS } },
  })
  const r1 = runW1ObserverSession({ ownSessionGuid: api1.ownGuid, nativeApi: api1 })
  assert.equal(r1.diag.readyAllowed, false)
  assert.equal(r1.rootCreated, false)

  let healthy2 = true
  const api2 = makeHappyNativeApi({ isConsumerHealthy: () => healthy2 })
  const r2 = runW1ObserverSession({
    ownSessionGuid: api2.ownGuid,
    nativeApi: api2,
    harnessCreateAndVerifyRoot: () => { healthy2 = false; return { ok: true, rootCreated: true } },
    harnessTerminateRoot: () => { rootTerminated = true; return { ok: true, confirmed: true } },
  })
  assert.equal(r2.rootCreated, true)
  assert.equal(r2.resumed, false)
  assert.equal(rootTerminated, true)
  assert.equal(r2.verdict, 'BELUM TERVERIFIKASI')
})

// W09 (A132-02 CT): ERROR_CANCELLED -> cancelled, drain=false, DRAIN_UNCONFIRMED, cleanupComplete=false, NOT LULUS!
test('W09 (A132-02 CT): ERROR_CANCELLED never proves drained and blocks LULUS', () => {
  const api = makeHappyNativeApi({
    waitForThread: () => {
      api.calls.waitThread += 1
      return { waitResult: WAIT_OBJECT_0, processTraceStatus: ERROR_CANCELLED, decoderQueueEmpty: true, pendingCallbacks: 0 }
    },
  })
  const r = runW1ObserverSession({ ownSessionGuid: api.ownGuid, nativeApi: api })
  assert.equal(r.diag.processTraceFinalStatus, 'cancelled')
  assert.equal(r.diag.consumerQueueDrained, false)
  assert.equal(r.diag.cleanupFailureReasons.includes('DRAIN_UNCONFIRMED'), true)
  assert.equal(r.diag.cleanupComplete, false)
  assert.equal(r.verdict, 'BELUM TERVERIFIKASI')
})

// W10 & W11 & W12 & W13: Timeout, STOP failed (P-23 & post-Titik 3), positive violation wins, and full LULUS W13!
test('W10-W13: Join timeout, STOP failed, positive violation GAGAL > BELUM TERVERIFIKASI, full LULUS W13', () => {
  // W10 timeout: handle NOT closed while thread still running!
  const apiTo = makeHappyNativeApi({
    waitForThread: () => { apiTo.calls.waitThread += 1; return { waitResult: WAIT_TIMEOUT } },
  })
  const rTo = runW1ObserverSession({ ownSessionGuid: apiTo.ownGuid, nativeApi: apiTo })
  assert.equal(apiTo.calls.closeThreadHandle, 0)
  assert.equal(rTo.diag.cleanupComplete, false)
  assert.equal(rTo.verdict, 'BELUM TERVERIFIKASI')

  // W11: STOP failed after Titik 3 -> readyAllowed preserved true, cleanupComplete false!
  const apiStopFail = makeHappyNativeApi({ controlTraceStop: () => { apiStopFail.calls.stop += 1; return { status: 6 } } })
  const rSf = runW1ObserverSession({ ownSessionGuid: apiStopFail.ownGuid, nativeApi: apiStopFail })
  assert.equal(rSf.diag.readyAllowed, true)
  assert.equal(rSf.diag.sessionTeardownComplete, false)
  assert.equal(rSf.diag.cleanupComplete, false)
  assert.equal(rSf.verdict, 'BELUM TERVERIFIKASI')

  // W12: Positive violation wins over drain failure -> GAGAL
  const apiViol = makeHappyNativeApi({
    waitForThread: () => ({ waitResult: WAIT_OBJECT_0, processTraceStatus: ERROR_CANCELLED }),
  })
  const rViol = runW1ObserverSession({
    ownSessionGuid: apiViol.ownGuid,
    nativeApi: apiViol,
    harnessResumeAndWait: () => ({ ok: true, positiveViolation: true, treeMatched: true, totalProcessesMatched: true, afdMatched: true }),
  })
  assert.equal(rViol.verdict, 'GAGAL')

  // W13: Full positive path -> LULUS!
  const apiOk = makeHappyNativeApi()
  const rOk = runW1ObserverSession({ ownSessionGuid: apiOk.ownGuid, nativeApi: apiOk })
  assert.equal(rOk.verdict, 'LULUS')
  assert.equal(rOk.diag.cleanupComplete, true)
  assert.equal(rOk.diag.consumerQueueDrained, true)
  assert.equal(rOk.diag.processTraceFinalStatus, 'confirmed-ok')
  assert.equal(Object.keys(rOk.diag).length, 27)
})

// A134-01, S129-02, S131-01, & Duplicate diagnostics (D-01..D-06)
test('A134-01 allowlist, S129-02/S131-01 legacy 32-bit + strict boolean, and ETW binary parser + D-02 duplicates', () => {
  assert.equal(ALLOWED_PARSER_REASONS.has('PROVIDER_NOT_REGISTERED'), true)
  assert.equal(ALLOWED_PARSER_REASONS.has('ETW_ENUM_THREW'), true)

  const pNotReg = enumerateAndParseProvider('g', () => ({ status: ERROR_WMI_GUID_NOT_FOUND }))
  assert.equal(pNotReg.reason, 'PROVIDER_NOT_REGISTERED')
  const pThrew = enumerateAndParseProvider('g', () => { throw new Error('boom') })
  assert.equal(pThrew.reason, 'ETW_ENUM_THREW')

  // S131-01 & S129-02
  const validParams = { Version: ENABLE_TRACE_PARAMETERS_VERSION_2, EnableProperty: 0, ControlFlags: 0, FilterDescCount: 0, EnableFilterDesc: null }
  assert.equal(auditEnableTraceEx2Args(validParams, {
    isLegacyProvider: 'false', allowLegacyProvider: false, level: 4, matchAnyKeyword: 1n, matchAllKeyword: 0n, requiredEvents: [{ level: 4, keyword: 1n }],
  }).reasons[0], 'REQ_LEGACY_FLAG_NOT_BOOLEAN')
  assert.equal(auditEnableTraceEx2Args(validParams, {
    isLegacyProvider: true, allowLegacyProvider: true, level: 4, matchAnyKeyword: 0x100000001n, matchAllKeyword: 0n, requiredEvents: [{ level: 4, keyword: 1n }],
  }).reasons[0], 'LEGACY_KEYWORD_EXCEEDS_32BIT')
  assert.equal(auditEnableTraceEx2Args(validParams, {
    isLegacyProvider: true, allowLegacyProvider: true, level: 4, matchAnyKeyword: 0xFFFFFFFFn, matchAllKeyword: 0n, requiredEvents: [{ level: 4, keyword: 1n }],
  }).ok, true)

  // Binary buffer parser: InstanceCount=0 exact 8 bytes vs trailing bytes
  const bufZero = Buffer.alloc(8); bufZero.writeUInt32LE(0, 0)
  assert.equal(parseTraceGuidInfoBuffer(bufZero).reason, 'ZERO_INSTANCES')
  const bufZeroBad = Buffer.alloc(12); bufZeroBad.writeUInt32LE(0, 0)
  assert.equal(parseTraceGuidInfoBuffer(bufZeroBad).reason, 'ETW_LAYOUT_INCONSISTENT_ZERO_COUNT')

  // D-02 duplicate with IGNORE_KEYWORD_0 & required event kw=0n
  const d02 = verifyProviderRegisteredAndEnabled({
    ok: true, layoutValid: true, inspectedInstances: 1, preEnableCount: 0, interBlockPaddingBytes: 0, unreadTrailingBytes: 0, retries: 0,
    activeInstances: [{
      Pid: 4, Flags: 0, isLegacy: false,
      enableInfos: [
        { IsEnabled: 1, Level: 4, LoggerId: 17, EnableProperty: 0, MatchAnyKeyword: 1n, MatchAllKeyword: 0n },
        { IsEnabled: 1, Level: 4, LoggerId: 17, EnableProperty: FLAG_IGNORE_KW0, MatchAnyKeyword: 1n, MatchAllKeyword: 0n },
      ],
    }],
  }, 17, {
    isLegacyProvider: false, allowLegacyProvider: false, level: 4, matchAnyKeyword: 1n, matchAllKeyword: 0n,
    requiredEvents: [{ level: 4, keyword: 0n }, { level: 4, keyword: 1n }],
  })
  assert.equal(d02.configurationCovered, false)
  assert.equal(d02.effectiveEnablePropertyHex, null)
  assert.deepEqual(d02.effectiveEnablePropertySetHex, ['0x00000000', '0x00000010'])
  assert.deepEqual(d02.failureReasons, ['OWN_SESSION_CONFLICTING_ENTRIES', 'ENABLE_PROPERTY_FILTERING_IGNORE_KEYWORD_0', 'REQUIRED_EVENT_KEYWORD_0_IGNORED'])
})

// Real compiled Windows Win32 Native Helper smoke verification (W2 Harness, CANARY-SOCKET create-only, 4-provider EnumerateTraceGuidsEx!)
test('Native Win32 W1ObserverNative.exe: W2 harness, CANARY-SOCKET create-only, & 4-provider EnumerateTraceGuidsEx', () => {
  const hOut = JSON.parse(execFileSync(nativeExe, ['verify-harness'], { encoding: 'utf8' }).trim())
  assert.equal(hOut.ok, true)
  assert.equal(hOut.creatorStandard, true)
  assert.equal(hOut.jobAssigned, true)
  assert.equal(hOut.targetTokenVerified, true)
  assert.equal(hOut.exitedClean, true)

  const cOut = JSON.parse(execFileSync(nativeExe, ['canary-socket-create-only'], { encoding: 'utf8' }).trim())
  assert.equal(cOut.ok, true)
  assert.equal(cOut.connectCalled, false)
  assert.equal(cOut.dnsCalled, false)

  const mOut = JSON.parse(execFileSync(nativeExe, ['probe-metadata'], { encoding: 'utf8' }).trim())
  assert.equal(mOut.ok, true)
  assert.equal(mOut.providers.length, 4)
  for (const p of mOut.providers) {
    assert.equal(p.status, 0, `Provider ${p.name} EnumerateTraceGuidsEx status=${p.status}`)
    assert.ok(p.instanceCount >= 1, `Provider ${p.name} should have >=1 instance on Windows`)
  }
})

console.log(`PASS w1-etw-observer (${tests.length} tests)`)
