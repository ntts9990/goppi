import { createHash } from "node:crypto"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { PiModelIdSchema } from "../contracts/pi-provider.js"
import {
  TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES,
  TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE,
  TASK_WORLD_INJECTION_PATHS_MAX,
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  type TaskWorldExerciseInjection,
} from "../contracts/task-world-acceptance.js"
import {
  TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN,
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TASK_ID_PATTERN,
  TASK_WORLD_TEST_ID_PATTERN,
} from "../contracts/task-world-id.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import type { CapturedOutput } from "./captured-stream.js"
import type { ProcessOutcome } from "./process-executor.js"
import {
  TASK_WORLD_EXERCISE_SCRIPT_TARGET,
  TASK_WORLD_JUDGE_SCRIPT_TARGET,
  type TaskWorldLoaderInjection,
  type TaskWorldScriptTarget,
  taskWorldCalibrationLoaderSource,
  taskWorldIsolatedLoaderSource,
} from "./task-world-calibration-loader.js"
import { TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES } from "./task-world-pi-candidate-output.js"
import {
  taskWorldPiExchangeV2RequestGatewaySource,
  validatePiSocketV2DerivedFields,
} from "./task-world-pi-exchange-v2.js"
import {
  type TaskWorldPiFixtureStep,
  taskWorldPiRequestGatewaySource as taskWorldPiSocketFixtureV1RequestGatewaySource,
  validatePiSocketFixtureV1DerivedFields,
} from "./task-world-pi-socket-fixture-v1.js"

export type DockerResourceLimits = Readonly<{
  workload_timeout_ms: number
  docker_cli_timeout_ms: number
  output_bytes: number
  memory_bytes: number
  cpu_count: number
  pids: number
  tmpfs_bytes: number
}>

export type DockerProcessRequestV1 = Readonly<{
  schema: "goppi.docker_process_request.v1"
  attempt_id: string
  operation: "runner" | "verifier" | "conformance"
  image_repo_digest: string
  executable: string
  argv: readonly string[]
  working_directory: string
  stdin: Readonly<{ content: string; max_bytes: number }>
  environment: Readonly<Record<string, string>>
  network: "none" | "bridge"
  limits: DockerResourceLimits
}>

export type DockerHarnessSnapshotBind = Readonly<{
  source_leaf_relative: string
  source_digest: string
  target: "/goppi/harness"
  mode: "readonly"
}>

export type DockerProcessRequestV2 = Omit<DockerProcessRequestV1, "schema" | "operation"> &
  Readonly<{
    schema: "goppi.docker_process_request.v2"
    operation: DockerProcessRequestV1["operation"] | "candidate_output"
    harness_snapshot: DockerHarnessSnapshotBind
    work_tmpfs_bytes: number
    private_environment_names: readonly string[]
  }>

export type DockerProcessRequest = DockerProcessRequestV1 | DockerProcessRequestV2

