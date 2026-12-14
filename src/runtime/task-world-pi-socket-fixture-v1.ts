import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { GLM_CODING_PLAN_URL } from "../contracts/pi-provider.js"
import {
  isTaskWorldLivePolicyModel,
  type TaskWorldLivePolicyModel,
} from "../contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TASK_ID_PATTERN,
} from "../contracts/task-world-id.js"

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
// The source is one `node -e` argument; Linux caps a single argument at 128 KiB.
const MAX_GATEWAY_SOURCE_BYTES = 96 * 1024
export const TASK_WORLD_PI_SOCKET_FIXTURE_V1_PROFILE = "pi_socket_fixture_v1" as const
export const TASK_WORLD_PI_GATEWAY_HELD_KEY = "goppi-gateway-held" as const
export const TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE = Object.freeze({
  executable: "/bin/sh" as const,
  environment: Object.freeze({
    HOME: "/tmp/goppi-home" as const,
    ZAI_API_KEY: TASK_WORLD_PI_GATEWAY_HELD_KEY,
  }),
  working_directory: "/work" as const,
  network: "none" as const,
})
export const TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY = Object.freeze({
  executable: "/usr/local/bin/node" as const,
  network: "none" as const,
})
export const TASK_WORLD_PI_GATEWAY_SOCKET = "/goppi/gateway/proxy.sock" as const
export const TASK_WORLD_PI_GATEWAY_LEDGER = "/goppi/gateway/requests.ndjson" as const
/** Printed once after the socket is restricted to the candidate UID. */
export const TASK_WORLD_PI_GATEWAY_READY = "goppi-gateway-ready" as const
export const TASK_WORLD_PI_FIXTURE_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const

export type TaskWorldPiFixtureTool = (typeof TASK_WORLD_PI_FIXTURE_TOOLS)[number]
/** One deterministic in-process provider response; it is not a model output. */
export type TaskWorldPiFixtureStep =
  | Readonly<{
      kind: "tool_call"
      tool: TaskWorldPiFixtureTool
      arguments: Readonly<Record<string, string | number | boolean>>
    }>
  | Readonly<{ kind: "final"; text: string }>

export type TaskWorldPiGatewayInput = Readonly<{
  taskId: string
  attemptId: string
  model: "glm-5.3-flash" | "glm-5.3"
  candidateUid: number
  maxRequests: number
  maxRequestBytes: number
  maxOutputTokens: number
  /** Wall-clock budget from gateway process start; omitted only by the unbound live policy. */
  deadlineMs?: number
  /** Present only for the network-free fixture profile, which never reads a provider key. */
  fixture?: readonly TaskWorldPiFixtureStep[]
}>

export type TaskWorldPiGatewaySourceFields = Readonly<{
  task_id: string
  attempt_id: string
  model: TaskWorldPiGatewayInput["model"]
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
}>

