import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  TaskWorldExecutorCodeSchema,
  taskWorldExecutionGrantWindowRefusal,
  taskWorldExecutionInstructionText,
} from "../../contracts/task-world-execution.js"
import {
  type TaskWorldExecutionGrantV2,
  type TaskWorldLiveExecutionPolicy,
  verifyTaskWorldExecutionGrantV2,
} from "../../contracts/task-world-execution-v2.js"
import { TaskWorldTaskIdSchema, type TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import { resolveDockerExecutable } from "../../runtime/docker-cli.js"
import type { TaskWorldPiRecoveryResult } from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import type {
  TaskWorldPiDockerRequestV6,
  TaskWorldPiLiveTestPrograms,
} from "../../runtime/docker-pi-live-contracts.js"
import { taskWorldPiLiveGatewayCreateUnresolved } from "../../runtime/docker-pi-live-journal.js"
import { openDockerAttemptReader } from "../../runtime/docker-store.js"
import { openTaskWorldExecutionStore } from "../../runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationStore,
} from "../../runtime/task-world-host-authorization-store.js"
import {
  probeTaskWorldLiveHost,
  type TaskWorldLiveHostProbe,
} from "../../runtime/task-world-live-host-probe.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import { writeTaskWorldPiControlFile } from "../../runtime/task-world-workspace-writer.js"
import { resolveLocalProviderCredential } from "../live-execution/credentials.js"
import {
  canonicalTaskWorldAttemptRoot,
  publishTaskWorldAttemptCopy,
  readTaskWorldSelectedBaseFiles,
  taskWorldAttemptDirectoryIdentity,
} from "./calibration-materialize.js"
import {
  judgeTaskWorldLiveGrantConsumption,
  readTaskWorldLiveAttempt,
  TASK_WORLD_LIVE_ATTEMPT_ABSENT,
  type TaskWorldLiveAttemptRead,
  type TaskWorldLiveGrantConsumption,
  taskWorldLiveClaimRecordsHere,
  withActiveTaskWorldLiveAttempt,
} from "./execution-attempt-live.js"
import { observeTaskWorldLiveAttempt } from "./execution-observation-live.js"
import {
  checkTaskWorldExecutionClaimV2,
  claimTaskWorldExecutionGrantV2,
  rejudgeTaskWorldExecutionClaimV2,
  type TaskWorldExecutionClaimV2Refusal,
  type TaskWorldExecutionClaimV2Refused,
  taskWorldFailureCode,
  taskWorldTaskReadyForExecution,
} from "./execution-policy.js"
import { type TaskWorldLiveInputRead, taskWorldLiveRosterRefusal } from "./execution-policy-live.js"
import {
  probeTaskWorldPiVersion,
  taskWorldAttemptEntryPresent,
  taskWorldCredentialReadiness,
  taskWorldListedImageReferences,
  taskWorldPiImageRefusal,
} from "./execution-preflight.js"
import { taskWorldPiBaseFiles, taskWorldPiControls } from "./execution-request.js"
import {
  taskWorldPiLiveAttemptRoot,
  taskWorldPiLiveRequestForPolicy,
  taskWorldPiLiveRequestMatchesPolicy,
} from "./execution-request-live.js"
import { readTaskWorldTask } from "./task-service.js"

// `goppi task run`: the one live attempt a sealed live policy admits, under one grant v2.
// In order: a preflight that consumes nothing, the claim (both host records, then the project
// claim), the private attempt copy, the v6 request, and the live pod owner with a binding recheck
// and the credential resolved only when the owner asks for it. The answer is read back from the
// v6 journal, so it reports what the journal sealed and never what this process assumed.

/**
 * Every reason `task run` stops before the pod owner reserves an attempt.
 * - Before the claim (grant unconsumed): `grant_file_invalid` (the private file; `cause` names
 *   the file condition), the claim decision's refusals, `task_not_found`,
 *   `workspace_roster_refused`, `attempt_root_invalid`, `credential_missing`, `credential_invalid`,
 *   `host_unsupported` (the no-provider capability check; `cause`), the image and Pi version
 *   refusals, `docker_unavailable` and `interrupted`.
 * - After the claim (grant consumed, nothing forwarded): `claim_unrecorded_after_consumption` and
 *   `attempt_inputs_unavailable` (the private copy or the request could not be prepared; `cause`).
 * - `claim_outcome_unknown`: the claim failed unexpectedly, so its host records may exist.
 * - `execution_evidence_invalid`: the stored live records could not be verified.
 * A refusal never decides on its own whether the grant is consumed: `grant_consumption` does.
 */