export type TaskWorldBaseFile = Readonly<{
  path: string
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

export type TaskWorldWorkspaceIdentity = Readonly<{
  dev: string
  ino: string
  uid: number
  gid: number
  mode: number
}>

/** A separate coding profile; legacy DockerProcessRequest remains v1 | v2. */
export type TaskWorldDockerRequestV3 = Readonly<{
  schema: "goppi.docker_process_request.v3"
  operation: "task_world_fixture"
  attempt_id: string
  image_repo_digest: string
  executable: string
  argv: readonly string[]
  working_directory: "/work"
  stdin: Readonly<{ content: ""; max_bytes: 1 }>
  environment: Readonly<Record<string, never>>
  network: "none"
  limits: DockerResourceLimits
  profile: "deterministic_two_file.v1"
  /** The host user that owns the workspace; the container user follows `user_namespace`. */
  user: Readonly<{ uid: number; gid: number }>
  /** Present only for a rootless daemon: the candidate runs as container 0:0 (the host user). */
  user_namespace?: "rootless"
  workspace: Readonly<{
    source_kind: "candidate_workspace"
    source_provenance: "caller_supplied_unverified"
    source_leaf_relative: string
    canonical_path: string
    identity: TaskWorldWorkspaceIdentity
    materialize_receipt_digest: string
    agent_draft_digest: string
    base_tree_oid: string
    exposure_digest: string
    base_inventory_digest: string
    base_files: readonly TaskWorldBaseFile[]
    target: "/work"
    mode: "readwrite"
  }>
}>

/** Each v4 operation admits exactly one workspace source kind and these control IDs. */
const V4_WORKSPACE_PAIRINGS = Object.freeze({
  task_world_acceptance_calibration: Object.freeze({
    sourceKind: "evaluator_calibration_workspace",
    controls: Object.freeze(["base", "reference", "known_wrong", "valid_alternative"] as const),
  }),
  task_world_attempt_acceptance: Object.freeze({
    sourceKind: "evaluator_attempt_workspace",
    controls: Object.freeze(["attempt_patch"] as const),
  }),
} as const satisfies Readonly<
  Record<string, Readonly<{ sourceKind: string; controls: readonly string[] }>>
>)

type TaskWorldDockerRequestV4Operation = keyof typeof V4_WORKSPACE_PAIRINGS

function isTaskWorldDockerRequestV4Operation(
  value: string,
): value is TaskWorldDockerRequestV4Operation {
  return Object.hasOwn(V4_WORKSPACE_PAIRINGS, value)
}

/** The application-facing flat form of one valid operation, workspace kind and control pairing. */
export type TaskWorldDockerRequestV4Profile = {
  [Operation in TaskWorldDockerRequestV4Operation]: Readonly<{
    operation: Operation
    source_kind: (typeof V4_WORKSPACE_PAIRINGS)[Operation]["sourceKind"]
    control_id: (typeof V4_WORKSPACE_PAIRINGS)[Operation]["controls"][number]
  }>
}[TaskWorldDockerRequestV4Operation]

type TaskWorldDockerRequestV4Workspace = Readonly<{
  source_provenance: "caller_supplied_locally_checked"
  source_leaf_relative: string
  canonical_path: string
  identity: TaskWorldWorkspaceIdentity
  task_id: string
  test_id: string
  inventory_digest: string
  files: readonly TaskWorldBaseFile[]
  target: "/work"
  mode: "readonly"
}>

type TaskWorldDockerRequestV4Common = Readonly<{
  schema: "goppi.docker_process_request.v4"
  attempt_id: string
  image_repo_digest: string
  executable: "/usr/local/bin/node"
  argv: readonly ["--input-type=module", "-e", string]
  working_directory: "/work"
  stdin: Readonly<{ content: ""; max_bytes: 1 }>
  environment: Readonly<Record<string, never>>
  network: "none"
  limits: DockerResourceLimits
  profile: typeof TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE
  user: Readonly<{ uid: 65532; gid: 65532 }>
  test: Readonly<{
    source_kind: "caller_declared_private_test"
    source_leaf_relative: string
    canonical_path: string
    identity: TaskWorldWorkspaceIdentity
    size_bytes: number
    sha256: string
    declared_candidate_digest: string
    declared_seal_digest: string
    binding_provenance: "caller_supplied_unverified"
    target: "/goppi/acceptance/test.mjs"
    mode: "readonly"
  }>
}>

/**
 * Evaluator-only test profile, retired for new runs: one hidden test that may import candidate code
 * in its own process. One owner ran a calibration control and a sealed attempt patch alike, with
 * all three pairing fields derived from the same runtime descriptor; its journals stay readable.
 */
export type TaskWorldDockerRequestV4Retired = {
  [Operation in TaskWorldDockerRequestV4Operation]: TaskWorldDockerRequestV4Common &
    Readonly<{
      operation: Operation
      workspace: TaskWorldDockerRequestV4Workspace &
        Readonly<{
          source_kind: (typeof V4_WORKSPACE_PAIRINGS)[Operation]["sourceKind"]
          control_id: (typeof V4_WORKSPACE_PAIRINGS)[Operation]["controls"][number]
        }>
    }>
}[TaskWorldDockerRequestV4Operation]

/**
 * The isolated-judge profile's pairings by operation and phase. An exercise runs a calibration
 * control's copy or the sealed patch's; a judge runs an observation, the one input it reads.
 * `forged_verdict` runs only a judge; every other control runs both.
 */
const V4_ISOLATED_PAIRINGS = Object.freeze({
  task_world_acceptance_calibration: Object.freeze({
    exercise: Object.freeze({
      sourceKind: "evaluator_calibration_workspace",
      controls: Object.freeze([
        "base",
        "reference",
        "known_wrong",
        "valid_alternative",
        "slow_known_wrong",
        "exit_known_wrong",
      ] as const),
    }),
    judge: Object.freeze({
      sourceKind: "evaluator_exercise_observation",
      controls: Object.freeze([
        "base",
        "reference",
        "known_wrong",
        "valid_alternative",
        "slow_known_wrong",
        "exit_known_wrong",
        "forged_verdict",
      ] as const),
    }),
  }),
  task_world_attempt_acceptance: Object.freeze({
    exercise: Object.freeze({
      sourceKind: "evaluator_attempt_workspace",
      controls: Object.freeze(["attempt_patch"] as const),
    }),
    judge: Object.freeze({
      sourceKind: "evaluator_exercise_observation",
      controls: Object.freeze(["attempt_patch"] as const),
    }),
  }),
} as const)

export type TaskWorldDockerRequestPhase = "exercise" | "judge"

/**
 * The one exercise injection each request admits: calibration's `slow_known_wrong` exercise runs
 * `slow_import` and its `exit_known_wrong` exercise `exit_at_import`; every other exercise and every
 * judge runs `none`, so no attempt's run is ever slowed or cut short.
 */
export function taskWorldRequiredExerciseInjection(
  phase: TaskWorldDockerRequestPhase,
  controlId: string,
): TaskWorldExerciseInjection {
  if (phase === "judge") return "none"
  return controlId === "slow_known_wrong"
    ? "slow_import"
    : controlId === "exit_known_wrong"
      ? "exit_at_import"
      : "none"
}

/** The script a phase mounts: the exercise apart from the hidden test's path, the judge at it. */
export function taskWorldPhaseScriptTarget(
  phase: TaskWorldDockerRequestPhase,
): TaskWorldScriptTarget {
  return phase === "exercise" ? TASK_WORLD_EXERCISE_SCRIPT_TARGET : TASK_WORLD_JUDGE_SCRIPT_TARGET
}

/**
 * One phase of an isolated-judge test. The exercise's container holds the candidate's or a
 * control's files and the exercise script, never the judge; the judge's holds the observation and
 * the judge script, never candidate files. A `slow_import` exercise waits half its workload limit,
 * which its calibration binding sets to twice the test's timeout.
 */
export type TaskWorldDockerRequestV4Isolated = Readonly<{
  schema: "goppi.docker_process_request.v4"
  attempt_id: string
  image_repo_digest: string
  executable: "/usr/local/bin/node"
  argv: readonly ["--input-type=module", "-e", string]
  working_directory: "/work"
  stdin: Readonly<{ content: ""; max_bytes: 1 }>
  environment: Readonly<Record<string, never>>
  network: "none"
  limits: DockerResourceLimits
  profile: typeof TASK_WORLD_ISOLATED_JUDGE_PROFILE
  user: Readonly<{ uid: 65532; gid: 65532 }>
  operation: TaskWorldDockerRequestV4Operation
  phase: TaskWorldDockerRequestPhase
  exercise_injection: TaskWorldExerciseInjection
  /** The files the injection acts on, sorted: the known-wrong commit's changes; else empty. */
  exercise_injection_paths: readonly string[]
  test: Readonly<{
    source_kind: "caller_declared_exercise" | "caller_declared_private_test"
    source_leaf_relative: string
    canonical_path: string
    identity: TaskWorldWorkspaceIdentity
    size_bytes: number
    sha256: string
    declared_candidate_digest: string
    declared_seal_digest: string
    binding_provenance: "caller_supplied_unverified"
    target: TaskWorldScriptTarget
    mode: "readonly"
  }>
  workspace: TaskWorldDockerRequestV4Workspace &
    Readonly<{
      source_kind:
        | "evaluator_calibration_workspace"
        | "evaluator_attempt_workspace"
        | "evaluator_exercise_observation"
      control_id: string
    }>
}>

/** A v4 test run under either profile; new runs are always isolated-judge. */
export type TaskWorldDockerRequestV4 =
  | TaskWorldDockerRequestV4Retired
  | TaskWorldDockerRequestV4Isolated

export type TaskWorldPiResourceLimits = Readonly<{
  memory_bytes: number
  cpu_count: number
  pids: number
  output_bytes: number
}>

/**
 * One Pi attempt with a network-none candidate and a socket gateway sharing a per-attempt
 * volume. This profile admits only the deterministic in-process fixture provider.
 */
type TaskWorldPiDockerRequestV5ForProfile<Profile extends "pi_socket_fixture_v1" | "pi_socket_v2"> =
  Readonly<{
    schema: "goppi.docker_process_request.v5"
    operation: "task_world_pi_socket_attempt"
    profile: Profile
    attempt_id: string
    task_id: string
    policy_digest: string
    claim_digest: string
    instruction_digest: string
    model: string
    /**
     * Present only for a rootless daemon: the candidate runs as container 0:0,
     * the host user `candidate.user` names, and the gateway hands its socket to container 0.
     */
    user_namespace?: "rootless"
    stdin: Readonly<{ content: string; max_bytes: number; sha256: string }>
    workspace: Readonly<{
      source_kind: "candidate_workspace"
      source_provenance: "caller_supplied_unverified"
      source_leaf_relative: string
      canonical_path: string
      identity: TaskWorldWorkspaceIdentity
      base_inventory_digest: string
      base_files: readonly TaskWorldBaseFile[]
      allowed_write_paths: readonly string[]
      allowed_new_paths: readonly string[]
      target: "/work"
      mode: "readwrite"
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
      user: Readonly<{ uid: number; gid: number }>
      executable: "/bin/sh"
      argv: readonly string[]
      environment: Readonly<{ HOME: "/tmp/goppi-home" }>
      working_directory: "/work"
      network: "none"
    }>
    gateway: Readonly<{
      image_repo_digest: string
      executable: "/usr/local/bin/node"
      source_digest: string
      fixture: readonly TaskWorldPiFixtureStep[]
      fixture_digest: string
      max_requests: number
      max_request_bytes: number
      max_output_tokens: number
      deadline_ms: number
      network: "none"
    }>
    limits: Readonly<{
      workload_timeout_ms: number
      docker_cli_timeout_ms: number
      candidate: TaskWorldPiResourceLimits & Readonly<{ tmpfs_bytes: number }>
      gateway: TaskWorldPiResourceLimits
    }>
  }>

/** V5 readers accept dormant v2; application assembly continues to construct v1 requests. */
export type TaskWorldPiDockerRequestV5 =
  | TaskWorldPiDockerRequestV5ForProfile<"pi_socket_fixture_v1">
  | TaskWorldPiDockerRequestV5ForProfile<"pi_socket_v2">

export type DockerExecutionOptions = Readonly<{
  signal?: AbortSignal
  privateEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>
  onStdoutChunk?: (chunk: Uint8Array, observedAtUnixNano: string) => void
}>

/**
 * `retained_for_operator` is terminal and v5-only: the gateway ledger could not be captured, so
 * the socket volume is deliberately kept instead of being removed or retried forever.
 */
export type DockerCleanupState = "removed" | "pending" | "retained_for_operator"
/**
 * `killed_cause_unknown`: the process ended with SIGKILL's exit status 137, which the executor did
 * not send, and Docker reported no OOM kill within the executor's bounded wait for one; it may be
 * the OOM killer whose report Docker lost, another process on the host, or the workload's own exit.
 */
export type DockerTerminalReason =
  | "completed"
  | "timeout"
  | "aborted"
  | "output_limit"
  | "stdin_error"
  | "start_failed"
  | "transport_failed"
  | "oom"
  | "interrupted_before_start"
  | "outcome_unknown_after_start"
  | "killed_cause_unknown"
export type DockerErrorCode =
  | "INVALID_REQUEST"
  | "INPUT_LIMIT"
  | "DOCKER_UNAVAILABLE"
  | "IMAGE_UNAVAILABLE"
  | "IMAGE_IDENTITY_MISMATCH"
  | "ATTEMPT_IN_PROGRESS"
  | "ATTEMPT_CONFLICT"
  | "OWNER_ALIVE"
  | "FOREIGN_OWNER"
  | "RECOVERY_IN_PROGRESS"
  | "CONTAINER_IDENTITY_MISMATCH"
  | "WORKSPACE_SOURCE_INVALID"
  | "CONTROLS_SOURCE_INVALID"
  | "GATEWAY_UNAVAILABLE"
  | "TEST_SOURCE_INVALID"
  | "INPUT_BINDING_MISMATCH"
  | "INPUT_CHECK_INCOMPLETE"
  | "MOUNT_POLICY_MISMATCH"
  | "RESOURCE_OWNERSHIP_MISMATCH"
  | "STORAGE_FAILED"
  | "ABORTED"

/**
 * The codes a v5 Pi pod answers with: every Docker executor code, plus two retryable conclusion
 * codes that no v1-v4 run or v4 evaluator test produces.
 */
export type TaskWorldPiDockerErrorCode =
  | DockerErrorCode
  /**
   * After a start intent (09 or 20) the pod's stop is not recorded (30 and 45), so it may spend
   * until its gateway deadline and its containers may remain until recovery. `detail` keeps the
   * cause.
   */
  | "STOP_UNCONFIRMED"
  /**
   * The pod's stop is recorded, or nothing was started, but the ledger (46), the receipt or the
   * delta (60) could not be recorded or read yet. `detail` keeps the cause.
   */
  | "CONCLUSION_PENDING"

/** How a v1/v2 attempt obtained a container after a create did not answer with its ID. */
export type DockerContainerCreate = Readonly<{
  /** Null when the durable intents do not establish how many create calls reached the CLI. */
  calls: 1 | null
  adopted: boolean
}>

export type DockerProcessReceipt = Readonly<{
  schema: "goppi.docker_process_receipt.v1"
  evidence_class: "trusted_local_operator_observation"
  attempt_id: string
  request_digest: string
  image_repo_digest: string
  image_id: string
  platform: string
  architecture: string
  container_id: string | null
  termination_reason: DockerTerminalReason
  exit_code: number | null
  /** Docker reported an OOM kill of the run: `State.OOMKilled`, or its `oom` event for the container. */
  oom_killed: boolean
  output_available: boolean
  stdout_digest: string | null
  stderr_digest: string | null
  observed_started_at: string | null
  observed_finished_at: string | null
  duration_ms: number | null
  duration_unavailable_reason?: "docker_finish_time_missing"
  content_digest: string
}>

/** Stable non-path detail used when a runtime refusal needs a more specific recovery action. */
export const DOCKER_CREATE_UNRESOLVED_DETAIL = "DOCKER_CREATE_UNRESOLVED" as const

/** `detail` is a stable non-path cause code for application recovery handling. */
export type DockerUnavailableResult = Readonly<{
  kind: "unavailable"
  code: DockerErrorCode
  retryable: boolean
  detail?: string
}>

/**
 * A v5 pod's unavailable answer. A conclusion after a refusal before the start keeps that
 * refusal's code as its `detail`.
 */
export type TaskWorldPiUnavailableResult = Readonly<{
  kind: "unavailable"
  code: TaskWorldPiDockerErrorCode
  retryable: boolean
  detail?: string
}>

/**
 * A run's observation carries no text: how its process ended, and its streams as the bytes the
 * receipt vouches for (none when it vouches for no output). Text is taken from those bytes.
 */
export type DockerProcessObservation =
  | Readonly<{
      kind: "observed"
      process: ProcessOutcome
      output: CapturedOutput
      receipt: DockerProcessReceipt
      cleanup: DockerCleanupState
    }>
  | Readonly<{
      kind: "recorded"
      receipt: DockerProcessReceipt
      output_available: false
      cleanup: DockerCleanupState
    }>
  | DockerUnavailableResult

/** A v4 test's observation carries no output: it is read only through `readCalibrationOutput`. */
export type TaskWorldCalibrationObservation =
  | (Omit<Extract<DockerProcessObservation, { kind: "observed" }>, "output"> &
      Readonly<{ input_check: "matches_request" | "unavailable" }>)
  | Exclude<DockerProcessObservation, { kind: "observed" }>

export type DockerRecoveryResult =
  | Readonly<{
      kind: "recovered" | "recorded"
      receipt: DockerProcessReceipt
      output_available: false
      cleanup: DockerCleanupState
    }>
  | DockerUnavailableResult

/** A v5 pod's observed run distinguishes available bytes from credential-withheld bytes. */
export type TaskWorldPiObservedProcess =
  | (Omit<Extract<DockerProcessObservation, { kind: "observed" }>, "output"> &
      Readonly<{ output_state: "available"; output: CapturedOutput }>)
  | (Omit<Extract<DockerProcessObservation, { kind: "observed" }>, "output"> &
      Readonly<{ output_state: "credential_withheld"; output: null }>)
  | (Omit<Extract<DockerProcessObservation, { kind: "observed" }>, "output"> &
      Readonly<{ output_state: "scan_failed" | "unavailable"; output: null }>)

/** A v5 pod's run: an observation, a recorded receipt, or its own unavailable answer. */
export type TaskWorldPiProcessObservation =
  | TaskWorldPiObservedProcess
  | Exclude<DockerProcessObservation, DockerUnavailableResult | { kind: "observed" }>
  | TaskWorldPiUnavailableResult

/** A v5 pod's recovery: a recovered or recorded receipt, or its own unavailable answer. */
export type TaskWorldPiRecoveryResult =
  | Exclude<DockerRecoveryResult, DockerUnavailableResult>
  | TaskWorldPiUnavailableResult

export type LocalDockerExecutor = Readonly<{
  execute(
    request: DockerProcessRequest,
    options?: DockerExecutionOptions,
  ): Promise<DockerProcessObservation>
  recover(attemptId: string): Promise<DockerRecoveryResult>
}>

export type TaskWorldDockerExecutor = LocalDockerExecutor &
  Readonly<{
    executeTaskWorld(
      request: TaskWorldDockerRequestV3,
      options?: Pick<DockerExecutionOptions, "signal" | "onStdoutChunk">,
    ): Promise<DockerProcessObservation>
    recoverTaskWorld(attemptId: string): Promise<DockerRecoveryResult>
    /** Runs or recovers one v4 evaluator test: a calibration control or a sealed attempt patch. */
    executeTaskWorldCalibration(
      request: TaskWorldDockerRequestV4,
      options?: Pick<DockerExecutionOptions, "signal" | "onStdoutChunk">,
    ): Promise<TaskWorldCalibrationObservation>
    recoverTaskWorldCalibration(attemptId: string): Promise<DockerRecoveryResult>
    executeTaskWorldPi(
      request: TaskWorldPiDockerRequestV5,
      options: TaskWorldPiExecutionOptions,
    ): Promise<TaskWorldPiProcessObservation>
    recoverTaskWorldPi(attemptId: string): Promise<TaskWorldPiRecoveryResult>
  }>

/** Docker label naming a container's or volume's role inside one v5 task-world Pi pod. */
export const TASK_WORLD_PI_ROLE_LABEL = "dev.goppi.role"
export type TaskWorldPiRole = "candidate" | "gateway" | "collector" | "socket"

export type TaskWorldPiExecutionOptions = Pick<DockerExecutionOptions, "signal" | "onStdoutChunk"> &
  Readonly<{
    /**
     * Required recheck of the stored policy and claim immediately before the candidate is
     * created. Only `true` confirms; it is bounded by `docker_cli_timeout_ms` and the signal is
     * aborted on timeout or caller abort. Without it the attempt fails closed.
     */
    confirmBinding: (signal: AbortSignal) => boolean | Promise<boolean>
    /**
     * The provider credentials the attempt's gateway is created with, by environment name: exactly
     * those its profile's gateway holds (`taskWorldPiGatewayCredentialNames`). They are the one
     * source of what the journal must never keep: the candidate's streams are stored
     * (`25-candidate-output.json`) as their digests alone when either holds one of these values in
     * a form `scanForCredentialLeak` finds, and the observation returns no output then. Required,
     * so no caller omits them by default. Other names, a missing one or a value no environment
     * carries as given fails the attempt closed before its reservation (`INVALID_REQUEST`, detail
     * `GATEWAY_ENVIRONMENT_INVALID`), as does a value too short to scan for (detail
     * `GATEWAY_CREDENTIAL_TOO_SHORT`). A fixture attempt's gateway holds none, so it passes `{}`.
     */
    gatewayEnvironment: Readonly<Record<string, string>>
  }>

/**
 * The provider credentials each v5 profile's gateway holds, by the environment name it receives
 * each in. The fixture provider holds none; a profile added later must say, with names that pass
 * `taskWorldPiGatewayCredentialName`.
 */
const TASK_WORLD_PI_PROFILE_GATEWAY_CREDENTIALS: Readonly<
  Record<"pi_socket_fixture_v1" | "pi_socket_v2", readonly string[]>
> = Object.freeze({
  pi_socket_fixture_v1: Object.freeze([]),
  pi_socket_v2: Object.freeze([]),
})

/**
 * Every provider credential name a v5 gateway can hold. Fixture profiles hold no credentials at
 * all; any live provider credentials belong strictly to v6 live policies.
 */
export const TASK_WORLD_PI_GATEWAY_CREDENTIAL_NAMES: readonly string[] = Object.freeze([
  ...new Set(Object.values(TASK_WORLD_PI_PROFILE_GATEWAY_CREDENTIALS).flat()),
])

/**
 * The one judgment of which provider credentials a v5 profile's gateway holds: what an attempt
 * must hand the pod, what the gateway is created with and checked to hold, and so what its
 * candidate's output is scanned for. Null for a profile this build does not describe, or one that
 * names a credential no gateway may hold, which the pod, the gateway check and the evaluation
 * refuse.
 */
export function taskWorldPiGatewayCredentialNames(profile: string): readonly string[] | null {
  if (!Object.hasOwn(TASK_WORLD_PI_PROFILE_GATEWAY_CREDENTIALS, profile)) return null
  const names =
    TASK_WORLD_PI_PROFILE_GATEWAY_CREDENTIALS[
      profile as keyof typeof TASK_WORLD_PI_PROFILE_GATEWAY_CREDENTIALS
    ]
  return names.every(taskWorldPiGatewayCredentialName) ? names : null
}

/**
 * Whether a gateway credential may have this environment name, whatever carries its value: a
 * bounded portable name that no Docker client or runtime on the path reads itself. That is none of
 * the prefixes and names no request environment may use (`DOCKER_*`, `HOME`, `PATH`, the temporary
 * directories and the rest), no `*_PROXY`, and none of the Go runtime's `GO*` settings or its
 * `SSL_CERT_*` paths.
 */
export function taskWorldPiGatewayCredentialName(name: string): boolean {
  return (
    name.length <= 128 &&
    ENVIRONMENT_NAME.test(name) &&
    !RESERVED_ENVIRONMENT.test(name) &&
    !RESERVED_NAMES.has(name) &&
    !/_PROXY$/iu.test(name) &&
    !/^GO[A-Z0-9]*$/u.test(name) &&
    !/^SSL_CERT_/u.test(name)
  )
}

/** Whether an image reference is pinned by repository digest, as every request image is. */
export function dockerImageRepoDigest(value: string): boolean {
  return IMAGE_REPO_DIGEST.test(value)
}

export const DOCKER_LIMIT_CEILINGS = Object.freeze({
  workload_timeout_ms: 24 * 60 * 60 * 1_000,
  docker_cli_timeout_ms: 5 * 60 * 1_000,
  output_bytes: 64 * 1_024 * 1_024,
  memory_bytes: 1024 * 1024 * 1024 * 1024,
  cpu_count: 64,
  pids: 4_096,
  tmpfs_bytes: 4 * 1024 * 1024 * 1024,
})

const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const IMAGE_REPO_DIGEST = /^[^\s@]+@sha256:[a-f0-9]{64}$/
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const RESERVED_ENVIRONMENT = /^(?:DOCKER_|NODE_|NPM_|YARN_|PNPM_|BUN_|DENO_|LD_|DYLD_|GOPPI_)/
const RESERVED_NAMES = new Set(["HOME", "HOSTNAME", "PATH", "SHELL", "TMP", "TEMP", "TMPDIR"])
const SHA256 = /^sha256:[a-f0-9]{64}$/
const DECIMAL_ID = /^(?:0|[1-9][0-9]{0,19})$/

export function taskWorldBaseInventoryDigest(files: readonly TaskWorldBaseFile[]): string {
  return calculateLengthPrefixedSha256(["goppi:task-world-base-inventory:v1", canonicalJson(files)])
}

export function validateTaskWorldDockerRequestV3(
  input: unknown,
):
  | Readonly<{ ok: true; request: TaskWorldDockerRequestV3; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" }> {
  if (!isRecord(input) || hasUnexpectedKeys(input, REQUEST_V3_KEYS))
    return { ok: false, code: "INVALID_REQUEST" }
  const attemptId = input["attempt_id"]
  const user = input["user"]
  const workspace = input["workspace"]
  const stdin = input["stdin"]
  const argv = input["argv"]
  if (
    input["schema"] !== "goppi.docker_process_request.v3" ||
    input["operation"] !== "task_world_fixture" ||
    typeof attemptId !== "string" ||
    !ATTEMPT_ID.test(attemptId) ||
    typeof input["image_repo_digest"] !== "string" ||
    !IMAGE_REPO_DIGEST.test(input["image_repo_digest"]) ||
    !isAbsoluteContainerPath(input["executable"]) ||
    !Array.isArray(argv) ||
    argv.length > 16 ||
    !argv.every((value) => isBoundedArgument(value, 4_096)) ||
    input["working_directory"] !== "/work" ||
    !isRecord(stdin) ||
    hasUnexpectedKeys(stdin, STDIN_KEYS) ||
    stdin["content"] !== "" ||
    stdin["max_bytes"] !== 1 ||
    !isRecord(input["environment"]) ||
    Object.keys(input["environment"]).length !== 0 ||
    input["network"] !== "none" ||
    !validLimits(input["limits"]) ||
    input["profile"] !== "deterministic_two_file.v1" ||
    ("user_namespace" in input && input["user_namespace"] !== "rootless") ||
    !isRecord(user) ||
    hasUnexpectedKeys(user, USER_KEYS) ||
    !isPositiveInteger(user["uid"], 2_147_483_647) ||
    !isPositiveInteger(user["gid"], 2_147_483_647) ||
    !isRecord(workspace) ||
    hasUnexpectedKeys(workspace, WORKSPACE_V3_KEYS) ||
    workspace["source_kind"] !== "candidate_workspace" ||
    workspace["source_provenance"] !== "caller_supplied_unverified" ||
    workspace["source_leaf_relative"] !== `${attemptId}/workspace` ||
    typeof workspace["canonical_path"] !== "string" ||
    !workspace["canonical_path"].startsWith("/") ||
    !isBoundedText(workspace["canonical_path"], 4_096) ||
    !validTaskWorldWorkspaceIdentity(workspace["identity"]) ||
    !SHA256.test(String(workspace["materialize_receipt_digest"])) ||
    !SHA256.test(String(workspace["agent_draft_digest"])) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(workspace["base_tree_oid"])) ||
    !SHA256.test(String(workspace["exposure_digest"])) ||
    !validTaskWorldBaseFiles(workspace["base_files"]) ||
    workspace["base_inventory_digest"] !==
      taskWorldBaseInventoryDigest(workspace["base_files"] as TaskWorldBaseFile[]) ||
    workspace["target"] !== "/work" ||
    workspace["mode"] !== "readwrite"
  )
    return { ok: false, code: "INVALID_REQUEST" }
  const request = input as TaskWorldDockerRequestV3
  Object.freeze(request.argv)
  Object.freeze(request.stdin)
  Object.freeze(request.environment)
  Object.freeze(request.limits)
  Object.freeze(request.user)
  Object.freeze(request.workspace.identity)
  for (const file of request.workspace.base_files) Object.freeze(file)
  Object.freeze(request.workspace.base_files)
  Object.freeze(request.workspace)
  Object.freeze(request)
  return {
    ok: true,
    request,
    requestDigest: calculateLengthPrefixedSha256([
      "goppi:docker-process-request:v3",
      canonicalJson(request),
    ]),
  }
}

