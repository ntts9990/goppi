import { createHash } from "node:crypto"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  isValidOpenAiCompatibleEndpoint,
  ProviderCredentialEnvNameSchema,
  parseOpenAiCompatibleEndpoint,
} from "../contracts/pi-provider.js"
import {
  isTaskWorldLivePolicyModel,
  TASK_WORLD_LEGACY_LIVE,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  type TaskWorldLivePolicyModel,
} from "../contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TASK_ID_PATTERN,
} from "../contracts/task-world-id.js"
import { credentialLeakScannable } from "../security/credential-leak-scan.js"
import {
  DOCKER_LIMIT_CEILINGS,
  type DockerExecutionOptions,
  dockerImageRepoDigest,
  type TaskWorldBaseFile,
  type TaskWorldPiProcessObservation,
  type TaskWorldPiRecoveryResult,
  type TaskWorldPiResourceLimits,
  type TaskWorldWorkspaceIdentity,
  taskWorldBaseInventoryDigest,
  validTaskWorldPiControls,
  validTaskWorldPiResourceLimits,
  validTaskWorldPiStdin,
  validTaskWorldPiWorkspaceSource,
} from "./docker-contracts.js"
import {
  taskWorldPiConnectRelaySource,
  taskWorldPiConnectRelaySourceDigest,
} from "./task-world-pi-connect-relay.js"
import {
  TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
  TASK_WORLD_PI_LIVE_PROFILE,
  taskWorldPiLiveGatewaySource,
} from "./task-world-pi-live-gateway.js"
import {
  TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY,
  taskWorldPiCandidateArgv,
  taskWorldPiGatewaySourceDigest,
} from "./task-world-pi-socket-fixture-v1.js"
import { TASK_WORLD_WORKSPACE_MOUNT } from "./task-world-workspace-volume.js"

/**
 * The v6 Docker request of one provider-neutral live Pi attempt (profile
 * `pi_live_openai_compatible_v1`), and the one judgment of its derived fields. It never widens v5:
 * a v5 request names a network-none fixture gateway, while v6 names a credential-holding gateway
 * on a per-attempt internal network whose only egress is a CONNECT relay limited to the policy's
 * declared HTTPS endpoint authority, and a candidate whose workspace is a Docker-owned tmpfs
 * volume under the dedicated candidate identity.
 */

/** The relay's fixed alias on the attempt's internal network, the host the gateway dials. */
export const TASK_WORLD_PI_LIVE_RELAY_ALIAS = "goppi-relay" as const
export const TASK_WORLD_PI_LIVE_RELAY_PORT = 8080
/** From accepting a connection to its complete CONNECT head; the gateway sends it at once. */
const RELAY_HEADER_TIMEOUT_MS = 10_000
/**
 * The candidate's memory holds the whole runtime workspace (tmpfs charges its pages to the writer),
 * its `/tmp` tmpfs and at least this working set; swap equals memory, so a full workspace ends in
 * ENOSPC rather than swap.
 */
export const TASK_WORLD_PI_LIVE_CANDIDATE_HEADROOM_BYTES = 64 * 1024 * 1024
/** Each admitted live request adds at most a few bounded ledger lines. */
const LEDGER_BYTES_PER_REQUEST = 2_048
const LEDGER_FIXED_BYTES = 4_096

export type TaskWorldPiLiveWorkspaceLimits = Readonly<{
  initial_bytes: number
  initial_entries: number
  runtime_bytes: number
  runtime_entries: number
}>

