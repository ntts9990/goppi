import { createHash } from "node:crypto"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { PiModelIdSchema } from "../contracts/pi-provider.js"
import {
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TASK_ID_PATTERN,
} from "../contracts/task-world-id.js"
import {
  isTaskWorldPiFixture,
  TASK_WORLD_PI_GATEWAY_LEDGER,
  TASK_WORLD_PI_GATEWAY_READY,
  TASK_WORLD_PI_GATEWAY_SOCKET,
  TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE,
  TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY,
  type TaskWorldPiFixtureStep,
  taskWorldPiCandidateArgv,
  taskWorldPiFixtureDigest,
  taskWorldPiGatewaySourceDigest,
} from "./task-world-pi-socket-fixture-v1.js"

export const TASK_WORLD_PI_SOCKET_V2_PROFILE = "pi_socket_v2" as const
export const TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES = 512 * 1024
export const TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES = 1024 * 1024

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_GATEWAY_SOURCE_BYTES = 96 * 1024
const EXCHANGE_DIRECTORY = "/goppi/gateway"
export const TASK_WORLD_PI_EXCHANGE_SLOT_V2_SCHEMA = "goppi.task_world_pi_exchange_slot.v2" as const
const EXCHANGE_SLOT_SCHEMA = TASK_WORLD_PI_EXCHANGE_SLOT_V2_SCHEMA
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u

export type TaskWorldPiExchangeV2Slot =
  | Readonly<{
      schema: typeof EXCHANGE_SLOT_SCHEMA
      state: "recorded"
      base64: string
      size_bytes: number
      sha256: string
    }>
  | Readonly<{
      schema: typeof EXCHANGE_SLOT_SCHEMA
      state: "withheld"
      reason: "credential_detected"
      sha256: string
    }>

/** Canonical self-describing bytes committed for one recorded exchange side. */
export function taskWorldPiExchangeV2RecordedSlot(bytes: Uint8Array): Buffer {
  if (bytes.byteLength > TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES)
    throw new TypeError("TASK_WORLD_PI_EXCHANGE_SLOT_INVALID")
  const slot: TaskWorldPiExchangeV2Slot = {
    schema: EXCHANGE_SLOT_SCHEMA,
    state: "recorded",
    base64: Buffer.from(bytes).toString("base64"),
    size_bytes: bytes.byteLength,
    sha256: sha256(bytes),
  }
  const encoded = Buffer.from(canonicalJson(slot), "utf8")
  if (encoded.byteLength > TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES)
    throw new TypeError("TASK_WORLD_PI_EXCHANGE_SLOT_INVALID")
  return encoded
}

/** Canonical reserved slot for the later credential-withholding slice; it contains no raw bytes. */
export function taskWorldPiExchangeV2WithheldSlot(
  reason: "credential_detected",
  digest: string,
): Buffer {
  if (!SHA256_PATTERN.test(digest)) throw new TypeError("TASK_WORLD_PI_EXCHANGE_SLOT_INVALID")
  return Buffer.from(
    canonicalJson({ schema: EXCHANGE_SLOT_SCHEMA, state: "withheld", reason, sha256: digest }),
    "utf8",
  )
}

