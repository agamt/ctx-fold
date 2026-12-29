// C1-A Windows — Ownership Lock, Manual Recovery & Anchor Integrity (119 §5.5, 121 §1, K1-K5, M1)
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const RECOVERY_LOCK_NAME = 'active.recovery.lock'
export const ACTIVE_LOCK_NAME = 'active.json'
export const RECOVERY_AUDIT_NAME = 'recovery-audit.jsonl'

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex')
}

/**
 * M1: Verifies .authority.json is a regular file (no symlink) and every parent directory
 * from anchorDir up to stateRoot (inclusive) is a real directory without symlinks.
 */
export function verifyAuthorityAnchorNoSymlink(stateRoot, anchorPath) {
  const absRoot = path.resolve(stateRoot)
  const absAnchor = path.resolve(anchorPath)
  if (!absAnchor.startsWith(absRoot + path.sep) && absAnchor !== absRoot) {
    return { ok: false, reason: 'ANCHOR_OUTSIDE_STATE_ROOT' }
  }
  let stAnchor
  try {
    stAnchor = fs.lstatSync(absAnchor)
  } catch {
    return { ok: false, reason: 'ANCHOR_MISSING_OR_UNREADABLE' }
  }
  if (stAnchor.isSymbolicLink() || !stAnchor.isFile()) {
    return { ok: false, reason: 'ANCHOR_NOT_REGULAR_FILE_OR_SYMLINK' }
  }

  let cur = path.dirname(absAnchor)
  while (true) {
    let stDir
    try {
      stDir = fs.lstatSync(cur)
    } catch {
      return { ok: false, reason: 'ANCESTOR_DIR_UNREADABLE' }
    }
    if (stDir.isSymbolicLink() || !stDir.isDirectory()) {
      return { ok: false, reason: 'ANCESTOR_DIR_SYMLINK_OR_INVALID' }
    }
    if (cur === absRoot) break
    const parent = path.dirname(cur)
    if (parent === cur) return { ok: false, reason: 'STATE_ROOT_NOT_ANCESTOR' }
    cur = parent
  }
  return { ok: true, reason: null }
}

function readSnapshotIdentity(filePath) {
  const st1 = fs.lstatSync(filePath, { bigint: true })
  if (st1.isSymbolicLink() || !st1.isFile()) throw new Error('LOCK_FILE_NOT_REGULAR_OR_SYMLINK')
  const raw1 = fs.readFileSync(filePath)
  const st2 = fs.lstatSync(filePath, { bigint: true })
  const raw2 = fs.readFileSync(filePath)
  if (
    st1.dev !== st2.dev ||
    st1.ino !== st2.ino ||
    st1.birthtimeNs !== st2.birthtimeNs ||
    !raw1.equals(raw2)
  ) {
    throw new Error('LOCK_SNAPSHOT_SHIFTED')
  }
  const parsed = JSON.parse(raw1.toString('utf8'))
  return {
    dev: st1.dev,
    ino: st1.ino,
    birthtimeNs: st1.birthtimeNs,
    rawSha256: sha256Hex(raw1),
    meta: parsed,
  }
}

/**
 * 121 §1.1: Single-owner short exclusive lock around every ownership change.
 * Single finally path; EEXIST rejects without unlink; never unlinks if identity changed.
 */
export function perubahanPemilik(destDir, holderInfo, operationFn) {
  const lockPath = path.join(destDir, RECOVERY_LOCK_NAME)
  const nonce = crypto.randomBytes(16).toString('hex')
  let fd = null
  try {
    fd = fs.openSync(lockPath, 'wx')
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { ok: false, reason: 'RECOVERY_IN_PROGRESS', releaseOk: true, result: null }
    }
    return { ok: false, reason: 'RECOVERY_LOCK_CREATE_FAILED', releaseOk: true, result: null }
  }

  let amanDilepas = false
  let expectedId = null
  let opOk = false
  let opResult = null
  let opError = null
  let ioUncertain = false

  try {
    const payload = JSON.stringify({
      nonce,
      pid: holderInfo?.pid ?? process.pid,
      role: holderInfo?.role ?? 'unknown',
      utc: new Date().toISOString(),
    }) + '\n'
    fs.writeSync(fd, payload, 0, 'utf8')
    fs.fsyncSync(fd)
    const fhStat = fs.fstatSync(fd, { bigint: true })
    const dirStat = fs.lstatSync(lockPath, { bigint: true })
    if (dirStat.isSymbolicLink() || fhStat.ino !== dirStat.ino || fhStat.dev !== dirStat.dev) {
      throw new Error('RECOVERY_LOCK_IDENTITY_MISMATCH')
    }
    const content = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    if (content.nonce !== nonce) throw new Error('RECOVERY_LOCK_NONCE_MISMATCH')
    expectedId = { dev: fhStat.dev, ino: fhStat.ino, nonce }
    amanDilepas = true

    opResult = operationFn({ lockPath, nonce })
    opOk = true
  } catch (err) {
    opError = err?.code || err?.message || 'OPERATION_FAILED'
    if (err && err.ioUncertain) ioUncertain = true
  } finally {
    let releaseOk = false
    try {
      if (fd !== null) {
        fs.closeSync(fd)
        fd = null
      }
    } catch {
      ioUncertain = true
    }

    if (amanDilepas && !ioUncertain && expectedId !== null) {
      try {
        const curStat = fs.lstatSync(lockPath, { bigint: true })
        const curContent = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (
          !curStat.isSymbolicLink() &&
          curStat.dev === expectedId.dev &&
          curStat.ino === expectedId.ino &&
          curContent.nonce === expectedId.nonce
        ) {
          fs.unlinkSync(lockPath)
          releaseOk = true
        }
      } catch {
        releaseOk = false
      }
    }

    if (!releaseOk) {
      return {
        ok: false,
        reason: opOk ? 'RECOVERY_GUARD_UNCERTAIN' : opError,
        releaseOk: false,
        releaseReason: 'RECOVERY_GUARD_UNCERTAIN',
        result: opResult,
      }
    }
  }

  return {
    ok: opOk,
    reason: opOk ? null : opError,
    releaseOk: true,
    result: opResult,
  }
}

