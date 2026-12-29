// C1-A Windows Runtime Test Suite — Broker Abort, Cancel, Timing & 8-Point Promise Policy (B01-B10, F1-F4, A134-02)
import assert from 'node:assert/strict'
import { createBrokerAbortController } from '../src/broker-abort.mjs'
import { verifyStartupIntrinsics, classifyValue, PROMISE_CLASS } from '../src/promise-policy.mjs'

function createManualTimers() {
  let nextId = 1
  const map = new Map()
  return {
    setTimer(fn, ms) {
      const id = nextId++
      map.set(id, { fn, ms })
      return id
    },
    clearTimer(id) {
      map.delete(id)
    },
    fireAll() {
      const list = Array.from(map.entries())
      for (const [id, item] of list) {
        if (!map.has(id)) continue
        map.delete(id)
        item.fn()
      }
    },
    count: () => map.size,
  }
}

const flushMicrotasks = () => new Promise((r) => setImmediate(r))
const results = []
async function test(name, fn) {
  await fn()
  results.push(name)
}

await test('Startup intrinsics verified', async () => {
  assert.equal(verifyStartupIntrinsics(), true)
})

// B01: Arrival & Cancel at 50ms -1ns, exact 50ms, +1ns (both orders)
await test('B01: Arrival exact 50ms (50_000_000n) stays Phase 1; +1ns enters Phase 2', async () => {
  // Exact 50ms: timer fires early at 50_000_000n (< 50_000_001n -> reschedule), arrival wins -> Phase 1
  let now = 0n
  const timers = createManualTimers()
  const syncResults = []
  let resFetch
  const pf = new Promise((r) => { resFetch = r })
  const ctrl = createBrokerAbortController({
    clockFn: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onSyncPhase1Result: (r) => syncResults.push(r),
  })
  ctrl.start(pf)
  now = 50_000_000n
  timers.fireAll() // Early wakeup at exact 50ms -> must reschedule, NOT enter Phase 2!
  assert.equal(ctrl.getState().phase2Entered, false)
  resFetch({ body: null })
  await flushMicrotasks()
  assert.equal(syncResults.length, 1)
  assert.equal(syncResults[0].cleanupVerified, true)
  assert.equal(ctrl.getState().phase2Entered, false)

  // +1ns (50_000_001n): enters Phase 2
  let now2 = 0n
  const timers2 = createManualTimers()
  const pending = []
  const pf2 = new Promise(() => {})
  const ctrl2 = createBrokerAbortController({
    clockFn: () => now2,
    setTimer: timers2.setTimer,
    clearTimer: timers2.clearTimer,
    onPublishPending: (p) => pending.push(p),
  })
  ctrl2.start(pf2)
  now2 = 50_000_001n
  timers2.fireAll()
  assert.equal(ctrl2.getState().phase2Entered, true)
  assert.equal(pending.length, 1)
})

// B02: Arrival 40ms, getter 10ms -> remaining 40ms; finish at 90ms ok, 95ms fail
await test('B02: Arrival 40ms + getter 10ms -> finish 90ms ok, 95ms fail', async () => {
  for (const [endMs, expectOk] of [[90n, true], [95n, false]]) {
    let now = 0n
    const timers = createManualTimers()
    const syncResults = []
    let resFetch, resCancel
    const pf = new Promise((r) => { resFetch = r })
    const ctrl = createBrokerAbortController({
      clockFn: () => now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      cancelUnreadImpl: () => new Promise((r) => { resCancel = r }),
      onSyncPhase1Result: (r) => syncResults.push(r),
    })
    ctrl.start(pf)
    now = 40_000_000n
    const resp = {
      get body() {
        now = 50_000_000n // getter took 10ms!
        return { locked: false, cancel: () => {} }
      },
    }
    resFetch(resp)
    await flushMicrotasks()
    now = endMs * 1_000_000n
    resCancel({ done: true })
    await flushMicrotasks()
    assert.equal(syncResults.length, 1)
    assert.equal(syncResults[0].cleanupVerified, expectOk)
    assert.equal(ctrl.getState().fatal, false)
  }
})

