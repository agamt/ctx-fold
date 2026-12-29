// C1-A Windows — Coordinator Persistence (S01-S14), Deduplication (#1a-#12b), 16-Field Permits, & inspectC1A()
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { sha256Hex, RECOVERY_LOCK_NAME, ACTIVE_LOCK_NAME, readHeldPermanentUnits } from './recovery-lock.mjs'

export const T_SETTLE_MS = 2_000n
export const T_SETTLE_NS = 2_000_000_000n

export const PERMIT_REQUIRED_FIELDS = Object.freeze([
  'permitId',
  'unitId',
  'attemptSequence',
  'requestId',
  'originRequestSha256',
  'providerId',
  'modelId',
  'thinkingLevel',
  'candidateCount',
  'maxOutputTokens',
  'scored',
  'mode',
  'issuedUtc',
  'expiresUtc',
  'issuerRole',
  'nonce',
])

export function validatePermit16Fields(permit) {
  if (!permit || typeof permit !== 'object' || Array.isArray(permit)) {
    return { ok: false, reason: 'PERMIT_NOT_OBJECT' }
  }
  const keys = Object.keys(permit)
  if (keys.length !== 16) {
    return { ok: false, reason: 'PERMIT_FIELD_COUNT_INVALID' }
  }
  for (const k of PERMIT_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(permit, k)) {
      return { ok: false, reason: `PERMIT_MISSING_FIELD:${k}` }
    }
  }
  if (!/^[a-f0-9]{64}$/.test(permit.originRequestSha256)) {
    return { ok: false, reason: 'PERMIT_HASH_INVALID' }
  }
  if (!Number.isSafeInteger(permit.attemptSequence) || permit.attemptSequence < 1) {
    return { ok: false, reason: 'PERMIT_ATTEMPT_SEQUENCE_INVALID' }
  }
  if (permit.scored !== false) {
    return { ok: false, reason: 'PERMIT_SCORED_FORBIDDEN_IN_C1A' }
  }
  return { ok: true, reason: null }
}

function canonicalPayloadKey(frame) {
  return JSON.stringify({
    attemptSequence: frame.attemptSequence,
    requestId: frame.requestId,
    originRequestSha256: frame.originRequestSha256,
    finalState: frame.finalState,
    cancelMs: frame.cancelMs,
    quotaRestored: false,
    lateAnswerAccepted: false,
    serverComputeStoppedProven: false,
  })
}