export function readHeldPermanentUnits(destDir) {
  const auditPath = path.join(destDir, RECOVERY_AUDIT_NAME)
  if (!fs.existsSync(auditPath)) return { ok: true, heldUnits: new Set(), records: [] }
  try {
    const raw = fs.readFileSync(auditPath, 'utf8').trim()
    if (!raw) return { ok: true, heldUnits: new Set(), records: [] }
    const records = raw.split(/\r?\n/).map((line) => JSON.parse(line))
    const heldUnits = new Set()
    for (const r of records) {
      if (r.decision === 'HELD_PERMANENT' && typeof r.unitId === 'string') {
        heldUnits.add(r.unitId)
      }
    }
    return { ok: true, heldUnits, records }
  } catch {
    return { ok: false, reason: 'RECOVERY_AUDIT_UNREADABLE', heldUnits: new Set(), records: [] }
  }
}

/**
 * 121 §1.2: Serialized manual recovery.
 * - Verifies expectedOwnerToken privately (never writes raw token to audit/errors).
 * - Verifies both owner PID+startTime and broker PID+startTime are dead.
 * - Appends HELD_PERMANENT with ownerTokenSha256 and fsyncs BEFORE unlinking active.json.
 */
export function manualRecoverActiveLock({
  destDir,
  unitId,
  expectedOwnerToken,
  evidenceClassification = 'MANUAL_RECOVERY_HELD',
  isProcessDead = () => false,
  injectAuditWriteFailure = false,
}) {
  if (typeof expectedOwnerToken !== 'string' || expectedOwnerToken.length < 8) {
    return { ok: false, reason: 'INVALID_EXPECTED_OWNER_TOKEN' }
  }
  const activePath = path.join(destDir, ACTIVE_LOCK_NAME)
  const auditPath = path.join(destDir, RECOVERY_AUDIT_NAME)

  return perubahanPemilik(destDir, { role: 'manual-recovery' }, () => {
    if (!fs.existsSync(activePath)) {
      const e = new Error('ACTIVE_LOCK_NOT_FOUND'); e.code = 'ACTIVE_LOCK_NOT_FOUND'; throw e
    }
    const snap1 = readSnapshotIdentity(activePath)
    const m = snap1.meta
    if (m.ownerToken !== expectedOwnerToken) {
      const e = new Error('OWNER_TOKEN_MISMATCH'); e.code = 'OWNER_TOKEN_MISMATCH'; throw e
    }
    const ownerDead = isProcessDead(m.pid, m.processStartTime)
    const brokerDead = (m.brokerPid == null) ? true : isProcessDead(m.brokerPid, m.brokerStartTime)
    if (ownerDead !== true || brokerDead !== true) {
      const e = new Error('OWNER_OR_BROKER_ALIVE_OR_AMBIGUOUS'); e.code = 'OWNER_OR_BROKER_ALIVE_OR_AMBIGUOUS'; throw e
    }

    const auditRecord = {
      recoveryId: crypto.randomBytes(12).toString('hex'),
      unitId,
      decision: 'HELD_PERMANENT',
      intent: 'UNLINK_ACTIVE_LOCK_INTENDED',
      evidenceClassification,
      ownerTokenSha256: sha256Hex(m.ownerToken),
      utc: new Date().toISOString(),
    }
    if (injectAuditWriteFailure) {
      const e = new Error('RECOVERY_AUDIT_WRITE_FAILED'); e.code = 'RECOVERY_AUDIT_WRITE_FAILED'; throw e
    }
    const fd = fs.openSync(auditPath, 'a')
    try {
      fs.writeSync(fd, JSON.stringify(auditRecord) + '\n', null, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }

    // Re-verify snapshot and process liveness immediately before unlink
    const snap2 = readSnapshotIdentity(activePath)
    if (
      snap2.dev !== snap1.dev ||
      snap2.ino !== snap1.ino ||
      snap2.birthtimeNs !== snap1.birthtimeNs ||
      snap2.rawSha256 !== snap1.rawSha256
    ) {
      const e = new Error('ACTIVE_LOCK_CHANGED_BEFORE_UNLINK'); e.code = 'ACTIVE_LOCK_CHANGED_BEFORE_UNLINK'; throw e
    }
    if (isProcessDead(m.pid, m.processStartTime) !== true) {
      const e = new Error('OWNER_ALIVE_BEFORE_UNLINK'); e.code = 'OWNER_ALIVE_BEFORE_UNLINK'; throw e
    }
    fs.unlinkSync(activePath)
    return { unlinked: true, auditRecord }
  })
}
