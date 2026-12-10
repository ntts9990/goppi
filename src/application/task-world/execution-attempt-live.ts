import {
  type TaskWorldPatchIneligibility,
  taskWorldPatchTooLarge,
} from "../../contracts/task-world-attempt-evaluation.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  taskWorldExecutionGrantWindowRefusal,
} from "../../contracts/task-world-execution.js"
import {
  type TaskWorldExecutionClaimV2,
  type TaskWorldExecutionGrantV2,
  type TaskWorldLiveExecutionPolicy,
  taskWorldExecutionV2BoundHere,
  taskWorldLivePolicyModelRetired,
} from "../../contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
  TASK_WORLD_LIVE_ATTEMPT_UNKNOWN,
  type TaskWorldLiveAttempt,
  TaskWorldLiveAttemptSchema,
  type TaskWorldLiveBudget,
  taskWorldLiveBudgetExhausted,
  taskWorldLiveModelTurnComplete,
} from "../../contracts/task-world-live-attempt.js"
import type {
  TaskWorldAttemptOutcome,
  TaskWorldExecutionGate,
} from "../../contracts/task-world-task.js"
import type { DockerCleanupState } from "../../runtime/docker-contracts.js"
import { taskWorldPiLiveRequestBindsPolicy } from "../../runtime/docker-pi-live-contracts.js"
import {
  type DockerPiLiveSnapshot,
  taskWorldPiLiveAttemptOutcome,
  taskWorldPiLiveProgramEvidence,
} from "../../runtime/docker-pi-live-journal.js"
import {
  type DockerEvidenceRead,
  observeDockerOwner,
  openDockerAttemptReader,
  type TaskWorldPiBindingCheck,
} from "../../runtime/docker-store.js"
import { openTaskWorldExecutionStore } from "../../runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationStore,
} from "../../runtime/task-world-host-authorization-store.js"
import { TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES } from "../../runtime/task-world-pi-gateway-source.js"
import type { TaskWorldPiLiveAttemptObservation } from "../../runtime/task-world-pi-live-observation.js"
import type { TaskWorldPiJournalGate, TaskWorldTaskDockerRead } from "./execution-attempt.js"

// The one read of a task's live attempt: its policy, grant and claim v2, this account's
// host authorization records (read only) and its v6 journal, judged into the execution gate every
// surface shares and the live outcome dimensions. It writes nothing, starts nothing, never needs
// Docker and never creates host state.

/**
 * Whether the policy attempt's one-use authorization is spent. `consumed`: a claim v2 is stored,
 * or this account's host records hold a completed acquisition of the attempt or the grant.
 * `unknown`: those records or the project's could not be verified, so the grant must be treated
 * as consumed. `not_consumed`: neither holds any trace of it, which only the host records its claim
 * is acquired in (`taskWorldLiveClaimRecordsHere`) can show.
 */
export type TaskWorldLiveGrantConsumption = "consumed" | "not_consumed" | "unknown"

/**
 * The judgment behind a consumption. `not_here`: no host record here can hold the attempt's claim,
 * so only the records where its policy was sealed can tell; every report prints it as `unknown`
 * and a view names the attempt `decided_on_policy_host`.
 */
export type TaskWorldLiveGrantJudgment = TaskWorldLiveGrantConsumption | "not_here"

export type TaskWorldLiveAttemptRead = Readonly<{
  /** `not_prepared` also when the task has no live policy (it may have a fixture one). */
  gate: TaskWorldExecutionGate
  attempt_id: string | null
  grant_consumption: TaskWorldLiveGrantConsumption
  policy_attempt:
    | "not_prepared"
    | "available"
    | "available_to_recorded_grant"
    | "recorded_grant_expired"
    | "decided_on_policy_host"
    | "model_retired"
    | "consumed"
    | "unknown"
  outcome: TaskWorldAttemptOutcome | null
  exit_code: number | null
  binding_check: TaskWorldPiBindingCheck | null
  cleanup: "not_started" | "unknown" | DockerCleanupState
  /** Whether the Pi process start was journaled, and its receipt. */
  agent_execution: "not_started" | "pi_process_unrecorded" | "pi_process_receipt_only" | "unknown"
  live: TaskWorldLiveAttempt
  /** The verified records the evaluation and its observation bind; null where not stored. */
  records: Readonly<{
    policy: TaskWorldLiveExecutionPolicy
    grant: TaskWorldExecutionGrantV2 | null
    claim: TaskWorldExecutionClaimV2 | null
    snapshot: DockerPiLiveSnapshot | null
    evidence?: DockerEvidenceRead<DockerPiLiveSnapshot>
    dockerRead?: TaskWorldTaskDockerRead
  }> | null
}>