export function createC1ALedgerCoordinator({
  unitDir,
  trackedAttempts, // Map<attemptSequence, { requestId, originRequestSha256, requestFile }>
  clockFn = () => process.hrtime.bigint(),
  confirmPostRenameHook = null, // Optional async hook for P2 injection (e.g. 1900ms rename -> 2000ms fail)
  onSendAck = () => {},
  onAbortBroker = () => {},
}) {
  const eventsPath = path.join(unitDir, 'events.jsonl')
  const checkpointPath = path.join(unitDir, 'checkpoint.json')
  const checkpointTmpPath = path.join(unitDir, 'checkpoint.json.tmp')

  // attemptIngressMap: seq -> { state: 'IN_FLIGHT'|'DURABLE', canonicalKey, finalState, settledEventSha256, waiters: [] }
  const attemptIngressMap = new Map()
  const requestIdToSeq = new Map()
  for (const [seq, meta] of trackedAttempts.entries()) {
    requestIdToSeq.set(meta.requestId, seq)
  }

  let persistenceAborted = false
  let persistenceInFlight = false
  let canReleaseLock = false
  let ledgerClosed = false
  let durabilityState = 'INIT' // PRE_RENAME_FAILURE (P1) | POST_RENAME_DURABILITY_UNCONFIRMED (P2) | S10_DURABILITY_CONFIRMED (P3)
  let persistChain = Promise.resolve()
  const externalAnomalies = []
  const settledSeqs = new Set()

  function validateFrameIdentity(frame) {
    if (!frame || typeof frame !== 'object' || frame.op !== 'LATE_CLEANUP_RESULT') {
      return { ok: false, reason: 'INVALID_FRAME_SCHEMA' }
    }
    if (!trackedAttempts.has(frame.attemptSequence)) {
      return { ok: false, reason: 'UNTRACKED_ATTEMPT_SEQUENCE' }
    }
    if (!requestIdToSeq.has(frame.requestId)) {
      return { ok: false, reason: 'UNKNOWN_REQUEST_ID' }
    }
    const boundSeqForReqId = requestIdToSeq.get(frame.requestId)
    if (boundSeqForReqId !== frame.attemptSequence) {
      return { ok: false, reason: 'REQUEST_ID_REUSED_ACROSS_ATTEMPTS' }
    }
    const binding = trackedAttempts.get(frame.attemptSequence)
    if (binding.requestId !== frame.requestId) {
      return { ok: false, reason: 'REQUEST_ID_MISMATCH' }
    }
    // 3-way originRequestSha256 check against disk request-<n>.json
    let diskRaw
    try {
      diskRaw = fs.readFileSync(binding.requestFile)
    } catch {
      return { ok: false, reason: 'ORIGIN_REQUEST_FILE_MISSING' }
    }
    const diskSha = sha256Hex(diskRaw)
    if (diskSha !== binding.originRequestSha256 || frame.originRequestSha256 !== binding.originRequestSha256) {
      return { ok: false, reason: 'ORIGIN_REQUEST_HASH_MISMATCH' }
    }
    return { ok: true, reason: null }
  }

  function receiveNote(noteFrame) {
    if (ledgerClosed) {
      externalAnomalies.push({ reason: 'LEDGER_ALREADY_CLOSED', noteFrame })
      return { ok: false, reason: 'LEDGER_ALREADY_CLOSED' }
    }
    if (persistenceAborted) {
      return { ok: false, reason: 'PERSISTENCE_ABORTED' }
    }
    const seq = noteFrame?.attemptSequence
    const ing = attemptIngressMap.get(seq)
    if (!ing || ing.state !== 'DURABLE' || ing.finalState !== 'LATE_UNKNOWN') {
      return { ok: false, reason: 'NOTE_ONLY_ALLOWED_FOR_DURABLE_UNKNOWN' }
    }
    return { ok: true, reason: null }
  }

  /**
   * S04 -> S13 with synchronous ingress conflict detection (closes S08 race) and 2,000 ms budget.
   */
  function receiveTerminal(frame) {
    const tRecvNs = clockFn()
    const tSettleDeadlineNs = tRecvNs + T_SETTLE_NS

    const idCheck = validateFrameIdentity(frame)
    if (!idCheck.ok) {
      if (!ledgerClosed) {
        persistenceAborted = true
        canReleaseLock = false
        onAbortBroker(idCheck.reason)
      } else {
        externalAnomalies.push({ reason: idCheck.reason, seq: frame?.attemptSequence })
      }
      return Promise.resolve({ ok: false, reason: idCheck.reason, ackSent: false })
    }

    const seq = frame.attemptSequence
    const cKey = canonicalPayloadKey(frame)
    const existing = attemptIngressMap.get(seq)

    if (existing) {
      if (existing.canonicalKey !== cKey) {
        const reason = existing.finalState === frame.finalState
          ? 'CONFLICTING_LATE_TERMINAL_METADATA'
          : 'CONFLICTING_LATE_TERMINAL'
        if (!ledgerClosed) {
          persistenceAborted = true
          canReleaseLock = false
          durabilityState = 'PRE_RENAME_FAILURE'
          onAbortBroker(reason)
        } else {
          externalAnomalies.push({ reason, seq })
        }
        return Promise.resolve({ ok: false, reason, ackSent: false })
      }
      if (existing.state === 'DURABLE') {
        // #1a, #10, #11: Idempotent read-only re-ACK without appending or reopening ledger
        onSendAck({
          op: 'LATE_CLEANUP_ACK',
          attemptSequence: seq,
          requestId: frame.requestId,
          finalState: existing.finalState,
          settledEventSha256: existing.settledEventSha256,
          ledgerClosed,
        })
        return Promise.resolve({ ok: true, idempotent: true, ackSent: true, ledgerClosed })
      }
      // #8, #9: Coalesce duplicate arriving while IN_FLIGHT (0 ACK until S10 confirmed!)
      return new Promise((resolve) => {
        existing.waiters.push(resolve)
      })
    }

    if (ledgerClosed) {
      externalAnomalies.push({ reason: 'LEDGER_ALREADY_CLOSED', seq })
      return Promise.resolve({ ok: false, reason: 'LEDGER_ALREADY_CLOSED', ackSent: false })
    }

    const entry = {
      state: 'IN_FLIGHT',
      canonicalKey: cKey,
      finalState: frame.finalState,
      settledEventSha256: null,
      waiters: [],
    }
    attemptIngressMap.set(seq, entry)

    const job = persistChain.then(async () => {
      persistenceInFlight = true
      const finishCoalesced = (res) => {
        const ws = entry.waiters.splice(0)
        for (const w of ws) w(res)
        return res
      }
      try {
        if (persistenceAborted || clockFn() >= tSettleDeadlineNs) {
          persistenceAborted = true
          canReleaseLock = false
          durabilityState = 'PRE_RENAME_FAILURE'
          onAbortBroker('SETTLE_TIMEOUT_PRE_RENAME')
          return finishCoalesced({ ok: false, reason: 'PRE_RENAME_FAILURE', ackSent: false })
        }

        // S07-S08: Append & fsync events.jsonl
        const eventRow = JSON.stringify({
          op: 'LATE_CLEANUP_RESULT',
          attemptSequence: seq,
          requestId: frame.requestId,
          originRequestSha256: frame.originRequestSha256,
          finalState: frame.finalState,
          cancelMs: frame.cancelMs,
        }) + '\n'
        const eventSha = sha256Hex(Buffer.from(eventRow, 'utf8'))

        const evFh = await fsp.open(eventsPath, 'a')
        try {
          await evFh.write(eventRow, null, 'utf8')
          await evFh.sync()
        } finally {
          await evFh.close()
        }

        // Re-check before irreversible S09 rename! (Closes S08 conflict race)
        if (persistenceAborted || clockFn() >= tSettleDeadlineNs) {
          persistenceAborted = true
          canReleaseLock = false
          durabilityState = 'PRE_RENAME_FAILURE'
          onAbortBroker('SETTLE_ABORTED_BEFORE_RENAME')
          return finishCoalesced({ ok: false, reason: 'PRE_RENAME_FAILURE', ackSent: false })
        }

        // S09: Write & fsync checkpoint.json.tmp, then atomic fs.promises.rename
        const nextSettled = new Set(settledSeqs)
        nextSettled.add(seq)
        const willClose = nextSettled.size === trackedAttempts.size
        const cpPayload = JSON.stringify({
          settledAttempts: Array.from(nextSettled).sort((a, b) => a - b),
          lastEventSha256: eventSha,
          ledgerClosed: willClose,
        }) + '\n'
        const cpDigest = sha256Hex(Buffer.from(cpPayload, 'utf8'))

        const tmpFh = await fsp.open(checkpointTmpPath, 'w')
        try {
          await tmpFh.write(cpPayload, null, 'utf8')
          await tmpFh.sync()
        } finally {
          await tmpFh.close()
        }

        if (persistenceAborted || clockFn() >= tSettleDeadlineNs) {
          persistenceAborted = true
          canReleaseLock = false
          durabilityState = 'PRE_RENAME_FAILURE'
          onAbortBroker('SETTLE_ABORTED_BEFORE_RENAME')
          return finishCoalesced({ ok: false, reason: 'PRE_RENAME_FAILURE', ackSent: false })
        }

        await fsp.rename(checkpointTmpPath, checkpointPath)

        // S10: Windows NTFS post-rename verification (same-volume + read-back digest match)
        let s10Ok = false
        try {
          if (confirmPostRenameHook) {
            await confirmPostRenameHook()
          }
          if (!persistenceAborted && clockFn() < tSettleDeadlineNs) {
            const readBack = await fsp.readFile(checkpointPath)
            s10Ok = (sha256Hex(readBack) === cpDigest)
          }
        } catch {
          s10Ok = false
        }

        if (!s10Ok || persistenceAborted || clockFn() >= tSettleDeadlineNs) {
          // P2: POST_RENAME_DURABILITY_UNCONFIRMED — 0 ACK, 0 speculative overwrite, hold active.json!
          persistenceAborted = true
          canReleaseLock = false
          durabilityState = 'POST_RENAME_DURABILITY_UNCONFIRMED'
          onAbortBroker('POST_RENAME_DURABILITY_UNCONFIRMED')
          return finishCoalesced({ ok: false, reason: 'POST_RENAME_DURABILITY_UNCONFIRMED', ackSent: false })
        }

        // P3: S10_DURABILITY_CONFIRMED
        durabilityState = 'S10_DURABILITY_CONFIRMED'
        settledSeqs.add(seq)
        entry.state = 'DURABLE'
        entry.settledEventSha256 = eventSha
        if (willClose) {
          ledgerClosed = true
          canReleaseLock = true
        }

        // S11: Send ACK
        onSendAck({
          op: 'LATE_CLEANUP_ACK',
          attemptSequence: seq,
          requestId: frame.requestId,
          finalState: frame.finalState,
          settledEventSha256: eventSha,
          ledgerClosed,
        })
        return finishCoalesced({ ok: true, durabilityState, ackSent: true, ledgerClosed })
      } finally {
        persistenceInFlight = false
      }
    })
    persistChain = job.catch(() => {})
    return job
  }

  return {
    receiveTerminal,
    receiveNote,
    getState: () => ({
      persistenceAborted,
      persistenceInFlight,
      canReleaseLock,
      ledgerClosed,
      durabilityState,
      settledCount: settledSeqs.size,
      externalAnomalies,
    }),
  }
}

