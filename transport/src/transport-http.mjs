// C1-B (Loopback 127.0.0.1) & Stage D (G6-gated Google AI Studio) HTTP Transport
// Enforces D-133-1, D-133-2, 133 §4-5 broker abort/cancel/timing, 0 retries, and zero credential leaks.
import { createBrokerAbortController } from './broker-abort.mjs'
import { validateGenerationRequest, validateGenerationResponse } from './transport-offline.mjs'

export const TRANSPORT_MODE = Object.freeze({
  C1A_OFFLINE: 'C1-A-OFFLINE',
  C1B_LOOPBACK: 'C1-B-LOOPBACK',
  STAGE_D_LIVE: 'STAGE-D-LIVE',
})

export const GOOGLE_AI_STUDIO_ORIGIN = 'https://generativelanguage.googleapis.com'

export function validateEndpointForMode(mode, endpointUrl) {
  let parsed
  try {
    parsed = new URL(endpointUrl)
  } catch {
    return { ok: false, reason: 'ENDPOINT_URL_INVALID' }
  }
  if (mode === TRANSPORT_MODE.C1A_OFFLINE) {
    return { ok: false, reason: 'LIVE_NETWORK_FORBIDDEN_IN_C1A' }
  }
  if (mode === TRANSPORT_MODE.C1B_LOOPBACK) {
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
      return { ok: false, reason: 'NON_LOOPBACK_FORBIDDEN_IN_C1B' }
    }
    return { ok: true, parsed }
  }
  if (mode === TRANSPORT_MODE.STAGE_D_LIVE) {
    if (parsed.origin !== GOOGLE_AI_STUDIO_ORIGIN || !parsed.pathname.startsWith('/v1beta/models/')) {
      return { ok: false, reason: 'UNAPPROVED_LIVE_ENDPOINT' }
    }
    if (parsed.search && parsed.search.length > 0) {
      return { ok: false, reason: 'QUERY_STRING_FORBIDDEN_NO_KEY_IN_URL' }
    }
    return { ok: true, parsed }
  }
  return { ok: false, reason: 'UNKNOWN_TRANSPORT_MODE' }
}

export function buildGenerateContentUrl(baseOrigin, modelId) {
  return `${baseOrigin.replace(/\/$/, '')}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`
}

export function buildGenerateContentBody(req) {
  return {
    contents: req.contents,
    generationConfig: {
      candidateCount: req.generationConfig.candidateCount,
      maxOutputTokens: req.generationConfig.maxOutputTokens,
      thinkingConfig: {
        thinkingLevel: req.generationConfig.thinkingConfig.thinkingLevel,
        includeThoughts: false,
      },
    },
  }
}

/**
 * Single-attempt HTTP transport (0 automatic retries!).
 * Never puts API key in URL query string; never logs or returns the API key.
 */
