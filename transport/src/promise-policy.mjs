// C1-A Windows — Unified 8-Point Promise & Thenable Policy (133 §4, A132-05)
import { isPromise as INTRINSIC_IS_PROMISE, isProxy as INTRINSIC_IS_PROXY } from 'node:util/types'

const INTRINSIC_PROMISE = Promise
const INTRINSIC_PROMISE_PROTOTYPE = Promise.prototype
const INTRINSIC_PROMISE_THEN = Promise.prototype.then
const INTRINSIC_REFLECT_APPLY = Reflect.apply
const INTRINSIC_GET_PROTO = Object.getPrototypeOf
const INTRINSIC_GET_OWN_DESC = Object.getOwnPropertyDescriptor
const INTRINSIC_OBJECT_IS = Object.is
const NOOP = () => {}

// Capture startup descriptors once inside trusted single-realm worker
const STARTUP_PROTO_CTOR_DESC = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE_PROTOTYPE, 'constructor')
const STARTUP_SPECIES_DESC = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE, Symbol.species)
const STARTUP_PROTO_THEN_DESC = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE_PROTOTYPE, 'then')

function sameDescriptor(a, b) {
  if (!a || !b) return false
  return (
    a.configurable === b.configurable &&
    a.enumerable === b.enumerable &&
    a.writable === b.writable &&
    INTRINSIC_OBJECT_IS(a.value, b.value) &&
    INTRINSIC_OBJECT_IS(a.get, b.get) &&
    INTRINSIC_OBJECT_IS(a.set, b.set)
  )
}

export function verifyStartupIntrinsics() {
  if (typeof INTRINSIC_IS_PROMISE !== 'function' || typeof INTRINSIC_IS_PROXY !== 'function') return false
  if (!STARTUP_PROTO_CTOR_DESC || STARTUP_PROTO_CTOR_DESC.value !== INTRINSIC_PROMISE) return false
  if (!STARTUP_SPECIES_DESC || typeof STARTUP_SPECIES_DESC.get !== 'function') return false
  if (!STARTUP_PROTO_THEN_DESC || STARTUP_PROTO_THEN_DESC.value !== INTRINSIC_PROMISE_THEN) return false
  return true
}

function intrinsicsIntact() {
  const protoCtor = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE_PROTOTYPE, 'constructor')
  const species = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE, Symbol.species)
  const protoThen = INTRINSIC_GET_OWN_DESC(INTRINSIC_PROMISE_PROTOTYPE, 'then')
  return (
    sameDescriptor(protoCtor, STARTUP_PROTO_CTOR_DESC) &&
    sameDescriptor(species, STARTUP_SPECIES_DESC) &&
    sameDescriptor(protoThen, STARTUP_PROTO_THEN_DESC)
  )
}

export const PROMISE_CLASS = Object.freeze({
  STANDAR: 'STANDAR',
  DATA: 'DATA',
  TOLAK: 'TOLAK',
  TOLAK_DENGAN_SINK_AMAN: 'TOLAK_DENGAN_SINK_AMAN',
})

/**
 * Classifies any value according to 133 §4 without invoking user getters or Proxy traps.
 */
export function classifyValue(v) {
  try {
    if (INTRINSIC_IS_PROXY(v)) {
      return PROMISE_CLASS.TOLAK
    }
    if (INTRINSIC_IS_PROMISE(v)) {
      if (INTRINSIC_GET_PROTO(v) !== INTRINSIC_PROMISE_PROTOTYPE) return PROMISE_CLASS.TOLAK
      if (INTRINSIC_GET_OWN_DESC(v, 'constructor') !== undefined) return PROMISE_CLASS.TOLAK
      if (!intrinsicsIntact()) return PROMISE_CLASS.TOLAK
      if (INTRINSIC_GET_OWN_DESC(v, 'then') !== undefined) {
        return PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN
      }
      return PROMISE_CLASS.STANDAR
    }
    if (v !== null && (typeof v === 'object' || typeof v === 'function')) {
      if ('then' in v) return PROMISE_CLASS.TOLAK
      return PROMISE_CLASS.DATA
    }
    return PROMISE_CLASS.DATA
  } catch {
    return PROMISE_CLASS.TOLAK
  }
}

/**
 * Attaches intrinsic no-op sink ONLY when classifyValue(v) === TOLAK_DENGAN_SINK_AMAN
 * (standard Promise whose only deviation is an own "then" property).
 */
export function attachSafeIntrinsicSink(p) {
  try {
    INTRINSIC_REFLECT_APPLY(INTRINSIC_PROMISE_THEN, p, [NOOP, NOOP])
    return true
  } catch {
    return false
  }
}

/**
 * Attaches two synchronous, non-throwing intrinsic reactions to a STANDAR Promise.
 * Returns true if attached; calls fatalOnce and returns false otherwise.
 */
export function attachStandardPromise(p, onFulfilled, onRejected, label, fatalOnce) {
  const cls = classifyValue(p)
  if (cls === PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN) {
    attachSafeIntrinsicSink(p)
    fatalOnce(`UNTRUSTED_PROMISE_OWN_THEN:${label}`)
    return false
  }
  if (cls !== PROMISE_CLASS.STANDAR) {
    fatalOnce(`INVALID_PROMISE_CONTRACT:${label}`)
    return false
  }
  try {
    const safeFulfill = (val) => {
      try { onFulfilled(val) } catch { fatalOnce(`REACTION_FULFILL_THREW:${label}`) }
      return undefined
    }
    const safeReject = (err) => {
      try { onRejected(err) } catch { fatalOnce(`REACTION_REJECT_THREW:${label}`) }
      return undefined
    }
    INTRINSIC_REFLECT_APPLY(INTRINSIC_PROMISE_THEN, p, [safeFulfill, safeReject])
    return true
  } catch {
    fatalOnce(`PROMISE_ATTACH_THREW:${label}`)
    return false
  }
}

/**
 * Handles shutdown return value inside fatalOnce (133 §4 Point 8).
 * Synchronous, non-throwing, never invokes non-standard .then.
 */
export function superviseShutdownResult(pShut) {
  const cls = classifyValue(pShut)
  if (cls === PROMISE_CLASS.STANDAR || cls === PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN) {
    attachSafeIntrinsicSink(pShut)
  }
}

/**
 * Supervises fire-and-forget broker side effects (IPC write, stream infra close, timers).
 */
export function superviseOperation(label, fn, fatalOnce) {
  let res
  try {
    res = fn()
  } catch {
    fatalOnce(`SYNC_THROW:${label}`)
    return false
  }
  const cls = classifyValue(res)
  if (cls === PROMISE_CLASS.DATA) return true
  if (cls === PROMISE_CLASS.STANDAR) {
    return attachStandardPromise(res, NOOP, () => fatalOnce(`ASYNC_REJECTION:${label}`), label, fatalOnce)
  }
  if (cls === PROMISE_CLASS.TOLAK_DENGAN_SINK_AMAN) {
    attachSafeIntrinsicSink(res)
    fatalOnce(`UNTRUSTED_PROMISE_OWN_THEN:${label}`)
    return false
  }
  fatalOnce(`FORBIDDEN_RETURN_CONTRACT:${label}`)
  return false
}