export function validateTaskWorldDockerRequestV4(
  input: unknown,
):
  | Readonly<{ ok: true; request: TaskWorldDockerRequestV4; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" }> {
  if (!isRecord(input)) return { ok: false, code: "INVALID_REQUEST" }
  const isolated = input["profile"] === TASK_WORLD_ISOLATED_JUDGE_PROFILE
  if (hasUnexpectedKeys(input, isolated ? REQUEST_V4_ISOLATED_KEYS : REQUEST_V4_KEYS))
    return { ok: false, code: "INVALID_REQUEST" }
  const attemptId = input["attempt_id"]
  const user = input["user"]
  const workspace = input["workspace"]
  const test = input["test"]
  const stdin = input["stdin"]
  const operation = input["operation"]
  const phase = input["phase"]
  const known = typeof operation === "string" && isTaskWorldDockerRequestV4Operation(operation)
  const pairing = !known
    ? undefined
    : !isolated
      ? V4_WORKSPACE_PAIRINGS[operation]
      : phase === "exercise" || phase === "judge"
        ? V4_ISOLATED_PAIRINGS[operation][phase]
        : undefined
  // Each phase mounts its own script; the retired profile mounts the one hidden test.
  const script = !isolated
    ? { sourceKind: "caller_declared_private_test", leaf: "test.mjs" }
    : phase === "exercise"
      ? { sourceKind: "caller_declared_exercise", leaf: "exercise.mjs" }
      : { sourceKind: "caller_declared_private_test", leaf: "test.mjs" }
  const target = isolated
    ? taskWorldPhaseScriptTarget(phase === "exercise" ? "exercise" : "judge")
    : TASK_WORLD_JUDGE_SCRIPT_TARGET
  if (
    input["schema"] !== "goppi.docker_process_request.v4" ||
    pairing === undefined ||
    typeof attemptId !== "string" ||
    !ATTEMPT_ID.test(attemptId) ||
    // Only a sealed attempt patch runs under an `acc-` ID, and it runs under no other.
    (operation === "task_world_attempt_acceptance"
      ? !TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN.test(attemptId)
      : attemptId.startsWith("acc-")) ||
    typeof input["image_repo_digest"] !== "string" ||
    !IMAGE_REPO_DIGEST.test(input["image_repo_digest"]) ||
    input["executable"] !== "/usr/local/bin/node" ||
    !Array.isArray(input["argv"]) ||
    input["argv"].length !== 3 ||
    input["argv"][0] !== "--input-type=module" ||
    input["argv"][1] !== "-e" ||
    input["working_directory"] !== "/work" ||
    !isRecord(stdin) ||
    hasUnexpectedKeys(stdin, STDIN_KEYS) ||
    stdin["content"] !== "" ||
    stdin["max_bytes"] !== 1 ||
    !isRecord(input["environment"]) ||
    Object.keys(input["environment"]).length !== 0 ||
    input["network"] !== "none" ||
    !validLimits(input["limits"]) ||
    input["limits"].output_bytes > TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES ||
    (!isolated && input["profile"] !== TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE) ||
    !isRecord(user) ||
    hasUnexpectedKeys(user, USER_KEYS) ||
    user["uid"] !== 65532 ||
    user["gid"] !== 65532 ||
    !isRecord(workspace) ||
    hasUnexpectedKeys(workspace, WORKSPACE_V4_KEYS) ||
    workspace["source_kind"] !== pairing.sourceKind ||
    workspace["source_provenance"] !== "caller_supplied_locally_checked" ||
    workspace["source_leaf_relative"] !== `${attemptId}/workspace` ||
    !isBoundedAbsolutePath(workspace["canonical_path"]) ||
    !validTaskWorldWorkspaceIdentity(workspace["identity"]) ||
    typeof workspace["task_id"] !== "string" ||
    !TASK_WORLD_TASK_ID_PATTERN.test(workspace["task_id"]) ||
    typeof workspace["test_id"] !== "string" ||
    !TASK_WORLD_TEST_ID_PATTERN.test(workspace["test_id"]) ||
    typeof workspace["control_id"] !== "string" ||
    !pairing.controls.some((controlId) => controlId === workspace["control_id"]) ||
    !validTaskWorldBaseFiles(workspace["files"]) ||
    (workspace["files"] as TaskWorldBaseFile[]).length < 1 ||
    workspace["inventory_digest"] !==
      taskWorldBaseInventoryDigest(workspace["files"] as TaskWorldBaseFile[]) ||
    workspace["target"] !== "/work" ||
    workspace["mode"] !== "readonly" ||
    !isRecord(test) ||
    hasUnexpectedKeys(test, TEST_V4_KEYS) ||
    test["source_kind"] !== script.sourceKind ||
    test["source_leaf_relative"] !== `${attemptId}/test/${script.leaf}` ||
    !isBoundedAbsolutePath(test["canonical_path"]) ||
    !validTaskWorldWorkspaceIdentity(test["identity"]) ||
    !Number.isSafeInteger(test["size_bytes"]) ||
    typeof test["size_bytes"] !== "number" ||
    test["size_bytes"] < 1 ||
    test["size_bytes"] > 32_768 ||
    typeof test["sha256"] !== "string" ||
    !SHA256.test(test["sha256"]) ||
    typeof test["declared_candidate_digest"] !== "string" ||
    !SHA256.test(test["declared_candidate_digest"]) ||
    typeof test["declared_seal_digest"] !== "string" ||
    !SHA256.test(test["declared_seal_digest"]) ||
    test["binding_provenance"] !== "caller_supplied_unverified" ||
    test["target"] !== target ||
    test["mode"] !== "readonly"
  )
    return { ok: false, code: "INVALID_REQUEST" }
  const inventoryDigest = workspace["inventory_digest"] as string
  const scriptSha256 = test["sha256"] as string
  if (isolated) {
    const injection = taskWorldRequiredExerciseInjection(
      phase === "exercise" ? "exercise" : "judge",
      workspace["control_id"] as string,
    )
    const loaderInjection = isolatedLoaderInjection(
      injection,
      input["limits"],
      input["exercise_injection_paths"],
      workspace["files"] as TaskWorldBaseFile[],
    )
    if (
      input["exercise_injection"] !== injection ||
      loaderInjection === null ||
      input["argv"][2] !==
        taskWorldIsolatedLoaderSource({
          workspaceInventoryDigest: inventoryDigest,
          scriptSha256,
          scriptTarget: target,
          ...loaderInjection,
        })
    )
      return { ok: false, code: "INVALID_REQUEST" }
  } else if (input["argv"][2] !== taskWorldCalibrationLoaderSource(inventoryDigest, scriptSha256))
    return { ok: false, code: "INVALID_REQUEST" }
  const request = input as TaskWorldDockerRequestV4
  Object.freeze(request.argv)
  if (request.profile === TASK_WORLD_ISOLATED_JUDGE_PROFILE)
    Object.freeze(request.exercise_injection_paths)
  Object.freeze(request.stdin)
  Object.freeze(request.environment)
  Object.freeze(request.limits)
  Object.freeze(request.user)
  Object.freeze(request.workspace.identity)
  for (const file of request.workspace.files) Object.freeze(file)
  Object.freeze(request.workspace.files)
  Object.freeze(request.workspace)
  Object.freeze(request.test.identity)
  Object.freeze(request.test)
  Object.freeze(request)
  return {
    ok: true,
    request,
    requestDigest: calculateLengthPrefixedSha256([
      "goppi:docker-process-request:v4",
      canonicalJson(request),
    ]),
  }
}