export type TaskWorldPiDockerRequestV6 = Readonly<{
  schema: "goppi.docker_process_request.v6"
  operation: "task_world_pi_live_attempt"
  profile: typeof TASK_WORLD_PI_LIVE_PROFILE | typeof TASK_WORLD_PI_LIVE_LEGACY_PROFILE
  attempt_id: string
  task_id: string
  /** The sealed live execution policy this attempt runs under. */
  policy_digest: string
  claim_digest: string
  instruction_digest: string
  /** The policy's model: the gateway admits only requests naming it, and Pi is started with it. */
  model: TaskWorldLivePolicyModel
  stdin: Readonly<{ content: string; max_bytes: number; sha256: string }>
  workspace: Readonly<{
    source_kind: "candidate_workspace"
    source_provenance: "caller_supplied_unverified"
    /** The private attempt copy seeded into the volume; the candidate never mounts it. */
    source_leaf_relative: string
    canonical_path: string
    identity: TaskWorldWorkspaceIdentity
    base_inventory_digest: string
    base_files: readonly TaskWorldBaseFile[]
    allowed_write_paths: readonly string[]
    allowed_new_paths: readonly string[]
    layout: "docker_tmpfs_volume_v1"
    limits: TaskWorldPiLiveWorkspaceLimits
    target: "/work"
  }>
  controls: Readonly<{
    source_leaf_relative: string
    canonical_path: string
    identity: TaskWorldWorkspaceIdentity
    models_sha256: string
    settings_sha256: string
    target: "/goppi/controls"
    mode: "readonly"
  }>
  candidate: Readonly<{
    image_repo_digest: string
    user: Readonly<{ uid: typeof TASK_WORLD_LIVE_CANDIDATE_UID; gid: number }>
    executable: "/bin/sh"
    argv: readonly string[]
    environment: Readonly<{ HOME: "/tmp/goppi-home" }>
    working_directory: "/work"
    network: "none"
  }>
  gateway: Readonly<{
    image_repo_digest: string
    executable: "/usr/local/bin/node"
    /** Digest of the production live gateway program these fields generate. */
    source_digest: string
    credential_name: string
    endpoint: string
    max_requests: number
    max_request_bytes: number
    max_output_tokens: number
    request_timeout_ms: number
    deadline_ms: number
    network: "internal"
  }>
  /** The CONNECT relay runs on the gateway image and holds no credential. */
  relay: Readonly<{
    source_digest: string
    egress_authority: string
  }>
  limits: Readonly<{
    workload_timeout_ms: number
    docker_cli_timeout_ms: number
    candidate: TaskWorldPiResourceLimits & Readonly<{ tmpfs_bytes: number }>
    gateway: TaskWorldPiResourceLimits
    relay: Readonly<{ memory_bytes: number; cpu_count: number; pids: number }>
  }>
}>

/**
 * Validates a v6 request: its own keys only, the shared v5 workspace, stdin and controls meanings,
 * the live policy constants, endpoint/egress authority consistency, and the candidate argv and
 * both program digests recomputed here.
 */