export type TaskWorldLiveRunRefusal =
  | TaskWorldExecutionClaimV2Refusal
  | "grant_file_invalid"
  | "task_not_found"
  | "execution_evidence_invalid"
  | "workspace_roster_refused"
  | "attempt_root_invalid"
  | "credential_missing"
  | "credential_invalid"
  | "docker_unavailable"
  | "pi_image_unavailable"
  | "pi_image_mismatch"
  | "gateway_image_unavailable"
  | "gateway_image_mismatch"
  | "pi_version_mismatch"
  | "pi_version_unobserved"
  | "pi_version_probe_exhausted"
  | "pi_version_unavailable"
  | "interrupted"
  | "claim_outcome_unknown"
  | "attempt_inputs_unavailable"

export type TaskWorldLiveRunResult = Readonly<{
  task_id: string
  /** Null only when no live policy names one. */
  attempt_id: string | null
  /**
   * `refused`: the live pod owner was never called. `handed_to_owner`: the claim succeeded and the
   * owner was called; it may still have stopped before reserving a pod (see `attempt.gate`).
   */
  dispatch: "refused" | "handed_to_owner"
  refusal: TaskWorldLiveRunRefusal | null
  /** The refusal's detail: a file, roster, host or input condition; never message text. */
  cause?: string
  /** A Docker or Engine code behind a host refusal. */
  docker_code?: string
  /** For host state: the account-home-relative location to inspect. */
  location?: string
  /**
   * For a pinned image mismatch that is only a spelling: the `repo@sha256:` references Docker lists
   * for the same digest, which a new task's policy must pin instead.
   */
  reported_repo_digests?: readonly string[]
  /**
   * Whether the policy attempt's one-use authorization is spent, by this run's claim or an earlier
   * one (`judgeTaskWorldLiveGrantConsumption`); `unknown` must be treated as consumed. Only the
   * host records its claim is acquired in show it unspent (`taskWorldLiveClaimRecordsHere`).
   */
  grant_consumption: TaskWorldLiveGrantConsumption
  /**
   * `not_here` with an `unknown` consumption no record here could settle either way: this
   * account's host records cannot hold the claim (another operator UID or host, a host key that
   * never sealed it, no observable binding, or host state that cannot be read) or nothing verified
   * names the attempt. Absent when records that can hold the claim decided, or could not be
   * verified.
   */
  grant_records?: "not_here"
  /**
   * With a `not_consumed` consumption, what the presented grant file is to this policy attempt:
   * `claimable` when its grant verified, names the attempt and is sealed under the host records its
   * claim is acquired in, so the judgment covers that grant; `unread` when the file could not be
   * read. Absent when it holds no such grant, which nothing then judged.
   */
  presented_grant?: "claimable" | "unread"
  /** The pod owner's unavailable answer, when it could not conclude; never message text. */
  executor_code: string | null
  /** The fixed code behind that answer, such as the journal's record refusal. */
  executor_detail?: string
  attempt: TaskWorldLiveAttemptRead
}>

export type TaskWorldLiveRunDependencies = Readonly<{
  hostStore?: TaskWorldHostAuthorizationStore
  probe?: TaskWorldLiveHostProbe
  /**
   * The private credential port: the protected project environment through the shared resolver by
   * default. It is called for the readiness check, whose value is dropped, and again only when the
   * pod owner asks, right before the gateway create.
   */
  resolveCredential?: (
    projectRoot: string,
    credentialEnvName: string,
  ) => Promise<Readonly<Record<string, string>>>
  /** @internal The live pod owner's test profile; production wiring never sets it. */
  testPrograms?: TaskWorldPiLiveTestPrograms
  /**
   * @internal The longest a run that lost the claim to another run waits for that run's attempt to
   * show itself (`TASK_WORLD_CLAIM_SETTLE_MS` by default). Tests shorten it where no attempt ever shows.
   */
  claimSettleMs?: number
  signal?: AbortSignal
}>

