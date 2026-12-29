// C1-B Windows Loopback Integration Test Suite (127.0.0.1 ONLY, 0 internet, 0 real credentials)
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  createGoogleAiStudioHttpTransport,
  TRANSPORT_MODE,
  GOOGLE_AI_STUDIO_ORIGIN,
} from '../src/transport-http.mjs'

const validReq = {
  modelId: 'gemini-3.5-flash-lite',
  contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
  generationConfig: {
    candidateCount: 1,
    maxOutputTokens: 2048,
    thinkingConfig: { thinkingLevel: 'MINIMAL', includeThoughts: false },
  },
}

let handlerMode = 'ok'
let seenHeaders = null
let seenUrl = null
let requestCount = 0

const server = http.createServer((req, res) => {
  requestCount += 1
  seenHeaders = req.headers
  seenUrl = req.url
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    if (handlerMode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        modelVersion: 'gemini-3.5-flash-lite',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      }))
    } else if (handlerMode === 'max-tokens') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'cut' }] } }],
      }))
    } else if (handlerMode === '429') {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 429, message: 'quota' } }))
    } else if (handlerMode === '401') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 401, message: 'unauth' } }))
    } else if (handlerMode === 'bad-json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{not-valid-json')
    } else if (handlerMode === 'fast-stream') {
      // Responds immediately with an open chunked stream so abort triggers Phase 1 body.cancel()
      res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' })
      res.write('{"partial":')
      // Keep open until client cancels
    } else if (handlerMode === 'slow-header-120ms') {
      // Delays response headers > 50ms so broker enters Phase 2 PENDING_LATE_CLEANUP then cancels body
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' })
        res.write('{"slow":true}')
      }, 120)
    } else if (handlerMode === 'drop-socket') {
      setTimeout(() => {
        req.socket.destroy()
      }, 80)
    }
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseOrigin = `http://127.0.0.1:${port}`
const transport = createGoogleAiStudioHttpTransport({
  mode: TRANSPORT_MODE.C1B_LOOPBACK,
  baseOrigin,
  apiKey: 'dummy-c1b-loopback-key-not-real',
})

const passed = []
async function test(name, fn) {
  await fn()
  passed.push(name)
}

