// C1-A Windows — Strict ETW Buffer Parser, Request Auditor & Provider Verifier (125-133 + A134-01)
export const SIZEOF_GUID_INFO = 8n
export const SIZEOF_INSTANCE_INFO = 16n
export const SIZEOF_ENABLE_INFO = 32n
export const U32_MAX = 0xFFFFFFFFn
export const U64_MAX = 0xFFFFFFFFFFFFFFFFn
export const MAX_ETW_ENUM_RETRIES = 8
export const MAX_ETW_QUERY_BYTES = 16_777_216n

export const TRACE_PROVIDER_FLAG_LEGACY = 0x00000001
export const TRACE_PROVIDER_FLAG_PRE_ENABLE = 0x00000002

export const ALLOWED_ENABLE_PROPERTY_MASK = 0x00000000
export const FLAG_IGNORE_KW0 = 0x00000010
export const FLAG_PROVIDER_GROUP = 0x00000020
export const FLAG_EXCLUDE_INPRIVATE = 0x00000200
export const ENABLE_TRACE_PARAMETERS_VERSION_2 = 2

export const ERROR_SUCCESS = 0
export const ERROR_INSUFFICIENT_BUFFER = 122
export const ERROR_MORE_DATA = 234
export const ERROR_WMI_GUID_NOT_FOUND = 4200

// Closed literal allowlist of parser reasons (125 §2.2 + 133 §3 + A134-01)
export const ALLOWED_PARSER_REASONS = Object.freeze(new Set([
  'ZERO_INSTANCES',
  'ETW_ENUM_RETRY_LIMIT',
  'ETW_ENUM_BUFFER_SIZE_INVALID',
  'PROVIDER_NOT_REGISTERED', // A134-01 (125 L210)
  'ETW_ENUM_THREW', // A134-01 (131 L141)
  'ETW_ENUM_FAILED',
  'ETW_LAYOUT_COUNT_MISMATCH',
  'ETW_LAYOUT_ENABLE_ARRAY_TRUNCATED',
  'ETW_LAYOUT_INCONSISTENT_ZERO_COUNT',
  'ETW_LAYOUT_INSTANCE_TRUNCATED',
  'ETW_LAYOUT_NEXT_BLOCK_OUT_OF_BOUNDS',
  'ETW_LAYOUT_OVERLAP_OR_NO_PROGRESS',
  'ETW_LAYOUT_PREMATURE_CHAIN_END',
  'ETW_LAYOUT_RETURNED_EXCEEDS_ALLOC',
  'ETW_LAYOUT_TRAILING_NEXT_OFFSET',
  'ETW_LAYOUT_TRUNCATED_HEADER',
  'PROVIDER_ONLY_PRE_ENABLED',
]))

export function isValidU64(v) {
  return typeof v === 'bigint' && v >= 0n && v <= U64_MAX
}

export function isValidEtwLevel(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 255
}

export function validateEnableProperty(prop) {
  if (typeof prop !== 'number' || !Number.isInteger(prop) || prop < 0) {
    return { ok: false, reason: 'ENABLE_PROPERTY_UNAPPROVED_BIT' }
  }
  if ((prop & FLAG_IGNORE_KW0) !== 0) return { ok: false, reason: 'ENABLE_PROPERTY_FILTERING_IGNORE_KEYWORD_0' }
  if ((prop & FLAG_EXCLUDE_INPRIVATE) !== 0) return { ok: false, reason: 'ENABLE_PROPERTY_FILTERING_EXCLUDE_INPRIVATE' }
  if ((prop & FLAG_PROVIDER_GROUP) !== 0) return { ok: false, reason: 'ENABLE_PROPERTY_UNAPPROVED_PROVIDER_GROUP' }
  if ((prop & ~ALLOWED_ENABLE_PROPERTY_MASK) !== 0) return { ok: false, reason: 'ENABLE_PROPERTY_UNAPPROVED_BIT' }
  return { ok: true, reason: null }
}

