import {
  GLM_CODING_PLAN_CHAT_COMPLETIONS,
  GLM_CODING_PLAN_CREDENTIAL_NAME,
} from "../contracts/pi-provider.js"
import {
  isTaskWorldLivePolicyModel,
  type TaskWorldLivePolicyModel,
} from "../contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TASK_ID_PATTERN,
} from "../contracts/task-world-id.js"
import { CREDENTIAL_LEAK_MINIMUM_LENGTH } from "../security/credential-leak-scan-core.js"
import {
  CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION,
  CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE,
} from "../security/credential-leak-scan-source.generated.js"

import {
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  TASK_WORLD_PI_EXCHANGE_SLOT_V2_SCHEMA,
  TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
  TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE,
  TASK_WORLD_PI_EXCHANGE_V2_SLOT_CODEC_SOURCE,
} from "./task-world-pi-exchange-v2.js"
import {
  TASK_WORLD_PI_GATEWAY_LEDGER,
  TASK_WORLD_PI_GATEWAY_READY,
  TASK_WORLD_PI_GATEWAY_SOCKET,
} from "./task-world-pi-socket-fixture-v1.js"

export const TASK_WORLD_PI_LIVE_ZAI_V1_PROFILE = "pi_live_zai_v1" as const
/** Every live ledger line names this schema; fixture ledger readers refuse its states. */
export const TASK_WORLD_PI_LIVE_LEDGER_SCHEMA = "goppi.task_world_pi_live_ledger.v1" as const
/** The only environment variable the live gateway reads; it is removed after startup. */
export const TASK_WORLD_PI_LIVE_GATEWAY_CREDENTIAL_ENV = GLM_CODING_PLAN_CREDENTIAL_NAME
/** Exit status when the credential is absent or not a scannable visible-ASCII token. */
export const TASK_WORLD_PI_LIVE_GATEWAY_CREDENTIAL_EXIT = 2

const MAX_GATEWAY_SOURCE_BYTES = 96 * 1024
const MAX_CREDENTIAL_LENGTH = 4096
const EXCHANGE_DIRECTORY = "/goppi/gateway"
/**
 * Stream terminations that complete an exchange: `length` is a cut at our own `max_tokens`. Every
 * other or missing finish_reason (Z.ai also documents `sensitive`, `model_context_window_exceeded`
 * and `network_error`) is a provider-side incompletion.
 */
const COMPLETE_FINISH_REASONS = ["stop", "tool_calls", "length"] as const
const RELAY_HOST_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u

export type TaskWorldPiLiveGatewayInput = Readonly<{
  profile: typeof TASK_WORLD_PI_LIVE_ZAI_V1_PROFILE
  taskId: string
  attemptId: string
  /** The attempt's policy model; Pi's requests must name it. */
  model: TaskWorldLivePolicyModel
  candidateUid: number
  /** The CONNECT relay on the gateway's internal network: a lowercase DNS name or IPv4 address. */
  relay: Readonly<{ host: string; port: number }>
  maxRequests: number
  /**
   * At most the cumulative raw exchange budget (512 KiB over all slots of the attempt). Whether
   * real multi-turn sessions exhaust that budget is a rehearsal measurement, not yet known.
   */
  maxRequestBytes: number
  maxOutputTokens: number
  /** Limit for one provider exchange, from forward intent to the end of the response body. */
  requestTimeoutMs: number
  /** Wall-clock budget from gateway process start. */
  deadlineMs: number
}>