try {
  // LB-01: Normal 200 OK over 127.0.0.1 + x-goog-api-key header (0 key in URL)
  await test('LB-01: Normal 200 OK loopback + header auth (0 key in URL)', async () => {
    handlerMode = 'ok'
    requestCount = 0
    const r = await transport.sendSingleAttempt(validReq)
    assert.equal(r.ok, true)
    assert.equal(r.httpStatus, 200)
    assert.equal(r.attemptCount, 1)
    assert.equal(requestCount, 1)
    assert.equal(r.text, 'OK')
    assert.equal(r.usageMetadata.totalTokenCount, 7)
    assert.equal(seenHeaders['x-goog-api-key'], 'dummy-c1b-loopback-key-not-real')
    assert.equal(seenUrl.includes('key='), false)
  })

  // LB-02: MAX_TOKENS rejected
  await test('LB-02: MAX_TOKENS rejected over loopback', async () => {
    handlerMode = 'max-tokens'
    const r = await transport.sendSingleAttempt(validReq)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'MAX_TOKENS_REJECTED')
    assert.equal(r.attemptCount, 1)
  })

  // LB-03: 429 & 401 -> single attempt, 0 automatic retry
  await test('LB-03: 429 and 401 fail cleanly with 0 retries', async () => {
    handlerMode = '429'
    requestCount = 0
    const r429 = await transport.sendSingleAttempt(validReq)
    assert.equal(r429.ok, false)
    assert.equal(r429.reason, 'RATE_LIMITED_429')
    assert.equal(requestCount, 1)

    handlerMode = '401'
    requestCount = 0
    const r401 = await transport.sendSingleAttempt(validReq)
    assert.equal(r401.ok, false)
    assert.equal(r401.reason, 'AUTH_FAILED_401')
    assert.equal(requestCount, 1)
  })

  // LB-04: Bad JSON rejected cleanly
  await test('LB-04: Malformed JSON rejected cleanly', async () => {
    handlerMode = 'bad-json'
    const r = await transport.sendSingleAttempt(validReq)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'RESPONSE_JSON_INVALID')
  })

  // LB-05: Abort immediately -> fetch rejects within <= 50ms -> Phase 1 cleanupVerified=true (NO_BODY)
  await test('LB-05: Real loopback abort -> Phase 1 cleanupVerified=true, 0 fatal', async () => {
    handlerMode = 'fast-stream'
    const r = await transport.sendSingleAttempt(validReq, {
      brokerAbortOptions: { triggerAbortNow: true, initialCode: 'ABORTED_BY_OWNER' },
    })
    assert.equal(r.ok, true)
    assert.equal(r.aborted, true)
    assert.equal(r.settled.phase, 1)
    assert.equal(r.settled.result.cleanupVerified, true)
    assert.equal(r.controllerState.fatal, false)
  })

  // LB-06: Mode guard blocks live Google endpoint while in C1-B-LOOPBACK mode (0 internet leak!)
  await test('LB-06: C1-B-LOOPBACK hard-blocks external/Google URLs', async () => {
    const blocked = createGoogleAiStudioHttpTransport({
      mode: TRANSPORT_MODE.C1B_LOOPBACK,
      baseOrigin: GOOGLE_AI_STUDIO_ORIGIN,
      apiKey: 'dummy-key-12345',
    })
    const r = await blocked.sendSingleAttempt(validReq)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'NON_LOOPBACK_FORBIDDEN_IN_C1B')
    assert.equal(r.attemptCount, 0)
  })

  // LB-07: Stage D mode hard-blocks calls without explicitG6Approved=true
  await test('LB-07: STAGE-D-LIVE hard-blocks calls without explicit G6 approval', async () => {
    const gated = createGoogleAiStudioHttpTransport({
      mode: TRANSPORT_MODE.STAGE_D_LIVE,
      baseOrigin: GOOGLE_AI_STUDIO_ORIGIN,
      apiKey: 'dummy-key-12345',
      explicitG6Approved: false,
    })
    const r = await gated.sendSingleAttempt(validReq)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'STAGE_D_REQUIRES_EXPLICIT_G6_APPROVAL')
    assert.equal(r.attemptCount, 0)
  })

  // LB-08: Abort + delayed socket drop (~80ms > 50ms) -> Phase 2 PENDING -> LATE_VERIFIED_NO_BODY via real fetch
  await test('LB-08: Delayed abort settlement (Phase 2) via custom delayed fetch over loopback', async () => {
    handlerMode = 'drop-socket'
    // Wrap fetch so abort signal does not cancel before 80ms (simulating late arrival/reject at 80ms > 50ms)
    const delayedTransport = createGoogleAiStudioHttpTransport({
      mode: TRANSPORT_MODE.C1B_LOOPBACK,
      baseOrigin,
      apiKey: 'dummy-c1b-loopback-key-not-real',
      fetchImpl: (url, init) => fetch(url, { method: init.method, headers: init.headers, body: init.body }),
    })
    const r = await delayedTransport.sendSingleAttempt(validReq, {
      brokerAbortOptions: { triggerAbortNow: true, initialCode: 'ABORTED_BY_OWNER' },
    })
    assert.equal(r.ok, true)
    assert.equal(r.settled.phase, 2)
    assert.equal(r.settled.terminal.finalState, 'LATE_VERIFIED_NO_BODY')
    assert.equal(r.controllerState.fatal, false)
  })

  // LB-09: Delayed response body (> 50ms) -> Phase 2 PENDING -> real ReadableStream body.cancel() -> LATE_VERIFIED_BODY_CANCELLED
  await test('LB-09: Delayed unread stream body (>50ms) -> Phase 2 LATE_VERIFIED_BODY_CANCELLED', async () => {
    handlerMode = 'slow-header-120ms'
    const delayedTransport = createGoogleAiStudioHttpTransport({
      mode: TRANSPORT_MODE.C1B_LOOPBACK,
      baseOrigin,
      apiKey: 'dummy-c1b-loopback-key-not-real',
      fetchImpl: (url, init) => fetch(url, { method: init.method, headers: init.headers, body: init.body }),
    })
    const r = await delayedTransport.sendSingleAttempt(validReq, {
      brokerAbortOptions: { triggerAbortNow: true, initialCode: 'ABORTED_BY_OWNER' },
    })
    assert.equal(r.ok, true)
    assert.equal(r.settled.phase, 2)
    assert.equal(r.settled.terminal.finalState, 'LATE_VERIFIED_BODY_CANCELLED')
    assert.equal(r.controllerState.fatal, false)
  })
} finally {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

console.log(`PASS c1b-loopback (${passed.length} tests on ${baseOrigin})`)
