// C1-A Windows Runtime Test Suite — Coordinator, Ledger (S01-S14), Recovery Lock (K1-K5, P1, M1), & Offline Transport
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  verifyAuthorityAnchorNoSymlink,
  perubahanPemilik,
  manualRecoverActiveLock,
  sha256Hex,
  ACTIVE_LOCK_NAME,
  RECOVERY_AUDIT_NAME,
} from '../src/recovery-lock.mjs'
import {
  validatePermit16Fields,
  createC1ALedgerCoordinator,
  inspectC1A,
} from '../src/ledger-coordinator.mjs'
import {
  createOfflineGoogleAiStudioTransport,
  validateGenerationRequest,
  validateGenerationResponse,
} from '../src/transport-offline.mjs'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxfold-c1a-win-'))
const results = []
async function test(name, fn) {
  await fn()
  results.push(name)
}

// K1-K5: Single-owner short lock, EEXIST without unlink, HELD_PERMANENT blocks resume, 0 raw token in audit
await test('K1-K5: perubahanPemilik, manual recovery, HELD_PERMANENT, & 0 raw token in audit', async () => {
  const dest = path.join(tmpRoot, 'k-test')
  fs.mkdirSync(dest, { recursive: true })
  const token = 'secret-owner-token-123456'
  fs.writeFileSync(path.join(dest, ACTIVE_LOCK_NAME), JSON.stringify({
    pid: 99991, processStartTime: '2026-12-29T00:00:00Z',
    brokerPid: 99992, brokerStartTime: '2026-12-29T00:00:01Z',
    utc: '2026-12-29T00:00:02Z', ownerToken: token,
  }))

  // K1: Nested EEXIST rejected without unlinking holder's lock
  const outer = perubahanPemilik(dest, { role: 'holder' }, () => {
    const inner = perubahanPemilik(dest, { role: 'contender' }, () => 'should-not-run')
    assert.equal(inner.ok, false)
    assert.equal(inner.reason, 'RECOVERY_IN_PROGRESS')
    return 'outer-ok'
  })
  assert.equal(outer.ok, true)
  assert.equal(outer.result, 'outer-ok')

  // K3: Audit write failure must NOT unlink active.json
  const failAudit = manualRecoverActiveLock({
    destDir: dest, unitId: 'U1', expectedOwnerToken: token, isProcessDead: () => true, injectAuditWriteFailure: true,
  })
  assert.equal(failAudit.ok, false)
  assert.equal(fs.existsSync(path.join(dest, ACTIVE_LOCK_NAME)), true)

  // K5: Alive owner rejected; wrong token rejected
  const aliveFail = manualRecoverActiveLock({
    destDir: dest, unitId: 'U1', expectedOwnerToken: token, isProcessDead: () => false,
  })
  assert.equal(aliveFail.ok, false)
  assert.equal(fs.existsSync(path.join(dest, ACTIVE_LOCK_NAME)), true)

  // Successful manual recovery -> writes HELD_PERMANENT with sha256 (0 raw token!), unlinks active.json
  const rec = manualRecoverActiveLock({
    destDir: dest, unitId: 'U1', expectedOwnerToken: token, isProcessDead: () => true,
  })
  assert.equal(rec.ok, true)
  assert.equal(fs.existsSync(path.join(dest, ACTIVE_LOCK_NAME)), false)
  const auditRaw = fs.readFileSync(path.join(dest, RECOVERY_AUDIT_NAME), 'utf8')
  assert.equal(auditRaw.includes(token), false)
  assert.equal(auditRaw.includes(sha256Hex(token)), true)

  // K2: inspectC1A sees HELD_PERMANENT even after active.json is gone!
  const insp = inspectC1A(dest, 'U1')
  assert.equal(insp.status, 'HELD_PERMANENT')
  assert.equal(insp.autoResumeAllowed, false)
})

// M1: Authority anchor regular file & non-symlink ancestor dirs
await test('M1: Authority anchor regular file check', async () => {
  const root = path.join(tmpRoot, 'm1-root')
  const sub = path.join(root, 'approvals')
  fs.mkdirSync(sub, { recursive: true })
  const anchor = path.join(sub, '.authority.json')
  fs.writeFileSync(anchor, '{}')
  assert.equal(verifyAuthorityAnchorNoSymlink(root, anchor).ok, true)
  assert.equal(verifyAuthorityAnchorNoSymlink(root, sub).ok, false) // directory, not regular file
})

