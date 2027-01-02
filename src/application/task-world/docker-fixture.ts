import { lstatSync, realpathSync } from "node:fs"
import { isAbsolute, join, posix, resolve, sep } from "node:path"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  sealTaskWorldAttemptObservation,
  type TaskWorldDockerFixtureResult,
} from "../../contracts/task-world-attempt-observation.js"
import { isSupportedTaskWorldPath } from "../../contracts/task-world-path.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import { resolveDockerExecutable } from "../../runtime/docker-cli.js"
import {
  type DockerErrorCode,
  type DockerResourceLimits,
  type DockerTerminalReason,
  isSafeDockerAttemptId,
  type TaskWorldBaseFile,
  type TaskWorldDockerRequestV3,
  taskWorldBaseInventoryDigest,
  validateDockerProcessRequest,
  validateTaskWorldDockerRequestV3,
} from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import {
  createDockerAttemptStore,
  type DockerAttemptSnapshot,
  dockerAttemptLookupChanged,
  hasDockerAttemptState,
  openDockerAttemptReader,
} from "../../runtime/docker-store.js"
import {
  dockerHostUserSupported,
  dockerUserNamespaceField,
  readDockerUserNamespace,
} from "../../runtime/docker-user-namespace.js"
import {
  scanTaskWorldWorkspace,
  TASK_WORLD_MAX_FILE_BYTES,
  TASK_WORLD_MAX_FILES,
  TASK_WORLD_MAX_TOTAL_BYTES,
  TaskWorldWorkspaceReadError,
} from "../../runtime/task-world-workspace-reader.js"
import {
  createTaskWorldDirectory,
  setTaskWorldWorkspaceOwner,
} from "../../runtime/task-world-workspace-writer.js"
import { inspectTaskWorldDelta, type TaskWorldDeltaReceipt } from "./delta.js"
import {
  TaskWorldDraftError,
  type TaskWorldDraftRequest,
  TaskWorldDraftRequestSchema,
} from "./draft.js"
import {
  inspectTaskWorldExposure,
  materializeTaskWorld,
  TaskWorldMaterializeError,
} from "./materialize.js"

export type TaskWorldDockerFixtureInput = Readonly<{
  draft: TaskWorldDraftRequest
  project_root: string
  workspace_root: string
  attempt_id: string
  image_repo_digest: string
  docker_executable: string
  existing_path: string
  added_path: string
  limits: DockerResourceLimits
}>

const FIXTURE_APPEND = "\n// Goppi model-free fixture\n"
const FIXTURE_NEW_FILE = "Goppi model-free fixture\n"

export type { TaskWorldDockerFixtureResult } from "../../contracts/task-world-attempt-observation.js"

export type TaskWorldDockerFixtureOutcome =
  | Readonly<{ kind: "observed"; result: TaskWorldDockerFixtureResult }>
  | Readonly<{
      kind: "unavailable"
      code:
        | DockerErrorCode
        | "PROCESS_NOT_COMPLETED"
        | "NONZERO_EXIT"
        | "CLEANUP_PENDING"
        | "EVIDENCE_UNAVAILABLE"
      attempt_id: string
      workspace_path: string
      request_digest: string
      process_receipt_digest: string | null
      termination_reason: DockerTerminalReason | null
      next_action: "inspect_docker_attempt" | "start_new_attempt"
    }>

export class TaskWorldDockerFixtureError extends Error {
  readonly code:
    | "fixture_request_invalid"
    | "fixture_roots_invalid"
    | "fixture_paths_invalid"
    | "fixture_resource_limit"
    | "fixture_source_changed"
    | "fixture_host_unsupported"
    | "fixture_exposure_failed"
    | "fixture_materialize_failed"
    | "fixture_scan_failed"
    | "fixture_attempt_exists"
    | "fixture_attempt_changed"
    | "fixture_aborted"
  readonly partialWorkspacePath: string | undefined
  readonly underlyingCode: string | undefined
  readonly nextAction: "inspect_docker_attempt" | "start_new_attempt" | undefined