const INVALID: TaskWorldLiveAttemptRead = Object.freeze({
  gate: "execution_evidence_invalid",
  attempt_id: null,
  grant_consumption: "unknown",
  policy_attempt: "unknown",
  outcome: null,
  exit_code: null,
  binding_check: null,
  cleanup: "unknown",
  agent_execution: "unknown",
  live: TASK_WORLD_LIVE_ATTEMPT_UNKNOWN,
  records: null,
})

/** A task without a live policy (it may have a fixture one), or no task at all. */
export const TASK_WORLD_LIVE_ATTEMPT_ABSENT: TaskWorldLiveAttemptRead = Object.freeze({
  ...INVALID,
  gate: "not_prepared",
  grant_consumption: "not_consumed",
  policy_attempt: "not_prepared",
  cleanup: "not_started",
  agent_execution: "not_started",
  live: TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
})

/**
 * The one judgment of whether a live policy attempt's authorization is spent, for `task run`,
 * `task policy`, `task grant`, recovery and every view. A stored claim settles it; otherwise this
 * account's host records are read without creating anything: first the policy attempt's record,
 * whichever grant consumed it, then the presented or stored grant's own when that grant names the
 * same attempt. Damaged or partial records are `unknown`, never `not_consumed`; records without a
 * trace are `not_consumed` only where the attempt's claim is acquired, and `not_here` elsewhere.
 */
export async function judgeTaskWorldLiveGrantConsumption(
  input: Readonly<{
    hostStore: TaskWorldHostAuthorizationStore
    claimStored: boolean
    /** The presented or stored grant v2, when one verified. */
    grant: TaskWorldExecutionGrantV2 | null
    /** The stored live policy, when one verified; the grant names the same fields otherwise. */
    policy: TaskWorldLiveExecutionPolicy | null
  }>,
): Promise<TaskWorldLiveGrantJudgment> {
  if (input.claimStored) return "consumed"
  const { grant } = input
  const sealed = input.policy ?? grant
  if (sealed === null) return "unknown"
  const subject =
    sealed.schema === "goppi.task_world_execution_grant.v2"
      ? { policyDigest: sealed.policy_digest, attemptId: sealed.attempt_id }
      : { policyDigest: sealed.content_digest, attemptId: sealed.attempt_id }
  const daemon = {
    context_name: sealed.host_binding.docker_context_name,
    engine_id: sealed.host_binding.docker_engine_id,
  }
  const judged = (
    result: Awaited<ReturnType<TaskWorldHostAuthorizationStore["inspect"]>>,
  ): TaskWorldLiveGrantJudgment =>
    result.state === "acquired" || result.state === "already_consumed"
      ? "consumed"
      : result.state === "authorization_state_unknown"
        ? "unknown"
        : result.state === "unsupported_host"
          ? "not_here"
          : "not_consumed"
  try {
    const attempt = judged(await input.hostStore.inspectPolicyAttempt({ daemon, ...subject }))
    if (attempt !== "not_consumed") return attempt
    // Only a grant of this very attempt can have consumed it; another one is never read for it.
    if (
      grant !== null &&
      grant.policy_digest === subject.policyDigest &&
      grant.attempt_id === subject.attemptId
    ) {
      const own = judged(
        await input.hostStore.inspect({
          daemon,
          authorizationId: grant.authorization_id,
          grantDigest: grant.content_digest,
          ...subject,
        }),
      )
      if (own !== "not_consumed") return own
    }
    return (await taskWorldLiveClaimRecordsHere(input.hostStore, sealed))
      ? "not_consumed"
      : "not_here"
  } catch {
    return "unknown"
  }
}

/**
 * Whether this account's host records are the ones a claim of this sealed policy or grant is
 * acquired in: it is bound here, for its own Docker daemon since those records do not depend on the
 * daemon a run observed, and this account's host key verifies its MAC, as the claim decision
 * requires. Anywhere else (another operator UID or host, a host key that never sealed it, no
 * observable binding, or host state that cannot be read) no record here shows whether it was
 * claimed. It never creates host state.
 */