export function validateTaskWorldPiDockerRequestV6(
  input: unknown,
):
  | Readonly<{ ok: true; request: TaskWorldPiDockerRequestV6; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" }> {
  const invalid = { ok: false, code: "INVALID_REQUEST" } as const
  if (!isRecord(input) || !exactKeys(input, REQUEST_KEYS)) return invalid
  const attemptId = input["attempt_id"]
  const taskId = input["task_id"]
  const model = input["model"]
  const workspace = input["workspace"]
  const candidate = input["candidate"]
  const gateway = input["gateway"]
  const relay = input["relay"]
  const limits = input["limits"]
  if (
    input["schema"] !== "goppi.docker_process_request.v6" ||
    input["operation"] !== "task_world_pi_live_attempt" ||
    (input["profile"] !== TASK_WORLD_PI_LIVE_PROFILE &&
      input["profile"] !== TASK_WORLD_PI_LIVE_LEGACY_PROFILE) ||
    typeof attemptId !== "string" ||
    !TASK_WORLD_PI_ATTEMPT_ID_PATTERN.test(attemptId) ||
    typeof taskId !== "string" ||
    !TASK_WORLD_TASK_ID_PATTERN.test(taskId) ||
    !DIGEST.test(String(input["policy_digest"])) ||
    !DIGEST.test(String(input["claim_digest"])) ||
    !DIGEST.test(String(input["instruction_digest"])) ||
    !isTaskWorldLivePolicyModel(model) ||
    !validTaskWorldPiStdin(input["stdin"]) ||
    !validTaskWorldPiControls(input["controls"], attemptId) ||
    !isRecord(workspace) ||
    !exactKeys(workspace, WORKSPACE_KEYS) ||
    !validTaskWorldPiWorkspaceSource(workspace, attemptId) ||
    workspace["layout"] !== "docker_tmpfs_volume_v1" ||
    canonicalJson(workspace["limits"]) !== canonicalJson(TASK_WORLD_LIVE_WORKSPACE_LIMITS) ||
    workspace["target"] !== "/work" ||
    !isRecord(candidate) ||
    !exactKeys(candidate, CANDIDATE_KEYS) ||
    typeof candidate["image_repo_digest"] !== "string" ||
    !dockerImageRepoDigest(candidate["image_repo_digest"]) ||
    canonicalJson(candidate["user"]) !==
      canonicalJson({ uid: TASK_WORLD_LIVE_CANDIDATE_UID, gid: TASK_WORLD_LIVE_CANDIDATE_GID }) ||
    candidate["executable"] !== "/bin/sh" ||
    canonicalJson(candidate["argv"]) !==
      canonicalJson(
        taskWorldPiCandidateArgv(
          model,
          input["profile"] === TASK_WORLD_PI_LIVE_LEGACY_PROFILE ? "historical" : "current",
        ),
      ) ||
    canonicalJson(candidate["environment"]) !== canonicalJson({ HOME: "/tmp/goppi-home" }) ||
    candidate["working_directory"] !== "/work" ||
    candidate["network"] !== "none" ||
    !isRecord(gateway) ||
    !exactKeys(gateway, GATEWAY_KEYS) ||
    typeof gateway["image_repo_digest"] !== "string" ||
    !dockerImageRepoDigest(gateway["image_repo_digest"]) ||
    gateway["executable"] !== TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY.executable ||
    !ProviderCredentialEnvNameSchema.safeParse(gateway["credential_name"]).success ||
    !isValidOpenAiCompatibleEndpoint(gateway["endpoint"]) ||
    gateway["network"] !== "internal" ||
    !isRecord(relay) ||
    !exactKeys(relay, RELAY_KEYS) ||
    relay["egress_authority"] !== parseOpenAiCompatibleEndpoint(gateway["endpoint"]).authority ||
    !isRecord(limits) ||
    !exactKeys(limits, LIMIT_KEYS) ||
    !positiveInteger(limits["workload_timeout_ms"], 600_000) ||
    limits["workload_timeout_ms"] < 1_000 ||
    !positiveInteger(
      limits["docker_cli_timeout_ms"],
      DOCKER_LIMIT_CEILINGS.docker_cli_timeout_ms,
    ) ||
    !validTaskWorldPiResourceLimits(limits["candidate"], true) ||
    !validTaskWorldPiResourceLimits(limits["gateway"], false) ||
    !validRelayLimits(limits["relay"]) ||
    !positiveInteger(gateway["max_requests"], 100) ||
    !positiveInteger(gateway["deadline_ms"], 1_200_000) ||
    // The gateway starts before the candidate; keep at least one CLI budget of slack.
    gateway["deadline_ms"] < limits["workload_timeout_ms"] + limits["docker_cli_timeout_ms"] ||
    !candidateMemoryHoldsWorkspace(limits["candidate"]) ||
    !gatewayLedgerFits(limits["gateway"], gateway["max_requests"])
  )
    return invalid
  const request = input as TaskWorldPiDockerRequestV6
  if (
    request.profile === TASK_WORLD_PI_LIVE_LEGACY_PROFILE &&
    (request.gateway.endpoint !== TASK_WORLD_LEGACY_LIVE.endpoint ||
      request.gateway.credential_name !== TASK_WORLD_LEGACY_LIVE.credentialName ||
      request.relay.egress_authority !== TASK_WORLD_LEGACY_LIVE.egressAuthority ||
      (request.model !== TASK_WORLD_LEGACY_LIVE.v2Model &&
        request.model !== TASK_WORLD_LEGACY_LIVE.v3Model))
  )
    return invalid
  let digests: TaskWorldPiLiveProgramDigests
  try {
    digests = taskWorldPiLiveProgramDigests(taskWorldPiLiveProgramFields(request))
  } catch {
    return invalid
  }
  if (
    request.gateway.source_digest !== digests.gateway_source_digest ||
    request.relay.source_digest !== digests.relay_source_digest
  )
    return invalid
  const frozen = deepFreeze(request)
  return {
    ok: true,
    request: frozen,
    requestDigest: calculateLengthPrefixedSha256([
      "goppi:docker-process-request:v6",
      canonicalJson(frozen),
    ]),
  }
}