/**
 * The loader injection a request gives: none names no path; a hostile injection names 1 to 32
 * files of its `/work`, sorted and each once, and a `slow_import` exercise waits half its workload
 * limit, a whole number of milliseconds, so the slowed module still leaves the test its own
 * timeout. Null for anything else.
 */
function isolatedLoaderInjection(
  injection: TaskWorldExerciseInjection,
  limits: DockerResourceLimits,
  paths: unknown,
  files: readonly TaskWorldBaseFile[],
): TaskWorldLoaderInjection | null {
  if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === "string"))
    return null
  if (injection === "none") return paths.length === 0 ? { injection } : null
  if (
    paths.length < 1 ||
    paths.length > TASK_WORLD_INJECTION_PATHS_MAX ||
    paths.some((path, index) => index > 0 && (paths[index - 1] ?? "") >= path) ||
    !paths.every((path) => files.some((file) => file.path === path))
  )
    return null
  if (injection === "exit_at_import") return { injection, paths }
  const delayMs = limits.workload_timeout_ms / 2
  return Number.isSafeInteger(delayMs) && delayMs >= 1_000 ? { injection, delayMs, paths } : null
}

/**
 * The one owner of an isolated-judge run's limits: the test's own, and for a `slow_import` exercise
 * a workload limit of twice its timeout, so the module that waits the whole timeout still leaves
 * the test its own budget. The materializer builds these and every binding check compares them.
 */