export async function taskWorldLiveClaimRecordsHere(
  hostStore: TaskWorldHostAuthorizationStore,
  sealed: TaskWorldLiveExecutionPolicy | TaskWorldExecutionGrantV2,
): Promise<boolean> {
  try {
    const observed = hostStore.observeBinding({
      context_name: sealed.host_binding.docker_context_name,
      engine_id: sealed.host_binding.docker_engine_id,
    })
    if (observed.state !== "observed") return false
    const verifier = await hostStore.verifyBinding()
    return (
      verifier.state === "ready" &&
      taskWorldExecutionV2BoundHere(sealed, observed.binding, verifier.verify)
    )
  } catch {
    return false
  }
}

/**
 * Reads and judges the task's live attempt. Records that do not verify against each other, the
 * task or the v6 journal reader are `execution_evidence_invalid` (with the attempt ID once known),
 * never an absence: a grant whose claim may exist is never reported available.
 */
export async function readTaskWorldLiveAttempt(
  projectRoot: string,
  taskId: string,
  nowMs: number = Date.now(),
  hostStore: TaskWorldHostAuthorizationStore = openTaskWorldHostAuthorizationStore(),
  includeTraceEvidence = false,
): Promise<TaskWorldLiveAttemptRead> {
  let stored: Awaited<
    ReturnType<Awaited<ReturnType<typeof openTaskWorldExecutionStore>>["inspectV2"]>
  >
  try {
    stored = await (await openTaskWorldExecutionStore(projectRoot, taskId)).inspectV2()
  } catch {
    return INVALID
  }
  const { policy, grant, claim } = stored
  if (policy === null) return TASK_WORLD_LIVE_ATTEMPT_ABSENT
  let snapshot: DockerPiLiveSnapshot | null
  let evidence: DockerEvidenceRead<DockerPiLiveSnapshot>
  let dockerRead: TaskWorldTaskDockerRead | undefined
  try {
    const reader = await openDockerAttemptReader(projectRoot)
    evidence = await reader.inspectPiLiveEvidence(policy.attempt_id)
    snapshot = evidence.kind === "present" ? evidence.value : null
    if (includeTraceEvidence) dockerRead = { evidence }
  } catch {
    return {
      ...INVALID,
      attempt_id: policy.attempt_id,
      grant_consumption: claim !== null ? "consumed" : "unknown",
    }
  }
  // Only an unjournaled, unclaimed attempt can still be available; the host records decide that.
  const judgment =
    claim === null && snapshot === null
      ? await judgeTaskWorldLiveGrantConsumption({ hostStore, claimStored: false, grant, policy })
      : "consumed"
  if (judgment === "unknown") return { ...INVALID, attempt_id: policy.attempt_id }
  return classifyTaskWorldLiveAttempt({
    policy,
    grant,
    claim,
    snapshot,
    evidence,
    nowMs,
    hostRecords: judgment,
    ...(dockerRead === undefined ? {} : { dockerRead }),
  })
}

/**
 * The live attempt's judgment from verified records. A journal that names another task, policy or
 * claim is unverifiable. An unjournaled policy is prepared (with its grant's window) or claimed;
 * a journal is recorded once its receipt is sealed and its cleanup final, and otherwise in
 * progress while its owner PID exists here, foreign on another host, or awaiting recovery.
 */