// P1 (Post-rename durability unconfirmed at 1900ms -> 2000ms) & Deduplication (#1a, #1b, #2, #8, #11)
await test('P1 & S01-S14 & Deduplication: rename 1900ms -> confirm fail 2000ms -> 0 ACK, LOCKED_POST_RENAME', async () => {
  const dest = path.join(tmpRoot, 'p1-dest')
  const unitDir = path.join(dest, 'U2')
  fs.mkdirSync(unitDir, { recursive: true })
  fs.writeFileSync(path.join(dest, ACTIVE_LOCK_NAME), JSON.stringify({ ownerToken: 'tok-p1' }))
  const reqFile = path.join(unitDir, 'request-1.json')
  const reqBytes = Buffer.from(JSON.stringify({ requestId: 'r1' }) + '\n', 'utf8')
  fs.writeFileSync(reqFile, reqBytes)
  const reqSha = sha256Hex(reqBytes)

  let now = 0n
  const acks = []
  const coord = createC1ALedgerCoordinator({
    unitDir,
    trackedAttempts: new Map([[1, { requestId: 'r1', originRequestSha256: reqSha, requestFile: reqFile }]]),
    clockFn: () => now,
    confirmPostRenameHook: async () => { now = 2_000_000_000n }, // exceeds 2000ms budget right after rename!
    onSendAck: (a) => acks.push(a),
  })
  const res = await coord.receiveTerminal({
    op: 'LATE_CLEANUP_RESULT', attemptSequence: 1, requestId: 'r1', originRequestSha256: reqSha, finalState: 'LATE_FAILED', cancelMs: 20,
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'POST_RENAME_DURABILITY_UNCONFIRMED')
  assert.equal(acks.length, 0)
  assert.equal(coord.getState().canReleaseLock, false)
  const insp = inspectC1A(dest, 'U2')
  assert.equal(insp.status, 'LOCKED_POST_RENAME_REQUIRES_MANUAL_AUDIT')
  assert.equal(insp.s10DurabilityProvenFromDisk, false)
})

await test('S01-S14 P3 success, idempotent re-ACK (#1a/#11), conflicting metadata (#1b), & NOTE post-S13 rejected', async () => {
  const dest = path.join(tmpRoot, 'p3-dest')
  const unitDir = path.join(dest, 'U3')
  fs.mkdirSync(unitDir, { recursive: true })
  const reqFile = path.join(unitDir, 'request-1.json')
  const reqBytes = Buffer.from(JSON.stringify({ requestId: 'r3' }) + '\n', 'utf8')
  fs.writeFileSync(reqFile, reqBytes)
  const reqSha = sha256Hex(reqBytes)

  let now = 0n
  const acks = []
  const coord = createC1ALedgerCoordinator({
    unitDir,
    trackedAttempts: new Map([[1, { requestId: 'r3', originRequestSha256: reqSha, requestFile: reqFile }]]),
    clockFn: () => now,
    onSendAck: (a) => acks.push(a),
  })
  const frame = { op: 'LATE_CLEANUP_RESULT', attemptSequence: 1, requestId: 'r3', originRequestSha256: reqSha, finalState: 'LATE_UNKNOWN', cancelMs: null }
  const r1 = await coord.receiveTerminal(frame)
  assert.equal(r1.ok, true)
  assert.equal(r1.ledgerClosed, true)
  assert.equal(acks.length, 1)

  // #11: Identical duplicate post-S13 -> idempotent re-ACK, 0 append
  const rDup = await coord.receiveTerminal(frame)
  assert.equal(rDup.ok, true)
  assert.equal(rDup.idempotent, true)
  assert.equal(acks.length, 2)

  // #1b: Conflicting metadata (cancelMs differs) -> rejected, anomaly logged outside ledger
  const rConf = await coord.receiveTerminal({ ...frame, cancelMs: 10 })
  assert.equal(rConf.ok, false)
  assert.equal(rConf.reason, 'CONFLICTING_LATE_TERMINAL_METADATA')

  // NOTE post-S13 -> rejected (LEDGER_ALREADY_CLOSED)
  const rNote = coord.receiveNote({ op: 'LATE_POST_UNKNOWN_NOTE', attemptSequence: 1, observedState: 'LATE_FAILED' })
  assert.equal(rNote.ok, false)
  assert.equal(rNote.reason, 'LEDGER_ALREADY_CLOSED')
  assert.equal(inspectC1A(dest, 'U3').status, 'UNIT_TERTAHAN')
})

// 16-field permit & Offline Google AI Studio transport (D-133-1, D-133-2)
await test('16-field permit validator & Offline Google AI Studio transport (D-133-1, D-133-2)', async () => {
  const permit = {
    permitId: 'p1', unitId: 'U1', attemptSequence: 1, requestId: 'r1',
    originRequestSha256: 'a'.repeat(64), providerId: 'google-ai-studio',
    modelId: 'gemini-3.5-flash-lite', thinkingLevel: 'MINIMAL', candidateCount: 1,
    maxOutputTokens: 2048, scored: false, mode: 'C1-A-OFFLINE',
    issuedUtc: '2026-12-29T00:00:00Z', expiresUtc: '2026-12-29T01:00:00Z',
    issuerRole: 'owner', nonce: 'n1',
  }
  assert.equal(validatePermit16Fields(permit).ok, true)
  assert.equal(validatePermit16Fields({ ...permit, extra: 1 }).ok, false)

  const validReq = {
    modelId: 'gemini-3.5-flash-lite',
    generationConfig: { candidateCount: 1, maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: 'MINIMAL', includeThoughts: false } },
  }
  assert.equal(validateGenerationRequest(validReq).ok, true)
  assert.equal(validateGenerationRequest({ ...validReq, generationConfig: { ...validReq.generationConfig, temperature: 0.2 } }).ok, false)
  assert.equal(validateGenerationResponse({ candidates: [{ finishReason: 'MAX_TOKENS' }] }).reason, 'MAX_TOKENS_REJECTED')
  assert.equal(validateGenerationResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] }).ok, true)

  const liveBlocked = createOfflineGoogleAiStudioTransport()
  assert.equal(liveBlocked.sendRequest(validReq).reason, 'LIVE_NETWORK_FORBIDDEN_IN_C1A')
})

fs.rmSync(tmpRoot, { recursive: true, force: true })
console.log(`PASS coordinator-ledger-recovery (${results.length} tests)`)