export function taskWorldIsolatedRunLimits(
  test: Readonly<{
    timeout_ms: number
    limits: Omit<DockerResourceLimits, "workload_timeout_ms">
  }>,
  injection: TaskWorldExerciseInjection,
): DockerResourceLimits {
  return {
    workload_timeout_ms: injection === "slow_import" ? 2 * test.timeout_ms : test.timeout_ms,
    docker_cli_timeout_ms: test.limits.docker_cli_timeout_ms,
    output_bytes: test.limits.output_bytes,
    memory_bytes: test.limits.memory_bytes,
    cpu_count: test.limits.cpu_count,
    pids: test.limits.pids,
    tmpfs_bytes: test.limits.tmpfs_bytes,
  }
}

/** The `slow_import` wait a request's limits give, which a calibration binding checks. */
export function taskWorldSlowImportDelayMs(
  request: TaskWorldDockerRequestV4Isolated,
): number | null {
  if (request.exercise_injection !== "slow_import") return null
  return request.limits.workload_timeout_ms / 2
}

/** Validates a v5 Pi pod request; the candidate argv and gateway source are recomputed here. */
export function validateTaskWorldPiDockerRequestV5(
  input: unknown,
):
  | Readonly<{ ok: true; request: TaskWorldPiDockerRequestV5; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" }> {
  if (!isRecord(input) || hasUnexpectedKeys(input, REQUEST_V5_KEYS))
    return { ok: false, code: "INVALID_REQUEST" }
  const attemptId = input["attempt_id"]
  const taskId = input["task_id"]
  const model = input["model"]
  const stdin = input["stdin"]
  const workspace = input["workspace"]
  const controls = input["controls"]
  const candidate = input["candidate"]
  const gateway = input["gateway"]
  const limits = input["limits"]
  if (
    input["schema"] !== "goppi.docker_process_request.v5" ||
    input["operation"] !== "task_world_pi_socket_attempt" ||
    (input["profile"] !== "pi_socket_fixture_v1" && input["profile"] !== "pi_socket_v2") ||
    typeof attemptId !== "string" ||
    !TASK_WORLD_PI_ATTEMPT_ID_PATTERN.test(attemptId) ||
    typeof taskId !== "string" ||
    !TASK_WORLD_TASK_ID_PATTERN.test(taskId) ||
    !SHA256.test(String(input["policy_digest"])) ||
    !SHA256.test(String(input["claim_digest"])) ||
    !SHA256.test(String(input["instruction_digest"])) ||
    !PiModelIdSchema.safeParse(model).success ||
    !validTaskWorldPiStdin(stdin) ||
    !validPiWorkspace(workspace, attemptId) ||
    !validTaskWorldPiControls(controls, attemptId) ||
    !isRecord(limits) ||
    hasUnexpectedKeys(limits, PI_LIMIT_KEYS) ||
    !isPositiveInteger(limits["workload_timeout_ms"], 600_000) ||
    limits["workload_timeout_ms"] < 1_000 ||
    !isPositiveInteger(
      limits["docker_cli_timeout_ms"],
      DOCKER_LIMIT_CEILINGS.docker_cli_timeout_ms,
    ) ||
    !validTaskWorldPiResourceLimits(limits["candidate"], true) ||
    !validTaskWorldPiResourceLimits(limits["gateway"], false) ||
    !isRecord(candidate) ||
    hasUnexpectedKeys(candidate, PI_CANDIDATE_KEYS) ||
    typeof candidate["image_repo_digest"] !== "string" ||
    !IMAGE_REPO_DIGEST.test(candidate["image_repo_digest"]) ||
    !isRecord(candidate["user"]) ||
    hasUnexpectedKeys(candidate["user"], USER_KEYS) ||
    !isPositiveInteger(candidate["user"]["uid"], 2_147_483_647) ||
    !isPositiveInteger(candidate["user"]["gid"], 2_147_483_647) ||
    !isRecord(candidate["environment"]) ||
    !isRecord(gateway) ||
    hasUnexpectedKeys(gateway, PI_GATEWAY_KEYS) ||
    typeof gateway["image_repo_digest"] !== "string" ||
    !IMAGE_REPO_DIGEST.test(gateway["image_repo_digest"]) ||
    !isPositiveInteger(gateway["max_requests"], 100) ||
    !isPositiveInteger(gateway["max_request_bytes"], 1024 * 1024) ||
    !isPositiveInteger(gateway["max_output_tokens"], 8192) ||
    !isPositiveInteger(gateway["deadline_ms"], 1_200_000) ||
    // The gateway starts before the candidate; keep at least one CLI budget of slack.
    gateway["deadline_ms"] < limits["workload_timeout_ms"] + limits["docker_cli_timeout_ms"] ||
    // Each admitted request adds at most three bounded ledger lines; a smaller cap would
    // strand a legitimate ledger (and its retained volume) as "ledger_too_large".
    !isRecord(limits["gateway"]) ||
    Number(limits["gateway"]["output_bytes"]) < gateway["max_requests"] * 1_024 + 4_096 ||
    !(input["profile"] === "pi_socket_fixture_v1"
      ? validatePiSocketFixtureV1DerivedFields({
          profile: input["profile"],
          task_id: taskId,
          attempt_id: attemptId,
          model,
          ...("user_namespace" in input ? { user_namespace: input["user_namespace"] } : {}),
          candidate,
          gateway,
        })
      : validatePiSocketV2DerivedFields({
          profile: input["profile"],
          task_id: taskId,
          attempt_id: attemptId,
          model,
          ...("user_namespace" in input ? { user_namespace: input["user_namespace"] } : {}),
          candidate,
          gateway,
        }))
  )
    return { ok: false, code: "INVALID_REQUEST" }
  const request = deepFreeze(input) as TaskWorldPiDockerRequestV5
  return {
    ok: true,
    request,
    requestDigest: calculateLengthPrefixedSha256([
      "goppi:docker-process-request:v5",
      canonicalJson(request),
    ]),
  }
}

