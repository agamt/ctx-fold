// C1-A Windows — Offline Google AI Studio HTTP Transport Contract (D-133-1, D-133-2, 0 Real Network)
import { createBrokerAbortController } from './broker-abort.mjs'

export const SIMULATION_CONTRACT = Object.freeze({
  modelId: 'gemini-3.5-flash-lite',
  thinkingLevel: 'MINIMAL',
  candidateCount: 1,
  includeThoughts: false,
  maxOutputTokens: 2048,
  forbiddenSamplingKeys: Object.freeze(['temperature', 'topP', 'topK', 'presencePenalty', 'frequencyPenalty', 'seed']),
})

export function validateGenerationRequest(req) {
  if (!req || typeof req !== 'object') return { ok: false, reason: 'REQ_INVALID' }
  if (req.modelId !== SIMULATION_CONTRACT.modelId) return { ok: false, reason: 'MODEL_MISMATCH' }
  const cfg = req.generationConfig || {}
  if (cfg.candidateCount !== SIMULATION_CONTRACT.candidateCount) return { ok: false, reason: 'CANDIDATE_COUNT_INVALID' }
  if (cfg.maxOutputTokens !== SIMULATION_CONTRACT.maxOutputTokens) return { ok: false, reason: 'MAX_OUTPUT_TOKENS_INVALID' }
  if (!cfg.thinkingConfig || cfg.thinkingConfig.thinkingLevel !== SIMULATION_CONTRACT.thinkingLevel || cfg.thinkingConfig.includeThoughts !== false) {
    return { ok: false, reason: 'THINKING_CONFIG_INVALID' }
  }
  for (const key of SIMULATION_CONTRACT.forbiddenSamplingKeys) {
    if (Object.prototype.hasOwnProperty.call(cfg, key)) {
      return { ok: false, reason: `SAMPLING_PARAM_FORBIDDEN:${key}` }
    }
  }
  return { ok: true, reason: null }
}

export function validateGenerationResponse(resp) {
  if (!resp || typeof resp !== 'object') return { ok: false, reason: 'RESPONSE_INVALID' }
  if (!Array.isArray(resp.candidates) || resp.candidates.length !== 1) {
    return { ok: false, reason: 'CANDIDATES_INVALID' }
  }
  const cand = resp.candidates[0]
  if (cand.finishReason === 'MAX_TOKENS') {
    return { ok: false, reason: 'MAX_TOKENS_REJECTED' }
  }
  if (cand.finishReason !== 'STOP') {
    return { ok: false, reason: `FINISH_REASON_UNSUPPORTED:${String(cand.finishReason)}` }
  }
  return { ok: true, reason: null, text: cand.content?.parts?.[0]?.text ?? '' }
}

/**
 * C1-A Offline Transport: Hard-blocks any live network call; accepts only injected mock fetchFn.
 */
export function createOfflineGoogleAiStudioTransport({ mockFetchFn = null } = {}) {
  return {
    mode: 'C1-A-OFFLINE',
    sendRequest(req, abortOptions = null) {
      const v = validateGenerationRequest(req)
      if (!v.ok) return { ok: false, reason: v.reason }
      if (typeof mockFetchFn !== 'function') {
        return { ok: false, reason: 'LIVE_NETWORK_FORBIDDEN_IN_C1A' }
      }
      const pendingFetch = mockFetchFn(req)
      if (abortOptions && abortOptions.abortImmediately) {
        const ctrl = createBrokerAbortController(abortOptions)
        const startRes = ctrl.start(pendingFetch)
        return { ok: startRes.ok, aborted: true, controller: ctrl, startRes }
      }
      return { ok: true, pendingFetch }
    },
  }
}
