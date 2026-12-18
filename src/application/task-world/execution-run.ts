import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  type TaskWorldExecutionPolicy,
  type TaskWorldExecutionRefusal,
  TaskWorldExecutorCodeSchema,
  type TaskWorldPiAttemptResult,
  type TaskWorldPiProviderKind,
  taskWorldExecutionGrantWindowRefusal,
  taskWorldExecutionInstructionText,
  verifyTaskWorldPiAttemptResult,
} from "../../contracts/task-world-execution.js"
import type { TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import { resolveDockerExecutable } from "../../runtime/docker-cli.js"
import {
  type TaskWorldPiDockerErrorCode,
  type TaskWorldPiDockerRequestV5,
  validateTaskWorldPiDockerRequestV5,
} from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import type {
  DockerAttemptSnapshot,
  TaskWorldPiAttemptObservation,
} from "../../runtime/docker-store.js"
import type { DockerUserNamespace } from "../../runtime/docker-user-namespace.js"
import { openTaskWorldExecutionStore } from "../../runtime/task-world-execution-store.js"
import type { TaskWorldPiFixtureStep } from "../../runtime/task-world-pi-gateway-source.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import { writeTaskWorldPiControlFile } from "../../runtime/task-world-workspace-writer.js"
import {
  canonicalTaskWorldAttemptRoot,
  publishTaskWorldAttemptCopy,
  readTaskWorldSelectedBaseFiles,
  taskWorldAttemptDirectoryIdentity,
} from "./calibration-materialize.js"
import {
  observeTaskWorldPiAttemptOwner,
  readTaskWorldExecutionAttempt,
  readTaskWorldPiAttemptEvidence,
  type TaskWorldExecutionAttemptState,
  taskWorldPiAttemptRoot,
  taskWorldPiJournalGate,
} from "./execution-attempt.js"
import {
  claimTaskWorldExecutionGrant,
  TaskWorldExecutionPolicyError,
  taskWorldTaskReadyForExecution,
} from "./execution-policy.js"
import {
  inspectTaskWorldExecutionReadinessWith,
  readTaskWorldDockerUserNamespace,
  type TaskWorldExecutionDependencies,
  TaskWorldPiAttemptRequestSchema,
} from "./execution-preflight.js"
import {
  taskWorldPiBaseFiles,
  taskWorldPiControls,
  taskWorldPiRequestForPolicy,
  taskWorldPiRequestMatchesPolicy,
} from "./execution-request.js"
import { readTaskWorldTask } from "./task-service.js"

/** Recovery names the same project, task and Docker executable as the attempt, and nothing else. */
const RecoverRequestSchema = TaskWorldPiAttemptRequestSchema.pick({
  project_root: true,
  task_id: true,
  docker_executable: true,
})

/**
 * One policy attempt: preclaim check, claim, a private attempt copy and controls, the v5 request,
 * then the Docker attempt owner with a mandatory binding recheck. Only the fixture provider runs
 * in this build; the result is read back from the Docker journal and its derived delta.
 */
export async function runTaskWorldPiAttempt(
  input: unknown,
  dependencies: TaskWorldExecutionDependencies = {},
): Promise<TaskWorldPiAttemptResult> {
  const request = TaskWorldPiAttemptRequestSchema.parse(input)
  const provider = request.provider
  // One resolved path for the image checks, the version probe and the attempt itself.
  const dockerExecutable = resolveDockerExecutable(request.docker_executable)
  const finish = async (
    refusals: readonly TaskWorldExecutionRefusal[],
    execution: TaskWorldPiAttemptResult["execution"],
    code: TaskWorldPiDockerErrorCode | null,
    detail?: string,
  ) =>
    attemptResult({
      operation: "run",
      taskId: request.task_id,
      provider: provider.kind,
      refusals,
      execution,
      code,
      ...(detail === undefined ? {} : { detail }),
      state: await readTaskWorldExecutionAttempt(request.project_root, request.task_id),
    })
  const readiness = await inspectTaskWorldExecutionReadinessWith(
    request,
    dockerExecutable,
    dependencies,
  )
  if (readiness.status !== "ready" || provider.kind !== "fixture" || dockerExecutable === null)
    return finish(readiness.refusals, "not_called", null)
  // The request is made for the daemon's user namespace, read before the claim so an unreadable
  // daemon consumes nothing. The Docker owner refuses container root on a rootful daemon.
  const userNamespace = await readTaskWorldDockerUserNamespace(dockerExecutable)
  if (userNamespace === null) return finish(["docker_unavailable"], "not_called", null)
  try {
    await claimTaskWorldExecutionGrant({
      project_root: request.project_root,
      task_id: request.task_id,
      grant: request.grant,
    })
  } catch (cause) {
    // A concurrent run can win the claim after this check passed: refuse for the claim's reason.
    if (
      cause instanceof TaskWorldExecutionPolicyError &&
      cause.code !== "acceptance_not_ready" &&
      cause.code !== "host_unsupported" &&
      cause.code !== "policy_conflict"
    )
      return finish([cause.code], "not_called", null)
    throw cause
  }
  // The grant is consumed from here on; no failure below makes it reusable.
  let dockerRequest: TaskWorldPiDockerRequestV5
  try {
    const stored = await (
      await openTaskWorldExecutionStore(request.project_root, request.task_id)
    ).inspect()
    const task = await (
      await openTaskWorldTaskStore(request.project_root, request.task_id)
    ).inspect()
    if (stored.policy === null || stored.claim === null || task === null)
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_MISSING")
    dockerRequest = prepareTaskWorldPiAttemptInputs({
      userNamespace,
      projectRoot: request.project_root,
      policy: stored.policy,
      intent: task.intent,
      claimDigest: stored.claim.content_digest,
      workspaceRoot: request.workspace_root,
      fixture: provider.steps,
    })
  } catch (cause) {
    return finish(attemptInputRefusals(cause), "inputs_unavailable", null)
  }
  const executor = createLocalDockerExecutor({
    projectRoot: request.project_root,
    workspaceRoot: request.workspace_root,
    dockerExecutable,
  })
  const executed = await executor.executeTaskWorldPi(dockerRequest, {
    confirmBinding: (signal) =>
      confirmTaskWorldPiBinding(request.project_root, dockerRequest, signal),
    // The fixture profile's gateway holds no credential, so it is handed none to withhold.
    gatewayEnvironment: {},
  })
  return executed.kind === "unavailable"
    ? finish([], executed.kind, executed.code, executed.detail)
    : finish([], executed.kind, null)
}

/**
 * Stops, journals, collects and cleans the policy attempt; it never starts Pi or the gateway. It
 * needs only the policy record's attempt ID, not the policy's binding to this build, but the
 * journal reader validates the v5 request against its versioned profile owner, preserving an
 * earlier valid journal across writer-template changes. It also refuses,
 * with the view's judgment, while a process with the recorded owner PID exists on this host or
 * the owner was recorded on another host; the runtime applies the same settlement rule and changes
 * nothing for such a journal. A retryable executor answer after a start intent is
 * `STOP_UNCONFIRMED` while the pod's stop is unrecorded, else `CONCLUSION_PENDING`.
 */
export async function recoverTaskWorldPiAttempt(input: unknown): Promise<TaskWorldPiAttemptResult> {
  const request = RecoverRequestSchema.parse(input)
  const finish = async (
    refusals: readonly TaskWorldExecutionRefusal[],
    execution: TaskWorldPiAttemptResult["execution"],
    code: TaskWorldPiDockerErrorCode | null,
  ) =>
    attemptResult({
      operation: "recover",
      taskId: request.task_id,
      provider: null,
      refusals,
      execution,
      code,
      state: await readTaskWorldExecutionAttempt(request.project_root, request.task_id),
    })
  let policy: TaskWorldExecutionPolicy | null
  let snapshot: DockerAttemptSnapshot | null = null
  let observation: TaskWorldPiAttemptObservation | null = null
  try {
    policy = await (
      await openTaskWorldExecutionStore(request.project_root, request.task_id)
    ).readPolicyRecord()
    if (policy !== null) {
      const read = await readTaskWorldPiAttemptEvidence(request.project_root, policy.attempt_id)
      snapshot = read.snapshot
      observation = read.observation
    }
  } catch {
    return finish(["execution_evidence_invalid"], "not_called", null)
  }
  if (policy === null) return finish(["policy_missing"], "not_called", null)
  if (snapshot === null) return finish(["attempt_not_journaled"], "not_called", null)
  const reservation = snapshot.reservation
  if (
    reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
    reservation.request.task_id !== policy.task_id ||
    reservation.request.policy_digest !== policy.content_digest
  )
    return finish(["execution_evidence_invalid"], "not_called", null)
  const gate = taskWorldPiJournalGate({
    reservation,
    snapshot,
    observation,
    owner: observeTaskWorldPiAttemptOwner(snapshot),
  })
  if (gate === "attempt_in_progress") return finish(["attempt_owner_alive"], "not_called", null)
  if (gate === "attempt_owner_other_host")
    return finish(["attempt_owner_other_host"], "not_called", null)
  if (gate === "execution_evidence_invalid")
    return finish(["execution_evidence_invalid"], "not_called", null)
  // Without the reserved root the containers are still stopped and cleaned; no delta is derived.
  const workspaceRoot = taskWorldPiAttemptRoot(reservation.request)
  const executor = createLocalDockerExecutor({
    projectRoot: request.project_root,
    dockerExecutable:
      resolveDockerExecutable(request.docker_executable) ?? request.docker_executable,
    ...(workspaceRoot === null ? {} : { workspaceRoot }),
  })
  const recovered = await executor.recoverTaskWorldPi(policy.attempt_id)
  return finish(
    workspaceRoot === null ? ["attempt_root_invalid"] : [],
    recovered.kind,
    recovered.kind === "unavailable" ? recovered.code : null,
  )
}

/** The reason a claimed attempt's private copy could not be prepared, when one is known. */
function attemptInputRefusals(cause: unknown): TaskWorldExecutionRefusal[] {
  if (!(cause instanceof TypeError)) return []
  if (cause.message === "TASK_WORLD_ATTEMPT_ROOT_INVALID") return ["attempt_root_invalid"]
  if (cause.message === "TASK_WORLD_ATTEMPT_EXISTS") return ["attempt_conflict"]
  if (cause.message.startsWith("TASK_WORLD_EXECUTION_")) return ["execution_evidence_invalid"]
  return []
}

/**
 * Publishes `<root>/<attempt>/workspace` from the task's selected base blobs (read from its own
 * Git objects and checked against the sealed roster) beside deterministic controls, owned by the
 * policy's candidate user, and returns the bound v5 request. The task workspace is never written.
 */
function prepareTaskWorldPiAttemptInputs(
  input: Readonly<{
    projectRoot: string
    policy: TaskWorldExecutionPolicy
    intent: TaskWorldTaskIntent
    claimDigest: string
    workspaceRoot: string
    fixture: readonly TaskWorldPiFixtureStep[]
    userNamespace: DockerUserNamespace
  }>,
): TaskWorldPiDockerRequestV5 {
  const { policy, intent } = input
  // The root passed the preclaim check, but the claim may have waited: check it again.
  try {
    canonicalTaskWorldAttemptRoot(input.workspaceRoot, [
      input.projectRoot,
      intent.repository_path,
      intent.workspace_path,
    ])
  } catch {
    throw new TypeError("TASK_WORLD_ATTEMPT_ROOT_INVALID")
  }
  const files = readTaskWorldSelectedBaseFiles(intent)
  const controls = taskWorldPiControls(policy)
  const published = publishTaskWorldAttemptCopy({
    workspaceRoot: input.workspaceRoot,
    attemptId: policy.attempt_id,
    sidecar: "controls",
    // A one-use attempt never adopts a copy it did not just publish.
    existing: "refuse",
    files,
    owner: { uid: policy.candidate_uid, gid: policy.candidate_gid },
    writeSidecar: (directory) => {
      writeTaskWorldPiControlFile(directory, "models.json", controls.models)
      writeTaskWorldPiControlFile(directory, "settings.json", controls.settings)
    },
  })
  const request = taskWorldPiRequestForPolicy({
    policy,
    intent,
    claimDigest: input.claimDigest,
    workspaceRoot: input.workspaceRoot,
    workspaceIdentity: taskWorldAttemptDirectoryIdentity(published.workspace),
    controlsIdentity: taskWorldAttemptDirectoryIdentity(published.sidecar),
    fixture: input.fixture,
    userNamespace: input.userNamespace,
  })
  if (!validateTaskWorldPiDockerRequestV5(request).ok)
    throw new TypeError("TASK_WORLD_PI_REQUEST_INVALID")
  return request
}

/**
 * The owner's mandatory recheck immediately before candidate creation: the stored policy and claim
 * still bind this request, the claimed grant is still within its window, its live-form gateway
 * source matches the policy digest, stdin is the sealed instruction serialization, and the task
 * is still as ready as the claim required.
 */
export async function confirmTaskWorldPiBinding(
  projectRoot: string,
  request: TaskWorldPiDockerRequestV5,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { policy, grant, claim } = await (
      await openTaskWorldExecutionStore(projectRoot, request.task_id)
    ).inspect()
    if (
      signal.aborted ||
      policy === null ||
      grant === null ||
      claim === null ||
      claim.content_digest !== request.claim_digest ||
      claim.attempt_id !== request.attempt_id ||
      claim.policy_digest !== policy.content_digest ||
      // The claimed grant must still be within its window when the candidate is created.
      taskWorldExecutionGrantWindowRefusal(grant, Date.now()) !== null ||
      !taskWorldPiRequestMatchesPolicy(request, policy)
    )
      return false
    const task = await (await openTaskWorldTaskStore(projectRoot, request.task_id)).inspect()
    if (
      task === null ||
      request.stdin.content !==
        taskWorldExecutionInstructionText(task.intent, policy.instruction_digest) ||
      canonicalJson(request.workspace.base_files) !==
        canonicalJson(taskWorldPiBaseFiles(task.intent))
    )
      return false
    if (signal.aborted) return false
    // The same readiness the claim required: workspace, file review and local calibration.
    const current = await readTaskWorldTask(projectRoot, request.task_id, true)
    return !signal.aborted && taskWorldTaskReadyForExecution(current)
  } catch {
    return false
  }
}