export function evaluateRequiredEvents(requiredEvents, level, matchAny, matchAll, enableProperty, isLegacy, allowLegacy) {
  const reasons = []
  let levelOk = true
  let keywordOk = true
  let eventsOk = true

  if (!Array.isArray(requiredEvents) || requiredEvents.length === 0) {
    return { ok: false, levelOk: false, keywordOk: false, eventsOk: false, reasons: ['REQ_REQUIRED_EVENTS_EMPTY'] }
  }
  if (isLegacy && !allowLegacy) {
    return { ok: false, levelOk: false, keywordOk: false, eventsOk: false, reasons: ['UNSUPPORTED_LEGACY_PROVIDER'] }
  }
  if (!isValidU64(matchAll) || matchAll !== 0n) {
    keywordOk = false; eventsOk = false; reasons.push('MATCH_ALL_MUST_BE_ZERO')
  }
  if (!isValidU64(matchAny)) {
    keywordOk = false; eventsOk = false; reasons.push('MATCH_ANY_INVALID')
  }
  if (isLegacy && isValidU64(matchAny) && matchAny > U32_MAX) {
    keywordOk = false; eventsOk = false; reasons.push('LEGACY_KEYWORD_EXCEEDS_32BIT')
  }

  const effAny = (!isLegacy && matchAny === 0n) ? U64_MAX : matchAny
  const ignoreKw0 = (enableProperty & FLAG_IGNORE_KW0) !== 0

  for (const ev of requiredEvents) {
    if (!ev || !isValidEtwLevel(ev.level) || !isValidU64(ev.keyword)) {
      levelOk = false; keywordOk = false; eventsOk = false
      reasons.push('REQUIRED_EVENT_SCHEMA_INVALID')
      continue
    }
    if (isLegacy && ev.keyword > U32_MAX) {
      keywordOk = false; eventsOk = false
      reasons.push('LEGACY_EVENT_KEYWORD_EXCEEDS_32BIT')
    }
    if (!isValidEtwLevel(level) || level < ev.level) {
      levelOk = false; eventsOk = false
      reasons.push('REQUIRED_EVENT_LEVEL_UNCOVERED')
    }
    if (ev.keyword === 0n) {
      if (ignoreKw0) {
        keywordOk = false; eventsOk = false
        reasons.push('REQUIRED_EVENT_KEYWORD_0_IGNORED')
      }
    } else if ((effAny & ev.keyword) === 0n) {
      keywordOk = false; eventsOk = false
      reasons.push('REQUIRED_EVENT_KEYWORD_UNCOVERED')
    }
  }
  const uniq = Array.from(new Set(reasons))
  return { ok: uniq.length === 0, levelOk, keywordOk, eventsOk, reasons: uniq }
}

/**
 * S129-02 + S131-01: Strict boolean legacy check + 32-bit legacy request bound BEFORE EnableTraceEx2.
 */