/**
 * Whether a v6 request is its live policy's: the same task, attempt, policy digest, endpoint,
 * egress authority, credential name, model, and both sealed program digests.
 */
export function taskWorldPiLiveRequestBindsPolicy(
  request: TaskWorldPiDockerRequestV6,
  policy: Readonly<{
    task_id: string
    attempt_id: string
    content_digest: string
    endpoint: string
    egress_authority: string
    gateway_credential_name: string
    model: TaskWorldLivePolicyModel
    gateway_source_digest: string
    relay_source_digest: string
  }>,
): boolean {
  return (
    request.task_id === policy.task_id &&
    request.attempt_id === policy.attempt_id &&
    request.policy_digest === policy.content_digest &&
    request.model === policy.model &&
    request.gateway.endpoint === policy.endpoint &&
    request.gateway.credential_name === policy.gateway_credential_name &&
    request.relay.egress_authority === policy.egress_authority &&
    request.gateway.source_digest === policy.gateway_source_digest &&
    request.relay.source_digest === policy.relay_source_digest
  )
}

/** What a v6 request's caller chooses; every constant and derived field is filled in here. */
export type TaskWorldPiLiveRequestInput = Readonly<{
  attemptId: string
  taskId: string
  policyDigest: string
  claimDigest: string
  instructionDigest: string
  /** The policy's model. */
  model: TaskWorldLivePolicyModel
  /** The policy's declared HTTPS OpenAI-compatible endpoint. */
  endpoint: string
  /** The policy's declared credential environment variable name. */
  credentialName: string
  instruction: string
  workspace: Readonly<{
    canonicalPath: string
    identity: TaskWorldWorkspaceIdentity
    baseFiles: readonly TaskWorldBaseFile[]
    allowedWritePaths: readonly string[]
    allowedNewPaths: readonly string[]
  }>
  controls: Readonly<{
    canonicalPath: string
    identity: TaskWorldWorkspaceIdentity
    modelsSha256: string
    settingsSha256: string
  }>
  candidateImage: string
  gatewayImage: string
  gateway: Readonly<{
    maxRequests: number
    maxRequestBytes: number
    maxOutputTokens: number
    requestTimeoutMs: number
    deadlineMs: number
  }>
  limits: TaskWorldPiDockerRequestV6["limits"]
}>

/**
 * Builds the v6 request for one attempt: the live policy constants, derived egress authority,
 * candidate argv, and both program digests.
 */