export function classifyTaskWorldLiveAttempt(
  input: Readonly<{
    policy: TaskWorldLiveExecutionPolicy
    grant: TaskWorldExecutionGrantV2 | null
    claim: TaskWorldExecutionClaimV2 | null
    snapshot: DockerPiLiveSnapshot | null
    evidence?: DockerEvidenceRead<DockerPiLiveSnapshot>
    dockerRead?: TaskWorldTaskDockerRead
    nowMs: number
    /**
     * What this account's host records show of the attempt: a completed acquisition, no trace
     * where its claim is acquired, or nothing at all because none here can hold that claim.
     */
    hostRecords: Exclude<TaskWorldLiveGrantJudgment, "unknown">
  }>,
): TaskWorldLiveAttemptRead {
  const { policy, grant, claim, snapshot } = input
  const records = {
    policy,
    grant,
    claim,
    snapshot,
    ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    ...(input.dockerRead === undefined ? {} : { dockerRead: input.dockerRead }),
  }
  const unjournaled = {
    attempt_id: policy.attempt_id,
    outcome: null,
    exit_code: null,
    binding_check: null,
    cleanup: "not_started",
    agent_execution: "not_started",
    live: TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
    records,
  } as const
  if (snapshot === null) {
    if (claim !== null)
      return {
        ...unjournaled,
        gate: "grant_claimed_not_started",
        grant_consumption: "consumed",
        policy_attempt: "consumed",
      }
    // The host records consumed the attempt, but no project claim records it: never available.
    if (input.hostRecords === "consumed")
      return {
        ...unjournaled,
        gate: "grant_consumed_claim_unrecorded",
        grant_consumption: "consumed",
        policy_attempt: "consumed",
      }
    // A retired model never runs, and an expired recorded grant leaves the attempt to no grant on
    // any host; anything else is available only as far as the records where its claim is
    // acquired show.
    const elsewhere = input.hostRecords === "not_here"
    return {
      ...unjournaled,
      gate: "policy_prepared",
      grant_consumption: elsewhere ? "unknown" : "not_consumed",
      policy_attempt: taskWorldLivePolicyModelRetired(policy)
        ? "model_retired"
        : grant !== null &&
            taskWorldExecutionGrantWindowRefusal(grant, input.nowMs) === "grant_expired"
          ? "recorded_grant_expired"
          : elsewhere
            ? "decided_on_policy_host"
            : grant === null
              ? "available"
              : "available_to_recorded_grant",
    }
  }
  const request = snapshot.reservation.request
  const live = TaskWorldLiveAttemptSchema.safeParse(liveDimensions(snapshot))
  if (
    claim === null ||
    !live.success ||
    !taskWorldPiLiveRequestBindsPolicy(request, policy) ||
    request.claim_digest !== claim.content_digest
  )
    return {
      ...INVALID,
      attempt_id: policy.attempt_id,
      grant_consumption: claim !== null ? "consumed" : "unknown",
      records,
    }
  const receipt = snapshot.receipt
  return {
    gate: taskWorldLiveJournalGate(snapshot),
    attempt_id: policy.attempt_id,
    grant_consumption: "consumed",
    policy_attempt: "consumed",
    outcome: receipt?.termination_reason ?? null,
    exit_code: receipt?.exit_code ?? null,
    binding_check: snapshot.journal.precreate?.binding_check ?? null,
    cleanup: snapshot.cleanup,
    agent_execution:
      snapshot.journal.startIntent === null
        ? "not_started"
        : receipt === null
          ? "pi_process_unrecorded"
          : "pi_process_receipt_only",
    live: live.data,
    records,
  }
}

/**
 * The v6 journal's settlement: a sealed receipt and a final cleanup. An unsettled journal is in
 * progress while a process with its owner PID exists on this host, foreign when its owner was
 * recorded on another host, and otherwise needs the same-host recovery.
 */
export function taskWorldLiveJournalGate(snapshot: DockerPiLiveSnapshot): TaskWorldPiJournalGate {
  if (snapshot.receipt !== null && snapshot.cleanup !== "pending") return "attempt_recorded"
  const recorded = snapshot.reservation.owner
  const owner = observeDockerOwner(
    recorded,
    undefined,
    snapshot.ownerScopeVerified === true ? snapshot.ownerPidNamespaceIdentity : null,
  )
  if (owner.host === "other_host") return "attempt_owner_other_host"
  if (snapshot.ownerScopeVerified !== true) return "execution_evidence_invalid"
  // An owner recorded by this very process is running only while this process's call still holds
  // the attempt; once that call returned, the attempt waits for recovery like a dead owner's.
  const ownedHere =
    recorded.pid === process.pid && !ACTIVE_LIVE_ATTEMPTS.has(snapshot.reservation.attempt_id)
  return owner.pid_present && !ownedHere ? "attempt_in_progress" : "attempt_recovery_needed"
}

/** The live attempts whose pod owner call is running in this process. */
const ACTIVE_LIVE_ATTEMPTS = new Set<string>()

/** Runs this process's pod owner call for one attempt, which the gate reads as in progress. */
export async function withActiveTaskWorldLiveAttempt<T>(
  attemptId: string,
  action: () => Promise<T>,
): Promise<T> {
  ACTIVE_LIVE_ATTEMPTS.add(attemptId)
  try {
    return await action()
  } finally {
    ACTIVE_LIVE_ATTEMPTS.delete(attemptId)
  }
}