/**
 * Generates the live Z.ai gateway: Pi's chat-completions requests arrive on the attempt socket and
 * reach `api.z.ai:443` only through an HTTP CONNECT tunnel to the relay, with TLS verified against
 * Node's default CAs. Each exchange is durable in the live ledger before its next effect:
 *
 * - `admitted`, then `rejected_before_forward` (reason) or, after the received request slot is
 *   committed, `forward_intent` before the tunnel is opened.
 * - `contact_unknown_after_forward` (reason) for any relay, DNS, TLS, send, close or timeout failure
 *   before response headers.
 * - `http_response_received` (status) once headers arrive, then `response_settled`: body state,
 *   leak-scan result, slot (`recorded`, `withheld` digest-only or `none`), model completion and the
 *   delivery decision. HTTP status alone never means model completion; redirects are not followed.
 *
 * Pi receives provider bytes only for a clean, committed 2xx body whose stream reached `[DONE]`
 * after a finish_reason of `stop`, `tool_calls` or `length`, under fixed headers. Every other
 * outcome gets a fixed 502 and halts the gateway, so Pi cannot make it dispatch again. At the
 * deadline an in-flight exchange is settled (`contact_unknown_after_forward` or `response_settled`
 * with reason `deadline`) before `deadline_reached`.
 *
 * Reader contract for the live ledger (TR3-F2): a `forward_intent` with no later
 * `contact_unknown_after_forward` or `response_settled` for that request means contact unknown
 * after forward; an `http_response_received` without `response_settled` means received, model
 * incomplete, delivery unknown. A `rejected_before_forward` (reason `exception`) after a
 * `forward_intent` of the same request means that intent's write or fsync failed before the tunnel
 * was opened, so the provider was not contacted.
 *
 * The key is read once from `ZAI_API_KEY` and is written only to the upstream `Authorization`
 * header; no ledger, slot, stdout or stderr byte carries it. Deleting it from `process.env` does not
 * erase the process's initial environment (`/proc/1/environ`), so the runner must deliver it
 * through the Docker Engine API request body and must not share the gateway's PID namespace with
 * the candidate or relay.
 */
export function taskWorldPiLiveGatewaySource(input: TaskWorldPiLiveGatewayInput): string {
  return liveGatewaySource(input, null)
}

/**
 * @internal Test profile: identical program text except the trusted CA bundle, so loopback tests can
 * terminate TLS for `api.z.ai` with a test CA. Production callers use the function above.
 */
export function taskWorldPiLiveGatewayTestProfileSource(
  input: TaskWorldPiLiveGatewayInput,
  trustedCaPem: string,
): string {
  if (
    !/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u.test(
      trustedCaPem,
    )
  )
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  return liveGatewaySource(input, trustedCaPem)
}

