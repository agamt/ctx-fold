// C1-A Windows — Safe Monotonic BigInt Clock & Bounded Early-Wakeup Timer (119 §4, 121 §3, 125, 133 §5)
export const FATAL = Symbol('C1A_FATAL')
export const MAX_EARLY_WAKEUPS = 64
export const NS_PER_MS = 1_000_000n

export function createSafeClock(rawClockFn = () => process.hrtime.bigint()) {
  let prevNs = null
  return {
    read(label, fatalOnce) {
      let val
      try {
        val = rawClockFn()
      } catch {
        return fatalOnce(`CLOCK_THREW:${label}`)
      }
      if (typeof val !== 'bigint' || val < 0n) {
        return fatalOnce(`CLOCK_INVALID_TYPE:${label}`)
      }
      if (prevNs !== null && val < prevNs) {
        return fatalOnce(`CLOCK_BACKWARDS:${label}`)
      }
      prevNs = val
      return val
    },
    resetForTestOnly() {
      prevNs = null
    },
  }
}

export function ceilDelayMs(remainingNs) {
  if (remainingNs <= 0n) return 1
  const ms = (remainingNs + NS_PER_MS - 1n) / NS_PER_MS
  return ms < 1n ? 1 : Number(ms)
}

export function scheduleAtOrAfter({
  label,
  targetNs,
  isDone,
  onExpire,
  safeClock,
  fatalOnce,
  activeTimers,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let handle = null
  let cancelled = false
  let earlyWakeups = 0

  const cancel = () => {
    cancelled = true
    if (handle !== null) {
      activeTimers.delete(handle)
      try { clearTimer(handle) } catch {}
      handle = null
    }
  }

  const arm = (delayMs) => {
    if (cancelled || isDone()) return
    try {
      handle = setTimer(() => {
        if (handle !== null) {
          activeTimers.delete(handle)
          handle = null
        }
        if (cancelled || isDone()) return
        const nowNs = safeClock.read(`timer:${label}`, fatalOnce)
        if (nowNs === FATAL || cancelled || isDone()) return
        if (nowNs >= targetNs) {
          try {
            onExpire(nowNs)
          } catch {
            fatalOnce(`TIMER_EXPIRE_THREW:${label}`)
          }
          return
        }
        earlyWakeups += 1
        if (earlyWakeups > MAX_EARLY_WAKEUPS) {
          fatalOnce(`TIMER_EARLY_WAKEUP_LIMIT:${label}`)
          return
        }
        arm(ceilDelayMs(targetNs - nowNs))
      }, Math.max(1, delayMs))
      activeTimers.add(handle)
    } catch {
      fatalOnce(`TIMER_ARM_THREW:${label}`)
    }
  }

  const now0 = safeClock.read(`timerArm:${label}`, fatalOnce)
  if (now0 === FATAL || cancelled || isDone()) return { cancel }
  if (now0 >= targetNs) {
    // Immediate expiry on next tick/microtask boundary or synchronous per caller latch
    arm(1)
  } else {
    arm(ceilDelayMs(targetNs - now0))
  }
  return { cancel }
}