function liveDimensions(snapshot: DockerPiLiveSnapshot): unknown {
  const outcome = taskWorldPiLiveAttemptOutcome(snapshot.journal)
  return { ...outcome, evidence: taskWorldPiLiveProgramEvidence(outcome.programs) }
}

/**
 * What to do about a spent gateway budget, as one `Budget:` line: the policy field a new task raises
 * and its maximum, or that none raises it. A task has one attempt, so another needs a new task; at a
 * field's maximum, or past the exchange budget this build fixes, the change is split instead.
 */
/** What a raised limit still runs into: the one exchange budget every request and response share. */
const SHARED_EXCHANGE = `Every request and response still shares this build's fixed exchange budget of ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES} bytes, so a long session may need smaller tasks instead.`

export function taskWorldLiveBudgetGuidance(budget: TaskWorldLiveBudget): string {
  switch (budget) {
    case "request_limit_reached":
      return `Budget: the agent asked for more requests than max_gateway_requests. A new attempt needs a new task whose policy and grant set max_gateway_requests higher, for example twice as many, at most 100; at 100 already, split the change into smaller tasks. ${SHARED_EXCHANGE}`
    case "request_bytes_exceeded":
      return `Budget: one request was larger than max_gateway_request_bytes, as received or once normalized; each request carries the whole conversation so far. A new attempt needs a new task whose policy sets max_gateway_request_bytes higher, for example twice as large, at most ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES}; at ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES} already, split the change into smaller tasks. ${SHARED_EXCHANGE}`
    case "exchange_budget_exceeded":
      return `Budget: the attempt's requests and responses together passed this build's fixed exchange budget of ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES} bytes, which no policy field raises. Split the change into smaller tasks.`
  }
}

/** Guidance for the independent workload-time limit, which is not a gateway request budget. */
export function taskWorldLiveWorkloadTimeoutGuidance(): string {
  return "Workload time limit: the live gateway recorded its configured workload deadline, and this one-use attempt is spent. Create a new task with a longer workload_timeout_ms, or split the work into smaller tasks if the limit cannot be raised enough."
}

/**
 * Why a recorded live attempt's patch cannot be sealed, or null when it can: a removed cleanup, a
 * completed exit 0, the provider turn complete (HTTP 2xx, a complete model turn, a clean Q5 scan),
 * the request's own programs, the workspace within its runtime quota and collected, and a delta
 * derived from that collection inside the allowed paths, the result's path limit and the seal's
 * size cap; a delta not derived yet leaves the patch sealable, since evaluation derives it first.
 * `evidence` names whether a test profile may stand in for the request's programs: only
 * an internal test seam admits it, and every surface reads it as not live evidence.
 */
export function taskWorldLivePatchIneligibility(
  read: Pick<TaskWorldLiveAttemptRead, "cleanup" | "outcome" | "exit_code" | "live">,
  observation: TaskWorldPiLiveAttemptObservation | null,
  evidence: "live_only" | "test_profile_admitted" = "live_only",
): TaskWorldPatchIneligibility | null {
  const { live } = read
  if (read.cleanup !== "removed") return "cleanup_not_removed"
  // Past a gateway budget the agent was refused, whatever end the run then took (an exit, or a
  // timeout while it kept asking): the budget ended the attempt first, and names which one.
  const budget = taskWorldLiveBudgetExhausted(live.model_completion)
  if (budget !== null) return budget
  if (read.outcome !== "completed") return "attempt_not_completed"
  if (read.exit_code !== 0) return "attempt_exit_nonzero"
  if (!taskWorldLiveModelTurnComplete(live)) return "provider_turn_incomplete"
  if (
    live.evidence !== "live" &&
    !(evidence === "test_profile_admitted" && live.evidence === "test_profile_not_live_evidence")
  )
    return "test_profile_not_live_evidence"
  if (live.workspace_quota.state !== "within_limit") return "workspace_quota_exceeded"
  if (live.collection.state !== "accepted") return "workspace_not_collected"
  // Not derived yet (a scan that may succeed later): evaluation derives it before sealing.
  if (observation === null) return null
  if (observation.delta_status === "unavailable") return "delta_unavailable"
  if (observation.scope !== "within_allowed_paths") return "scope_violation"
  if (observation.changes.length > TASK_WORLD_RESULT_PATH_LIMIT) return "delta_unavailable"
  if (taskWorldPatchTooLarge(observation.changes)) return "patch_too_large"
  return null
}