/** Fixed coding-plan gateway source; the caller still owns the task grant and Docker lifecycle. */
export function taskWorldPiGatewaySource(input: TaskWorldPiGatewayInput): string {
  if (
    !TASK_WORLD_TASK_ID_PATTERN.test(input.taskId) ||
    !TASK_WORLD_PI_ATTEMPT_ID_PATTERN.test(input.attemptId) ||
    !["glm-5.3-flash", "glm-5.3"].includes(input.model) ||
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
    (input.deadlineMs !== undefined &&
      (!Number.isSafeInteger(input.deadlineMs) ||
        input.deadlineMs < 1_000 ||
        input.deadlineMs > 1_200_000)) ||
    (input.fixture !== undefined &&
      (input.deadlineMs === undefined || !isTaskWorldPiFixture(input.fixture)))
  )
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  const fixture = input.fixture
  const deadline = input.deadlineMs
  const source = [
    'const http = require("node:http")',
    'const fs = require("node:fs")',
    'const { createHash } = require("node:crypto")',
    fixture === undefined
      ? `const endpoint = ${JSON.stringify(`${GLM_CODING_PLAN_URL}/chat/completions`)}`
      : `const fixtureResponses = ${JSON.stringify(fixture.map((step, index) => fixtureResponse(step, index, input.model)))}`,
    `const taskId = ${JSON.stringify(input.taskId)}`,
    `const attemptId = ${JSON.stringify(input.attemptId)}`,
    `const model = ${JSON.stringify(input.model)}`,
    `const candidateUid = ${input.candidateUid}`,
    `const maxRequests = ${input.maxRequests}`,
    `const maxRequestBytes = ${input.maxRequestBytes}`,
    `const maxOutputTokens = ${input.maxOutputTokens}`,
    `const maxResponseBytes = ${MAX_RESPONSE_BYTES}`,
    `const ledgerPath = ${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)}`,
    "const allowedFields = new Set(['max_tokens','messages','model','reasoning_effort','stream','stream_options','thinking','tool_stream','tools'])",
    "const allowedTools = ['read','bash','edit','write','grep','find','ls']",
    ...(fixture === undefined
      ? [
          "const key = process.env.ZAI_API_KEY",
          'if (typeof key !== "string" || key.length === 0 || /[\\r\\n\\0]/u.test(key)) process.exit(2)',
        ]
      : [
          // Like a provider, the fixture sees only forwarded requests: rejections consume no step.
          "let fixtureCalls = 0",
          "const fixtureUpstream = () => { fixtureCalls += 1; return fixtureCalls <= fixtureResponses.length ? new Response(fixtureResponses[fixtureCalls - 1], { status: 200, headers: { 'content-type': 'text/event-stream' } }) : new Response('{\"error\":\"fixture_exhausted\"}', { status: 404, headers: { 'content-type': 'application/json' } }) }",
        ]),
    "const ledger = fs.openSync(ledgerPath, 'wx', 0o600)",
    "fs.fsyncSync(ledger)",
    "const directory = fs.openSync('/goppi/gateway', 'r')",
    "fs.fsyncSync(directory)",
    "fs.closeSync(directory)",
    "const durable = event => { const bytes = Buffer.from(`${JSON.stringify({ task_id: taskId, attempt_id: attemptId, ...event })}\\n`, 'utf8'); let offset = 0; while (offset < bytes.byteLength) { const written = fs.writeSync(ledger, bytes, offset, bytes.byteLength - offset); if (written <= 0) throw new Error('GATEWAY_LEDGER_WRITE_FAILED'); offset += written }; fs.fsyncSync(ledger) }",
    ...(deadline === undefined ? [] : [`const deadlineAt = Date.now() + ${deadline}`]),
    "let requests = 0",
    "let active = false",
    "const server = http.createServer(async (request, response) => {",
    '  if (request.method === "GET" && request.url === "/health") { response.writeHead(200).end("ok"); return }',
    ...(deadline === undefined
      ? []
      : [
          '  if (request.method === "POST" && request.url === "/v1/chat/completions" && Date.now() >= deadlineAt) { durable({ state: \'rejected_after_deadline\' }); response.writeHead(403).end(); return }',
        ]),
    '  if (request.method !== "POST" || request.url !== "/v1/chat/completions" || active || requests >= maxRequests) { response.writeHead(403).end(); return }',
    "  active = true",
    "  requests += 1",
    "  const number = requests",
    "  durable({ request: number, state: 'admitted' })",
    "  const reject = (status, reason) => { durable({ request: number, state: 'rejected_before_forward', reason }); response.writeHead(status).end() }",
    "  let forwarded = false",
    "  try {",
    "    const chunks = []",
    "    let length = 0",
    "    for await (const chunk of request) { length += chunk.byteLength; if (length > maxRequestBytes) { reject(413, 'request_bytes'); return }; chunks.push(chunk) }",
    "    const receivedBody = Buffer.concat(chunks, length)",
    "    const parsed = JSON.parse(receivedBody.toString('utf8'))",
    "    const requestedLimits = [parsed?.max_tokens, parsed?.max_completion_tokens].filter(value => value !== undefined)",
    "    const requestedTokens = requestedLimits[0]",
    "    const tools = parsed?.tools",
    "    const toolNames = Array.isArray(tools) ? tools.map(tool => tool?.function?.name) : []",
    "    const toolsValid = Array.isArray(tools) && tools.length === allowedTools.length && tools.every(tool => tool?.type === 'function') && new Set(toolNames).size === allowedTools.length && allowedTools.every(name => toolNames.includes(name))",
    "    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some(field => !allowedFields.has(field)) || !Array.isArray(parsed.messages) || !toolsValid || parsed.model !== model || parsed.stream !== true || requestedLimits.length !== 1 || !Number.isSafeInteger(requestedTokens) || requestedTokens < 1 || requestedTokens > maxOutputTokens || (parsed.n !== undefined && parsed.n !== 1)) { reject(422, 'request_policy'); return }",
    "    const body = Buffer.from(JSON.stringify(parsed), 'utf8')",
    "    if (body.byteLength > maxRequestBytes) { reject(413, 'normalized_request_bytes'); return }",
    "    const receivedSha = `sha256:${createHash('sha256').update(receivedBody).digest('hex')}`",
    "    const forwardedSha = `sha256:${createHash('sha256').update(body).digest('hex')}`",
    "    durable({ request: number, state: 'forwarded', received_sha256: receivedSha, request_sha256: forwardedSha })",
    "    forwarded = true",
    fixture === undefined
      ? "    const upstream = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body, redirect: 'error', signal: AbortSignal.timeout(120000) })"
      : "    const upstream = fixtureUpstream()",
    "    const responseChunks = []",
    "    let responseBytes = 0",
    "    for await (const chunk of upstream.body) { responseBytes += chunk.byteLength; if (responseBytes > maxResponseBytes) { durable({ request: number, state: 'unknown_after_forward', reason: 'response_bytes' }); response.writeHead(502).end(); return }; responseChunks.push(chunk) }",
    "    const upstreamBytes = Buffer.concat(responseChunks, responseBytes)",
    "    const raw = upstreamBytes.toString('utf8')",
    fixture === undefined
      ? "    const safe = raw.replaceAll(key, '[redacted]')"
      : "    const safe = raw",
    "    const prepared = Buffer.from(safe, 'utf8')",
    "    durable({ request: number, state: 'upstream_completed', upstream_status: upstream.status, response_bytes: responseBytes, upstream_sha256: `sha256:${createHash('sha256').update(upstreamBytes).digest('hex')}`, prepared_response_sha256: `sha256:${createHash('sha256').update(prepared).digest('hex')}` })",
    "    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' }).end(prepared)",
    "  } catch { durable({ request: number, state: forwarded ? 'unknown_after_forward' : 'rejected_before_forward', reason: 'exception' }); if (!response.headersSent) response.writeHead(502).end(); else response.end() }",
    "  finally { active = false }",
    "})",
    // chmod precedes chown so the gateway needs CAP_CHOWN but not CAP_FOWNER.
    `server.listen(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, () => { fs.chmodSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, 0o600); fs.chownSync(${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}, candidateUid, 0); process.stdout.write(${JSON.stringify(`${TASK_WORLD_PI_GATEWAY_READY}\n`)}) })`,
    ...(deadline === undefined
      ? []
      : [
          `setTimeout(() => { durable({ state: 'deadline_reached', active_request: active ? requests : null }); process.exit(0) }, ${deadline})`,
        ]),
  ].join("\n")
  if (Buffer.byteLength(source, "utf8") > MAX_GATEWAY_SOURCE_BYTES)
    throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  return source
}