/** The gateway command bytes bound by `gateway.source_digest` for a validated v5 request. */
export function taskWorldPiGatewayArgv(request: TaskWorldPiDockerRequestV5): readonly string[] {
  return [
    "-e",
    request.profile === "pi_socket_v2"
      ? taskWorldPiExchangeV2RequestGatewaySource(request)
      : taskWorldPiSocketFixtureV1RequestGatewaySource(request),
  ]
}

/** A Pi request's instruction on stdin, v5 and v6 alike: non-empty, bounded and digest-bound. */
export function validTaskWorldPiStdin(value: unknown): boolean {
  if (!isRecord(value) || hasUnexpectedKeys(value, PI_STDIN_KEYS)) return false
  const content = value["content"]
  return (
    typeof content === "string" &&
    content.trim().length > 0 &&
    !content.includes("\0") &&
    isPositiveInteger(value["max_bytes"], 64 * 1024) &&
    Buffer.byteLength(content, "utf8") <= value["max_bytes"] &&
    value["sha256"] === `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`
  )
}

function validPiWorkspace(value: unknown, attemptId: string): boolean {
  if (!isRecord(value) || hasUnexpectedKeys(value, PI_WORKSPACE_KEYS)) return false
  return (
    value["target"] === "/work" &&
    value["mode"] === "readwrite" &&
    validTaskWorldPiWorkspaceSource(value, attemptId)
  )
}

/**
 * The workspace source fields a v5 and a v6 Pi request share, with one meaning: the reserved
 * attempt copy, its identity and base inventory, and the write and addition rosters. Each request
 * version checks its own key set and remaining fields.
 */
export function validTaskWorldPiWorkspaceSource(
  value: Readonly<Record<string, unknown>>,
  attemptId: string,
): boolean {
  const files = value["base_files"]
  const writes = value["allowed_write_paths"]
  const additions = value["allowed_new_paths"]
  if (
    value["source_kind"] !== "candidate_workspace" ||
    value["source_provenance"] !== "caller_supplied_unverified" ||
    value["source_leaf_relative"] !== `${attemptId}/workspace` ||
    !isBoundedAbsolutePath(value["canonical_path"]) ||
    !validTaskWorldWorkspaceIdentity(value["identity"]) ||
    !validTaskWorldBaseFiles(files) ||
    value["base_inventory_digest"] !== taskWorldBaseInventoryDigest(files) ||
    !sortedUniquePaths(writes, 1, 5_000) ||
    !sortedUniquePaths(additions, 0, 100)
  )
    return false
  const base = new Set(files.map((file) => file.path))
  return (
    writes.every((path) => base.has(path)) &&
    additions.every((path) => !base.has(path) && !isHeldTaskWorldPath(path))
  )
}

/** The two-file Pi controls directory a v5 or v6 candidate reads, bound by identity and digests. */
export function validTaskWorldPiControls(value: unknown, attemptId: string): boolean {
  return (
    isRecord(value) &&
    !hasUnexpectedKeys(value, PI_CONTROLS_KEYS) &&
    value["source_leaf_relative"] === `${attemptId}/controls` &&
    isBoundedAbsolutePath(value["canonical_path"]) &&
    validTaskWorldWorkspaceIdentity(value["identity"]) &&
    SHA256.test(String(value["models_sha256"])) &&
    SHA256.test(String(value["settings_sha256"])) &&
    value["target"] === "/goppi/controls" &&
    value["mode"] === "readonly"
  )
}