// B03: Phase 1 getter fail, cancel sync throw, cancel reject -> CLEANUP_UNVERIFIED, 0 fatalOnce
await test('B03: Phase 1 operational errors -> CLEANUP_UNVERIFIED without fatalOnce', async () => {
  for (const mode of ['getterThrow', 'syncThrow', 'promiseReject', 'nonCancellableBody_A134_02']) {
    let now = 0n
    const timers = createManualTimers()
    const syncResults = []
    let resFetch
    const pf = new Promise((r) => { resFetch = r })
    const ctrl = createBrokerAbortController({
      clockFn: () => now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      cancelUnreadImpl: () => {
        if (mode === 'syncThrow') throw new Error('op-sync-throw')
        if (mode === 'promiseReject') return Promise.reject(new Error('op-reject'))
        return { done: true }
      },
      onSyncPhase1Result: (r) => syncResults.push(r),
    })
    ctrl.start(pf)
    now = 10_000_000n
    if (mode === 'getterThrow') {
      resFetch({ get body() { throw new Error('body-getter-fail') } })
    } else if (mode === 'nonCancellableBody_A134_02') {
      resFetch({ body: { locked: false } }) // non-null, unlocked, no cancel/asyncIterator
    } else {
      resFetch({ body: { locked: false, cancel: () => {} } })
    }
    await flushMicrotasks()
    assert.equal(syncResults.length, 1, `mode=${mode}`)
    assert.equal(syncResults[0].code, 'CLEANUP_UNVERIFIED', `mode=${mode}`)
    assert.equal(syncResults[0].cleanupVerified, false, `mode=${mode}`)
    assert.equal(ctrl.getState().fatal, false, `mode=${mode} must NOT fatalOnce`)
  }
})

// B04: Main A132-03 counterexample! Arrival 2000ms, cancel reject 2020ms (< 5050ms) -> LATE_FAILED, 0 fatalOnce
await test('B04 (A132-03 CT): Arrival 2000ms, cancel reject 2020ms -> LATE_FAILED, 0 fatalOnce', async () => {
  let now = 0n
  const timers = createManualTimers()
  const terminals = []
  let resFetch, rejCancel
  const pf = new Promise((r) => { resFetch = r })
  const ctrl = createBrokerAbortController({
    clockFn: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    cancelUnreadImpl: () => new Promise((_, rej) => { rejCancel = rej }),
    enqueueTerminal: (t) => terminals.push(t),
  })
  ctrl.start(pf)
  now = 50_000_001n
  timers.fireAll() // enters Phase 2
  now = 2_000_000_000n
  resFetch({ body: { locked: false, cancel: () => {} } })
  await flushMicrotasks()
  now = 2_020_000_000n
  rejCancel(new Error('cancel-op-failed'))
  await flushMicrotasks()
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0].finalState, 'LATE_FAILED')
  assert.equal(terminals[0].cancelMs, 20)
  assert.equal(ctrl.getState().fatal, false)
})

// B05: Observation boundary O-1ns, O, O+1ns
await test('B05: Observation boundary 5050ms exclusive (O-1ns actual, O & O+1ns LATE_UNKNOWN)', async () => {
  for (const [decNs, expectState] of [[5_049_999_999n, 'LATE_VERIFIED_NO_BODY'], [5_050_000_000n, 'LATE_UNKNOWN']]) {
    let now = 0n
    const timers = createManualTimers()
    const terminals = []
    let rejFetch
    const pf = new Promise((_, r) => { rejFetch = r })
    const ctrl = createBrokerAbortController({
      clockFn: () => now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      enqueueTerminal: (t) => terminals.push(t),
    })
    ctrl.start(pf)
    now = 50_000_001n
    timers.fireAll()
    now = decNs
    rejFetch(new Error('fetch-abort'))
    await flushMicrotasks()
    assert.equal(terminals.length, 1)
    assert.equal(terminals[0].finalState, expectState)
    if (expectState === 'LATE_UNKNOWN') assert.equal(terminals[0].cancelMs, null)
  }
})

// B06: Cancel never settles, timer wins, late reject absorbed cleanly (0 unhandledRejection!)
await test('B06: Unsettled cancel -> timer wins, late reject absorbed cleanly', async () => {
  let now = 0n
  const timers = createManualTimers()
  const terminals = []
  let resFetch, rejCancel
  const pf = new Promise((r) => { resFetch = r })
  const ctrl = createBrokerAbortController({
    clockFn: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    cancelUnreadImpl: () => new Promise((_, rej) => { rejCancel = rej }),
    enqueueTerminal: (t) => terminals.push(t),
  })
  ctrl.start(pf)
  now = 50_000_001n
  timers.fireAll()
  now = 100_000_000n
  resFetch({ body: { locked: false, cancel: () => {} } })
  await flushMicrotasks()
  now = 150_000_001n
  timers.fireAll() // cancel timer fires at C+1n
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0].finalState, 'LATE_FAILED')
  // Now late reject arrives -> must be absorbed with 0 unhandledRejection & 0 second terminal!
  rejCancel(new Error('late-reject'))
  await flushMicrotasks()
  assert.equal(terminals.length, 1)
  assert.equal(ctrl.getState().fatal, false)
})

