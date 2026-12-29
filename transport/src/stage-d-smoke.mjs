// Stage D (G6-Gated) — Single Message, Single Attempt, Unscored Google AI Studio Live Smoke CLI
// NEVER runs automatically; requires explicit --confirm-g6-single-message flag and GEMINI_API_KEY env var.
import {
  createGoogleAiStudioHttpTransport,
  TRANSPORT_MODE,
  GOOGLE_AI_STUDIO_ORIGIN,
} from './transport-http.mjs'

const args = new Set(process.argv.slice(2))
const confirmedG6 = args.has('--confirm-g6-single-message')
const modelArg = process.argv.find((a) => a.startsWith('--model='))
const modelId = modelArg ? modelArg.slice('--model='.length) : 'gemini-3.5-flash-lite'

if (!confirmedG6) {
  console.log(JSON.stringify({
    ok: false,
    reason: 'G6_CONFIRMATION_FLAG_REQUIRED',
    usage: 'node --unhandled-rejections=strict src/stage-d-smoke.mjs --confirm-g6-single-message',
  }))
  process.exit(2)
}

const apiKey = process.env.GEMINI_API_KEY || ''
if (apiKey.trim().length < 10) {
  console.log(JSON.stringify({
    ok: false,
    reason: 'GEMINI_API_KEY_ENV_MISSING',
    hint: 'Set $env:GEMINI_API_KEY in PowerShell before running Stage D.',
  }))
  process.exit(2)
}

const transport = createGoogleAiStudioHttpTransport({
  mode: TRANSPORT_MODE.STAGE_D_LIVE,
  baseOrigin: GOOGLE_AI_STUDIO_ORIGIN,
  apiKey,
  explicitG6Approved: true,
})

const req = {
  modelId,
  contents: [{ role: 'user', parts: [{ text: 'Balas tepat satu kata: OK' }] }],
  generationConfig: {
    candidateCount: 1,
    maxOutputTokens: 2048,
    thinkingConfig: { thinkingLevel: 'MINIMAL', includeThoughts: false },
  },
}

const t0 = process.hrtime.bigint()
const res = await transport.sendSingleAttempt(req, { timeoutMs: 20_000 })
const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6

// Sanitized output only — NEVER prints API key or raw headers
console.log(JSON.stringify({
  stage: 'D-SINGLE-MESSAGE-UNSCORED',
  modelId,
  ok: res.ok,
  reason: res.reason,
  httpStatus: res.httpStatus,
  attemptCount: res.attemptCount,
  elapsedMs: Math.round(elapsedMs * 100) / 100,
  modelVersion: res.modelVersion ?? null,
  usageMetadata: res.usageMetadata ?? null,
  replyPreview: typeof res.text === 'string' ? res.text.slice(0, 120) : null,
}, null, 2))

process.exit(res.ok ? 0 : 1)