/** A credential-free loopback relay for Pi in a network-none container. */
export function taskWorldPiRelaySource(): string {
  return [
    'const http = require("node:http")',
    'const fs = require("node:fs")',
    `const socketPath = ${JSON.stringify(TASK_WORLD_PI_GATEWAY_SOCKET)}`,
    "http.createServer((request, response) => {",
    "  const upstream = http.request({ socketPath, path: request.url, method: request.method, headers: { 'content-type': request.headers['content-type'] || 'application/json' } }, (received) => { response.writeHead(received.statusCode || 502, { 'content-type': received.headers['content-type'] || 'text/plain' }); received.pipe(response) })",
    "  upstream.on('error', () => { if (!response.headersSent) response.writeHead(502).end(); else response.end() })",
    "  request.pipe(upstream)",
    "}).listen(8080, '127.0.0.1', () => fs.writeFileSync('/tmp/goppi-pi-relay-ready', 'ready'))",
  ].join("\n")
}

/**
 * Fixed `/bin/sh` bootstrap for the network-none Pi candidate. Pi reads the instruction from the
 * container's stdin; the relay must not consume it. The model is written into the script, so only
 * a model a stored live policy names is accepted: the live models, which the live policy owner
 * lists once, and the retired `glm-5.3`, which together cover every fixture policy's model.
 */
export function taskWorldPiCandidateArgv(model: TaskWorldLivePolicyModel): readonly string[] {
  if (!isTaskWorldLivePolicyModel(model))
    throw new TypeError("TASK_WORLD_PI_CANDIDATE_MODEL_INVALID")
  const relay = Buffer.from(taskWorldPiRelaySource(), "utf8").toString("base64")
  return [
    "-ceu",
    [
      "mkdir -p /tmp/pi-agent /tmp/goppi-home",
      `node -e "eval(Buffer.from('${relay}','base64').toString('utf8'))" </dev/null >/tmp/pi-relay.log 2>&1 &`,
      "i=0",
      'while [ ! -f /tmp/goppi-pi-relay-ready ]; do i=$((i+1)); [ "$i" -le 50 ] || exit 70; sleep 0.1; done',
      "cp /goppi/controls/models.json /tmp/pi-agent/models.json",
      "cp /goppi/controls/settings.json /tmp/pi-agent/settings.json",
      "export PI_CODING_AGENT_DIR=/tmp/pi-agent HOME=/tmp/goppi-home",
      `exec pi --mode json -p --no-session --offline --no-context-files --no-approve --no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp --tools read,bash,edit,write,grep,find,ls --model zai/${model}:low`,
    ].join("\n"),
  ]
}