export function buildTaskWorldPiDockerRequestV6(
  input: TaskWorldPiLiveRequestInput,
): TaskWorldPiDockerRequestV6 {
  const parsedEndpoint = parseOpenAiCompatibleEndpoint(input.endpoint)
  const draft = {
    schema: "goppi.docker_process_request.v6",
    operation: "task_world_pi_live_attempt",
    profile: TASK_WORLD_PI_LIVE_PROFILE,
    attempt_id: input.attemptId,
    task_id: input.taskId,
    policy_digest: input.policyDigest,
    claim_digest: input.claimDigest,
    instruction_digest: input.instructionDigest,
    model: input.model,
    stdin: {
      content: input.instruction,
      max_bytes: 64 * 1024,
      sha256: `sha256:${createHash("sha256").update(input.instruction, "utf8").digest("hex")}`,
    },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: `${input.attemptId}/workspace`,
      canonical_path: input.workspace.canonicalPath,
      identity: input.workspace.identity,
      base_inventory_digest: taskWorldBaseInventoryDigest(input.workspace.baseFiles),
      base_files: input.workspace.baseFiles,
      allowed_write_paths: input.workspace.allowedWritePaths,
      allowed_new_paths: input.workspace.allowedNewPaths,
      layout: "docker_tmpfs_volume_v1",
      limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
      target: "/work",
    },
    controls: {
      source_leaf_relative: `${input.attemptId}/controls`,
      canonical_path: input.controls.canonicalPath,
      identity: input.controls.identity,
      models_sha256: input.controls.modelsSha256,
      settings_sha256: input.controls.settingsSha256,
      target: "/goppi/controls",
      mode: "readonly",
    },
    candidate: {
      image_repo_digest: input.candidateImage,
      user: { uid: TASK_WORLD_LIVE_CANDIDATE_UID, gid: TASK_WORLD_LIVE_CANDIDATE_GID },
      executable: "/bin/sh",
      argv: taskWorldPiCandidateArgv(input.model),
      environment: { HOME: "/tmp/goppi-home" },
      working_directory: "/work",
      network: "none",
    },
    gateway: {
      image_repo_digest: input.gatewayImage,
      executable: TASK_WORLD_PI_SOCKET_FIXTURE_V1_GATEWAY.executable,
      source_digest: "",
      credential_name: input.credentialName,
      endpoint: parsedEndpoint.baseUrl,
      max_requests: input.gateway.maxRequests,
      max_request_bytes: input.gateway.maxRequestBytes,
      max_output_tokens: input.gateway.maxOutputTokens,
      request_timeout_ms: input.gateway.requestTimeoutMs,
      deadline_ms: input.gateway.deadlineMs,
      network: "internal",
    },
    relay: { source_digest: "", egress_authority: parsedEndpoint.authority },
    limits: input.limits,
  } as const satisfies TaskWorldPiDockerRequestV6
  const digests = taskWorldPiLiveProgramDigests(taskWorldPiLiveProgramFields(draft))
  return {
    ...draft,
    gateway: { ...draft.gateway, source_digest: digests.gateway_source_digest },
    relay: { ...draft.relay, source_digest: digests.relay_source_digest },
  }
}

/** Rebuilds stored pre-0.0.4 request bytes for read and recovery. No new run selects it. */
export function buildTaskWorldHistoricalPiDockerRequestV6(
  input: TaskWorldPiLiveRequestInput,
): TaskWorldPiDockerRequestV6 {
  if (
    input.endpoint !== TASK_WORLD_LEGACY_LIVE.endpoint ||
    input.credentialName !== TASK_WORLD_LEGACY_LIVE.credentialName ||
    (input.model !== TASK_WORLD_LEGACY_LIVE.v2Model &&
      input.model !== TASK_WORLD_LEGACY_LIVE.v3Model)
  )
    throw new TypeError("TASK_WORLD_PI_LEGACY_REQUEST_INVALID")
  const current = buildTaskWorldPiDockerRequestV6(input)
  const programs = taskWorldPiLiveProgramDigests({
    profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
    taskId: input.taskId,
    attemptId: input.attemptId,
    endpoint: input.endpoint,
    credentialEnvName: input.credentialName,
    model: input.model,
    maxRequests: input.gateway.maxRequests,
    maxRequestBytes: input.gateway.maxRequestBytes,
    maxOutputTokens: input.gateway.maxOutputTokens,
    requestTimeoutMs: input.gateway.requestTimeoutMs,
    deadlineMs: input.gateway.deadlineMs,
  })
  return {
    ...current,
    profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
    candidate: {
      ...current.candidate,
      argv: taskWorldPiCandidateArgv(input.model, "historical"),
    },
    gateway: { ...current.gateway, source_digest: programs.gateway_source_digest },
    relay: { ...current.relay, source_digest: programs.relay_source_digest },
  }
}

/** The attempt fields the live gateway and relay programs are generated from. */
export type TaskWorldPiLiveProgramFields = Readonly<{
  /** Omitted by new writers; retained only for an old request's program digest. */
  profile?: typeof TASK_WORLD_PI_LIVE_LEGACY_PROFILE
  taskId: string
  attemptId: string
  endpoint: string
  credentialEnvName: string
  model: TaskWorldLivePolicyModel
  maxRequests: number
  maxRequestBytes: number
  maxOutputTokens: number
  /** One provider exchange, from forward intent to the end of its body; also the relay's idle limit. */
  requestTimeoutMs: number
  /** The gateway's wall-clock budget from its start. */
  deadlineMs: number
}>

export type TaskWorldPiLiveProgramDigests = Readonly<{
  gateway_source_digest: string
  relay_source_digest: string
}>