/**
 * A run that lost the claim waits this long, at most, for the winner's attempt to show itself in a
 * journal. The winner needs seconds on a responsive daemon: its second host record, its project
 * claim, the attempt copy of at most 64 MiB, then the pod owner's Docker calls before it reserves the
 * journal (the session, both image inspections, the Engine connection and the session check, each
 * bounded by its own timeout). Past the bound the loser answers from what the records then show,
 * which is what a run started then is told.
 */
export const TASK_WORLD_CLAIM_SETTLE_MS = 15_000
const CLAIM_SETTLE_POLL_MS = 250

/**
 * Whether a gate shows the attempt in a journal. Every gate is classified here, so a new one cannot
 * be taken for a shown attempt by default. A winner still between its host records, its project
 * claim and its journal reads as one of the unshown, as does one that stopped there for good.
 */
const ATTEMPT_SHOWN: Readonly<Record<TaskWorldLiveAttemptRead["gate"], boolean>> = {
  not_prepared: false,
  execution_evidence_invalid: false,
  policy_prepared: false,
  grant_claimed_not_started: false,
  grant_consumed_claim_unrecorded: false,
  attempt_in_progress: true,
  attempt_owner_other_host: true,
  attempt_recovery_needed: true,
  attempt_recorded: true,
}

/**
 * @internal Waits until the task's attempt shows itself in a journal, at most `boundMs` on the
 * monotonic clock, rereading every `pollMs`; a signal ends the wait at once. It only reads: whatever
 * it finds, the caller answers from a judgment made after it. Exported for its tests alone.
 */
export async function awaitTaskWorldAttemptShown(
  read: () => Promise<Pick<TaskWorldLiveAttemptRead, "gate">>,
  options: Readonly<{ boundMs: number; pollMs?: number; signal?: AbortSignal }>,
): Promise<void> {
  const { signal } = options
  const deadline = performance.now() + options.boundMs
  while (signal?.aborted !== true && performance.now() < deadline) {
    const result = await readBeforeDeadline(read, deadline, signal)
    if (result.kind === "stopped") return
    if (result.kind === "error") throw result.error
    if (ATTEMPT_SHOWN[result.value.gate]) return
    const remaining = deadline - performance.now()
    if (remaining <= 0) return
    await pause(
      Math.min(options.pollMs ?? CLAIM_SETTLE_POLL_MS, remaining),
      undefined,
      signal === undefined ? {} : { signal },
    ).catch(() => undefined)
  }
}

type BoundedReadResult<T> =
  | Readonly<{ kind: "value"; value: T; settledAt: number }>
  | Readonly<{ kind: "error"; error: unknown; settledAt: number }>
  | Readonly<{ kind: "stopped" }>

/** Races a read-only query against the wait deadline and signal; a late settlement is consumed. */
async function readBeforeDeadline<T>(
  read: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<BoundedReadResult<T>> {
  const remaining = deadline - performance.now()
  if (remaining <= 0) return { kind: "stopped" }

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<BoundedReadResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "stopped" }), remaining)
    if (signal !== undefined) {
      onAbort = () => resolve({ kind: "stopped" })
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    }
  })
  try {
    if (signal?.aborted === true) return { kind: "stopped" }
    let pendingRead: Promise<T>
    try {
      pendingRead = read()
    } catch (error) {
      pendingRead = Promise.reject(error)
    }
    // Convert both outcomes to values before racing so a rejection that arrives after the deadline
    // remains handled and cannot become an unhandled rejection after the caller has moved on.
    const reading = Promise.resolve(pendingRead).then<BoundedReadResult<T>, BoundedReadResult<T>>(
      (value) => ({ kind: "value", value, settledAt: performance.now() }),
      (error: unknown) => ({ kind: "error", error, settledAt: performance.now() }),
    )
    const result = await Promise.race([reading, stopped])
    return result.kind !== "stopped" && result.settledAt >= deadline ? { kind: "stopped" } : result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort)
  }
}

type Detail = Readonly<{
  cause?: string
  docker_code?: string
  location?: string
  reported_repo_digests?: readonly string[]
}>

/**
 * Runs the policy's one live attempt under the operator's sealed grant v2 file. A refusal before
 * the claim consumes nothing and contacts nothing; from the claim on, the grant is consumed
 * whatever follows, and no failure makes it reusable.
 */