function attemptResult(
  input: Readonly<{
    operation: TaskWorldPiAttemptResult["operation"]
    taskId: string
    provider: TaskWorldPiProviderKind | null
    refusals: readonly TaskWorldExecutionRefusal[]
    execution: TaskWorldPiAttemptResult["execution"]
    code: TaskWorldPiDockerErrorCode | null
    detail?: string
    state: TaskWorldExecutionAttemptState
  }>,
): TaskWorldPiAttemptResult {
  const { state } = input
  // Only a detail in the executor code grammar, as a live run reports it.
  const detail =
    input.detail !== undefined && TaskWorldExecutorCodeSchema.safeParse(input.detail).success
      ? { executor_detail: input.detail }
      : {}
  return verifyTaskWorldPiAttemptResult({
    schema: "goppi.task_world_pi_attempt_result.v1",
    operation: input.operation,
    task_id: input.taskId,
    attempt_id: state.attempt_id,
    provider: input.provider ?? state.provider,
    execution_gate: state.gate,
    refusals: input.refusals,
    execution: input.execution,
    executor_code: input.code,
    ...detail,
    outcome: state.outcome,
    exit_code: state.exit_code,
    binding_check: state.binding_check,
    cleanup: state.cleanup,
    delta: state.delta,
    ledger: state.ledger,
    policy_attempt: state.policy_attempt,
    agent_execution: state.agent_execution,
    model_execution: state.model_execution,
    attribution: "unattributed",
    patch_receipt: state.patch_receipt,
    acceptance_run: state.acceptance_run,
  })
}