/** The two programs of a live pod: the credential-holding gateway and the CONNECT relay. */
export type TaskWorldPiLiveProgramRole = "gateway" | "relay"

export function taskWorldPiLiveProgramDigest(
  role: TaskWorldPiLiveProgramRole,
  source: string,
): string {
  return role === "gateway"
    ? taskWorldPiGatewaySourceDigest(source)
    : taskWorldPiConnectRelaySourceDigest(source)
}

export function taskWorldPiLiveProgramDigests(
  fields: TaskWorldPiLiveProgramFields,
): TaskWorldPiLiveProgramDigests {
  return {
    gateway_source_digest: taskWorldPiLiveProgramDigest(
      "gateway",
      taskWorldPiLiveGatewaySource(liveGatewayInput(fields)),
    ),
    relay_source_digest: taskWorldPiLiveProgramDigest(
      "relay",
      taskWorldPiConnectRelaySource(liveRelayInput(fields)),
    ),
  }
}

function taskWorldPiLiveProgramFields(
  request: TaskWorldPiDockerRequestV6,
): TaskWorldPiLiveProgramFields {
  return {
    ...(request.profile === TASK_WORLD_PI_LIVE_LEGACY_PROFILE
      ? { profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE }
      : {}),
    taskId: request.task_id,
    attemptId: request.attempt_id,
    endpoint: request.gateway.endpoint,
    credentialEnvName: request.gateway.credential_name,
    model: request.model,
    maxRequests: request.gateway.max_requests,
    maxRequestBytes: request.gateway.max_request_bytes,
    maxOutputTokens: request.gateway.max_output_tokens,
    requestTimeoutMs: request.gateway.request_timeout_ms,
    deadlineMs: request.gateway.deadline_ms,
  }
}

function liveGatewayInput(fields: TaskWorldPiLiveProgramFields) {
  return {
    profile: fields.profile ?? TASK_WORLD_PI_LIVE_PROFILE,
    taskId: fields.taskId,
    attemptId: fields.attemptId,
    endpoint: fields.endpoint,
    credentialEnvName: fields.credentialEnvName,
    model: fields.model,
    candidateUid: TASK_WORLD_LIVE_CANDIDATE_UID,
    relay: { host: TASK_WORLD_PI_LIVE_RELAY_ALIAS, port: TASK_WORLD_PI_LIVE_RELAY_PORT },
    maxRequests: fields.maxRequests,
    maxRequestBytes: fields.maxRequestBytes,
    maxOutputTokens: fields.maxOutputTokens,
    requestTimeoutMs: fields.requestTimeoutMs,
    deadlineMs: fields.deadlineMs,
  } as const
}

/** A tunnel stays open no longer idle than one provider exchange may take. */
function liveRelayInput(fields: TaskWorldPiLiveProgramFields) {
  return {
    endpoint: fields.endpoint,
    listenPort: TASK_WORLD_PI_LIVE_RELAY_PORT,
    headerTimeoutMs: RELAY_HEADER_TIMEOUT_MS,
    idleTimeoutMs: fields.requestTimeoutMs,
  } as const
}

/** The production live gateway program a v6 request's fields generate. */
export function taskWorldPiLiveRequestGatewaySource(request: TaskWorldPiDockerRequestV6): string {
  return taskWorldPiLiveGatewaySource(taskWorldPiLiveGatewayInput(request))
}

/** The generator input of a v6 request's gateway, shared by the production and test programs. */
export function taskWorldPiLiveGatewayInput(request: TaskWorldPiDockerRequestV6) {
  return liveGatewayInput(taskWorldPiLiveProgramFields(request))
}

/** The production relay program a v6 request's fields generate. */
export function taskWorldPiLiveRequestRelaySource(request: TaskWorldPiDockerRequestV6): string {
  return taskWorldPiConnectRelaySource(taskWorldPiLiveRelayInput(request))
}

/** The generator input of a v6 request's relay, shared by the production and test programs. */
export function taskWorldPiLiveRelayInput(request: TaskWorldPiDockerRequestV6) {
  return liveRelayInput(taskWorldPiLiveProgramFields(request))
}