export async function runTaskWorldLiveAttempt(
  input: Readonly<{
    project_root: string
    task_id: string
    workspace_root: string
    docker_executable: string
    /** The operator's sealed grant v2 file as the host read it. */
    grant: TaskWorldLiveInputRead
  }>,
  dependencies: TaskWorldLiveRunDependencies = {},
): Promise<TaskWorldLiveRunResult> {
  const projectRoot = input.project_root
  const taskId = input.task_id
  const hostStore = dependencies.hostStore ?? openTaskWorldHostAuthorizationStore()
  const resolveCredential =
    dependencies.resolveCredential ??
    ((root: string, credentialEnvName: string) =>
      resolveLocalProviderCredential({
        projectRoot: root,
        credentialEnvName,
        environment: process.env,
      }))
  const signal = dependencies.signal
  // A malformed ID names no stored task, so it is not found and nothing is read.
  const known = TaskWorldTaskIdSchema.safeParse(taskId).success
  const read = async () =>
    known
      ? readTaskWorldLiveAttempt(projectRoot, taskId, Date.now(), hostStore)
      : TASK_WORLD_LIVE_ATTEMPT_ABSENT
  const refused = async (
    refusal: TaskWorldLiveRunRefusal,
    detail: Detail = {},
    consumedByThisCall = false,
  ): Promise<TaskWorldLiveRunResult> => {
    const attempt = await read()
    return {
      task_id: taskId,
      attempt_id: attempt.attempt_id,
      dispatch: "refused",
      refusal,
      ...detail,
      ...(consumedByThisCall
        ? { grant_consumption: "consumed" }
        : await presentedGrantConsumption(attempt, input.grant, hostStore)),
      executor_code: null,
      attempt,
    }
  }
  const claimRefused = (claim: TaskWorldExecutionClaimV2Refused) =>
    refused(
      claim.refusal,
      claim.host_state === undefined
        ? claim.failure_code === undefined
          ? {}
          : { cause: claim.failure_code }
        : {
            cause: claim.host_state.cause,
            ...(claim.host_state.location === undefined
              ? {}
              : { location: claim.host_state.location }),
          },
      claim.grant_consumed,
    )

  // This run's own claim decision admitted the grant, yet its claim found the grant or the policy's
  // attempt taken: by another run that acquired it since, of this grant or of another grant for the
  // same policy, which may still be between its host records, its project claim and its journal; or
  // by host records an acquisition that stopped for good left, which that decision does not read.
  const lostClaimRace = (claim: TaskWorldExecutionClaimV2Refused) =>
    claim.refusal === "grant_already_claimed" ||
    claim.refusal === "grant_conflict" ||
    (claim.refusal === "authorization_state_unknown" &&
      (claim.host_state?.cause === "record_partial" ||
        claim.host_state?.cause === "record_conflict"))
  // Either way the run waits, within the bound, for an attempt to show itself, then answers as a run
  // started then would be answered at its claim; a stopped acquisition never shows, so that answer
  // comes after the whole bound. The task view read after it names the same step, and a judgment
  // that cannot be read is answered as the claim decision of step 2 answers it.
  const settledClaimLoss = async (
    claim: TaskWorldExecutionClaimV2Refused,
    rejudge: () => Promise<TaskWorldExecutionClaimV2Refused | null>,
  ): Promise<TaskWorldLiveRunResult> => {
    await awaitTaskWorldAttemptShown(read, {
      boundMs: dependencies.claimSettleMs ?? TASK_WORLD_CLAIM_SETTLE_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    let settled: TaskWorldExecutionClaimV2Refused | null
    try {
      settled = await rejudge()
    } catch {
      return refused("execution_evidence_invalid")
    }
    return claimRefused(settled ?? claim)
  }

  if (!known) return refused("task_not_found")
  // 1. The stored live policy and the task. Nothing below runs without both.
  let policy: TaskWorldLiveExecutionPolicy | null
  let intent: TaskWorldTaskIntent | undefined
  try {
    policy = (await (await openTaskWorldExecutionStore(projectRoot, taskId)).inspectV2()).policy
    intent = (await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect())?.intent
  } catch {
    return refused("execution_evidence_invalid")
  }
  if (intent === undefined) return refused("task_not_found")
  if (input.grant.state === "invalid")
    return refused("grant_file_invalid", { cause: input.grant.cause })
  const grant = input.grant.value
  if (policy === null) return refused("policy_missing")

  // 2. The claim decision against the binding the policy sealed; the probe confirms the daemon.
  const expectedDaemon = {
    context_name: policy.host_binding.docker_context_name,
    engine_id: policy.host_binding.docker_engine_id,
  }
  let decision: Awaited<ReturnType<typeof checkTaskWorldExecutionClaimV2>>
  try {
    decision = await checkTaskWorldExecutionClaimV2(
      { project_root: projectRoot, task_id: taskId, grant, daemon: expectedDaemon },
      hostStore,
    )
  } catch {
    return refused("execution_evidence_invalid")
  }
  if (decision.state === "refused") return claimRefused(decision)

  // 3. The workspace this attempt seeds and the root its private copy goes below.
  const roster = taskWorldLiveRosterRefusal(intent)
  if (roster !== null) return refused("workspace_roster_refused", { cause: roster })
  let attemptRoot: string
  try {
    attemptRoot = canonicalTaskWorldAttemptRoot(input.workspace_root, [
      projectRoot,
      intent.repository_path,
      intent.workspace_path,
    ])
  } catch {
    return refused("attempt_root_invalid")
  }
  if (taskWorldAttemptEntryPresent(join(attemptRoot, policy.attempt_id)))
    return refused("attempt_conflict")

  // 4. The credential's presence and shape; its value is dropped until the owner asks for it.
  const credential = await taskWorldCredentialReadiness(
    projectRoot,
    policy.gateway_credential_name,
    resolveCredential,
  )
  if (credential !== "ready")
    return refused(credential === "missing" ? "credential_missing" : "credential_invalid")

  // 5. The host: the no-provider capability check on the policy's daemon, which inspects the
  // exact images first, then the observed Pi version. Each starts or inspects Docker but contacts
  // no provider.
  const dockerExecutable = resolveDockerExecutable(input.docker_executable)
  if (dockerExecutable === null) return refused("docker_unavailable")
  if (signal?.aborted) return refused("interrupted")
  const probed = await (dependencies.probe ?? probeTaskWorldLiveHost)({
    executable: dockerExecutable,
    image: policy.gateway_image_repo_digest,
    piImage: policy.pi_image_repo_digest,
    ...(signal === undefined ? {} : { signal }),
  })
  if (probed.kind === "unsupported")
    return probed.cause === "interrupted"
      ? refused("interrupted")
      : refused("host_unsupported", {
          cause: probed.cause,
          ...(probed.code === undefined ? {} : { docker_code: probed.code }),
        })
  if (canonicalJson(probed.daemon) !== canonicalJson(expectedDaemon))
    return refused("host_binding_mismatch")
  if (probed.kind === "image_refused") {
    const { respellings } = taskWorldListedImageReferences(
      probed.role === "pi" ? policy.pi_image_repo_digest : policy.gateway_image_repo_digest,
      probed.reported_repo_digests,
    )
    return refused(
      taskWorldPiImageRefusal(probed.code, probed.role),
      probed.code === "IMAGE_IDENTITY_MISMATCH" && respellings.length > 0
        ? { reported_repo_digests: respellings }
        : {},
    )
  }
  const version = await probeTaskWorldPiVersion(
    projectRoot,
    dockerExecutable,
    policy,
    probed.pi_image_id,
    signal,
  )
  // A signal while it waited for another run's check decided nothing: the run stops unclaimed.
  if (version.interrupted === true) return refused("interrupted")
  if (version.refusal !== null) return refused(version.refusal)
  if (signal?.aborted) return refused("interrupted")

  // 6. The claim, with the daemon the capability check's pinned session observed. Only this
  // call's own acquisition authorizes the dispatch below.
  let claimed: Awaited<ReturnType<typeof claimTaskWorldExecutionGrantV2>>
  try {
    claimed = await claimTaskWorldExecutionGrantV2(
      { project_root: projectRoot, task_id: taskId, grant, daemon: probed.daemon },
      hostStore,
    )
  } catch (cause) {
    return refused(
      "claim_outcome_unknown",
      { cause: taskWorldFailureCode(cause) ?? "ATTEMPT_INPUTS_FAILED" },
      true,
    )
  }
  if (claimed.state === "refused")
    return lostClaimRace(claimed)
      ? settledClaimLoss(claimed, () =>
          rejudgeTaskWorldExecutionClaimV2(
            { project_root: projectRoot, task_id: taskId, grant, daemon: probed.daemon },
            hostStore,
          ),
        )
      : claimRefused(claimed)
  // The grant is consumed from here on; nothing below makes it reusable.

  // 7. The private attempt copy and the v6 request this policy and intent build.
  let request: TaskWorldPiDockerRequestV6
  try {
    request = prepareTaskWorldPiLiveAttemptInputs({
      projectRoot,
      workspaceRoot: attemptRoot,
      policy,
      intent,
      claimDigest: claimed.claim.content_digest,
    })
  } catch (cause) {
    return refused(
      "attempt_inputs_unavailable",
      { cause: taskWorldFailureCode(cause) ?? "ATTEMPT_INPUTS_FAILED" },
      true,
    )
  }

  // 8. The live pod owner. The binding is rechecked right before the candidate is created, and
  // the credential is resolved only when the owner asks, right before the gateway create.
  const executor = createLocalDockerExecutor({
    projectRoot,
    workspaceRoot: attemptRoot,
    dockerExecutable,
    ...(dependencies.testPrograms === undefined
      ? {}
      : { liveTestPrograms: dependencies.testPrograms }),
  })
  const executed = await withActiveTaskWorldLiveAttempt(policy.attempt_id, () =>
    executor.executeTaskWorldPiLive(request, {
      confirmBinding: (check) =>
        confirmTaskWorldPiLiveBinding(projectRoot, request, expectedDaemon, check),
      privateEnvironment: () => resolveCredential(projectRoot, policy.gateway_credential_name),
      ...(signal === undefined ? {} : { signal }),
    }),
  )
  // A recorded attempt's delta is its observation of the collected workspace; a read that fails
  // now leaves it to recover or evaluate, and never changes this run's answer.
  await observeTaskWorldLiveAttempt(projectRoot, taskId).catch(() => null)
  const attempt = await read()
  return {
    task_id: taskId,
    attempt_id: policy.attempt_id,
    dispatch: "handed_to_owner",
    refusal: null,
    grant_consumption: "consumed",
    executor_code: executed.kind === "unavailable" ? executed.code : null,
    ...executorDetail(executed),
    attempt,
  }
}

/** The detail of an owner's unavailable answer, only in the executor code grammar. */
function executorDetail(
  answer: Readonly<{ kind: string; detail?: string }>,
): Readonly<{ executor_detail?: string }> {
  return answer.kind === "unavailable" &&
    TaskWorldExecutorCodeSchema.safeParse(answer.detail).success
    ? { executor_detail: answer.detail as string }
    : {}
}

/**
 * The consumption a refused run reports: the project and host view's own, sharpened by the
 * presented grant's record when that grant names the same attempt
 * (`judgeTaskWorldLiveGrantConsumption`), and `unknown` whenever either cannot be verified. Where no
 * record here can settle it, or nothing verified names the attempt, it is `unknown` and `not_here`.
 */
async function presentedGrantConsumption(
  attempt: TaskWorldLiveAttemptRead,
  file: TaskWorldLiveInputRead,
  hostStore: TaskWorldHostAuthorizationStore,
): Promise<
  Pick<TaskWorldLiveRunResult, "grant_consumption" | "grant_records" | "presented_grant">
> {
  if (attempt.grant_consumption === "consumed") return { grant_consumption: "consumed" }
  let grant: TaskWorldExecutionGrantV2 | null = null
  if (file.state === "read")
    try {
      grant = verifyTaskWorldExecutionGrantV2(file.value)
    } catch {
      grant = null
    }
  const policy = attempt.records?.policy ?? null
  const judged =
    policy === null && grant === null
      ? "not_here"
      : await judgeTaskWorldLiveGrantConsumption({ hostStore, claimStored: false, grant, policy })
  if (judged === "consumed") return { grant_consumption: "consumed" }
  // Project records that could not be verified leave it unknown, whatever the host records show.
  if (attempt.gate === "execution_evidence_invalid" || judged === "unknown")
    return { grant_consumption: "unknown" }
  if (judged === "not_here") return { grant_consumption: "unknown", grant_records: "not_here" }
  if (file.state !== "read") return { grant_consumption: "not_consumed", presented_grant: "unread" }
  // Only a grant of this very attempt, sealed where its claim is acquired, can still claim it.
  const claimable =
    grant !== null &&
    (policy === null ||
      (grant.policy_digest === policy.content_digest && grant.attempt_id === policy.attempt_id)) &&
    (await taskWorldLiveClaimRecordsHere(hostStore, grant))
  return claimable
    ? { grant_consumption: "not_consumed", presented_grant: "claimable" }
    : { grant_consumption: "not_consumed" }
}

/** Why a live recovery changed nothing: no journal, a running or foreign owner, or bad records. */
export type TaskWorldLiveRecoveryRefusal =
  | "execution_evidence_invalid"
  | "attempt_not_journaled"
  | "attempt_owner_alive"
  | "attempt_owner_other_host"

export type TaskWorldLiveRecoveryResult = Readonly<{
  task_id: string
  attempt_id: string | null
  /** `recovered`: the owner recovered the attempt; `already_recorded`: the journal was settled. */
  recovery: "recovered" | "already_recorded" | "refused"
  refusal: TaskWorldLiveRecoveryRefusal | null
  grant_consumption: TaskWorldLiveGrantConsumption
  /** The pod owner's unavailable answer, such as STOP_UNCONFIRMED; never message text. */
  executor_code: string | null
  /** The fixed code behind that answer. */
  executor_detail?: string
  attempt: TaskWorldLiveAttemptRead
}>

/**
 * Recovers the task's live attempt on the host that recorded its owner: it stops what may run,
 * journals, collects what this process may collect and removes every owned role, and never starts
 * a container or contacts a provider. A settled journal is answered as recorded without Docker; an
 * attempt with no journal, a live owner PID here or an owner on another host changes nothing. Null
 * when the task has no live policy (its fixture attempt, if any, has its own recovery).
 */
export async function recoverTaskWorldLiveAttempt(
  input: Readonly<{ project_root: string; task_id: string; docker_executable: string }>,
  hostStore: TaskWorldHostAuthorizationStore = openTaskWorldHostAuthorizationStore(),
): Promise<TaskWorldLiveRecoveryResult | null> {
  const projectRoot = input.project_root
  const taskId = input.task_id
  const before = await readTaskWorldLiveAttempt(projectRoot, taskId, Date.now(), hostStore)
  if (before.gate === "not_prepared") return null
  const answer = async (
    recovery: TaskWorldLiveRecoveryResult["recovery"],
    refusal: TaskWorldLiveRecoveryRefusal | null,
    executor: TaskWorldPiRecoveryResult | null = null,
  ): Promise<TaskWorldLiveRecoveryResult> => {
    if (recovery !== "refused" || executor !== null)
      await observeTaskWorldLiveAttempt(projectRoot, taskId).catch(() => null)
    const attempt =
      recovery === "refused" && executor === null
        ? before
        : await readTaskWorldLiveAttempt(projectRoot, taskId, Date.now(), hostStore)
    return {
      task_id: taskId,
      attempt_id: attempt.attempt_id,
      recovery,
      refusal,
      grant_consumption: attempt.grant_consumption,
      executor_code: executor?.kind === "unavailable" ? executor.code : null,
      ...(executor === null ? {} : executorDetail(executor)),
      attempt,
    }
  }
  const snapshot = before.records?.snapshot ?? null
  switch (before.gate) {
    case "execution_evidence_invalid":
      return answer("refused", "execution_evidence_invalid")
    case "policy_prepared":
    case "grant_claimed_not_started":
    case "grant_consumed_claim_unrecorded":
      return answer("refused", "attempt_not_journaled")
    case "attempt_in_progress":
      return answer("refused", "attempt_owner_alive")
    case "attempt_owner_other_host":
      return answer("refused", "attempt_owner_other_host")
    case "attempt_recorded":
      return answer("already_recorded", null)
    case "attempt_recovery_needed":
      break
  }
  if (snapshot === null || before.attempt_id === null)
    return answer("refused", "execution_evidence_invalid")
  // Without its reserved root the roles are still stopped and removed; nothing is collected.
  const workspaceRoot = taskWorldPiLiveAttemptRoot(snapshot.reservation.request)
  const recovered = await createLocalDockerExecutor({
    projectRoot,
    dockerExecutable: resolveDockerExecutable(input.docker_executable) ?? input.docker_executable,
    ...(workspaceRoot === null ? {} : { workspaceRoot }),
  }).recoverTaskWorldPiLive(before.attempt_id)
  if (recovered.kind === "unavailable" && taskWorldPiLiveGatewayCreateUnresolved(snapshot))
    return answer("refused", null, recovered)
  return answer("recovered", null, recovered)
}

/**
 * Publishes `<root>/<attempt>/workspace` from the task's selected base blobs and the two Pi controls
 * beside it, owned by this operator, and returns the v6 request. The copy's scanned roster must
 * equal the base files the request binds, which the policy's file manifest digest seals, so the
 * seeded workspace is exactly the reviewed one.
 */
function prepareTaskWorldPiLiveAttemptInputs(
  input: Readonly<{
    projectRoot: string
    workspaceRoot: string
    policy: TaskWorldLiveExecutionPolicy
    intent: TaskWorldTaskIntent
    claimDigest: string
  }>,
): TaskWorldPiDockerRequestV6 {
  const { policy, intent } = input
  const controls = taskWorldPiControls(policy)
  const published = publishTaskWorldAttemptCopy({
    workspaceRoot: input.workspaceRoot,
    attemptId: policy.attempt_id,
    sidecar: "controls",
    // A one-use attempt never adopts a copy it did not just publish.
    existing: "refuse",
    files: readTaskWorldSelectedBaseFiles(intent),
    writeSidecar: (directory) => {
      writeTaskWorldPiControlFile(directory, "models.json", controls.models)
      writeTaskWorldPiControlFile(directory, "settings.json", controls.settings)
    },
  })
  if (canonicalJson(published.files) !== canonicalJson(taskWorldPiBaseFiles(intent)))
    throw new TypeError("TASK_WORLD_LIVE_ATTEMPT_ROSTER_MISMATCH")
  const request = taskWorldPiLiveRequestForPolicy({
    policy,
    intent,
    claimDigest: input.claimDigest,
    workspaceRoot: input.workspaceRoot,
    workspaceIdentity: taskWorldAttemptDirectoryIdentity(published.workspace),
    controlsIdentity: taskWorldAttemptDirectoryIdentity(published.sidecar),
  })
  if (!taskWorldPiLiveRequestMatchesPolicy(request, policy, intent))
    throw new TypeError("TASK_WORLD_LIVE_REQUEST_INVALID")
  return request
}

/**
 * The owner's mandatory recheck immediately before the candidate is created: the stored live
 * policy and claim still bind this exact request, the claimed grant is still within its window,
 * the journal's daemon is the one the policy sealed, the task is as ready as the claim required,
 * and its instruction and base roster are the request's.
 */
async function confirmTaskWorldPiLiveBinding(
  projectRoot: string,
  request: TaskWorldPiDockerRequestV6,
  daemon: Readonly<{ context_name: string; engine_id: string }>,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { policy, grant, claim } = await (
      await openTaskWorldExecutionStore(projectRoot, request.task_id)
    ).inspectV2()
    if (
      signal.aborted ||
      policy === null ||
      grant === null ||
      claim === null ||
      claim.content_digest !== request.claim_digest ||
      claim.attempt_id !== request.attempt_id ||
      claim.policy_digest !== policy.content_digest ||
      taskWorldExecutionGrantWindowRefusal(grant, Date.now()) !== null
    )
      return false
    const task = await (await openTaskWorldTaskStore(projectRoot, request.task_id)).inspect()
    if (
      task === null ||
      !taskWorldPiLiveRequestMatchesPolicy(request, policy, task.intent) ||
      request.stdin.content !==
        taskWorldExecutionInstructionText(task.intent, policy.instruction_digest)
    )
      return false
    const journal = await (await openDockerAttemptReader(projectRoot)).inspectTaskWorldPiLive(
      request.attempt_id,
    )
    if (journal === null || canonicalJson(journal.daemonBinding) !== canonicalJson(daemon))
      return false
    if (signal.aborted) return false
    const current = await readTaskWorldTask(projectRoot, request.task_id, true)
    return !signal.aborted && taskWorldTaskReadyForExecution(current)
  } catch {
    return false
  }
}