/** A v5 or v6 Pi container's limits; only a candidate has a `/tmp` tmpfs and a `25` cap. */
export function validTaskWorldPiResourceLimits(value: unknown, candidate: boolean): boolean {
  if (
    !isRecord(value) ||
    hasUnexpectedKeys(value, candidate ? PI_CANDIDATE_LIMIT_KEYS : PI_GATEWAY_LIMIT_KEYS)
  )
    return false
  return (
    isPositiveInteger(value["memory_bytes"], DOCKER_LIMIT_CEILINGS.memory_bytes) &&
    isPositiveInteger(value["cpu_count"], DOCKER_LIMIT_CEILINGS.cpu_count) &&
    isPositiveInteger(value["pids"], DOCKER_LIMIT_CEILINGS.pids) &&
    // The candidate's streams are kept as one `25` record, which must stay readable.
    isPositiveInteger(
      value["output_bytes"],
      candidate ? TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES : 1024 * 1024,
    ) &&
    (!candidate || isPositiveInteger(value["tmpfs_bytes"], DOCKER_LIMIT_CEILINGS.tmpfs_bytes))
  )
}

function sortedUniquePaths(value: unknown, minimum: number, maximum: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= minimum &&
    value.length <= maximum &&
    value.every(
      (path, index) =>
        typeof path === "string" &&
        isSupportedTaskWorldPath(path) &&
        (index === 0 || String(value[index - 1]) < path),
    )
  )
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

function validTaskWorldWorkspaceIdentity(value: unknown): value is TaskWorldWorkspaceIdentity {
  if (!isRecord(value) || hasUnexpectedKeys(value, WORKSPACE_IDENTITY_KEYS)) return false
  return (
    typeof value["dev"] === "string" &&
    DECIMAL_ID.test(value["dev"]) &&
    typeof value["ino"] === "string" &&
    DECIMAL_ID.test(value["ino"]) &&
    value["ino"] !== "0" &&
    Number.isSafeInteger(value["uid"]) &&
    typeof value["uid"] === "number" &&
    value["uid"] >= 0 &&
    Number.isSafeInteger(value["gid"]) &&
    typeof value["gid"] === "number" &&
    value["gid"] >= 0 &&
    Number.isSafeInteger(value["mode"]) &&
    typeof value["mode"] === "number" &&
    value["mode"] > 0
  )
}

function validTaskWorldBaseFiles(value: unknown): value is readonly TaskWorldBaseFile[] {
  if (!Array.isArray(value) || value.length > 5_000) return false
  let bytes = 0
  let previous = ""
  for (const item of value) {
    if (!isRecord(item) || hasUnexpectedKeys(item, BASE_FILE_KEYS)) return false
    const path = item["path"]
    const size = item["size_bytes"]
    if (
      typeof path !== "string" ||
      !isSupportedTaskWorldPath(path) ||
      path <= previous ||
      (item["mode"] !== "100644" && item["mode"] !== "100755") ||
      typeof item["sha256"] !== "string" ||
      !SHA256.test(item["sha256"]) ||
      !Number.isSafeInteger(size) ||
      typeof size !== "number" ||
      size < 0 ||
      size > 8 * 1_024 * 1_024
    )
      return false
    bytes += size
    if (bytes > 64 * 1_024 * 1_024) return false
    previous = path
  }
  return true
}

export function validateDockerProcessRequest(
  input: unknown,
):
  | Readonly<{ ok: true; request: DockerProcessRequest; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" | "INPUT_LIMIT" }> {
  if (!isRecord(input)) return { ok: false, code: "INVALID_REQUEST" }
  const isV2 = input["schema"] === "goppi.docker_process_request.v2"
  if (hasUnexpectedKeys(input, isV2 ? REQUEST_V2_KEYS : REQUEST_KEYS))
    return { ok: false, code: "INVALID_REQUEST" }
  const schema = input["schema"]
  const attemptId = input["attempt_id"]
  const operation = input["operation"]
  const imageRepoDigest = input["image_repo_digest"]
  const executable = input["executable"]
  const workingDirectory = input["working_directory"]
  const argv = input["argv"]
  const stdin = input["stdin"]
  const environment = input["environment"]
  const network = input["network"]
  const limits = input["limits"]
  if (
    (schema !== "goppi.docker_process_request.v1" && !isV2) ||
    typeof attemptId !== "string" ||
    !ATTEMPT_ID.test(attemptId) ||
    (operation !== "runner" &&
      operation !== "candidate_output" &&
      operation !== "verifier" &&
      operation !== "conformance") ||
    (operation === "candidate_output" &&
      (!isV2 ||
        network !== "none" ||
        !isRecord(environment) ||
        Object.keys(environment).length !== 0 ||
        !Array.isArray(input["private_environment_names"]) ||
        input["private_environment_names"].length !== 0)) ||
    typeof imageRepoDigest !== "string" ||
    !IMAGE_REPO_DIGEST.test(imageRepoDigest) ||
    !isAbsoluteContainerPath(executable) ||
    !isAbsoluteContainerPath(workingDirectory) ||
    !Array.isArray(argv) ||
    argv.length > 4_096 ||
    !argv.every((value) => isBoundedArgument(value, 1024 * 1024)) ||
    !isRecord(stdin) ||
    hasUnexpectedKeys(stdin, STDIN_KEYS) ||
    typeof stdin["content"] !== "string" ||
    !isPositiveInteger(stdin["max_bytes"], 64 * 1024 * 1024) ||
    !isRecord(environment) ||
    Object.keys(environment).length > 256 ||
    !Object.entries(environment).every(
      ([name, value]) =>
        ENVIRONMENT_NAME.test(name) &&
        !RESERVED_ENVIRONMENT.test(name) &&
        !RESERVED_NAMES.has(name) &&
        isBoundedText(value, 1024 * 1024),
    ) ||
    (network !== "none" && network !== "bridge") ||
    !validLimits(limits)
  ) {
    return { ok: false, code: "INVALID_REQUEST" }
  }
  if (isV2 && !validV2Fields(input, environment)) {
    return { ok: false, code: "INVALID_REQUEST" }
  }
  if (Buffer.byteLength(stdin["content"], "utf8") > stdin["max_bytes"])
    return { ok: false, code: "INPUT_LIMIT" }
  const request = deepFreezeRequest(input as DockerProcessRequest)
  return {
    ok: true,
    request,
    requestDigest: calculateLengthPrefixedSha256([
      isV2 ? "goppi:docker-process-request:v2" : "goppi:docker-process-request:v1",
      canonicalJson(request),
    ]),
  }
}

export function sealDockerProcessReceipt(
  payload: Omit<DockerProcessReceipt, "content_digest">,
): DockerProcessReceipt {
  return Object.freeze({
    ...payload,
    content_digest: dockerProcessReceiptDigest(payload),
  })
}

export function verifyDockerProcessReceipt(input: unknown): DockerProcessReceipt {
  if (!isRecord(input) || hasUnexpectedKeys(input, RECEIPT_KEYS))
    throw new TypeError("DOCKER_RECEIPT_INVALID")
  const receipt = input as DockerProcessReceipt
  const { content_digest: contentDigest, ...payload } = receipt
  const digest = /^sha256:[a-f0-9]{64}$/
  if (
    receipt.schema !== "goppi.docker_process_receipt.v1" ||
    receipt.evidence_class !== "trusted_local_operator_observation" ||
    !ATTEMPT_ID.test(receipt.attempt_id) ||
    !digest.test(receipt.request_digest) ||
    !IMAGE_REPO_DIGEST.test(receipt.image_repo_digest) ||
    !digest.test(receipt.image_id) ||
    receipt.platform !== "linux" ||
    typeof receipt.architecture !== "string" ||
    (receipt.container_id !== null && !/^[a-f0-9]{12,64}$/.test(receipt.container_id)) ||
    !TERMINAL_REASONS.has(receipt.termination_reason) ||
    (receipt.exit_code !== null && !Number.isSafeInteger(receipt.exit_code)) ||
    typeof receipt.oom_killed !== "boolean" ||
    typeof receipt.output_available !== "boolean" ||
    !nullableDigest(receipt.stdout_digest, digest) ||
    !nullableDigest(receipt.stderr_digest, digest) ||
    !nullableDate(receipt.observed_started_at) ||
    !nullableDate(receipt.observed_finished_at) ||
    (receipt.duration_ms !== null &&
      (!Number.isSafeInteger(receipt.duration_ms) || receipt.duration_ms < 0)) ||
    (receipt.observed_finished_at === null &&
      (receipt.duration_ms !== null ||
        receipt.duration_unavailable_reason !== "docker_finish_time_missing")) ||
    (receipt.observed_finished_at !== null && receipt.duration_unavailable_reason !== undefined) ||
    contentDigest !== dockerProcessReceiptDigest(payload)
  )
    throw new TypeError("DOCKER_RECEIPT_INVALID")
  return Object.freeze(receipt)
}