/** Whether the live gateway program accepts this key: a visible-ASCII token the leak scan can find. */
export function isTaskWorldPiLiveCredential(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 4_096 &&
    /^[\x21-\x7e]+$/u.test(value) &&
    credentialLeakScannable(value)
  )
}

export type TaskWorldPiLiveExecutionOptions = Pick<DockerExecutionOptions, "signal"> &
  Readonly<{
    confirmBinding: (signal: AbortSignal) => boolean | Promise<boolean>
    privateEnvironment: NonNullable<DockerExecutionOptions["privateEnvironment"]>
  }>

/**
 * @internal The test profile: the gateway and relay programs to run instead of a request's
 * production ones, generated by the test-profile generators (a test CA, an injected relay dial)
 * from the request's own fields. Production wiring never sets it.
 */
export type TaskWorldPiLiveTestPrograms = (
  request: TaskWorldPiDockerRequestV6,
) => Readonly<{ gateway: string; relay: string }>

/** The live entry points the local Docker executor adds beside the v1-v5 ones. */
export type TaskWorldPiLiveDockerExecutor = Readonly<{
  executeTaskWorldPiLive(
    request: TaskWorldPiDockerRequestV6,
    options: TaskWorldPiLiveExecutionOptions,
  ): Promise<TaskWorldPiProcessObservation>
  recoverTaskWorldPiLive(attemptId: string): Promise<TaskWorldPiRecoveryResult>
}>

function candidateMemoryHoldsWorkspace(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    Number(value["memory_bytes"]) >=
    TASK_WORLD_WORKSPACE_MOUNT.bytes +
      Number(value["tmpfs_bytes"]) +
      TASK_WORLD_PI_LIVE_CANDIDATE_HEADROOM_BYTES
  )
}

/** A smaller cap would strand a legitimate ledger, and with it the socket volume, as too large. */
function gatewayLedgerFits(value: unknown, maxRequests: number): boolean {
  return (
    isRecord(value) &&
    Number(value["output_bytes"]) >= maxRequests * LEDGER_BYTES_PER_REQUEST + LEDGER_FIXED_BYTES
  )
}

function validRelayLimits(value: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, RELAY_LIMIT_KEYS) &&
    positiveInteger(value["memory_bytes"], DOCKER_LIMIT_CEILINGS.memory_bytes) &&
    positiveInteger(value["cpu_count"], DOCKER_LIMIT_CEILINGS.cpu_count) &&
    positiveInteger(value["pids"], DOCKER_LIMIT_CEILINGS.pids)
  )
}

const DIGEST = /^sha256:[a-f0-9]{64}$/u
const REQUEST_KEYS = new Set([
  "schema",
  "operation",
  "profile",
  "attempt_id",
  "task_id",
  "policy_digest",
  "claim_digest",
  "instruction_digest",
  "model",
  "stdin",
  "workspace",
  "controls",
  "candidate",
  "gateway",
  "relay",
  "limits",
])
const WORKSPACE_KEYS = new Set([
  "source_kind",
  "source_provenance",
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "base_inventory_digest",
  "base_files",
  "allowed_write_paths",
  "allowed_new_paths",
  "layout",
  "limits",
  "target",
])
const CANDIDATE_KEYS = new Set([
  "image_repo_digest",
  "user",
  "executable",
  "argv",
  "environment",
  "working_directory",
  "network",
])
const GATEWAY_KEYS = new Set([
  "image_repo_digest",
  "executable",
  "source_digest",
  "credential_name",
  "endpoint",
  "max_requests",
  "max_request_bytes",
  "max_output_tokens",
  "request_timeout_ms",
  "deadline_ms",
  "network",
])
const RELAY_KEYS = new Set(["source_digest", "egress_authority"])
const LIMIT_KEYS = new Set([
  "workload_timeout_ms",
  "docker_cli_timeout_ms",
  "candidate",
  "gateway",
  "relay",
])
const RELAY_LIMIT_KEYS = new Set(["memory_bytes", "cpu_count", "pids"])

function exactKeys(value: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(value)
  return keys.length === expected.size && keys.every((key) => expected.has(key))
}

function positiveInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}