  constructor(
    code: TaskWorldDockerFixtureError["code"],
    options: Readonly<{
      partialWorkspacePath?: string | undefined
      underlyingCode?: string | undefined
      nextAction?: "inspect_docker_attempt" | "start_new_attempt"
    }> = {},
  ) {
    super(code)
    this.name = "TaskWorldDockerFixtureError"
    this.code = code
    this.partialWorkspacePath = options.partialWorkspacePath
    this.underlyingCode = options.underlyingCode
    this.nextAction = options.nextAction
  }
}

/** Model-free wiring diagnostic. No agent, acceptance test, or durable final result is claimed. */
export async function runTaskWorldDockerFixture(
  input: TaskWorldDockerFixtureInput,
  options: Readonly<{ signal?: AbortSignal }> = {},
): Promise<TaskWorldDockerFixtureOutcome> {
  assertNotAborted(options.signal)
  const draft = TaskWorldDraftRequestSchema.safeParse(input.draft)
  if (!draft.success) throw new TaskWorldDockerFixtureError("fixture_request_invalid")
  if (!isSafeDockerAttemptId(input.attempt_id))
    throw new TaskWorldDockerFixtureError("fixture_request_invalid")
  if (
    !validateDockerProcessRequest({
      schema: "goppi.docker_process_request.v1",
      attempt_id: input.attempt_id,
      operation: "conformance",
      image_repo_digest: input.image_repo_digest,
      executable: "/usr/local/bin/node",
      argv: [],
      working_directory: "/tmp",
      stdin: { content: "", max_bytes: 1 },
      environment: {},
      network: "none",
      limits: input.limits,
    }).ok
  )
    throw new TaskWorldDockerFixtureError("fixture_request_invalid")
  if (process.getuid === undefined || process.getgid === undefined)
    throw new TaskWorldDockerFixtureError("fixture_host_unsupported")
  const uid = process.getuid()
  const gid = process.getgid()
  if (uid <= 0 || gid <= 0) throw new TaskWorldDockerFixtureError("fixture_host_unsupported")
  // A rootless daemon runs the candidate as container 0:0, the user that owns the workspace. An
  // unreadable answer keeps the rootful form this diagnostic always used; the executor admits
  // container root only after the daemon itself reports rootless.
  const resolvedExecutable = resolveDockerExecutable(input.docker_executable)
  const userNamespace =
    (resolvedExecutable === null
      ? null
      : await readDockerUserNamespace({
          executable: resolvedExecutable,
          timeoutMs: input.limits.docker_cli_timeout_ms,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).then((value) => (value === "aborted" ? null : value))) ?? "host"
  if (userNamespace === "rootless" && !dockerHostUserSupported({ uid, gid }, userNamespace))
    throw new TaskWorldDockerFixtureError("fixture_host_unsupported")

  let sourceRoot: string
  try {
    sourceRoot = canonicalizeGitRepositoryPath(
      readGitTopLevel(
        canonicalizeGitRepositoryPath(draft.data.repository_path),
        createInventoryGitReadSession(),
      ),
    )
  } catch (cause) {
    throw new TaskWorldDockerFixtureError("fixture_exposure_failed", {
      underlyingCode: knownCode(cause),
    })
  }
  const projectRoot = canonicalDirectory(input.project_root)
  const workspaceRoot = canonicalDirectory(input.workspace_root)
  if (
    overlap(sourceRoot, projectRoot) ||
    overlap(sourceRoot, workspaceRoot) ||
    overlap(projectRoot, workspaceRoot)
  )
    throw new TaskWorldDockerFixtureError("fixture_roots_invalid")

  let occupied: boolean
  try {
    occupied = await hasDockerAttemptState(projectRoot, input.attempt_id)
  } catch (cause) {
    throw new TaskWorldDockerFixtureError(
      dockerAttemptLookupChanged(cause) ? "fixture_attempt_changed" : "fixture_roots_invalid",
    )
  }
  if (occupied)
    throw new TaskWorldDockerFixtureError("fixture_attempt_exists", {
      nextAction: "start_new_attempt",
    })
  assertNotAborted(options.signal)

  let exposure: ReturnType<typeof inspectTaskWorldExposure>
  try {
    exposure = inspectTaskWorldExposure(draft.data)
  } catch (cause) {
    throw new TaskWorldDockerFixtureError("fixture_exposure_failed", {
      underlyingCode: knownCode(cause),
    })
  }
  const baseFiles: TaskWorldBaseFile[] = exposure.files.map(
    ({ path, mode, sha256, size_bytes }) => ({ path, mode, sha256, size_bytes }),
  )
  if (
    !isSupportedTaskWorldPath(input.existing_path) ||
    !isSupportedTaskWorldPath(input.added_path) ||
    !baseFiles.some((file) => file.path === input.existing_path) ||
    baseFiles.some(
      (file) =>
        file.path === input.added_path ||
        input.added_path.startsWith(`${file.path}/`) ||
        file.path.startsWith(`${input.added_path}/`),
    )
  )
    throw new TaskWorldDockerFixtureError("fixture_paths_invalid")
  const selected = baseFiles.find((file) => file.path === input.existing_path)
  if (
    selected === undefined ||
    baseFiles.length >= TASK_WORLD_MAX_FILES ||
    selected.size_bytes + Buffer.byteLength(FIXTURE_APPEND, "utf8") > TASK_WORLD_MAX_FILE_BYTES ||
    exposure.byte_count +
      Buffer.byteLength(FIXTURE_APPEND, "utf8") +
      Buffer.byteLength(FIXTURE_NEW_FILE, "utf8") >
      TASK_WORLD_MAX_TOTAL_BYTES
  )
    throw new TaskWorldDockerFixtureError("fixture_resource_limit")
  assertNotAborted(options.signal)

  const attemptRoot = join(workspaceRoot, input.attempt_id)
  const workspace = join(attemptRoot, "workspace")
  try {
    createTaskWorldDirectory(attemptRoot)
  } catch (cause) {
    if (isErrorCode(cause, "EEXIST")) {
      throw new TaskWorldDockerFixtureError("fixture_attempt_exists", {
        nextAction: "start_new_attempt",
      })
    }
    throw new TaskWorldDockerFixtureError("fixture_roots_invalid")
  }
  let materialized: ReturnType<typeof materializeTaskWorld>
  try {
    materialized = materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft: draft.data,
      output_directory: workspace,
    })
  } catch (cause) {
    throw new TaskWorldDockerFixtureError("fixture_materialize_failed", {
      partialWorkspacePath:
        cause instanceof TaskWorldMaterializeError ? cause.partialOutputDirectory : undefined,
      underlyingCode: cause instanceof TaskWorldMaterializeError ? cause.code : knownCode(cause),
    })
  }
  try {
    setTaskWorldWorkspaceOwner(workspace, uid, gid)
  } catch (cause) {
    throw new TaskWorldDockerFixtureError("fixture_materialize_failed", {
      partialWorkspacePath: workspace,
      underlyingCode: knownCode(cause),
    })
  }
  assertNotAborted(options.signal, workspace)
  const baseIdentity = workspaceIdentity(workspace)
  let observedBase: ReturnType<typeof scanTaskWorldWorkspace>
  try {
    observedBase = scanTaskWorldWorkspace(workspace)
  } catch (cause) {
    throw new TaskWorldDockerFixtureError("fixture_scan_failed", {
      partialWorkspacePath: workspace,
      underlyingCode: cause instanceof TaskWorldWorkspaceReadError ? cause.code : knownCode(cause),
    })
  }
  if (
    materialized.workspace_path !== workspace ||
    materialized.base_tree_oid !== exposure.base_tree_oid ||
    materialized.agent_draft_digest !== exposure.agent_draft_digest ||
    canonicalJson(observedBase.files) !== canonicalJson(baseFiles)
  )
    throw new TaskWorldDockerFixtureError("fixture_source_changed", {
      partialWorkspacePath: workspace,
    })

  const existing = JSON.stringify(`/work/${input.existing_path}`)
  const added = JSON.stringify(`/work/${input.added_path}`)
  const addedDirectory = JSON.stringify(posix.dirname(`/work/${input.added_path}`))
  const script = [
    "const fs=require('node:fs')",
    `fs.appendFileSync(${existing},${JSON.stringify(FIXTURE_APPEND)})`,
    `fs.mkdirSync(${addedDirectory},{recursive:true})`,
    `fs.writeFileSync(${added},${JSON.stringify(FIXTURE_NEW_FILE)},{flag:'wx'})`,
  ].join(";")
  const request: TaskWorldDockerRequestV3 = {
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    attempt_id: input.attempt_id,
    image_repo_digest: input.image_repo_digest,
    executable: "/usr/local/bin/node",
    argv: ["-e", script],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: input.limits,
    profile: "deterministic_two_file.v1",
    user: { uid, gid },
    ...dockerUserNamespaceField(userNamespace),
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: `${input.attempt_id}/workspace`,
      canonical_path: workspace,
      identity: baseIdentity,
      materialize_receipt_digest: materialized.content_digest,
      agent_draft_digest: materialized.agent_draft_digest,
      base_tree_oid: materialized.base_tree_oid,
      exposure_digest: exposure.content_digest,
      base_inventory_digest: taskWorldBaseInventoryDigest(baseFiles),
      base_files: baseFiles,
      target: "/work",
      mode: "readwrite",
    },
  }
  const validated = validateTaskWorldDockerRequestV3(request)
  if (!validated.ok)
    throw new TaskWorldDockerFixtureError("fixture_request_invalid", {
      partialWorkspacePath: workspace,
      nextAction: "start_new_attempt",
    })

  const executor = createLocalDockerExecutor({
    projectRoot,
    workspaceRoot,
    dockerExecutable: input.docker_executable,
  })
  assertNotAborted(options.signal, workspace)
  const execution = await executor.executeTaskWorld(validated.request, options)
  const attemptHasJournal = await hasDockerAttemptState(projectRoot, input.attempt_id).catch(
    () => true,
  )
  const unavailable = (
    code: Extract<TaskWorldDockerFixtureOutcome, { kind: "unavailable" }>["code"],
    processReceiptDigest: string | null,
    terminationReason: DockerTerminalReason | null = null,
  ): TaskWorldDockerFixtureOutcome => ({
    kind: "unavailable",
    code,
    attempt_id: input.attempt_id,
    workspace_path: workspace,
    request_digest: validated.requestDigest,
    process_receipt_digest: processReceiptDigest,
    termination_reason: terminationReason,
    next_action: attemptHasJournal ? "inspect_docker_attempt" : "start_new_attempt",
  })
  if (execution.kind === "unavailable") return unavailable(execution.code, null)
  if (execution.kind === "recorded")
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  if (execution.cleanup !== "removed")
    return unavailable(
      "CLEANUP_PENDING",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  if (execution.process.kind !== "completed")
    return unavailable(
      "PROCESS_NOT_COMPLETED",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  if (execution.process.exitCode !== 0)
    return unavailable(
      "NONZERO_EXIT",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )

  let stored: DockerAttemptSnapshot | null
  try {
    stored = await (await openDockerAttemptReader(projectRoot)).inspect(input.attempt_id)
  } catch {
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  }
  if (
    stored?.reservation.schema !== "goppi.docker_attempt_reservation.v3" ||
    stored.reservation.request_digest !== validated.requestDigest ||
    stored.receipt?.content_digest !== execution.receipt.content_digest ||
    stored.mountCheck === null ||
    stored.cleanup !== "removed" ||
    !sameWorkspaceIdentity(workspace, baseIdentity)
  )
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )

  let delta: TaskWorldDeltaReceipt
  try {
    delta = inspectTaskWorldDelta({
      schema: "goppi.task_world_delta_request.v1",
      draft: draft.data,
      workspace_path: workspace,
    })
  } catch {
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  }
  if (
    !sameWorkspaceIdentity(workspace, baseIdentity) ||
    delta.exposure_digest !== exposure.content_digest ||
    delta.base_tree_oid !== materialized.base_tree_oid ||
    delta.agent_draft_digest !== materialized.agent_draft_digest ||
    delta.changes.length !== 2 ||
    !delta.changes.some(
      (change) => change.path === input.existing_path && change.operation === "modify",
    ) ||
    !delta.changes.some((change) => change.path === input.added_path && change.operation === "add")
  )
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )

  const payload = {
    schema: "goppi.task_world_docker_fixture_result.v1" as const,
    evidence_class: "local_model_free_execution_wiring" as const,
    attempt_id: input.attempt_id,
    request_digest: validated.requestDigest,
    materialize_receipt_digest: materialized.content_digest,
    exposure_digest: exposure.content_digest,
    process_receipt_digest: execution.receipt.content_digest,
    mount_check_digest: stored.mountCheck.content_digest,
    delta,
    workspace_source: "goppi_materialized_this_call" as const,
    workspace_quiescence: "container_cleanup_recorded_only" as const,
    producer_exclusivity: "not_established" as const,
    agent_execution: "not_observed" as const,
    test_execution: "not_observed" as const,
    acceptance: "not_available" as const,
    result_persistence: "not_sealed" as const,
  }
  const result: TaskWorldDockerFixtureResult = {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-docker-fixture-result:v1",
      canonicalJson(payload),
    ]),
  }
  try {
    const observation = sealTaskWorldAttemptObservation({
      schema: "goppi.task_world_attempt_observation.v1",
      attempt_id: input.attempt_id,
      request_digest: validated.requestDigest,
      fixture_result: result,
      workspace_identity_before: baseIdentity,
      workspace_identity_after: workspaceIdentity(workspace),
      source_observation: "materialized_in_this_process_call",
      persistence: "immutable_local_artifact",
      producer_authenticity: "not_established",
    })
    await (await createDockerAttemptStore(projectRoot)).persistTaskWorldObservation(
      input.attempt_id,
      observation,
    )
  } catch {
    return unavailable(
      "EVIDENCE_UNAVAILABLE",
      execution.receipt.content_digest,
      execution.receipt.termination_reason,
    )
  }
  return { kind: "observed", result }
}