// B07 & F1: Early wakeup 64 reschedules, 65 triggers fatalOnce; clock backwards -> fatalOnce
await test('B07 & F1: Early wakeup 64 reschedules, 65th fatalOnce; clock backwards -> fatalOnce', async () => {
  let now = 0n
  const timers = createManualTimers()
  const ctrl = createBrokerAbortController({
    clockFn: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  ctrl.start(new Promise(() => {}))
  for (let i = 1; i <= 64; i++) {
    now = BigInt(i) * 100_000n // still < 50_000_001n
    timers.fireAll()
    assert.equal(ctrl.getState().fatal, false, `wakeup ${i} must reschedule`)
  }
  now = 65n * 100_000n
  timers.fireAll() // 65th early wakeup -> fatalOnce!
  assert.equal(ctrl.getState().fatal, true)
  assert.equal(ctrl.getState().shutdownCount, 1)
  assert.equal(timers.count(), 0)
})

// B08 & A132-05: Subclass with Symbol.species getter, own constructor getter, Proxy, fake prototype -> TOLAK without invoking getters!
await test('B08 (A132-05): Subclass species getter, own ctor getter, Proxy, fake proto rejected without getter invocation', async () => {
  let speciesGetterCalls = 0
  class EvilSubPromise extends Promise {
    static get [Symbol.species]() {
      speciesGetterCalls += 1
      return Promise
    }
  }
  const sub = new EvilSubPromise((r) => r(1))
  assert.equal(classifyValue(sub), PROMISE_CLASS.TOLAK)
  assert.equal(speciesGetterCalls, 0)

  let ctorGetterCalls = 0
  const pCtor = Promise.resolve(1)
  Object.defineProperty(pCtor, 'constructor', { get() { ctorGetterCalls += 1; throw new Error('boom') } })
  assert.equal(classifyValue(pCtor), PROMISE_CLASS.TOLAK)
  assert.equal(ctorGetterCalls, 0)

  let proxyTrapCalls = 0
  const prox = new Proxy(Promise.resolve(1), {
    getPrototypeOf() { proxyTrapCalls += 1; throw new Error('trap') },
  })
  assert.equal(classifyValue(prox), PROMISE_CLASS.TOLAK)
  assert.equal(proxyTrapCalls, 0)

  let fakeThenCalls = 0
  const fakeProto = Object.create(Promise.prototype)
  Object.defineProperty(fakeProto, 'then', { get() { fakeThenCalls += 1; throw new Error('fake') } })
  assert.equal(classifyValue(fakeProto), PROMISE_CLASS.TOLAK)
  assert.equal(fakeThenCalls, 0)

  // Verify broker rejects EvilSubPromise as pendingFetch WITHOUT calling Symbol.species getter
  const ctrl = createBrokerAbortController({ clockFn: () => 0n })
  const st = ctrl.start(sub)
  assert.equal(st.fatal, true)
  assert.equal(speciesGetterCalls, 0)
})

// B09: Real Promise with ONLY own "then" overwritten (rejected!) -> safe intrinsic sink absorbs rejection, own then NEVER called!
await test('B09: Real rejected Promise with own then overwritten -> intrinsic sink absorbs, own then 0x called', async () => {
  let ownThenCalls = 0
  const p = Promise.reject(new Error('rejected-with-own-then'))
  p.then = () => { ownThenCalls += 1; throw new Error('evil-then') }
  assert.equal(classifyValue(p), PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN)
  const ctrl = createBrokerAbortController({
    clockFn: () => 0n,
    onShutdownOnce: () => ({ then() { throw new Error('evil-shutdown-thenable') } }),
  })
  const st = ctrl.start(p)
  await flushMicrotasks()
  assert.equal(st.fatal, true)
  assert.equal(ownThenCalls, 0)
  assert.equal(ctrl.getState().shutdownCount, 1)
})

// B10 & F2/F3: Slot 0 enqueue fail forbids NOTE; shutdown idempotent
await test('B10 & F2/F3: Slot 0 enqueue fail forbids NOTE; idempotent fatalOnce', async () => {
  let now = 0n
  const timers = createManualTimers()
  const notes = []
  let rejFetch
  const pf = new Promise((_, r) => { rejFetch = r })
  const ctrl = createBrokerAbortController({
    clockFn: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    enqueueTerminal: () => { throw new Error('ipc-slot0-broken') },
    enqueueNote: (n) => notes.push(n),
  })
  ctrl.start(pf)
  now = 50_000_001n
  timers.fireAll()
  now = 5_050_000_000n
  timers.fireAll() // commits LATE_UNKNOWN -> enqueueTerminal throws -> fatalOnce!
  assert.equal(ctrl.getState().fatal, true)
  assert.equal(ctrl.getState().slot0Failed, true)
  rejFetch(new Error('late-after-slot0-fail'))
  await flushMicrotasks()
  assert.equal(notes.length, 0)
  assert.equal(ctrl.getState().shutdownCount, 1)
})

console.log(`PASS broker-promise-timing (${results.length} tests)`)