export function taskWorldPiSocketFixtureV1CandidateFields(
  model: TaskWorldPiGatewayInput["model"],
): Readonly<{
  executable: "/bin/sh"
  argv: readonly string[]
  environment: Readonly<{ HOME: "/tmp/goppi-home"; ZAI_API_KEY: "goppi-gateway-held" }>
  working_directory: "/work"
  network: "none"
}> {
  return Object.freeze({
    ...TASK_WORLD_PI_SOCKET_FIXTURE_V1_CANDIDATE,
    argv: taskWorldPiCandidateArgv(model),
  })
}

export function taskWorldPiGatewaySourceDigest(source: string): string {
  return calculateLengthPrefixedSha256(["goppi:task-world-pi-gateway-source:v1", source])
}

export function taskWorldPiFixtureDigest(fixture: readonly TaskWorldPiFixtureStep[]): string {
  return calculateLengthPrefixedSha256(["goppi:task-world-pi-fixture:v1", canonicalJson(fixture)])
}

/**
 * The frozen v1 request-to-gateway-source mapping used by writers and historical readers. The
 * gateway hands its socket to the container user the candidate runs as: the request's host user,
 * or 0 on a rootless daemon. A request without `user_namespace` maps exactly as before.
 */
export function taskWorldPiRequestGatewaySource(fields: TaskWorldPiGatewaySourceFields): string {
  return taskWorldPiGatewaySource({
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

export function taskWorldPiSocketFixtureV1GatewayFields(
  fields: TaskWorldPiGatewaySourceFields,
): Readonly<{
  executable: "/usr/local/bin/node"
  source_digest: string
  fixture_digest: string
  network: "none"
}> {
  return Object.freeze({
    ...TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY,
    source_digest: taskWorldPiGatewaySourceDigest(taskWorldPiRequestGatewaySource(fields)),
    fixture_digest: taskWorldPiFixtureDigest(fields.gateway.fixture),
  })
}

/** Bounded fixture definition: 1-16 steps, local tool names only, at most 64 KiB canonical JSON. */
export function isTaskWorldPiFixture(value: unknown): value is readonly TaskWorldPiFixtureStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) return false
  for (const step of value) {
    if (typeof step !== "object" || step === null || Array.isArray(step)) return false
    const record = step as Record<string, unknown>
    if (record["kind"] === "final") {
      if (
        Object.keys(record).sort().join(",") !== "kind,text" ||
        typeof record["text"] !== "string" ||
        record["text"].length === 0 ||
        Buffer.byteLength(record["text"], "utf8") > 16 * 1024
      )
        return false
      continue
    }
    const args = record["arguments"]
    if (
      record["kind"] !== "tool_call" ||
      Object.keys(record).sort().join(",") !== "arguments,kind,tool" ||
      !TASK_WORLD_PI_FIXTURE_TOOLS.includes(record["tool"] as TaskWorldPiFixtureTool) ||
      typeof args !== "object" ||
      args === null ||
      Array.isArray(args) ||
      Object.keys(args).length > 8 ||
      !Object.entries(args).every(
        ([name, argument]) =>
          /^[a-z][a-z_]{0,31}$/u.test(name) &&
          (typeof argument === "boolean" ||
            (typeof argument === "number" && Number.isFinite(argument)) ||
            (typeof argument === "string" && Buffer.byteLength(argument, "utf8") <= 32 * 1024)),
      )
    )
      return false
  }
  return Buffer.byteLength(canonicalJson(value), "utf8") <= 64 * 1024
}

export function validatePiSocketFixtureV1DerivedFields(
  input: Readonly<{
    profile: unknown
    task_id: unknown
    attempt_id: unknown
    model: unknown
    user_namespace?: unknown
    candidate: unknown
    gateway: unknown
  }>,
): boolean {
  if (input.user_namespace !== undefined && input.user_namespace !== "rootless") return false
  const candidate = asRecord(input.candidate)
  const gateway = asRecord(input.gateway)
  const user = candidate === null ? null : asRecord(candidate["user"])
  if (
    input.profile !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_PROFILE ||
    typeof input.task_id !== "string" ||
    typeof input.attempt_id !== "string" ||
    (input.model !== "glm-5.3-flash" && input.model !== "glm-5.3") ||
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
    canonicalJson(candidate["argv"]) !== canonicalJson(taskWorldPiCandidateArgv(input.model)) ||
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
        taskWorldPiRequestGatewaySource({
          task_id: input.task_id,
          attempt_id: input.attempt_id,
          model: input.model,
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