function liveGatewaySource(input: TaskWorldPiLiveGatewayInput, trustedCa: string | null): string {
  if (
    input.profile !== TASK_WORLD_PI_LIVE_ZAI_V1_PROFILE ||
    !TASK_WORLD_TASK_ID_PATTERN.test(input.taskId) ||
    !TASK_WORLD_PI_ATTEMPT_ID_PATTERN.test(input.attemptId) ||
    !isTaskWorldLivePolicyModel(input.model) ||
    !boundedInteger(input.candidateUid, 1, 2_147_483_647) ||
    !RELAY_HOST_PATTERN.test(input.relay.host) ||
    !boundedInteger(input.relay.port, 1, 65_535) ||
    !boundedInteger(input.maxRequests, 1, 100) ||
    !boundedInteger(input.maxRequestBytes, 1, TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES) ||
    !boundedInteger(input.maxOutputTokens, 1, 8192) ||
    !boundedInteger(input.requestTimeoutMs, 1_000, 600_000) ||
    !boundedInteger(input.deadlineMs, 1_000, 1_200_000)
  )
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  const upstream = GLM_CODING_PLAN_CHAT_COMPLETIONS
  const upstreamAuthority = `${upstream.host}:${upstream.port}`
  const source = [
    'const http = require("node:http")',
    'const tls = require("node:tls")',
    'const fs = require("node:fs")',
    'const { createHash } = require("node:crypto")',
    "process.on('uncaughtException', () => process.exit(70))",
    "process.on('unhandledRejection', () => process.exit(70))",
    CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE,
    `const ledgerSchema = ${JSON.stringify(TASK_WORLD_PI_LIVE_LEDGER_SCHEMA)}`,
    `const taskId = ${JSON.stringify(input.taskId)}`,
    `const attemptId = ${JSON.stringify(input.attemptId)}`,
    `const model = ${JSON.stringify(input.model)}`,
    `const candidateUid = ${input.candidateUid}`,
    `const relayHost = ${JSON.stringify(input.relay.host)}`,
    `const relayPort = ${input.relay.port}`,
    `const upstreamHost = ${JSON.stringify(upstream.host)}`,
    `const upstreamAuthority = ${JSON.stringify(upstreamAuthority)}`,
    `const upstreamPath = ${JSON.stringify(upstream.path)}`,
    `const trustedCa = ${JSON.stringify(trustedCa)}`,
    `const maxRequests = ${input.maxRequests}`,
    `const maxRequestBytes = ${input.maxRequestBytes}`,
    `const maxOutputTokens = ${input.maxOutputTokens}`,
    `const requestTimeoutMs = ${input.requestTimeoutMs}`,
    `const maxExchangeBytes = ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES}`,
    `const maxTransportBytes = ${TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES}`,
    `const slotSchema = ${JSON.stringify(TASK_WORLD_PI_EXCHANGE_SLOT_V2_SCHEMA)}`,
    `const ledgerPath = ${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)}`,
    `const exchangeDirectory = ${JSON.stringify(EXCHANGE_DIRECTORY)}`,
    `const completeFinishReasons = new Set(${JSON.stringify(COMPLETE_FINISH_REASONS)})`,
    ...TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.declarations,
    // The key must be a visible-ASCII token the leak scan looks for (CREDENTIAL_LEAK_MINIMUM_LENGTH).
    `const key = process.env[${JSON.stringify(TASK_WORLD_PI_LIVE_GATEWAY_CREDENTIAL_ENV)}]`,
    `delete process.env[${JSON.stringify(TASK_WORLD_PI_LIVE_GATEWAY_CREDENTIAL_ENV)}]`,
    `if (typeof key !== 'string' || key.length < ${CREDENTIAL_LEAK_MINIMUM_LENGTH} || key.length > ${MAX_CREDENTIAL_LENGTH} || !/^[\\x21-\\x7e]+$/u.test(key)) process.exit(${TASK_WORLD_PI_LIVE_GATEWAY_CREDENTIAL_EXIT})`,
    ...TASK_WORLD_PI_EXCHANGE_V2_SLOT_CODEC_SOURCE,
    "const ledger = fs.openSync(ledgerPath, 'wx', 0o600)",
    "fs.fsyncSync(ledger)",
    "syncDirectory()",
    "const durable = event => { const bytes = Buffer.from(`${JSON.stringify({ schema: ledgerSchema, task_id: taskId, attempt_id: attemptId, ...event })}\\n`, 'utf8'); let offset = 0; while (offset < bytes.byteLength) { const written = fs.writeSync(ledger, bytes, offset, bytes.byteLength - offset); if (written <= 0) throw new Error('GATEWAY_LEDGER_WRITE_FAILED'); offset += written }; fs.fsyncSync(ledger) }",
    // Unlike the frozen fixture writer, one no-replace commit serves recorded and withheld slots.
    "const commitSlot = (number, side, slotBytes) => {",
    "  if (slotBytes.byteLength > maxTransportBytes) return 'exchange_budget_exceeded'",
    "  const stem = `${String(number).padStart(6, '0')}-${side}`",
    "  const temporary = `${exchangeDirectory}/.${stem}.tmp`",
    "  const final = `${exchangeDirectory}/${stem}.slot`",
    "  const matches = path => { const existing = readSlot(path); return existing !== null && parseSlot(existing) !== null && sameBytes(existing, slotBytes) }",
    "  let descriptor",
    "  try {",
    "    try { fs.lstatSync(final); if (!matches(final)) return 'exchange_conflict'; syncDirectory(); return 'committed' } catch (error) { if (!error || error.code !== 'ENOENT') throw error }",
    "    try { fs.unlinkSync(temporary) } catch (error) { if (!error || error.code !== 'ENOENT') throw error }",
    "    descriptor = fs.openSync(temporary, 'wx', 0o600)",
    "    let offset = 0",
    "    while (offset < slotBytes.byteLength) { const written = fs.writeSync(descriptor, slotBytes, offset, slotBytes.byteLength - offset); if (written <= 0) throw new Error('EXCHANGE_WRITE_FAILED'); offset += written }",
    "    fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined",
    "    try { fs.linkSync(temporary, final) } catch (error) { if (!error || error.code !== 'EEXIST') throw error; if (!matches(final)) return 'exchange_conflict' }",
    "    syncDirectory()",
    "    return 'committed'",
    "  } finally {",
    "    if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }",
    "    try { fs.unlinkSync(temporary) } catch {}",
    "  }",
    "}",
    "const tryCommit = (number, side, slotBytes) => { try { return commitSlot(number, side, slotBytes) } catch { return 'commit_failed' } }",
    // OpenAI-compatible chat-completions stream (WHATWG HTML server-sent events): every data payload
    // is a JSON chunk until one final `[DONE]`. Any finish_reason outside the completing set, in any
    // choice, makes the exchange incomplete; its value is kept, bounded to 64 token characters.
    // Otherwise the stream must carry one choice (index 0; a usage-only chunk may carry none) that
    // finishes exactly once, with no content or tool delta after it.
    "const judgeStream = bytes => {",
    "  let text",
    "  try { text = decodeUtf8(bytes) } catch { return { reason: 'malformed_stream' } }",
    "  const normalized = text.replace(/\\r\\n?/gu, '\\n')",
    "  if (!normalized.endsWith('\\n\\n')) return { reason: 'missing_terminal_event' }",
    "  let done = false",
    "  const chunks = []",
    "  for (const event of normalized.slice(0, -2).split('\\n\\n')) {",
    "    const data = []",
    "    for (const line of event.split('\\n')) {",
    "      if (line === '' || line.startsWith(':')) continue",
    "      const colon = line.indexOf(':')",
    "      const field = colon === -1 ? line : line.slice(0, colon)",
    "      const value = colon === -1 ? '' : line.slice(line[colon + 1] === ' ' ? colon + 2 : colon + 1)",
    "      if (field === 'data') data.push(value)",
    "      else if (field !== 'event' && field !== 'id' && field !== 'retry') return { reason: 'malformed_stream' }",
    "    }",
    "    if (data.length === 0) continue",
    "    if (done) return { reason: 'malformed_stream' }",
    "    const payload = data.join('\\n')",
    "    if (payload === '[DONE]') { done = true; continue }",
    "    let chunk",
    "    try { chunk = JSON.parse(payload) } catch { return { reason: 'malformed_stream' } }",
    "    if (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk) || chunk.error !== undefined || !Array.isArray(chunk.choices)) return { reason: 'malformed_stream' }",
    "    chunks.push(chunk)",
    "  }",
    "  if (!done) return { reason: 'missing_terminal_event' }",
    "  const bounded = value => value.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 64)",
    "  for (const chunk of chunks) for (const choice of chunk.choices) if (typeof choice?.finish_reason === 'string' && !completeFinishReasons.has(choice.finish_reason)) return { reason: 'provider_finish_reason', finish_reason: bounded(choice.finish_reason) }",
    "  const carriesDelta = delta => delta !== null && typeof delta === 'object' && Object.values(delta).some(value => value !== null && value !== '' && !(Array.isArray(value) && value.length === 0))",
    "  let finishReason = null",
    "  for (const chunk of chunks) {",
    "    if (chunk.choices.length === 0) continue",
    "    const choice = chunk.choices[0]",
    "    if (chunk.choices.length !== 1 || choice === null || typeof choice !== 'object' || Array.isArray(choice) || choice.index !== 0 || (choice.finish_reason !== null && choice.finish_reason !== undefined && typeof choice.finish_reason !== 'string')) return { reason: 'malformed_stream' }",
    "    if (finishReason !== null && (carriesDelta(choice.delta) || typeof choice.finish_reason === 'string')) return { reason: 'malformed_stream' }",
    "    if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason",
    "  }",
    "  if (finishReason === null) return { reason: 'missing_finish_reason', finish_reason: null }",
    "  return { reason: null, finish_reason: finishReason }",
    "}",
    // One provider exchange through the relay tunnel. It never retries and never follows a redirect.
    "const exchange = (body, onHeaders) => new Promise(resolve => {",
    "  let phase = 'relay_connect_failed'",
    "  let head = null",
    "  let tunnel",
    "  let secure",
    "  let finished = false",
    "  const chunks = []",
    "  let received = 0",
    "  const finish = result => { if (finished) return; finished = true; clearTimeout(timer); connect.destroy(); if (secure !== undefined) secure.destroy(); if (tunnel !== undefined) tunnel.destroy(); resolve(result) }",
    "  const fail = reason => finish(head === null ? { contact: 'unknown', reason: reason ?? phase } : { ...head, body: reason === 'oversize' ? null : Buffer.concat(chunks, received), body_state: reason ?? 'truncated' })",
    "  const timer = setTimeout(() => fail('timeout'), requestTimeoutMs)",
    "  const connect = http.request({ host: relayHost, port: relayPort, method: 'CONNECT', path: upstreamAuthority, headers: { host: upstreamAuthority } })",
    "  connect.on('error', () => fail())",
    "  connect.on('connect', (answer, socket, early) => {",
    "    tunnel = socket",
    "    tunnel.on('error', () => fail())",
    "    tunnel.on('close', () => { if (head === null) fail() })",
    "    if (answer.statusCode !== 200 || early.byteLength !== 0) { fail('tunnel_refused'); return }",
    "    phase = 'tls_failed'",
    "    secure = tls.connect({ socket: tunnel, servername: upstreamHost, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true, ...(trustedCa === null ? {} : { ca: trustedCa }) })",
    "    secure.on('error', () => fail())",
    "    secure.on('close', () => { if (head === null) fail() })",
    "    secure.once('secureConnect', () => {",
    "      phase = 'send_failed'",
    "      const upstream = http.request({ createConnection: () => secure, method: 'POST', path: upstreamPath, headers: { host: upstreamHost, accept: 'text/event-stream', 'accept-encoding': 'identity', 'content-type': 'application/json', 'content-length': body.byteLength, authorization: `Bearer ${key}` } })",
    "      upstream.on('error', () => fail())",
    "      upstream.on('finish', () => { phase = 'closed_before_headers' })",
    "      upstream.on('close', () => { if (head === null) fail() })",
    "      upstream.on('upgrade', (_answer, socket) => { socket.destroy(); fail('unexpected_upgrade') })",
    "      upstream.on('response', answer => {",
    "        const fields = []",
    "        for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) fields.push(`${answer.rawHeaders[index]}: ${answer.rawHeaders[index + 1]}`)",
    "        head = { contact: 'response', status: answer.statusCode, encoded: (answer.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity' || (answer.headers['transfer-encoding'] ?? 'chunked').toLowerCase() !== 'chunked', header_block: Buffer.from([answer.statusMessage ?? '', ...fields].join('\\r\\n'), 'latin1') }",
    "        onHeaders(answer.statusCode)",
    "        answer.on('data', chunk => { received += chunk.byteLength; if (received > maxExchangeBytes) fail('oversize'); else chunks.push(chunk) })",
    "        answer.on('end', () => fail('complete'))",
    "        answer.on('error', () => fail())",
    "        answer.on('close', () => fail())",
    "      })",
    "      upstream.end(body)",
    "    })",
    "  })",
    "  connect.end()",
    "})",
    "const fixedFailure = Buffer.from(JSON.stringify({ error: { type: 'goppi_gateway', message: 'provider exchange incomplete; see the attempt ledger' } }), 'utf8')",
    "const refuse = response => { if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json', 'content-length': fixedFailure.byteLength }).end(fixedFailure); else response.destroy() }",
    "const deliver = (response, bytes) => response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'content-length': bytes.byteLength }).end(bytes)",
    `const deadlineAt = Date.now() + ${input.deadlineMs}`,
    "let requests = 0",
    "let active = false",
    "let halted = false",
    "let exchangeBytes = 0",
    "let inFlight = null",
    "const refusalsRecorded = new Set()",
    "const refuseOnce = (state, response) => { if (!refusalsRecorded.has(state)) { durable({ state }); refusalsRecorded.add(state) }; response.writeHead(403).end() }",
    "durable({ state: 'started' })",
    "const server = http.createServer(async (request, response) => {",
    "  response.sendDate = false",
    '  if (request.method === "GET" && request.url === "/health") { response.writeHead(200).end("ok"); return }',
    "  const completion = request.method === 'POST' && request.url === '/v1/chat/completions'",
    "  if (completion && Date.now() >= deadlineAt) { refuseOnce('rejected_after_deadline', response); return }",
    "  if (completion && halted) { refuseOnce('rejected_after_halt', response); return }",
    "  if (!completion) { response.writeHead(403).end(); return }",
    "  if (active) { refuseOnce('rejected_concurrent_request', response); return }",
    "  if (requests >= maxRequests) { refuseOnce('rejected_request_limit', response); return }",
    "  active = true",
    "  requests += 1",
    "  const number = requests",
    "  const flight = { number, stage: 'admitted', status: null }",
    "  inFlight = flight",
    "  durable({ request: number, state: 'admitted' })",
    "  const reject = (status, reason) => { durable({ request: number, state: 'rejected_before_forward', reason }); flight.stage = 'settled'; halted = true; response.writeHead(status).end() }",
    "  try {",
    "    const chunks = []",
    "    let length = 0",
    "    for await (const chunk of request) { length += chunk.byteLength; if (length > maxRequestBytes) { reject(413, 'request_bytes'); return }; if (exchangeBytes + length > maxExchangeBytes) { reject(507, 'exchange_budget_exceeded'); return }; chunks.push(chunk) }",
    "    const receivedBody = Buffer.concat(chunks, length)",
    "    let parsed",
    "    try { parsed = JSON.parse(decodeUtf8(receivedBody)) } catch { reject(400, 'request_json'); return }",
    ...TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.checks,
    `    if (${TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.refusal}) { reject(422, 'request_policy'); return }`,
    "    const body = Buffer.from(JSON.stringify(parsed), 'utf8')",
    "    if (body.byteLength > maxRequestBytes) { reject(413, 'normalized_request_bytes'); return }",
    "    const committed = tryCommit(number, 'request', recordedSlot(receivedBody))",
    "    if (committed !== 'committed') { reject(507, committed === 'commit_failed' ? 'request_commit_failed' : committed); return }",
    "    exchangeBytes += receivedBody.byteLength",
    "    durable({ request: number, state: 'forward_intent', received_sha256: sha256(receivedBody), request_sha256: sha256(body), request_bytes: body.byteLength })",
    "    flight.stage = 'forwarded'",
    "    const outcome = await exchange(body, status => { durable({ request: number, state: 'http_response_received', status }); flight.stage = 'received'; flight.status = status })",
    "    if (outcome.contact === 'unknown') { durable({ request: number, state: 'contact_unknown_after_forward', reason: outcome.reason }); flight.stage = 'settled'; halted = true; refuse(response); return }",
    "    const settled = { request: number, state: 'response_settled', status: outcome.status, body_state: outcome.body_state, body_bytes: outcome.body === null ? null : outcome.body.byteLength, body_sha256: outcome.body === null ? null : sha256(outcome.body), scan: 'not_run', slot: 'none', model_completion: 'incomplete', completion_reason: null, finish_reason: null }",
    "    if (outcome.body === null) settled.completion_reason = 'oversize'",
    "    else if (outcome.encoded) settled.completion_reason = 'unsupported_content_encoding'",
    "    else {",
    `      settled.scan = ${CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION}([key], [outcome.body, outcome.header_block]).status`,
    "      if (settled.scan === 'credential_detected') { if (tryCommit(number, 'response', withheldSlot('credential_detected', settled.body_sha256)) === 'committed') settled.slot = 'withheld'; settled.completion_reason = 'credential_withheld' }",
    "      else if (settled.scan !== 'clean') settled.completion_reason = 'scan_failed'",
    "      else if (exchangeBytes + outcome.body.byteLength > maxExchangeBytes) settled.completion_reason = 'exchange_budget_exceeded'",
    "      else {",
    "        const result = tryCommit(number, 'response', recordedSlot(outcome.body))",
    "        if (result === 'committed') { settled.slot = 'recorded'; exchangeBytes += outcome.body.byteLength }",
    "        if (result !== 'committed') settled.completion_reason = result === 'commit_failed' ? 'response_commit_failed' : result",
    "        else if (outcome.body_state !== 'complete') settled.completion_reason = outcome.body_state",
    "        else if (outcome.status < 200 || outcome.status > 299) settled.completion_reason = 'http_status'",
    "        else { const judged = judgeStream(outcome.body); settled.completion_reason = judged.reason; settled.finish_reason = judged.finish_reason ?? null; if (judged.reason === null) settled.model_completion = 'complete' }",
    "      }",
    "    }",
    "    settled.delivery = settled.model_completion === 'complete' ? 'provider_body' : 'gateway_refusal'",
    "    durable(settled)",
    "    flight.stage = 'settled'",
    "    if (settled.delivery === 'provider_body') deliver(response, outcome.body)",
    "    else { halted = true; refuse(response) }",
    "  } catch {",
    "    halted = true",
    "    if (flight.stage === 'admitted') durable({ request: number, state: 'rejected_before_forward', reason: 'exception' })",
    "    else if (flight.stage === 'forwarded') durable({ request: number, state: 'contact_unknown_after_forward', reason: 'exception' })",
    "    else if (flight.stage === 'received') durable({ request: number, state: 'response_settled', status: flight.status, model_completion: 'incomplete', completion_reason: 'exception', delivery: 'gateway_refusal' })",
    "    refuse(response)",
    "  } finally { active = false; inFlight = null }",
    "})",
    `server.listen(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, () => { fs.chmodSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, 0o600); fs.chownSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, candidateUid, 0); process.stdout.write(${JSON.stringify(`${TASK_WORLD_PI_GATEWAY_READY}\n`)}) })`,
    // Settle the in-flight exchange durably before the deadline marker; then exit without delivery.
    "const settleAtDeadline = () => {",
    "  const flight = inFlight",
    "  if (flight === null) return",
    "  if (flight.stage === 'admitted') durable({ request: flight.number, state: 'rejected_before_forward', reason: 'deadline' })",
    "  else if (flight.stage === 'forwarded') durable({ request: flight.number, state: 'contact_unknown_after_forward', reason: 'deadline' })",
    "  else if (flight.stage === 'received') durable({ request: flight.number, state: 'response_settled', status: flight.status, body_state: 'deadline', body_bytes: null, body_sha256: null, scan: 'not_run', slot: 'none', model_completion: 'incomplete', completion_reason: 'deadline', finish_reason: null, delivery: 'gateway_refusal' })",
    "}",
    `setTimeout(() => { settleAtDeadline(); durable({ state: 'deadline_reached', active_request: inFlight === null ? null : inFlight.number }); process.exit(0) }, ${input.deadlineMs})`,
  ].join("\n")
  if (Buffer.byteLength(source, "utf8") > MAX_GATEWAY_SOURCE_BYTES)
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  return source
}

function boundedInteger(value: number, minimum: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum
}