function canonicalDirectory(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw new TaskWorldDockerFixtureError("fixture_roots_invalid")
  }
  try {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)
      throw new TypeError()
    return path
  } catch {
    throw new TaskWorldDockerFixtureError("fixture_roots_invalid")
  }
}

function overlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`)
}

function workspaceIdentity(path: string): TaskWorldDockerRequestV3["workspace"]["identity"] {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)
    throw new TaskWorldDockerFixtureError("fixture_source_changed", {
      partialWorkspacePath: path,
    })
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    uid: Number(stat.uid),
    gid: Number(stat.gid),
    mode: Number(stat.mode),
  }
}

function sameWorkspaceIdentity(
  path: string,
  before: TaskWorldDockerRequestV3["workspace"]["identity"],
): boolean {
  try {
    const current = workspaceIdentity(path)
    return current.dev === before.dev && current.ino === before.ino
  } catch {
    return false
  }
}

function isErrorCode(cause: unknown, code: string): boolean {
  return typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === code
}

function knownCode(cause: unknown): string | undefined {
  if (
    cause instanceof TaskWorldDraftError ||
    cause instanceof TaskWorldMaterializeError ||
    cause instanceof TaskWorldWorkspaceReadError
  )
    return cause.code
  if (typeof cause !== "object" || cause === null) return undefined
  const code = Reflect.get(cause, "code")
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(code) ? code : undefined
}

function assertNotAborted(signal: AbortSignal | undefined, partialWorkspacePath?: string): void {
  if (!signal?.aborted) return
  throw new TaskWorldDockerFixtureError("fixture_aborted", {
    partialWorkspacePath,
    nextAction: "start_new_attempt",
  })
}