export function auditEnableTraceEx2Args(enableParams, req) {
  if (!enableParams || enableParams.Version !== ENABLE_TRACE_PARAMETERS_VERSION_2) {
    return { ok: false, noExclusionFilterRequested: false, requestedEnablePropertyApproved: false, reasons: ['ENABLE_PARAMS_INVALID_OR_NULL'] }
  }
  if (enableParams.FilterDescCount !== 0 || enableParams.EnableFilterDesc !== null || enableParams.ControlFlags !== 0) {
    return { ok: false, noExclusionFilterRequested: false, requestedEnablePropertyApproved: false, reasons: ['EXCLUSION_FILTER_OR_CONTROL_FLAG_FORBIDDEN'] }
  }
  const pCheck = validateEnableProperty(enableParams.EnableProperty)
  if (!pCheck.ok) {
    return { ok: false, noExclusionFilterRequested: false, requestedEnablePropertyApproved: false, reasons: [pCheck.reason] }
  }
  if (typeof req.isLegacyProvider !== 'boolean' || typeof req.allowLegacyProvider !== 'boolean') {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['REQ_LEGACY_FLAG_NOT_BOOLEAN'] }
  }
  if (req.isLegacyProvider && !req.allowLegacyProvider) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['LEGACY_PROVIDER_FORBIDDEN_BY_DEFAULT'] }
  }
  if (!isValidU64(req.matchAnyKeyword) || req.matchAnyKeyword === 0n) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['REQ_MATCH_ANY_AMBIGUOUS_ZERO'] }
  }
  if (req.isLegacyProvider && req.matchAnyKeyword > U32_MAX) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['LEGACY_KEYWORD_EXCEEDS_32BIT'] }
  }
  if (!isValidU64(req.matchAllKeyword) || req.matchAllKeyword !== 0n) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['REQ_MATCH_ALL_MUST_BE_ZERO'] }
  }
  if (!isValidEtwLevel(req.level)) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: ['REQ_LEVEL_INVALID'] }
  }
  const evCov = evaluateRequiredEvents(
    req.requiredEvents,
    req.level,
    req.matchAnyKeyword,
    req.matchAllKeyword,
    enableParams.EnableProperty,
    req.isLegacyProvider,
    req.allowLegacyProvider
  )
  if (!evCov.ok) {
    return { ok: false, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: evCov.reasons }
  }
  return { ok: true, noExclusionFilterRequested: true, requestedEnablePropertyApproved: true, reasons: [] }
}

/**
 * Parses a raw TRACE_GUID_INFO Buffer according to 125 §2.2 + 127 + 131.
 */
export function parseTraceGuidInfoBuffer(buf, returnedBytesInput = null, allocSizeInput = null, retries = 0) {
  const allocSize = allocSizeInput !== null ? BigInt(allocSizeInput) : BigInt(buf.byteLength)
  const returnedBytes = returnedBytesInput !== null ? BigInt(returnedBytesInput) : BigInt(buf.byteLength)

  if (returnedBytes > allocSize || returnedBytes > BigInt(buf.byteLength)) {
    return { ok: false, layoutValid: false, reason: 'ETW_LAYOUT_RETURNED_EXCEEDS_ALLOC', retries }
  }
  if (returnedBytes < SIZEOF_GUID_INFO) {
    return { ok: false, layoutValid: false, reason: 'ETW_LAYOUT_TRUNCATED_HEADER', retries }
  }

  const bufLen = returnedBytes
  const instanceCount = buf.readUInt32LE(0)
  if (instanceCount === 0) {
    if (bufLen !== SIZEOF_GUID_INFO) {
      return { ok: false, layoutValid: false, instanceCount: 0, inspectedInstances: 0, reason: 'ETW_LAYOUT_INCONSISTENT_ZERO_COUNT', retries }
    }
    return {
      ok: false, layoutValid: true, registered: false,
      instanceCount: 0, inspectedInstances: 0, activeInstances: [], preEnableCount: 0,
      reason: 'ZERO_INSTANCES', retries,
    }
  }

  let offset = SIZEOF_GUID_INFO
  let inspectedInstances = 0
  let preEnableCount = 0
  let interBlockPaddingBytes = 0n
  const activeInstances = []

  for (let i = 0; i < instanceCount; i++) {
    if (offset + SIZEOF_INSTANCE_INFO > bufLen) {
      return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_INSTANCE_TRUNCATED', retries }
    }
    const offNum = Number(offset)
    const nextOffset = BigInt(buf.readUInt32LE(offNum))
    const enableCount = BigInt(buf.readUInt32LE(offNum + 4))
    const pid = buf.readUInt32LE(offNum + 8)
    const flags = buf.readUInt32LE(offNum + 12)

    const maxPossibleEnable = (bufLen - offset - SIZEOF_INSTANCE_INFO) / SIZEOF_ENABLE_INFO
    if (enableCount > maxPossibleEnable) {
      return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_ENABLE_ARRAY_TRUNCATED', retries }
    }

    const blockMinSize = SIZEOF_INSTANCE_INFO + (enableCount * SIZEOF_ENABLE_INFO)
    const isLast = (i === instanceCount - 1)
    if (isLast) {
      if (nextOffset !== 0n) {
        return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_TRAILING_NEXT_OFFSET', retries }
      }
    } else {
      if (nextOffset === 0n) {
        return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_PREMATURE_CHAIN_END', retries }
      }
      if (nextOffset < blockMinSize) {
        return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_OVERLAP_OR_NO_PROGRESS', retries }
      }
      if (offset + nextOffset + SIZEOF_INSTANCE_INFO > bufLen) {
        return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_NEXT_BLOCK_OUT_OF_BOUNDS', retries }
      }
      interBlockPaddingBytes += (nextOffset - blockMinSize)
    }

    inspectedInstances += 1
    const isPreEnable = (flags & TRACE_PROVIDER_FLAG_PRE_ENABLE) !== 0
    const isLegacy = (flags & TRACE_PROVIDER_FLAG_LEGACY) !== 0

    if (isPreEnable) {
      preEnableCount += 1
    } else {
      const enableInfos = []
      for (let j = 0n; j < enableCount; j++) {
        const eOff = Number(offset + SIZEOF_INSTANCE_INFO + (j * SIZEOF_ENABLE_INFO))
        enableInfos.push({
          IsEnabled: buf.readUInt32LE(eOff),
          Level: buf.readUInt8(eOff + 4),
          Reserved1: buf.readUInt8(eOff + 5),
          LoggerId: buf.readUInt16LE(eOff + 6),
          EnableProperty: buf.readUInt32LE(eOff + 8),
          Reserved2: buf.readUInt32LE(eOff + 12),
          MatchAnyKeyword: buf.readBigUInt64LE(eOff + 16),
          MatchAllKeyword: buf.readBigUInt64LE(eOff + 24),
        })
      }
      activeInstances.push({ Pid: pid, Flags: flags, isLegacy, enableInfos })
    }

    if (!isLast) {
      offset += nextOffset
    } else {
      offset += blockMinSize
    }
  }

  if (inspectedInstances !== instanceCount) {
    return { ok: false, layoutValid: false, instanceCount, inspectedInstances, reason: 'ETW_LAYOUT_COUNT_MISMATCH', retries }
  }
  const unreadTrailingBytes = Number(bufLen - offset)
  return {
    ok: true,
    layoutValid: true,
    registered: activeInstances.length > 0,
    instanceCount,
    inspectedInstances,
    activeInstances,
    preEnableCount,
    interBlockPaddingBytes: Number(interBlockPaddingBytes),
    unreadTrailingBytes,
    reason: null,
    retries,
  }
}