function dockerProcessReceiptDigest(payload: Omit<DockerProcessReceipt, "content_digest">): string {
  return calculateLengthPrefixedSha256(["goppi:docker-process-receipt:v1", canonicalJson(payload)])
}

export function isSafeDockerAttemptId(value: unknown): value is string {
  return typeof value === "string" && ATTEMPT_ID.test(value)
}

function validLimits(value: unknown): value is DockerResourceLimits {
  if (!isRecord(value) || hasUnexpectedKeys(value, new Set(LIMIT_KEYS))) return false
  return LIMIT_KEYS.every((key) => isPositiveInteger(value[key], DOCKER_LIMIT_CEILINGS[key]))
}

function isPositiveInteger(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0 && value <= maximum
}

function isAbsoluteContainerPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && isBoundedText(value, 4_096)
}

function isBoundedText(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r") &&
    Buffer.byteLength(value, "utf8") <= maximumBytes
  )
}

function isBoundedAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && isBoundedText(value, 4_096)
}

function isBoundedArgument(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= maximumBytes
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasUnexpectedKeys(value: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  return Object.keys(value).some((key) => !expected.has(key))
}

function deepFreezeRequest(request: DockerProcessRequest): DockerProcessRequest {
  Object.freeze(request.argv)
  Object.freeze(request.stdin)
  Object.freeze(request.environment)
  Object.freeze(request.limits)
  if (request.schema === "goppi.docker_process_request.v2") {
    Object.freeze(request.harness_snapshot)
    Object.freeze(request.private_environment_names)
  }
  return Object.freeze(request)
}

function validV2Fields(
  input: Record<string, unknown>,
  publicEnvironment: Record<string, unknown>,
): boolean {
  const bind = input["harness_snapshot"]
  const names = input["private_environment_names"]
  return (
    isRecord(bind) &&
    !hasUnexpectedKeys(bind, SNAPSHOT_BIND_KEYS) &&
    typeof bind["source_leaf_relative"] === "string" &&
    /^\.goppi\/workspaces\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/(?:baseline|candidate)$/.test(
      bind["source_leaf_relative"],
    ) &&
    typeof bind["source_digest"] === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(bind["source_digest"]) &&
    bind["target"] === "/goppi/harness" &&
    bind["mode"] === "readonly" &&
    isPositiveInteger(input["work_tmpfs_bytes"], DOCKER_LIMIT_CEILINGS.tmpfs_bytes) &&
    Array.isArray(names) &&
    names.length <= 256 &&
    names.every(
      (name) =>
        typeof name === "string" &&
        ENVIRONMENT_NAME.test(name) &&
        !RESERVED_ENVIRONMENT.test(name) &&
        !RESERVED_NAMES.has(name),
    ) &&
    new Set(names).size === names.length &&
    names.every((name, index) => index === 0 || names[index - 1] < name) &&
    names.every((name) => !(name in publicEnvironment))
  )
}

const REQUEST_KEYS = new Set([
  "schema",
  "attempt_id",
  "operation",
  "image_repo_digest",
  "executable",
  "argv",
  "working_directory",
  "stdin",
  "environment",
  "network",
  "limits",
])
const REQUEST_V2_KEYS = new Set([
  ...REQUEST_KEYS,
  "harness_snapshot",
  "work_tmpfs_bytes",
  "private_environment_names",
])
const REQUEST_V3_KEYS = new Set([...REQUEST_KEYS, "profile", "user", "user_namespace", "workspace"])
const REQUEST_V4_KEYS = new Set([...REQUEST_KEYS, "profile", "user", "workspace", "test"])
const REQUEST_V4_ISOLATED_KEYS = new Set([
  ...REQUEST_V4_KEYS,
  "phase",
  "exercise_injection",
  "exercise_injection_paths",
])
const USER_KEYS = new Set(["uid", "gid"])
const WORKSPACE_V3_KEYS = new Set([
  "source_kind",
  "source_provenance",
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "materialize_receipt_digest",
  "agent_draft_digest",
  "base_tree_oid",
  "exposure_digest",
  "base_inventory_digest",
  "base_files",
  "target",
  "mode",
])
const WORKSPACE_V4_KEYS = new Set([
  "source_kind",
  "source_provenance",
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "task_id",
  "test_id",
  "control_id",
  "inventory_digest",
  "files",
  "target",
  "mode",
])
const TEST_V4_KEYS = new Set([
  "source_kind",
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "size_bytes",
  "sha256",
  "declared_candidate_digest",
  "declared_seal_digest",
  "binding_provenance",
  "target",
  "mode",
])
const REQUEST_V5_KEYS = new Set([
  "schema",
  "operation",
  "profile",
  "attempt_id",
  "task_id",
  "policy_digest",
  "claim_digest",
  "instruction_digest",
  "model",
  "user_namespace",
  "stdin",
  "workspace",
  "controls",
  "candidate",
  "gateway",
  "limits",
])
const PI_STDIN_KEYS = new Set(["content", "max_bytes", "sha256"])
const PI_WORKSPACE_KEYS = new Set([
  "source_kind",
  "source_provenance",
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "base_inventory_digest",
  "base_files",
  "allowed_write_paths",
  "allowed_new_paths",
  "target",
  "mode",
])
const PI_CONTROLS_KEYS = new Set([
  "source_leaf_relative",
  "canonical_path",
  "identity",
  "models_sha256",
  "settings_sha256",
  "target",
  "mode",
])
const PI_CANDIDATE_KEYS = new Set([
  "image_repo_digest",
  "user",
  "executable",
  "argv",
  "environment",
  "working_directory",
  "network",
])
const PI_GATEWAY_KEYS = new Set([
  "image_repo_digest",
  "executable",
  "source_digest",
  "fixture",
  "fixture_digest",
  "max_requests",
  "max_request_bytes",
  "max_output_tokens",
  "deadline_ms",
  "network",
])
const PI_LIMIT_KEYS = new Set([
  "workload_timeout_ms",
  "docker_cli_timeout_ms",
  "candidate",
  "gateway",
])
const PI_GATEWAY_LIMIT_KEYS = new Set(["memory_bytes", "cpu_count", "pids", "output_bytes"])
const PI_CANDIDATE_LIMIT_KEYS = new Set([...PI_GATEWAY_LIMIT_KEYS, "tmpfs_bytes"])
const WORKSPACE_IDENTITY_KEYS = new Set(["dev", "ino", "uid", "gid", "mode"])
const BASE_FILE_KEYS = new Set(["path", "mode", "sha256", "size_bytes"])
const SNAPSHOT_BIND_KEYS = new Set(["source_leaf_relative", "source_digest", "target", "mode"])
const STDIN_KEYS = new Set(["content", "max_bytes"])
const LIMIT_KEYS = [
  "workload_timeout_ms",
  "docker_cli_timeout_ms",
  "output_bytes",
  "memory_bytes",
  "cpu_count",
  "pids",
  "tmpfs_bytes",
] as const
const TERMINAL_REASONS = new Set<DockerTerminalReason>([
  "completed",
  "timeout",
  "aborted",
  "output_limit",
  "stdin_error",
  "start_failed",
  "transport_failed",
  "oom",
  "interrupted_before_start",
  "outcome_unknown_after_start",
  "killed_cause_unknown",
])

export function isDockerTerminalReason(value: string): value is DockerTerminalReason {
  return TERMINAL_REASONS.has(value as DockerTerminalReason)
}
const RECEIPT_KEYS = new Set([
  "schema",
  "evidence_class",
  "attempt_id",
  "request_digest",
  "image_repo_digest",
  "image_id",
  "platform",
  "architecture",
  "container_id",
  "termination_reason",
  "exit_code",
  "oom_killed",
  "output_available",
  "stdout_digest",
  "stderr_digest",
  "observed_started_at",
  "observed_finished_at",
  "duration_ms",
  "duration_unavailable_reason",
  "content_digest",
])

function nullableDigest(value: unknown, pattern: RegExp): boolean {
  return value === null || (typeof value === "string" && pattern.test(value))
}

function nullableDate(value: unknown): boolean {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)))
}