/**
 * C1-A inspect() (separate from 106/koordinator.mjs so 106 stays 0 bytes modified).
 * Checks active.recovery.lock, active.json, recovery-audit.jsonl HELD_PERMANENT, and P2/C11 states.
 */
export function inspectC1A(destDir, unitId) {
  if (fs.existsSync(path.join(destDir, RECOVERY_LOCK_NAME))) {
    return { status: 'TERKUNCI', reason: 'RECOVERY_IN_PROGRESS', autoResumeAllowed: false }
  }
  const audit = readHeldPermanentUnits(destDir)
  if (!audit.ok) {
    return { status: 'TERKUNCI', reason: audit.reason, autoResumeAllowed: false }
  }

  const activeExists = fs.existsSync(path.join(destDir, ACTIVE_LOCK_NAME))
  const unitDir = path.join(destDir, unitId)
  const cpPath = path.join(unitDir, 'checkpoint.json')
  const tmpPath = path.join(unitDir, 'checkpoint.json.tmp')

  if (activeExists) {
    if (fs.existsSync(cpPath)) {
      try {
        const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'))
        if (cp.ledgerClosed === true) {
          return {
            status: 'LOCKED_POST_RENAME_REQUIRES_MANUAL_AUDIT',
            diskCheckpointVisibleClosed: true,
            s10DurabilityProvenFromDisk: false,
            autoResumeAllowed: false,
          }
        }
      } catch {
        return { status: 'OPEN_RECONCILIATION_REQUIRED', autoResumeAllowed: false }
      }
    }
    return { status: 'OPEN_RECONCILIATION_REQUIRED', autoResumeAllowed: false }
  }

  // Even after active.json is unlinked, HELD_PERMANENT in recovery-audit.jsonl blocks resume! (K2)
  if (audit.heldUnits.has(unitId)) {
    return { status: 'HELD_PERMANENT', reason: 'RECOVERY_AUDIT_HELD_PERMANENT', autoResumeAllowed: false }
  }
  if (fs.existsSync(tmpPath)) {
    return { status: 'LEDGER_RECONCILIATION_REQUIRED', reason: 'ORPHAN_CHECKPOINT_TMP', autoResumeAllowed: false }
  }
  if (fs.existsSync(cpPath)) {
    const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'))
    if (cp.ledgerClosed === true) {
      return { status: 'UNIT_TERTAHAN', ledgerClosed: true, autoResumeAllowed: false }
    }
    return { status: 'LEDGER_RECONCILIATION_REQUIRED', ledgerClosed: false, autoResumeAllowed: false }
  }
  return { status: 'PRE_H0_INITIALIZATION_INCOMPLETE', autoResumeAllowed: false }
}