export function enumerateAndParseProvider(guid, enumFn) {
  let allocSize = 0n
  let retries = 0
  while (true) {
    let res
    try {
      res = enumFn(guid, Number(allocSize))
    } catch {
      return { ok: false, layoutValid: false, reason: 'ETW_ENUM_THREW', retries }
    }
    if (res.status === ERROR_INSUFFICIENT_BUFFER) {
      retries += 1
      if (retries > MAX_ETW_ENUM_RETRIES) {
        return { ok: false, layoutValid: false, reason: 'ETW_ENUM_RETRY_LIMIT', retries }
      }
      const needed = BigInt(res.returnedBytes || 0)
      if (needed === 0n || needed > MAX_ETW_QUERY_BYTES) {
        return { ok: false, layoutValid: false, reason: 'ETW_ENUM_BUFFER_SIZE_INVALID', retries }
      }
      allocSize = needed
      continue
    }
    if (res.status === ERROR_WMI_GUID_NOT_FOUND) {
      return {
        ok: false, layoutValid: true, registered: false,
        instanceCount: 0, inspectedInstances: 0, activeInstances: [], preEnableCount: 0,
        reason: 'PROVIDER_NOT_REGISTERED', retries,
      }
    }
    if (res.status !== ERROR_SUCCESS) {
      return { ok: false, layoutValid: false, reason: 'ETW_ENUM_FAILED', retries }
    }
    return parseTraceGuidInfoBuffer(res.buffer, res.returnedBytes, allocSize || BigInt(res.buffer.byteLength), retries)
  }
}