/** Strictly validates canonical recorded/withheld slot bytes for the read-only collector. */
export function parseTaskWorldPiExchangeV2Slot(
  bytes: Uint8Array,
): TaskWorldPiExchangeV2Slot | null {
  if (bytes.byteLength < 1 || bytes.byteLength > TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES)
    return null
  let input: unknown
  try {
    input = parseUtf8Json(bytes)
  } catch {
    return null
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  if (record["schema"] !== EXCHANGE_SLOT_SCHEMA || !SHA256_PATTERN.test(String(record["sha256"])))
    return null
  let slot: TaskWorldPiExchangeV2Slot
  if (record["state"] === "recorded") {
    if (
      Object.keys(record).sort().join(",") !== "base64,schema,sha256,size_bytes,state" ||
      typeof record["base64"] !== "string" ||
      record["base64"].length > TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES ||
      !Number.isSafeInteger(record["size_bytes"])
    )
      return null
    const decoded = Buffer.from(record["base64"], "base64")
    if (
      decoded.byteLength > TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES ||
      decoded.toString("base64") !== record["base64"] ||
      decoded.byteLength !== record["size_bytes"] ||
      sha256(decoded) !== record["sha256"]
    )
      return null
    slot = {
      schema: EXCHANGE_SLOT_SCHEMA,
      state: "recorded",
      base64: record["base64"],
      size_bytes: decoded.byteLength,
      sha256: record["sha256"],
    }
  } else if (record["state"] === "withheld") {
    if (
      Object.keys(record).sort().join(",") !== "reason,schema,sha256,state" ||
      record["reason"] !== "credential_detected"
    )
      return null
    slot = {
      schema: EXCHANGE_SLOT_SCHEMA,
      state: "withheld",
      reason: "credential_detected",
      sha256: record["sha256"] as string,
    }
  } else return null
  return Buffer.from(canonicalJson(slot), "utf8").equals(Buffer.from(bytes))
    ? Object.freeze(slot)
    : null
}

/**
 * Pi request admission shared by the fixture v2 and live gateways: `declarations` run once at
 * program start, `checks` bind `requestedLimits`, `requestedTokens` and `toolsValid` for a parsed
 * body, and `refusal` is the expression that refuses it. They expect `model` and `maxOutputTokens`
 * in scope. The fixture gateway's bytes, and so its digest, stay unchanged.
 */
export const TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE = Object.freeze({
  declarations: Object.freeze([
    "const allowedFields = new Set(['max_tokens','messages','model','reasoning_effort','stream','stream_options','thinking','tool_stream','tools'])",
    "const allowedTools = ['read','bash','edit','write','grep','find','ls']",
  ]),
  checks: Object.freeze([
    "    const requestedLimits = [parsed?.max_tokens, parsed?.max_completion_tokens].filter(value => value !== undefined)",
    "    const requestedTokens = requestedLimits[0]",
    "    const tools = parsed?.tools",
    "    const toolNames = Array.isArray(tools) ? tools.map(tool => tool?.function?.name) : []",
    "    const toolsValid = Array.isArray(tools) && tools.length === allowedTools.length && tools.every(tool => tool?.type === 'function') && new Set(toolNames).size === allowedTools.length && allowedTools.every(name => toolNames.includes(name))",
  ]),
  refusal:
    "parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some(field => !allowedFields.has(field)) || !Array.isArray(parsed.messages) || !toolsValid || parsed.model !== model || parsed.stream !== true || requestedLimits.length !== 1 || !Number.isSafeInteger(requestedTokens) || requestedTokens < 1 || requestedTokens > maxOutputTokens || (parsed.n !== undefined && parsed.n !== 1)",
})

/**
 * Program lines that encode, parse, read and sync v2 exchange slots inside a gateway. They expect
 * `fs`, `createHash`, `slotSchema`, `maxExchangeBytes`, `maxTransportBytes` and
 * `exchangeDirectory` in scope. Shared by the fixture and live gateways so both write slots the host
 * parser above accepts; the fixture gateway's bytes, and so its digest, stay unchanged.
 */
export const TASK_WORLD_PI_EXCHANGE_V2_SLOT_CODEC_SOURCE: readonly string[] = Object.freeze([
  "const decodeUtf8 = bytes => new globalThis.TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)",
  "const sameBytes = (left, right) => left.byteLength === right.byteLength && createHash('sha256').update(left).digest('hex') === createHash('sha256').update(right).digest('hex')",
  "const sha256 = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`",
  "const recordedSlot = bytes => Buffer.from(JSON.stringify({ base64: bytes.toString('base64'), schema: slotSchema, sha256: sha256(bytes), size_bytes: bytes.byteLength, state: 'recorded' }), 'utf8')",
  "const withheldSlot = (reason, digest) => Buffer.from(JSON.stringify({ reason, schema: slotSchema, sha256: digest, state: 'withheld' }), 'utf8')",
  "const parseSlot = slotBytes => {",
  "  if (slotBytes.byteLength < 1 || slotBytes.byteLength > maxTransportBytes) return null",
  "  let value",
  "  try { value = JSON.parse(decodeUtf8(slotBytes)) } catch { return null }",
  "  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.schema !== slotSchema || !/^sha256:[a-f0-9]{64}$/u.test(value.sha256)) return null",
  "  if (value.state === 'recorded') {",
  "    if (Object.keys(value).sort().join(',') !== 'base64,schema,sha256,size_bytes,state' || typeof value.base64 !== 'string' || value.base64.length > maxTransportBytes || !Number.isSafeInteger(value.size_bytes)) return null",
  "    const decoded = Buffer.from(value.base64, 'base64')",
  "    if (decoded.byteLength > maxExchangeBytes || decoded.toString('base64') !== value.base64 || decoded.byteLength !== value.size_bytes || sha256(decoded) !== value.sha256 || !sameBytes(recordedSlot(decoded), slotBytes)) return null",
  "    return value",
  "  }",
  "  if (value.state === 'withheld') {",
  "    if (Object.keys(value).sort().join(',') !== 'reason,schema,sha256,state' || value.reason !== 'credential_detected' || !sameBytes(withheldSlot(value.reason, value.sha256), slotBytes)) return null",
  "    return value",
  "  }",
  "  return null",
  "}",
  "const readSlot = path => { const stats = fs.lstatSync(path); if (!stats.isFile() || stats.size < 1 || stats.size > maxTransportBytes) return null; const bytes = fs.readFileSync(path); return bytes.byteLength === stats.size && bytes.byteLength <= maxTransportBytes ? bytes : null }",
  "const syncDirectory = () => { const directory = fs.openSync(exchangeDirectory, 'r'); try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) } }",
])

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

export type TaskWorldPiExchangeV2GatewayInput = Readonly<{
  profile: typeof TASK_WORLD_PI_SOCKET_V2_PROFILE
  taskId: string
  attemptId: string
  model: string
  candidateUid: number
  maxRequests: number
  maxRequestBytes: number
  maxOutputTokens: number
  deadlineMs: number
  fixture: readonly TaskWorldPiFixtureStep[]
}>

type TaskWorldPiExchangeV2SourceFields = Readonly<{
  profile: unknown
  task_id: unknown
  attempt_id: unknown
  model: unknown
  user_namespace?: unknown
  candidate: unknown
  gateway: unknown
}>

/** Generates the dormant v2 fixture gateway with provider-neutral durable exchange slots. */
export function taskWorldPiExchangeV2GatewaySource(
  input: TaskWorldPiExchangeV2GatewayInput,
): string {
  if (
    input.profile !== TASK_WORLD_PI_SOCKET_V2_PROFILE ||
    !TASK_WORLD_TASK_ID_PATTERN.test(input.taskId) ||
    !TASK_WORLD_PI_ATTEMPT_ID_PATTERN.test(input.attemptId) ||
    !PiModelIdSchema.safeParse(input.model).success ||
    !Number.isSafeInteger(input.candidateUid) ||
    // 0 only as the container user a rootless daemon maps to the host user.
    input.candidateUid < 0 ||
    input.candidateUid > 2_147_483_647 ||
    !Number.isSafeInteger(input.maxRequests) ||
    input.maxRequests < 1 ||
    input.maxRequests > 100 ||
    !Number.isSafeInteger(input.maxRequestBytes) ||
    input.maxRequestBytes < 1 ||
    input.maxRequestBytes > 1024 * 1024 ||
    !Number.isSafeInteger(input.maxOutputTokens) ||
    input.maxOutputTokens < 1 ||
    input.maxOutputTokens > 8192 ||
    !Number.isSafeInteger(input.deadlineMs) ||
    input.deadlineMs < 1_000 ||
    input.deadlineMs > 1_200_000 ||
    !isTaskWorldPiFixture(input.fixture)
  )
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")

  const fixtureResponses = input.fixture.map((step, index) =>
    fixtureResponse(step, index, input.model),
  )
  const source = [
    'const http = require("node:http")',
    'const fs = require("node:fs")',
    'const { createHash } = require("node:crypto")',
    `const fixtureResponses = ${JSON.stringify(fixtureResponses)}`,
    `const taskId = ${JSON.stringify(input.taskId)}`,
    `const attemptId = ${JSON.stringify(input.attemptId)}`,
    `const model = ${JSON.stringify(input.model)}`,
    `const candidateUid = ${input.candidateUid}`,
    `const maxRequests = ${input.maxRequests}`,
    `const maxRequestBytes = ${input.maxRequestBytes}`,
    `const maxOutputTokens = ${input.maxOutputTokens}`,
    `const maxResponseBytes = ${MAX_RESPONSE_BYTES}`,
    `const maxExchangeBytes = ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES}`,
    `const maxTransportBytes = ${TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES}`,
    `const slotSchema = ${JSON.stringify(EXCHANGE_SLOT_SCHEMA)}`,
    `const ledgerPath = ${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)}`,
    `const exchangeDirectory = ${JSON.stringify(EXCHANGE_DIRECTORY)}`,
    ...TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.declarations,
    "let fixtureCalls = 0",
    "const fixtureUpstream = () => { fixtureCalls += 1; return fixtureCalls <= fixtureResponses.length ? new Response(fixtureResponses[fixtureCalls - 1], { status: 200, headers: { 'content-type': 'text/event-stream' } }) : new Response('{\"error\":\"fixture_exhausted\"}', { status: 404, headers: { 'content-type': 'application/json' } }) }",
    "const ledger = fs.openSync(ledgerPath, 'wx', 0o600)",
    "fs.fsyncSync(ledger)",
    "const initialDirectory = fs.openSync(exchangeDirectory, 'r')",
    "fs.fsyncSync(initialDirectory)",
    "fs.closeSync(initialDirectory)",
    "const durable = event => { const bytes = Buffer.from(`${JSON.stringify({ task_id: taskId, attempt_id: attemptId, ...event })}\\n`, 'utf8'); let offset = 0; while (offset < bytes.byteLength) { const written = fs.writeSync(ledger, bytes, offset, bytes.byteLength - offset); if (written <= 0) throw new Error('GATEWAY_LEDGER_WRITE_FAILED'); offset += written }; fs.fsyncSync(ledger) }",
    ...TASK_WORLD_PI_EXCHANGE_V2_SLOT_CODEC_SOURCE,
    "const commitSlot = (number, side, bytes) => {",
    "  if (bytes.byteLength > maxExchangeBytes) return 'exchange_budget_exceeded'",
    "  const slotBytes = recordedSlot(bytes)",
    "  if (slotBytes.byteLength > maxTransportBytes) return 'exchange_budget_exceeded'",
    "  const stem = `${String(number).padStart(6, '0')}-${side}`",
    "  const temporary = `${exchangeDirectory}/.${stem}.tmp`",
    "  const final = `${exchangeDirectory}/${stem}.slot`",
    "  let descriptor",
    "  let writeTemporary = false",
    "  try {",
    "    try { const existing = readSlot(final); const parsed = existing === null ? null : parseSlot(existing); if (parsed === null || parsed.state !== 'recorded' || !sameBytes(existing, slotBytes)) return 'exchange_conflict'; syncDirectory(); try { fs.unlinkSync(temporary) } catch {}; return 'committed' } catch (error) { if (!error || error.code !== 'ENOENT') throw error }",
    "    try { descriptor = fs.openSync(temporary, 'wx', 0o600); writeTemporary = true } catch (error) {",
    "      if (!error || error.code !== 'EEXIST') throw error",
    "      const existingTemporary = readSlot(temporary)",
    "      if (existingTemporary !== null && parseSlot(existingTemporary)?.state === 'recorded' && sameBytes(existingTemporary, slotBytes)) { descriptor = fs.openSync(temporary, 'r') }",
    "      else { fs.unlinkSync(temporary); descriptor = fs.openSync(temporary, 'wx', 0o600); writeTemporary = true }",
    "    }",
    "    if (writeTemporary) { let offset = 0; while (offset < slotBytes.byteLength) { const written = fs.writeSync(descriptor, slotBytes, offset, slotBytes.byteLength - offset); if (written <= 0) throw new Error('EXCHANGE_WRITE_FAILED'); offset += written } }",
    "    fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined",
    "    try { fs.linkSync(temporary, final) } catch (error) { if (!error || error.code !== 'EEXIST') throw error; const existing = readSlot(final); const parsed = existing === null ? null : parseSlot(existing); if (parsed === null || parsed.state !== 'recorded' || !sameBytes(existing, slotBytes)) return 'exchange_conflict' }",
    "    try { syncDirectory() } catch { const committed = readSlot(final); const parsed = committed === null ? null : parseSlot(committed); if (parsed === null || parsed.state !== 'recorded' || !sameBytes(committed, slotBytes)) return 'exchange_conflict'; syncDirectory() }",
    "    return 'committed'",
    "  } finally {",
    "    if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }",
    "    try { fs.unlinkSync(temporary) } catch {}",
    "  }",
    "}",
    `const deadlineAt = Date.now() + ${input.deadlineMs}`,
    "let requests = 0",
    "let active = false",
    "let exchangeBytes = 0",
    "let deadlineRejectionRecorded = false",
    "const server = http.createServer(async (request, response) => {",
    '  if (request.method === "GET" && request.url === "/health") { response.writeHead(200).end("ok"); return }',
    "  if (request.method === 'POST' && request.url === '/v1/chat/completions' && Date.now() >= deadlineAt) { if (!deadlineRejectionRecorded) { durable({ state: 'rejected_after_deadline' }); deadlineRejectionRecorded = true }; response.writeHead(403).end(); return }",
    '  if (request.method !== "POST" || request.url !== "/v1/chat/completions" || active || requests >= maxRequests) { response.writeHead(403).end(); return }',
    "  active = true",
    "  requests += 1",
    "  const number = requests",
    "  durable({ request: number, state: 'admitted' })",
    "  const reject = (status, reason) => { durable({ request: number, state: 'rejected_before_forward', reason }); response.writeHead(status).end() }",
    "  let forwarded = false",
    "  let terminalRecorded = false",
    "  try {",
    "    const chunks = []",
    "    let length = 0",
    "    for await (const chunk of request) { length += chunk.byteLength; if (length > maxRequestBytes) { reject(413, 'request_bytes'); terminalRecorded = true; return }; if (exchangeBytes + length > maxExchangeBytes) { reject(507, 'exchange_budget_exceeded'); terminalRecorded = true; return }; chunks.push(chunk) }",
    "    const receivedBody = Buffer.concat(chunks, length)",
    "    const parsed = JSON.parse(decodeUtf8(receivedBody))",
    ...TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.checks,
    `    if (${TASK_WORLD_PI_EXCHANGE_V2_REQUEST_POLICY_SOURCE.refusal}) { reject(422, 'request_policy'); terminalRecorded = true; return }`,
    "    const body = Buffer.from(JSON.stringify(parsed), 'utf8')",
    "    if (body.byteLength > maxRequestBytes) { reject(413, 'normalized_request_bytes'); terminalRecorded = true; return }",
    "    if (exchangeBytes + receivedBody.byteLength > maxExchangeBytes) { reject(507, 'exchange_budget_exceeded'); terminalRecorded = true; return }",
    "    let commit",
    "    try { commit = commitSlot(number, 'request', receivedBody) } catch { reject(507, 'request_commit_failed'); terminalRecorded = true; return }",
    "    if (commit !== 'committed') { reject(507, commit === 'exchange_conflict' ? commit : commit === 'exchange_budget_exceeded' ? commit : 'request_commit_failed'); terminalRecorded = true; return }",
    "    exchangeBytes += receivedBody.byteLength",
    "    const receivedSha = `sha256:${createHash('sha256').update(receivedBody).digest('hex')}`",
    "    const forwardedSha = `sha256:${createHash('sha256').update(body).digest('hex')}`",
    "    durable({ request: number, state: 'forwarded', received_sha256: receivedSha, request_sha256: forwardedSha })",
    "    forwarded = true",
    "    const upstream = fixtureUpstream()",
    "    const responseChunks = []",
    "    let responseBytes = 0",
    "    for await (const chunk of upstream.body) { responseBytes += chunk.byteLength; if (responseBytes > maxResponseBytes) { durable({ request: number, state: 'unknown_after_forward', reason: 'response_bytes' }); terminalRecorded = true; response.writeHead(502).end(); return }; responseChunks.push(chunk) }",
    "    const upstreamBytes = Buffer.concat(responseChunks, responseBytes)",
    "    const prepared = Buffer.from(decodeUtf8(upstreamBytes), 'utf8')",
    "    if (exchangeBytes + prepared.byteLength > maxExchangeBytes) { durable({ request: number, state: 'unknown_after_forward', reason: 'exchange_budget_exceeded' }); terminalRecorded = true; response.writeHead(507).end(); return }",
    "    try { commit = commitSlot(number, 'response', prepared) } catch { durable({ request: number, state: 'unknown_after_forward', reason: 'response_commit_failed' }); terminalRecorded = true; response.writeHead(502).end(); return }",
    "    if (commit !== 'committed') { durable({ request: number, state: 'unknown_after_forward', reason: commit === 'exchange_budget_exceeded' || commit === 'exchange_conflict' ? commit : 'response_commit_failed' }); terminalRecorded = true; response.writeHead(502).end(); return }",
    "    exchangeBytes += prepared.byteLength",
    "    durable({ request: number, state: 'upstream_completed', upstream_status: upstream.status, response_bytes: responseBytes, upstream_sha256: `sha256:${createHash('sha256').update(upstreamBytes).digest('hex')}`, prepared_response_sha256: `sha256:${createHash('sha256').update(prepared).digest('hex')}` })",
    "    terminalRecorded = true",
    "    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' }).end(prepared)",
    "  } catch { if (!terminalRecorded) durable({ request: number, state: forwarded ? 'unknown_after_forward' : 'rejected_before_forward', reason: 'exception' }); if (!response.headersSent) response.writeHead(502).end(); else response.end() }",
    "  finally { active = false }",
    "})",
    `server.listen(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, () => { fs.chmodSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, 0o600); fs.chownSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, candidateUid, 0); process.stdout.write(${JSON.stringify(`${TASK_WORLD_PI_GATEWAY_READY}\n`)}) })`,
    `setTimeout(() => { durable({ state: 'deadline_reached', active_request: active ? requests : null }); process.exit(0) }, ${input.deadlineMs})`,
  ].join("\n")
  if (Buffer.byteLength(source, "utf8") > MAX_GATEWAY_SOURCE_BYTES)
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  return source
}

/**
 * The gateway hands its socket to the container user the candidate runs as: the request's host
 * user, or 0 on a rootless daemon. A request without `user_namespace` maps exactly as before.
 */
export function taskWorldPiExchangeV2RequestGatewaySource(
  fields: Readonly<{
    task_id: string
    attempt_id: string
    model: TaskWorldPiExchangeV2GatewayInput["model"]
    /** Present only for a rootless daemon, where the candidate runs as container 0:0. */
    user_namespace?: "rootless"
    candidate: Readonly<{ user: Readonly<{ uid: number }> }>
    gateway: Readonly<{
      max_requests: number
      max_request_bytes: number
      max_output_tokens: number
      deadline_ms: number
      fixture: readonly TaskWorldPiFixtureStep[]
    }>
  }>,
): string {
  return taskWorldPiExchangeV2GatewaySource({
    profile: TASK_WORLD_PI_SOCKET_V2_PROFILE,
    taskId: fields.task_id,
    attemptId: fields.attempt_id,
    model: fields.model,
    candidateUid: fields.user_namespace === "rootless" ? 0 : fields.candidate.user.uid,
    maxRequests: fields.gateway.max_requests,
    maxRequestBytes: fields.gateway.max_request_bytes,
    maxOutputTokens: fields.gateway.max_output_tokens,
    deadlineMs: fields.gateway.deadline_ms,
    fixture: fields.gateway.fixture,
  })
}

export function validatePiSocketV2DerivedFields(input: TaskWorldPiExchangeV2SourceFields): boolean {
  if (input.user_namespace !== undefined && input.user_namespace !== "rootless") return false
  const candidate = asRecord(input.candidate)
  const gateway = asRecord(input.gateway)
  const user = candidate === null ? null : asRecord(candidate["user"])
  if (
    input.profile !== TASK_WORLD_PI_SOCKET_V2_PROFILE ||
    typeof input.task_id !== "string" ||
    typeof input.attempt_id !== "string" ||
    !PiModelIdSchema.safeParse(input.model).success ||
    candidate === null ||
    user === null ||
    gateway === null ||
    candidate["executable"] !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE.executable ||
    canonicalJson(candidate["environment"]) !==
      canonicalJson(TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE.environment) ||
    candidate["working_directory"] !==
      TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE.working_directory ||
    candidate["network"] !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE.network ||
    !Array.isArray(candidate["argv"]) ||
    canonicalJson(candidate["argv"]) !==
      canonicalJson(taskWorldPiCandidateArgv(input.model as string)) ||
    gateway["executable"] !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY.executable ||
    gateway["network"] !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY.network ||
    !isTaskWorldPiFixture(gateway["fixture"]) ||
    gateway["fixture_digest"] !== taskWorldPiFixtureDigest(gateway["fixture"])
  )
    return false
  try {
    return (
      gateway["source_digest"] ===
      taskWorldPiGatewaySourceDigest(
        taskWorldPiExchangeV2RequestGatewaySource({
          task_id: input.task_id,
          attempt_id: input.attempt_id,
          model: input.model as string,
          ...(input.user_namespace === "rootless" ? { user_namespace: "rootless" as const } : {}),
          candidate: { user: { uid: user["uid"] as number } },
          gateway: {
            max_requests: gateway["max_requests"] as number,
            max_request_bytes: gateway["max_request_bytes"] as number,
            max_output_tokens: gateway["max_output_tokens"] as number,
            deadline_ms: gateway["deadline_ms"] as number,
            fixture: gateway["fixture"],
          },
        }),
      )
    )
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function fixtureResponse(step: TaskWorldPiFixtureStep, index: number, model: string): string {
  const event = (delta: Readonly<Record<string, unknown>>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "goppi-fixture",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`
  if (step.kind === "final")
    return `${event({ role: "assistant", content: step.text })}${event({}, "stop")}data: [DONE]\n\n`
  return `${event({
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id: `goppi-fixture-${index + 1}`,
        type: "function",
        function: { name: step.tool, arguments: canonicalJson(step.arguments) },
      },
    ],
  })}${event({}, "tool_calls")}data: [DONE]\n\n`
}