export function createGoogleAiStudioHttpTransport({
  mode = TRANSPORT_MODE.C1B_LOOPBACK,
  baseOrigin = 'http://127.0.0.1',
  apiKey = null,
  explicitG6Approved = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  return {
    mode,
    async sendSingleAttempt(req, { timeoutMs = 15_000, abortSignal = null, brokerAbortOptions = null } = {}) {
      const reqCheck = validateGenerationRequest(req)
      if (!reqCheck.ok) {
        return { ok: false, reason: reqCheck.reason, httpStatus: null, attemptCount: 0 }
      }

      if (mode === TRANSPORT_MODE.STAGE_D_LIVE) {
        if (explicitG6Approved !== true) {
          return { ok: false, reason: 'STAGE_D_REQUIRES_EXPLICIT_G6_APPROVAL', httpStatus: null, attemptCount: 0 }
        }
        if (typeof apiKey !== 'string' || apiKey.trim().length < 10) {
          return { ok: false, reason: 'STAGE_D_API_KEY_MISSING', httpStatus: null, attemptCount: 0 }
        }
      }

      const url = buildGenerateContentUrl(baseOrigin, req.modelId)
      const epCheck = validateEndpointForMode(mode, url)
      if (!epCheck.ok) {
        return { ok: false, reason: epCheck.reason, httpStatus: null, attemptCount: 0 }
      }

      const ac = new AbortController()
      const onExternalAbort = () => ac.abort()
      if (abortSignal) {
        if (abortSignal.aborted) ac.abort()
        else abortSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
      const hardTimer = setTimeout(() => ac.abort(), timeoutMs)

      const headers = { 'content-type': 'application/json' }
      if (typeof apiKey === 'string' && apiKey.length > 0) {
        headers['x-goog-api-key'] = apiKey
      }

      const pendingFetch = fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildGenerateContentBody(req)),
        signal: ac.signal,
      })

      // If caller requests broker-supervised abort (C1-A/C1-B abort/cancel path)
      if (brokerAbortOptions && brokerAbortOptions.triggerAbortNow) {
        clearTimeout(hardTimer)
        if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort)
        const syncEvents = []
        const pendingEvents = []
        const terminals = []
        let resolveDone
        const donePromise = new Promise((r) => { resolveDone = r })

        const ctrl = createBrokerAbortController({
          ...brokerAbortOptions,
          onSyncPhase1Result: (r) => {
            syncEvents.push(r)
            if (brokerAbortOptions.onSyncPhase1Result) brokerAbortOptions.onSyncPhase1Result(r)
            resolveDone({ phase: 1, result: r, state: ctrl.getState() })
          },
          onPublishPending: (p) => {
            pendingEvents.push(p)
            if (brokerAbortOptions.onPublishPending) brokerAbortOptions.onPublishPending(p)
          },
          enqueueTerminal: (t) => {
            terminals.push(t)
            if (brokerAbortOptions.enqueueTerminal) brokerAbortOptions.enqueueTerminal(t)
            resolveDone({ phase: 2, terminal: t, pending: pendingEvents[0] || null, state: ctrl.getState() })
          },
        })
        const startRes = ctrl.start(pendingFetch)
        ac.abort()
        if (!startRes.ok) {
          return { ok: false, aborted: true, fatal: true, fatalReason: startRes.fatalReason, attemptCount: 1 }
        }
        const settled = await donePromise
        return { ok: true, aborted: true, attemptCount: 1, settled, controllerState: ctrl.getState() }
      }

      try {
        const res = await pendingFetch
        const httpStatus = res.status
        if (httpStatus < 200 || httpStatus >= 300) {
          // Safely cancel/drain unread error body without leaking raw body or credentials
          try { if (res.body && !res.body.locked) await res.body.cancel() } catch {}
          const reason = httpStatus === 429 ? 'RATE_LIMITED_429'
            : (httpStatus === 401 || httpStatus === 403) ? `AUTH_FAILED_${httpStatus}`
            : `HTTP_ERROR_${httpStatus}`
          return { ok: false, reason, httpStatus, attemptCount: 1 }
        }

        let json
        try {
          json = await res.json()
        } catch {
          return { ok: false, reason: 'RESPONSE_JSON_INVALID', httpStatus, attemptCount: 1 }
        }

        const respCheck = validateGenerationResponse(json)
        if (!respCheck.ok) {
          return { ok: false, reason: respCheck.reason, httpStatus, attemptCount: 1 }
        }

        return {
          ok: true,
          reason: null,
          httpStatus,
          attemptCount: 1,
          text: respCheck.text,
          modelVersion: typeof json.modelVersion === 'string' ? json.modelVersion : null,
          usageMetadata: json.usageMetadata || null,
        }
      } catch (err) {
        const reason = ac.signal.aborted ? 'REQUEST_ABORTED_OR_TIMEOUT' : 'NETWORK_FETCH_FAILED'
        return { ok: false, reason, httpStatus: null, attemptCount: 1 }
      } finally {
        clearTimeout(hardTimer)
        if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort)
      }
    },
  }
}