function makePreCheckFailure(reason) {
  return {
    ok: false, checkExecuted: false, checkPassed: false,
    layoutValid: null, registered: null, nonPreEnableInstanceVerified: null,
    sessionMatched: null, enabled: null, levelCovered: null, keywordCovered: null,
    requiredEventsCovered: null, effectiveEnablePropertyApproved: null,
    configurationCovered: null, duplicateEntryDetected: null, conflictingEntryDetected: null,
    effectiveEnablePropertyHex: null, effectiveEnablePropertySetHex: [],
    firstMismatchReason: reason, failureReasons: [reason],
  }
}

/**
 * Full standalone provider verifier (131 §6.3 + A128-02 duplicate evaluation + S131-01).
 */
export function verifyProviderRegisteredAndEnabled(parsed, ownLoggerId, req) {
  if (typeof ownLoggerId !== 'number' || !Number.isInteger(ownLoggerId) || ownLoggerId < 1 || ownLoggerId > 0xFFFF) {
    return makePreCheckFailure('SESSION_LOGGER_ID_UNVERIFIED')
  }
  if (typeof req.isLegacyProvider !== 'boolean' || typeof req.allowLegacyProvider !== 'boolean') {
    return makePreCheckFailure('REQ_LEGACY_FLAG_NOT_BOOLEAN')
  }
  if (!isValidU64(req.matchAnyKeyword) || req.matchAnyKeyword === 0n) {
    return makePreCheckFailure('REQ_MATCH_ANY_AMBIGUOUS_ZERO')
  }
  if (!isValidU64(req.matchAllKeyword) || req.matchAllKeyword !== 0n) {
    return makePreCheckFailure('REQ_MATCH_ALL_MUST_BE_ZERO')
  }
  if (!isValidEtwLevel(req.level)) {
    return makePreCheckFailure('REQ_LEVEL_INVALID')
  }
  if (!Array.isArray(req.requiredEvents) || req.requiredEvents.length === 0) {
    return makePreCheckFailure('REQ_REQUIRED_EVENTS_EMPTY')
  }
  if (!parsed || !parsed.ok) {
    const r = parsed?.reason || 'ETW_ENUM_FAILED'
    return {
      ok: false, checkExecuted: true, checkPassed: false,
      layoutValid: parsed?.layoutValid ?? false, registered: parsed?.registered ?? false,
      nonPreEnableInstanceVerified: false,
      sessionMatched: null, enabled: null, levelCovered: null, keywordCovered: null,
      requiredEventsCovered: null, effectiveEnablePropertyApproved: null,
      configurationCovered: null, duplicateEntryDetected: null, conflictingEntryDetected: null,
      effectiveEnablePropertyHex: null, effectiveEnablePropertySetHex: [],
      firstMismatchReason: r, failureReasons: [r],
    }
  }
  if (parsed.activeInstances.length === 0) {
    return {
      ok: false, checkExecuted: true, checkPassed: false,
      layoutValid: true, registered: false, nonPreEnableInstanceVerified: false,
      sessionMatched: null, enabled: null, levelCovered: null, keywordCovered: null,
      requiredEventsCovered: null, effectiveEnablePropertyApproved: null,
      configurationCovered: null, duplicateEntryDetected: null, conflictingEntryDetected: null,
      effectiveEnablePropertyHex: null, effectiveEnablePropertySetHex: [],
      firstMismatchReason: 'PROVIDER_ONLY_PRE_ENABLED', failureReasons: ['PROVIDER_ONLY_PRE_ENABLED'],
    }
  }

  let matchedCount = 0
  let enabledOk = true
  let levelOk = true
  let keywordOk = true
  let eventsOk = true
  let propOk = true
  let dupDetected = false
  let conflictDetected = false
  const propHexSet = new Set()
  const allReasons = []

  for (const inst of parsed.activeInstances) {
    const ownEntries = inst.enableInfos.filter((x) => x.LoggerId === ownLoggerId)
    if (ownEntries.length === 0) {
      allReasons.push('OWN_SESSION_NOT_ENABLED_ON_INSTANCE')
      enabledOk = false; levelOk = false; keywordOk = false; eventsOk = false; propOk = false
      continue
    }
    matchedCount += 1
    if (ownEntries.length > 1) {
      dupDetected = true
      const adaKonflik = ownEntries.some((x) =>
        x.IsEnabled !== ownEntries[0].IsEnabled ||
        x.Level !== ownEntries[0].Level ||
        x.EnableProperty !== ownEntries[0].EnableProperty ||
        x.MatchAnyKeyword !== ownEntries[0].MatchAnyKeyword ||
        x.MatchAllKeyword !== ownEntries[0].MatchAllKeyword
      )
      if (adaKonflik) {
        conflictDetected = true
        allReasons.push('OWN_SESSION_CONFLICTING_ENTRIES')
      } else {
        allReasons.push('OWN_SESSION_DUPLICATE_ENTRIES')
      }
    }
    for (const e of ownEntries) {
      propHexSet.add('0x' + e.EnableProperty.toString(16).padStart(8, '0'))
      const pCheck = validateEnableProperty(e.EnableProperty)
      if (!pCheck.ok) { propOk = false; allReasons.push(pCheck.reason) }
      if (e.IsEnabled === 0) { enabledOk = false; allReasons.push('OWN_SESSION_NOT_ACTIVE') }
      if (!isValidEtwLevel(e.Level) || e.Level < req.level) { levelOk = false; allReasons.push('LEVEL_INSUFFICIENT') }
      const evRes = evaluateRequiredEvents(
        req.requiredEvents, e.Level, e.MatchAnyKeyword, e.MatchAllKeyword, e.EnableProperty,
        inst.isLegacy, req.allowLegacyProvider
      )
      if (!evRes.levelOk) levelOk = false
      if (!evRes.keywordOk) keywordOk = false
      if (!evRes.eventsOk) eventsOk = false
      for (const r of evRes.reasons) allReasons.push(r)
      const effAny = (!inst.isLegacy && e.MatchAnyKeyword === 0n) ? U64_MAX : e.MatchAnyKeyword
      if ((effAny & req.matchAnyKeyword) !== req.matchAnyKeyword) {
        keywordOk = false; allReasons.push('MATCH_ANY_KEYWORD_UNCOVERED')
      }
    }
  }

  const sessionMatched = (matchedCount === parsed.activeInstances.length)
  const configCovered = (sessionMatched && enabledOk && levelOk && keywordOk && eventsOk && propOk && !dupDetected && !conflictDetected)
  const uniqReasons = Array.from(new Set(allReasons))
  const sortedProps = Array.from(propHexSet).sort()
  const singlePropHex = (sessionMatched && !dupDetected && !conflictDetected && sortedProps.length === 1) ? sortedProps[0] : null

  return {
    ok: configCovered && uniqReasons.length === 0,
    checkExecuted: true,
    checkPassed: configCovered && uniqReasons.length === 0,
    layoutValid: true,
    registered: true,
    nonPreEnableInstanceVerified: true,
    sessionMatched,
    enabled: enabledOk,
    levelCovered: levelOk,
    keywordCovered: keywordOk,
    requiredEventsCovered: eventsOk,
    effectiveEnablePropertyApproved: propOk,
    configurationCovered: configCovered,
    duplicateEntryDetected: dupDetected,
    conflictingEntryDetected: conflictDetected,
    effectiveEnablePropertyHex: singlePropHex,
    effectiveEnablePropertySetHex: sortedProps,
    inspectedInstances: parsed.inspectedInstances,
    activeInstanceCount: parsed.activeInstances.length,
    preEnableInstanceCount: parsed.preEnableCount,
    interBlockPaddingBytes: parsed.interBlockPaddingBytes,
    unreadTrailingBytes: parsed.unreadTrailingBytes,
    enumBufferRetries: parsed.retries,
    firstMismatchReason: uniqReasons[0] ?? null,
    failureReasons: uniqReasons,
  }
}
