import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import {
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  type TaskWorldAcceptanceCandidate,
  type TaskWorldAcceptanceCandidateV1,
  type TaskWorldAcceptanceCandidateV2,
  taskWorldAcceptanceProfileRetired,
} from "../../contracts/task-world-acceptance.js"
import {
  isTaskWorldPatchRefusal,
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptEvaluationReason,
  type TaskWorldEvaluationNotRun,
  type TaskWorldPatchIneligibility,
  type TaskWorldPatchSeal,
  type TaskWorldPatchSealOutcome,
  TaskWorldPatchSealRefusalReasonSchema,
  taskWorldAttemptAcceptanceId,
  taskWorldIsolatedAcceptanceId,
  taskWorldIsolatedJudgeAttemptId,
  taskWorldPatchTooLarge,
} from "../../contracts/task-world-attempt-evaluation.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  type TaskWorldExecutionPolicy,
  type TaskWorldPiAttemptResult,
  type TaskWorldPiProviderKind,
  taskWorldExecutionGrantWindowRefusal,
} from "../../contracts/task-world-execution.js"
import {
  type TaskWorldDeclaredReportedCost,
  taskWorldDeclaredReportedCost,
} from "../../contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_LIVE_ATTEMPT_UNKNOWN,
  type TaskWorldLiveAttempt,
} from "../../contracts/task-world-live-attempt.js"
import {
  type TaskWorldAcceptanceRun,
  type TaskWorldAttemptOutcome,
  type TaskWorldExecutionGate,
  type TaskWorldPatchReceipt,
  taskWorldAttemptEvaluable,
} from "../../contracts/task-world-task.js"
import {
  type DockerCleanupState,
  type DockerTerminalReason,
  type TaskWorldBaseFile,
  type TaskWorldDockerRequestPhase,
  type TaskWorldDockerRequestV4,
  type TaskWorldPiDockerRequestV5,
  taskWorldBaseInventoryDigest,
  taskWorldIsolatedRunLimits,
} from "../../runtime/docker-contracts.js"
import type { DockerPiLiveSnapshot } from "../../runtime/docker-pi-live-journal.js"
import {
  type DockerAttemptReader,
  type DockerAttemptSnapshot,
  type DockerEvidenceRead,
  type DockerReservationV5,
  dockerAttemptSettled,
  observeDockerOwner,
  openDockerAttemptReader,
  type TaskWorldPiAttemptObservation,
  type TaskWorldPiBindingCheck,
  taskWorldPiAfterFiles,
} from "../../runtime/docker-store.js"
import { openTaskWorldAcceptanceStore } from "../../runtime/task-world-acceptance-store.js"
import {
  openTaskWorldCalibrationStore,
  type TaskWorldCalibrationPublicStored,
  type VerifiedAcceptanceRead,
} from "../../runtime/task-world-calibration-store.js"
import {
  openTaskWorldExecutionStore,
  type TaskWorldExecutionStore,
  type TaskWorldExecutionStored,
  type TaskWorldLiveObservationReadSession,
  type VerifiedPatchSealRead,
} from "../../runtime/task-world-execution-store.js"
import type { TaskWorldHostAuthorizationStore } from "../../runtime/task-world-host-authorization-store.js"
import type { TaskWorldPiLedgerSummary } from "../../runtime/task-world-pi-gateway-source.js"
import type { TaskWorldPiLiveAttemptObservation } from "../../runtime/task-world-pi-live-observation.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import {
  readTaskWorldAcceptanceOutput,
  taskWorldAcceptanceOutputFromEvidence,
  taskWorldAcceptanceRunUnobserved,
} from "./acceptance-run.js"
import {
  readTaskWorldLiveAttempt,
  type TaskWorldLiveAttemptRead,
  taskWorldLivePatchIneligibility,
} from "./execution-attempt-live.js"
import { taskWorldPiBaseFiles } from "./execution-request.js"

// The contract enums mirror runtime unions; these fail to compile if either side drifts.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const outcomeMirrorsReceipt: Same<TaskWorldAttemptOutcome, DockerTerminalReason> = true
const bindingMirrorsJournal: Same<
  NonNullable<TaskWorldPiAttemptResult["binding_check"]>,
  TaskWorldPiBindingCheck
> = true
const ledgerMirrorsSummary: Same<
  NonNullable<TaskWorldPiAttemptResult["ledger"]["summary"]>,
  TaskWorldPiLedgerSummary
> = true
void [outcomeMirrorsReceipt, bindingMirrorsJournal, ledgerMirrorsSummary]

/**
 * The policy fields an attempt's evaluation reads: its attempt and the sealed acceptance test and
 * calibration it binds. A fixture (v1) and a live (v2 or v3) policy share them with the same meaning.
 */
export type TaskWorldAttemptPolicy = Pick<
  TaskWorldExecutionPolicy,
  | "content_digest"
  | "task_id"
  | "attempt_id"
  | "test_id"
  | "acceptance_candidate_digest"
  | "acceptance_seal_digest"
  | "calibration_result_digest"
>

/**
 * @internal What a read of the execution state may be handed instead of its production default:
 * the account's host authorization store, which tests place in a temporary home. A read only
 * inspects it and never creates host state.
 */
export type TaskWorldExecutionReadOptions = Readonly<{
  hostStore?: TaskWorldHostAuthorizationStore
  /** The task snapshot's store-issued calibration reads, keyed by their test ID. */
  calibrations?: ReadonlyMap<string, TaskWorldCalibrationPublicStored>
  /** Capture one pinned Docker trace session for the task-result projection. */
  includeTraceEvidence?: boolean
}>

export type TaskWorldTaskDockerRead = Readonly<{
  evidence: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>
}>

/** One reader session's fixture journal and captured observation for a task-world operation. */
export async function readTaskWorldPiAttemptEvidence(
  projectRoot: string,
  attemptId: string,
): Promise<
  Readonly<{
    evidence: DockerEvidenceRead<DockerAttemptSnapshot>
    snapshot: DockerAttemptSnapshot | null
    observation: TaskWorldPiAttemptObservation | null
  }>
> {
  const reader = await openDockerAttemptReader(projectRoot)
  const evidence = await reader.inspectEvidence(attemptId)
  if (evidence.kind !== "present")
    return Object.freeze({ evidence, snapshot: null, observation: null })
  const snapshot = evidence.value
  let observation: TaskWorldPiAttemptObservation | null = null
  if (snapshot.receipt !== null) {
    const captured = evidence.artifacts.task_world_pi_observation
    if (captured.state === "invalid" || captured.state === "unreadable")
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
    observation = captured.state === "present" ? captured.value : null
  }
  return Object.freeze({ evidence, snapshot, observation })
}

/** The one policy attempt as its policy, grant, claim and Docker journal record it. */
export type TaskWorldPiAttemptState = Readonly<{
  gate: TaskWorldExecutionGate
  attempt_id: string | null
  provider: TaskWorldPiProviderKind | null
  outcome: TaskWorldAttemptOutcome | null
  exit_code: number | null
  binding_check: TaskWorldPiBindingCheck | null
  cleanup: "not_started" | "unknown" | DockerCleanupState
  /** The live gateway may remain after a recovery that got a not-found answer. */
  gateway_cleanup_unconfirmed?: true
  delta: TaskWorldPiAttemptResult["delta"]
  ledger: TaskWorldPiAttemptResult["ledger"]
  policy_attempt: TaskWorldPiAttemptResult["policy_attempt"]
  agent_execution: TaskWorldPiAttemptResult["agent_execution"]
  model_execution: TaskWorldPiAttemptResult["model_execution"]
  /** A live policy attempt's separately sealed outcome dimensions; absent for a fixture one. */
  live?: TaskWorldLiveAttempt
  /**
   * The reported cost a stored live policy declares, which no attempt measures. Absent without a live
   * policy and where the attempt's records cannot be verified, since nothing is known there.
   */
  declared_reported_cost?: TaskWorldDeclaredReportedCost
}>

/** Whether the attempt's delta is sealed, and how the sealed acceptance test ran on it. */
export type TaskWorldAttemptEvaluationState = Readonly<{
  patch_receipt: TaskWorldPatchReceipt
  acceptance_run: TaskWorldAcceptanceRun
  /** Why the attempt is not eligible, how a recorded run ended, or that records are unverifiable. */
  evaluation_reason: TaskWorldAttemptEvaluationReason | null
  /** The sealed patch's recorded, newest journaled, or first `acc-` acceptance attempt. */
  evaluation_attempt_id: string | null
}>

/**
 * `unfinished`: no receipt yet or cleanup pending. `unobserved`: concluded without an observed
 * start, so another generation or try may run. `concluded`: any other concluded run, which is final.
 */
export type TaskWorldAcceptanceRunState = "unfinished" | "concluded" | "unobserved"

/**
 * One journaled acceptance generation of a sealed patch: the retired profile's one run, or an
 * isolated-judge test's exercise with the judge tries journaled on its observation.
 */
export type TaskWorldAcceptanceGeneration = Readonly<{
  generation: number
  attempt_id: string
  journal: DockerAttemptSnapshot
  state: TaskWorldAcceptanceRunState
  /** The judge tries in order; empty under the retired profile and before a judge started. */
  judges: readonly TaskWorldAcceptanceJudgeTry[]
}>

/** One journaled judge try on a generation's observation. */
export type TaskWorldAcceptanceJudgeTry = Readonly<{
  judge_try: number
  attempt_id: string
  journal: DockerAttemptSnapshot
  state: TaskWorldAcceptanceRunState
}>

/**
 * Everything the view, the run/recover results and the evaluation result say about the one policy
 * attempt; all of them read it through `readTaskWorldExecutionAttempt`.
 */
export type TaskWorldExecutionAttemptState = TaskWorldPiAttemptState &
  TaskWorldAttemptEvaluationState

/** Where the journal says the attempt's owner ran, and whether this host still sees its PID. */
export type TaskWorldPiAttemptOwner = Readonly<{
  host: "this_host" | "other_host"
  /** A process with the recorded PID exists on this host; it is not proof it is the owner. */
  pid_present: boolean
}>

export type TaskWorldPiJournalGate =
  | "execution_evidence_invalid"
  | "attempt_recorded"
  | "attempt_in_progress"
  | "attempt_owner_other_host"
  | "attempt_recovery_needed"

/**
 * Observes a journal's recorded owner from this host, for a Pi pod or a v4 test alike, with the
 * runtime's one owner judgment; another host's process cannot be observed.
 */
export function observeTaskWorldPiAttemptOwner(
  snapshot: DockerAttemptSnapshot,
): TaskWorldPiAttemptOwner {
  return observeDockerOwner(
    snapshot.reservation.owner,
    undefined,
    snapshot.ownerScopeVerified === true ? snapshot.ownerPidNamespaceIdentity : null,
  )
}

/**
 * The attempt root a v5 request names, or null when its workspace path does not end with its
 * reserved leaf. Recovery derives the delta from this root; without one it cannot.
 */
export function taskWorldPiAttemptRoot(request: TaskWorldPiDockerRequestV5): string | null {
  const path = request.workspace.canonical_path
  const suffix = `/${request.workspace.source_leaf_relative}`
  return path.length > suffix.length && path.endsWith(suffix) ? path.slice(0, -suffix.length) : null
}

/**
 * The journal judgment the view and recovery share. A journal is unfinished unless the runtime's
 * settlement rule (`dockerAttemptSettled`) holds: a receipt, a final cleanup, and a delta stored
 * or underivable. An unfinished journal is in progress while a process with its owner PID exists
 * on this host, belongs to another host when its owner was recorded there, and otherwise needs
 * recovery; the runtime's recovery changes it only in that last case.
 */
export function taskWorldPiJournalGate(
  input: Readonly<{
    reservation: DockerReservationV5
    snapshot: DockerAttemptSnapshot
    observation: TaskWorldPiAttemptObservation | null
    owner: TaskWorldPiAttemptOwner
  }>,
): TaskWorldPiJournalGate {
  const settled = dockerAttemptSettled(input.snapshot, {
    observed: input.observation !== null,
    derivable: taskWorldPiAttemptRoot(input.reservation.request) !== null,
  })
  if (settled) return "attempt_recorded"
  if (input.owner.host === "other_host") return "attempt_owner_other_host"
  if (input.snapshot.ownerScopeVerified !== true) return "execution_evidence_invalid"
  return input.owner.pid_present ? "attempt_in_progress" : "attempt_recovery_needed"
}

/** The provider and model meaning of a supported application profile. */
function taskWorldPiProfileExecution(profile: TaskWorldPiDockerRequestV5["profile"]): Readonly<{
  provider: TaskWorldPiProviderKind
  model_execution: TaskWorldExecutionAttemptState["model_execution"]
}> {
  switch (profile) {
    case "pi_socket_fixture_v1":
    case "pi_socket_v2":
      return { provider: "fixture", model_execution: "not_performed_fixture_provider" }
  }
}

const EMPTY_DELTA: TaskWorldPiAttemptResult["delta"] = {
  status: "not_recorded",
  scope: "not_evaluated",
  changed_paths: [],
  scope_violations: [],
}

/** The state when stored execution records or the journal cannot be verified: nothing is known. */
export function taskWorldExecutionEvidenceInvalid(
  attemptId: string | null,
): TaskWorldExecutionAttemptState {
  return {
    gate: "execution_evidence_invalid",
    attempt_id: attemptId,
    provider: null,
    outcome: null,
    exit_code: null,
    binding_check: null,
    cleanup: "unknown",
    delta: { ...EMPTY_DELTA, status: "unavailable" },
    ledger: { status: "unavailable", summary: null },
    policy_attempt: "unknown",
    agent_execution: "unknown",
    model_execution: "unknown",
    patch_receipt: "unknown",
    acceptance_run: "unknown",
    evaluation_reason: null,
    evaluation_attempt_id: null,
  }
}

const NO_EVALUATION: TaskWorldAttemptEvaluationState = {
  patch_receipt: "not_applicable",
  acceptance_run: "not_applicable",
  evaluation_reason: null,
  evaluation_attempt_id: null,
}

/**
 * Why a recorded attempt's delta cannot be sealed, or null when it can: a removed cleanup, a
 * completed exit 0, and a derived `60` delta with an unchanged workspace identity inside the
 * allowed paths and the seal's total size cap. An unknown or partial outcome is never eligible.
 */
export function taskWorldPatchIneligibility(
  attempt: TaskWorldPiAttemptState,
  observation: TaskWorldPiAttemptObservation | null,
): TaskWorldPatchIneligibility | null {
  if (attempt.cleanup !== "removed") return "cleanup_not_removed"
  if (attempt.outcome !== "completed") return "attempt_not_completed"
  if (attempt.exit_code !== 0) return "attempt_exit_nonzero"
  if (observation === null) return "delta_unavailable"
  if (observation.workspace_identity !== "unchanged") return "workspace_identity_changed"
  if (observation.scope !== "within_allowed_paths") return "scope_violation"
  if (observation.delta_status === "unavailable") return "delta_unavailable"
  if (taskWorldPatchTooLarge(observation.changes)) return "patch_too_large"
  return null
}

const EVALUATION_EVIDENCE_INVALID: TaskWorldAttemptEvaluationState = {
  patch_receipt: "unknown",
  acceptance_run: "unknown",
  evaluation_reason: "evaluation_evidence_invalid",
  evaluation_attempt_id: null,
}

/**
 * The one classification of the patch receipt and acceptance run that the view, the run/recover
 * results and the evaluation result share. `invalid`: a stored outcome, record or acceptance
 * journal failed verification or its binding. A seal, refusal or record that a concluded,
 * claimed attempt cannot explain is unverifiable, never a success. A sealed patch shows its
 * record, else its newest journaled generation, else that nothing has run.
 */
export function classifyTaskWorldAttemptEvaluation(
  input: Readonly<{
    attempt: TaskWorldPiAttemptState
    /**
     * Why a recorded attempt's delta cannot be sealed, or null when it can: the fixture rule
     * (`taskWorldPatchIneligibility`) or the live one (`taskWorldLivePatchIneligibility`).
     */
    ineligibility: TaskWorldPatchIneligibility | null
    /** The stored claim binds the journaled attempt; a seal needs it. */
    claimed: boolean
    seal: TaskWorldPatchSealOutcome | "invalid" | null
    acceptance: TaskWorldAttemptAcceptance | "invalid" | null
    /** The seal's journaled acceptance generations in order. */
    generations: readonly TaskWorldAcceptanceGeneration[] | "invalid"
    /** The sealed patch's generation-0 attempt, the one a first evaluation runs. */
    firstAttemptId: string | null
    /** The policy's test is under the retired profile, so no new run of it may start. */
    testProfileRetired: boolean
    /**
     * The last call the executor refused before it reserved a generation of this seal, bound to
     * it; it names why that generation has not run while no journal shows it.
     */
    notRun?:
      | Readonly<{
          generation: number
          reason_code: TaskWorldEvaluationNotRun["reason_code"]
        }>
      | "invalid"
  }>,
): TaskWorldAttemptEvaluationState {
  const { attempt, seal, acceptance } = input
  // Only a journaled run of a retired test is resumed; what would start a new run says why not.
  const retired = input.testProfileRetired ? "test_profile_retired" : null
  if (attempt.gate === "execution_evidence_invalid")
    return { ...NO_EVALUATION, patch_receipt: "unknown", acceptance_run: "unknown" }
  if (
    seal === "invalid" ||
    (seal === null && acceptance !== null) ||
    (seal !== null && attempt.gate !== "attempt_recorded") ||
    // A recorded attempt whose claim is gone can never be sealed or explained by a seal.
    (attempt.gate === "attempt_recorded" && !input.claimed)
  )
    return EVALUATION_EVIDENCE_INVALID
  if (seal === null) {
    if (attempt.gate !== "attempt_recorded") return NO_EVALUATION
    const ineligible = input.ineligibility
    return ineligible === null
      ? { ...NO_EVALUATION, patch_receipt: "not_sealed", evaluation_reason: retired }
      : { ...NO_EVALUATION, patch_receipt: "not_eligible", evaluation_reason: ineligible }
  }
  if (isTaskWorldPatchRefusal(seal))
    return acceptance === null
      ? { ...NO_EVALUATION, patch_receipt: "not_eligible", evaluation_reason: seal.reason }
      : EVALUATION_EVIDENCE_INVALID
  if (acceptance === "invalid" || input.generations === "invalid" || input.notRun === "invalid")
    return {
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      evaluation_reason: "evaluation_evidence_invalid",
      evaluation_attempt_id: input.firstAttemptId,
    }
  if (acceptance !== null)
    return {
      patch_receipt: "sealed",
      acceptance_run:
        acceptance.apply_status === "apply_failed"
          ? "apply_failed"
          : acceptance.verdict === "accept"
            ? "observed_accept_local_unverified"
            : acceptance.verdict === "reject"
              ? "observed_reject"
              : "unknown",
      evaluation_reason: acceptance.reason_code,
      evaluation_attempt_id: acceptance.attempt_id,
    }
  const latest = input.generations.at(-1)
  if (latest === undefined)
    return {
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      // Nothing has run. A retired profile says why no run may start; else the last call the
      // executor refused before the first generation says why that generation has not run.
      evaluation_reason:
        retired ?? (input.notRun?.generation === 0 ? input.notRun.reason_code : null),
      evaluation_attempt_id: input.firstAttemptId,
    }
  // Another generation may run after an unobserved start; anything else awaits its record.
  const startsNew =
    latest.state === "unobserved" && latest.generation < TASK_WORLD_ACCEPTANCE_GENERATIONS - 1
  const unobservedJudge =
    latest.state === "concluded" && latest.judges.at(-1)?.state === "unobserved"
  return {
    patch_receipt: "sealed",
    acceptance_run: startsNew ? "not_run" : "in_progress",
    evaluation_reason: startsNew
      ? (retired ?? "evaluation_infrastructure_unobserved")
      : latest.state === "unobserved" || unobservedJudge
        ? "evaluation_infrastructure_unobserved"
        : null,
    evaluation_attempt_id: latest.attempt_id,
  }
}

/**
 * The evaluation step a surface names: evaluate a sealable or unrecorded sealed patch, inspect a
 * concluded one, preserve unverifiable evidence or a recorded refusal to seal changed evidence,
 * and create a new task when only a new run of a retired test would remain; null while no attempt
 * has concluded.
 */
export function taskWorldAttemptEvaluationNextAction(
  state: TaskWorldExecutionAttemptState,
): "evaluate_attempt" | "inspect_attempt_result" | "preserve_evidence" | "create_new_task" | null {
  if (
    state.gate === "execution_evidence_invalid" ||
    state.evaluation_reason === "evaluation_evidence_invalid" ||
    TaskWorldPatchSealRefusalReasonSchema.safeParse(state.evaluation_reason).success
  )
    return "preserve_evidence"
  if (state.gate !== "attempt_recorded") return null
  if (state.evaluation_reason === "test_profile_retired") return "create_new_task"
  return taskWorldAttemptEvaluable(state.patch_receipt, state.acceptance_run)
    ? "evaluate_attempt"
    : "inspect_attempt_result"
}

/** The sealed patch's `acc-` attempt IDs, one per generation in order. */
export function taskWorldAttemptAcceptanceIds(
  policy: TaskWorldAttemptPolicy,
  seal: TaskWorldPatchSeal,
): readonly string[] {
  return Array.from({ length: TASK_WORLD_ACCEPTANCE_GENERATIONS }, (_unused, generation) =>
    taskWorldAttemptAcceptanceId({
      policy_attempt_id: policy.attempt_id,
      patch_seal_digest: seal.content_digest,
      acceptance_candidate_digest: policy.acceptance_candidate_digest,
      generation,
    }),
  )
}

/**
 * The sealed patch's generation `acc-` IDs: the retired profile's one run per generation, or an
 * isolated-judge test's exercise per generation, which never derives from a digest that covers the
 * judge script.
 */
export function taskWorldAcceptanceGenerationIds(
  policy: TaskWorldAttemptPolicy,
  seal: TaskWorldPatchSeal,
  candidate: Pick<TaskWorldAcceptanceCandidate, "schema">,
): readonly string[] {
  if (candidate.schema === "goppi.task_world_acceptance_candidate.v1")
    return taskWorldAttemptAcceptanceIds(policy, seal)
  return Array.from({ length: TASK_WORLD_ACCEPTANCE_GENERATIONS }, (_unused, generation) =>
    taskWorldIsolatedAcceptanceId({
      policy_attempt_id: policy.attempt_id,
      test_id: policy.test_id,
      generation,
    }),
  )
}

/** The files the sealed patch's acceptance copy holds: the base with every sealed change applied. */
export function taskWorldAttemptAcceptanceFiles(
  baseFiles: readonly TaskWorldBaseFile[],
  seal: TaskWorldPatchSeal,
): TaskWorldBaseFile[] {
  return taskWorldPiAfterFiles(baseFiles, seal.changes)
}

/**
 * A journaled v4 request is this seal's attempt acceptance: the A2 test and policy task, the A2
 * candidate's image, test script, timeout and limits, and the inventory the sealed bytes give the
 * base files. A run under any other limits is not this test's run.
 */
export function taskWorldAttemptAcceptanceRequestBound(
  request: TaskWorldDockerRequestV4,
  policy: TaskWorldAttemptPolicy,
  candidate: TaskWorldAcceptanceCandidateV1,
  inventoryDigest: string,
): boolean {
  return (
    request.profile !== TASK_WORLD_ISOLATED_JUDGE_PROFILE &&
    request.operation === "task_world_attempt_acceptance" &&
    request.workspace.control_id === "attempt_patch" &&
    request.workspace.task_id === policy.task_id &&
    request.workspace.test_id === policy.test_id &&
    request.test.declared_candidate_digest === policy.acceptance_candidate_digest &&
    request.test.declared_seal_digest === policy.acceptance_seal_digest &&
    candidate.content_digest === policy.acceptance_candidate_digest &&
    request.image_repo_digest === candidate.image_repo_digest &&
    request.test.sha256 === candidate.test_script_sha256 &&
    canonicalJson(request.limits) ===
      canonicalJson({ workload_timeout_ms: candidate.timeout_ms, ...candidate.limits }) &&
    request.workspace.inventory_digest === inventoryDigest
  )
}

/**
 * A journaled v4 request is one phase of this seal's isolated-judge acceptance: the policy's task
 * and test, the test's image and phase script, the phase's attempt ID, nothing injected, the test's
 * limits and, when given, the inventory its `/work` holds.
 */
export function taskWorldIsolatedAttemptRequestBound(
  request: TaskWorldDockerRequestV4,
  policy: TaskWorldAttemptPolicy,
  candidate: TaskWorldAcceptanceCandidateV2,
  phase: TaskWorldDockerRequestPhase,
  attemptId: string,
  inventoryDigest: string | null,
): boolean {
  return (
    request.profile === TASK_WORLD_ISOLATED_JUDGE_PROFILE &&
    request.operation === "task_world_attempt_acceptance" &&
    request.phase === phase &&
    request.attempt_id === attemptId &&
    request.workspace.control_id === "attempt_patch" &&
    request.workspace.task_id === policy.task_id &&
    request.workspace.test_id === policy.test_id &&
    request.test.declared_candidate_digest === policy.acceptance_candidate_digest &&
    request.test.declared_seal_digest === policy.acceptance_seal_digest &&
    candidate.content_digest === policy.acceptance_candidate_digest &&
    request.image_repo_digest === candidate.image_repo_digest &&
    request.test.sha256 ===
      (phase === "exercise" ? candidate.exercise_script_sha256 : candidate.judge_script_sha256) &&
    request.exercise_injection === "none" &&
    canonicalJson(request.limits) ===
      canonicalJson(taskWorldIsolatedRunLimits(candidate, "none")) &&
    (inventoryDigest === null || request.workspace.inventory_digest === inventoryDigest)
  )
}

/**
 * The seal's journaled acceptance generations in order, read without writing, stopping at the
 * first generation without a journal; for an isolated-judge test each concluded exercise carries
 * its journaled judge tries, stopping at the first try without a journal. A journal that is not
 * this seal's acceptance throws.
 */
export async function readTaskWorldAcceptanceGenerations(
  reader: DockerAttemptReader,
  policy: TaskWorldAttemptPolicy,
  seal: TaskWorldPatchSeal,
  candidate: TaskWorldAcceptanceCandidate,
  inventoryDigest: string,
): Promise<readonly TaskWorldAcceptanceGeneration[]> {
  const generations: TaskWorldAcceptanceGeneration[] = []
  const ids = taskWorldAcceptanceGenerationIds(policy, seal, candidate)
  for (const [generation, attemptId] of ids.entries()) {
    const journal = await reader.inspect(attemptId)
    if (journal === null) break
    if (
      journal.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
      !(candidate.schema === "goppi.task_world_acceptance_candidate.v1"
        ? taskWorldAttemptAcceptanceRequestBound(
            journal.reservation.request,
            policy,
            candidate,
            inventoryDigest,
          )
        : taskWorldIsolatedAttemptRequestBound(
            journal.reservation.request,
            policy,
            candidate,
            "exercise",
            attemptId,
            inventoryDigest,
          ))
    )
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JOURNAL_INVALID")
    const state = await acceptanceRunState(reader, journal, attemptId)
    const judges: TaskWorldAcceptanceJudgeTry[] = []
    if (candidate.schema === "goppi.task_world_acceptance_candidate.v2" && state === "concluded")
      for (let judgeTry = 0; judgeTry < TASK_WORLD_JUDGE_TRIES; judgeTry += 1) {
        const judgeId = taskWorldIsolatedJudgeAttemptId(attemptId, judgeTry)
        const judgeJournal = await reader.inspect(judgeId)
        if (judgeJournal === null) break
        if (
          judgeJournal.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
          !taskWorldIsolatedAttemptRequestBound(
            judgeJournal.reservation.request,
            policy,
            candidate,
            "judge",
            judgeId,
            null,
          )
        )
          throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JOURNAL_INVALID")
        judges.push({
          judge_try: judgeTry,
          attempt_id: judgeId,
          journal: judgeJournal,
          state: await acceptanceRunState(reader, judgeJournal, judgeId),
        })
      }
    generations.push({ generation, attempt_id: attemptId, journal, state, judges })
  }
  return generations
}

/** Classifies the same generation history from an acceptance read's pinned Docker evidence. */
export async function readTaskWorldAcceptanceGenerationsFromEvidence(
  policy: TaskWorldAttemptPolicy,
  seal: TaskWorldPatchSeal,
  candidate: TaskWorldAcceptanceCandidate,
  inventoryDigest: string,
  evidenceByAttempt: ReadonlyMap<string, DockerEvidenceRead<DockerAttemptSnapshot>>,
): Promise<readonly TaskWorldAcceptanceGeneration[]> {
  const evidenceFor = (attemptId: string): DockerEvidenceRead<DockerAttemptSnapshot> => {
    const evidence = evidenceByAttempt.get(attemptId)
    if (evidence === undefined || evidence.attempt_id !== attemptId)
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JOURNAL_INVALID")
    return evidence
  }
  const generations: TaskWorldAcceptanceGeneration[] = []
  const ids = taskWorldAcceptanceGenerationIds(policy, seal, candidate)
  for (const [generation, attemptId] of ids.entries()) {
    const evidence = evidenceFor(attemptId)
    if (evidence.kind === "absent") break
    const journal = evidence.value
    if (
      journal.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
      !(candidate.schema === "goppi.task_world_acceptance_candidate.v1"
        ? taskWorldAttemptAcceptanceRequestBound(
            journal.reservation.request,
            policy,
            candidate,
            inventoryDigest,
          )
        : taskWorldIsolatedAttemptRequestBound(
            journal.reservation.request,
            policy,
            candidate,
            "exercise",
            attemptId,
            inventoryDigest,
          ))
    )
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JOURNAL_INVALID")
    const state = await acceptanceRunStateFromEvidence(evidence)
    const judges: TaskWorldAcceptanceJudgeTry[] = []
    if (candidate.schema === "goppi.task_world_acceptance_candidate.v2" && state === "concluded")
      for (let judgeTry = 0; judgeTry < TASK_WORLD_JUDGE_TRIES; judgeTry += 1) {
        const judgeId = taskWorldIsolatedJudgeAttemptId(attemptId, judgeTry)
        const judgeEvidence = evidenceFor(judgeId)
        if (judgeEvidence.kind === "absent") break
        const judgeJournal = judgeEvidence.value
        if (
          judgeJournal.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
          !taskWorldIsolatedAttemptRequestBound(
            judgeJournal.reservation.request,
            policy,
            candidate,
            "judge",
            judgeId,
            null,
          )
        )
          throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JOURNAL_INVALID")
        judges.push({
          judge_try: judgeTry,
          attempt_id: judgeId,
          journal: judgeJournal,
          state: await acceptanceRunStateFromEvidence(judgeEvidence),
        })
      }
    generations.push(
      Object.freeze({
        generation,
        attempt_id: attemptId,
        journal,
        state,
        judges: Object.freeze(judges),
      }),
    )
  }
  return Object.freeze(generations)
}

async function acceptanceRunStateFromEvidence(
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
): Promise<TaskWorldAcceptanceRunState> {
  if (evidence.kind !== "present" || !dockerAttemptSettled(evidence.value)) return "unfinished"
  return (await taskWorldAcceptanceRunUnobserved(evidence.value, async () =>
    taskWorldAcceptanceOutputFromEvidence(evidence),
  ))
    ? "unobserved"
    : "concluded"
}

async function acceptanceRunState(
  reader: DockerAttemptReader,
  journal: DockerAttemptSnapshot,
  attemptId: string,
): Promise<TaskWorldAcceptanceRunState> {
  if (!dockerAttemptSettled(journal)) return "unfinished"
  return (await taskWorldAcceptanceRunUnobserved(journal, () =>
    readTaskWorldAcceptanceOutput(reader, attemptId, journal),
  ))
    ? "unobserved"
    : "concluded"
}

/**
 * A recorded acceptance run belongs to this seal and policy and to the generations its journal
 * shows: an apply failure has no journal and no file to test; an applied run is the newest
 * generation, every earlier one unobserved, its own concluded (unobserved only when exhausted),
 * and its inventory is the one the sealed bytes give the base files. An isolated-judge record's
 * judge is the newest try on its generation, every earlier try unobserved and its own concluded
 * (unobserved only when exhausted); a record without a judge has no try journaled.
 */
function attemptAcceptanceBound(
  record: TaskWorldAttemptAcceptance,
  policy: TaskWorldAttemptPolicy,
  seal: TaskWorldPatchSeal,
  files: readonly TaskWorldBaseFile[],
  generations: readonly TaskWorldAcceptanceGeneration[],
): boolean {
  const own = generations[record.generation]
  const exhausted = record.reason_code === "evaluation_attempts_exhausted"
  if (
    record.policy_attempt_id !== policy.attempt_id ||
    record.patch_seal_digest !== seal.content_digest ||
    record.acceptance_candidate_digest !== policy.acceptance_candidate_digest ||
    record.acceptance_seal_digest !== policy.acceptance_seal_digest ||
    record.calibration_result_digest !== policy.calibration_result_digest
  )
    return false
  if (record.apply_status === "apply_failed") return files.length === 0 && generations.length === 0
  const inventory =
    record.schema === "goppi.task_world_attempt_acceptance.v2"
      ? record.exercise?.workspace_inventory_digest
      : record.workspace_inventory_digest
  if (
    files.length === 0 ||
    inventory !== taskWorldBaseInventoryDigest(files) ||
    generations.length !== record.generation + 1 ||
    own?.attempt_id !== record.attempt_id ||
    !generations.slice(0, record.generation).every((item) => item.state === "unobserved")
  )
    return false
  if (record.schema !== "goppi.task_world_attempt_acceptance.v2" || record.judge === null)
    return own.judges.length === 0 && own.state === (exhausted ? "unobserved" : "concluded")
  const judge = own.judges[record.judge_try ?? -1]
  return (
    own.state === "concluded" &&
    record.judge_try !== null &&
    own.judges.length === record.judge_try + 1 &&
    judge?.attempt_id === record.judge.attempt_id &&
    own.judges.slice(0, record.judge_try).every((item) => item.state === "unobserved") &&
    judge.state === (exhausted ? "unobserved" : "concluded")
  )
}

/**
 * Classifies the stored policy, grant, claim and Docker journal. The journal decides process state
 * even without a claim. An unjournaled, unclaimed policy can start only while it still binds this
 * task and build (`policyBound`); a grant recorded without its claim pins the attempt to that
 * grant's validity window.
 */
export function classifyTaskWorldExecutionAttempt(
  input: Readonly<{
    stored: TaskWorldExecutionStored
    policyBound: boolean
    snapshot: DockerAttemptSnapshot | null
    observation: TaskWorldPiAttemptObservation | null
    owner: TaskWorldPiAttemptOwner | null
    nowMs: number
  }>,
): TaskWorldPiAttemptState {
  const { policy, grant, claim } = input.stored
  const snapshot = input.snapshot
  const unjournaled = {
    outcome: null,
    exit_code: null,
    binding_check: null,
    cleanup: "not_started",
    delta: EMPTY_DELTA,
    ledger: { status: "not_recorded", summary: null },
    provider: null,
    agent_execution: "not_started",
    model_execution: "not_started",
  } as const
  if (policy === null)
    return {
      ...unjournaled,
      gate: "not_prepared",
      attempt_id: null,
      policy_attempt: "not_prepared",
    }
  if (snapshot === null) {
    if (claim !== null)
      return {
        ...unjournaled,
        gate: "grant_claimed_not_started",
        attempt_id: policy.attempt_id,
        policy_attempt: "consumed",
      }
    if (!input.policyBound) return taskWorldExecutionEvidenceInvalid(policy.attempt_id)
    return {
      ...unjournaled,
      gate: "policy_prepared",
      attempt_id: policy.attempt_id,
      policy_attempt:
        grant === null
          ? "available"
          : taskWorldExecutionGrantWindowRefusal(grant, input.nowMs) === "grant_expired"
            ? "recorded_grant_expired"
            : "available_to_recorded_grant",
    }
  }
  const reservation = snapshot.reservation
  if (
    input.owner === null ||
    reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
    reservation.attempt_id !== policy.attempt_id ||
    reservation.request.task_id !== policy.task_id ||
    reservation.request.policy_digest !== policy.content_digest ||
    (claim !== null && reservation.request.claim_digest !== claim.content_digest)
  )
    return taskWorldExecutionEvidenceInvalid(policy.attempt_id)
  const receipt = snapshot.receipt
  const observation = input.observation
  const gate = taskWorldPiJournalGate({
    reservation,
    snapshot,
    observation,
    owner: input.owner,
  })
  const ledger = snapshot.pod?.ledger ?? null
  const profile = taskWorldPiProfileExecution(reservation.request.profile)
  const pathsOverLimit =
    observation !== null && observation.changes.length > TASK_WORLD_RESULT_PATH_LIMIT
  return {
    gate,
    attempt_id: policy.attempt_id,
    provider: profile.provider,
    outcome: receipt?.termination_reason ?? null,
    exit_code: receipt?.exit_code ?? null,
    binding_check: snapshot.pod?.precreateCheck?.binding_check ?? null,
    cleanup: snapshot.cleanup,
    delta:
      observation !== null
        ? {
            status: pathsOverLimit ? "unavailable" : observation.delta_status,
            scope: observation.scope,
            changed_paths: pathsOverLimit ? [] : observation.changes.map((change) => change.path),
            scope_violations:
              pathsOverLimit || observation.scope_violations.length > TASK_WORLD_RESULT_PATH_LIMIT
                ? observation.scope_violations.slice(0, 1)
                : [...observation.scope_violations],
          }
        : // A settled journal whose delta recovery cannot derive is recorded without one.
          gate === "attempt_recorded"
          ? { ...EMPTY_DELTA, status: "unavailable" }
          : EMPTY_DELTA,
    ledger:
      ledger === null
        ? unjournaled.ledger
        : {
            status: ledger.status,
            summary: ledger.summary === null ? null : { ...ledger.summary },
          },
    policy_attempt: "consumed",
    agent_execution: !snapshot.startIntended
      ? "not_started"
      : receipt === null
        ? "pi_process_unrecorded"
        : "pi_process_receipt_only",
    model_execution: profile.model_execution,
  }
}

/**
 * Reads the task's execution evidence without creating any store state and without throwing for
 * evidence it cannot verify: that becomes `execution_evidence_invalid`. A journaled attempt is
 * decided by the stored records' own digests rather than by the policy's binding to this build,
 * and the Docker journal reader validates a v5 request against its versioned profile owner. A
 * later writer-template change does not invalidate that historical journal; malformed or
 * unsupported records still become `execution_evidence_invalid`.
 */
export async function readTaskWorldExecutionAttempt(
  projectRoot: string,
  taskId: string,
  nowMs: number = Date.now(),
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldExecutionAttemptState> {
  return (await readTaskWorldExecutionAttemptJournal(projectRoot, taskId, nowMs, options)).state
}

/**
 * `readTaskWorldExecutionAttempt`'s state together with its journal and verified seal from the
 * same Docker evidence session. The returned evidence is historical for this operation; a later
 * current-state check starts a fresh verification session.
 */
export async function readTaskWorldExecutionAttemptJournal(
  projectRoot: string,
  taskId: string,
  nowMs: number = Date.now(),
  options: TaskWorldExecutionReadOptions = {},
): Promise<
  Readonly<{
    state: TaskWorldExecutionAttemptState
    journal: DockerAttemptSnapshot | null
    sealRead: VerifiedPatchSealRead | null
    dockerEvidence?:
      | DockerEvidenceRead<DockerAttemptSnapshot>
      | DockerEvidenceRead<DockerPiLiveSnapshot>
    observation?: TaskWorldPiAttemptObservation | TaskWorldPiLiveAttemptObservation | null
    dockerRead?: TaskWorldTaskDockerRead | null
  }>
> {
  return readTaskWorldExecutionAttemptJournalInternal(projectRoot, taskId, nowMs, options)
}

/** @internal Consumes the publication read only inside its enclosing evaluation operation. */
export async function readTaskWorldExecutionAttemptWithAcceptance(
  projectRoot: string,
  taskId: string,
  verifiedAcceptance: VerifiedAcceptanceRead,
  nowMs: number = Date.now(),
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldExecutionAttemptState> {
  return (
    await readTaskWorldExecutionAttemptJournalInternal(
      projectRoot,
      taskId,
      nowMs,
      options,
      verifiedAcceptance,
    )
  ).state
}

async function readTaskWorldExecutionAttemptJournalInternal(
  projectRoot: string,
  taskId: string,
  nowMs: number,
  options: TaskWorldExecutionReadOptions,
  verifiedAcceptance?: VerifiedAcceptanceRead,
): Promise<
  Readonly<{
    state: TaskWorldExecutionAttemptState
    journal: DockerAttemptSnapshot | null
    sealRead: VerifiedPatchSealRead | null
    dockerEvidence?:
      | DockerEvidenceRead<DockerAttemptSnapshot>
      | DockerEvidenceRead<DockerPiLiveSnapshot>
    observation?: TaskWorldPiAttemptObservation | TaskWorldPiLiveAttemptObservation | null
    dockerRead?: TaskWorldTaskDockerRead | null
  }>
> {
  const store = await openTaskWorldExecutionStore(projectRoot, taskId)
  let stored: TaskWorldExecutionStored
  try {
    stored = await store.inspectRecords()
  } catch {
    return { state: taskWorldExecutionEvidenceInvalid(null), journal: null, sealRead: null }
  }
  const policy = stored.policy
  if (
    verifiedAcceptance !== undefined &&
    policy !== null &&
    (verifiedAcceptance.acceptance.task_id !== taskId ||
      verifiedAcceptance.acceptance.test_id !== policy.test_id)
  )
    return {
      state: taskWorldExecutionEvidenceInvalid(policy.attempt_id),
      journal: null,
      sealRead: null,
    }
  // A task reserves its one attempt under a fixture (v1), live (v3), or external submission, never more than one.
  if (policy === null) {
    const live = await readTaskWorldLiveAttempt(
      projectRoot,
      taskId,
      nowMs,
      options.hostStore,
      options.includeTraceEvidence === true,
    )
    if (live.gate !== "not_prepared") {
      const liveRead = await readTaskWorldLiveExecutionAttempt(
        projectRoot,
        store,
        live,
        options.calibrations,
        verifiedAcceptance,
      )
      return {
        state: liveRead.state,
        journal: null,
        sealRead: liveRead.sealRead,
        ...(liveRead.dockerEvidence === undefined
          ? {}
          : { dockerEvidence: liveRead.dockerEvidence }),
        ...(liveRead.observation === undefined ? {} : { observation: liveRead.observation }),
        ...(live.records?.dockerRead === undefined ? {} : { dockerRead: live.records.dockerRead }),
      }
    }
    let external: Awaited<ReturnType<typeof store.inspectExternalSubmission>>
    try {
      external = await store.inspectExternalSubmission()
    } catch {
      return { state: taskWorldExecutionEvidenceInvalid(null), journal: null, sealRead: null }
    }
    if (external.submission !== null && external.seal !== null) {
      const { submission, seal } = external
      if (
        verifiedAcceptance !== undefined &&
        (verifiedAcceptance.acceptance.task_id !== taskId ||
          verifiedAcceptance.acceptance.test_id !== submission.test_id)
      )
        return {
          state: taskWorldExecutionEvidenceInvalid(submission.attempt_id),
          journal: null,
          sealRead: null,
        }
      const task = await (await openTaskWorldTaskStore(projectRoot, taskId))
        .inspect()
        .catch(() => null)
      if (task === null)
        return {
          state: taskWorldExecutionEvidenceInvalid(submission.attempt_id),
          journal: null,
          sealRead: null,
        }
      const attempt: TaskWorldPiAttemptState = {
        gate: "attempt_recorded",
        attempt_id: submission.attempt_id,
        provider: "external_submission",
        outcome: "completed",
        exit_code: null,
        binding_check: null,
        cleanup: "not_started",
        delta: {
          status: submission.delta_status,
          scope: "within_allowed_paths",
          changed_paths: submission.changed_paths,
          scope_violations: [],
        },
        ledger: { status: "not_recorded", summary: null },
        policy_attempt: "consumed",
        agent_execution: "external_submission_unobserved",
        model_execution: "not_performed_external_submission",
      }
      const evaluationRead = await readTaskWorldAttemptEvaluation({
        projectRoot,
        store,
        policy: submission,
        claimed: true,
        attempt,
        baseFiles: taskWorldPiBaseFiles(task.intent),
        ineligibility: null,
        preVerifiedSeal: seal,
        ...(options.calibrations === undefined ? {} : { calibrations: options.calibrations }),
        ...(verifiedAcceptance === undefined ? {} : { verifiedAcceptance }),
      })
      return {
        state: { ...attempt, ...evaluationRead.state },
        journal: null,
        sealRead: null,
      }
    }
  }
  // A verified acceptance is checked against the policy it was published for; without one it
  // cannot belong to this task.
  if (verifiedAcceptance !== undefined && policy === null)
    return { state: taskWorldExecutionEvidenceInvalid(null), journal: null, sealRead: null }
  let snapshot: DockerAttemptSnapshot | null = null
  let observation: TaskWorldPiAttemptObservation | null = null
  let dockerEvidence: DockerEvidenceRead<DockerAttemptSnapshot> | undefined
  let dockerRead: TaskWorldTaskDockerRead | undefined
  if (policy !== null) {
    try {
      const read = await readTaskWorldPiAttemptEvidence(projectRoot, policy.attempt_id)
      dockerEvidence = read.evidence
      snapshot = read.snapshot
      observation = read.observation
      if (options.includeTraceEvidence === true) dockerRead = { evidence: read.evidence }
    } catch {
      return {
        state: taskWorldExecutionEvidenceInvalid(policy.attempt_id),
        journal: null,
        sealRead: null,
      }
    }
  }
  // Only an unjournaled, unclaimed policy still needs its full binding to start an attempt.
  let policyBound = true
  if (policy !== null && snapshot === null && stored.claim === null) {
    try {
      await store.inspect()
    } catch {
      policyBound = false
    }
  }
  const attempt = classifyTaskWorldExecutionAttempt({
    stored,
    policyBound,
    snapshot,
    observation,
    owner: snapshot === null ? null : observeTaskWorldPiAttemptOwner(snapshot),
    nowMs,
  })
  if (attempt.gate === "execution_evidence_invalid")
    return {
      state: taskWorldExecutionEvidenceInvalid(attempt.attempt_id),
      journal: null,
      sealRead: null,
    }
  if (policy === null)
    return { state: { ...attempt, ...NO_EVALUATION }, journal: null, sealRead: null }
  if (dockerEvidence === undefined)
    return {
      state: taskWorldExecutionEvidenceInvalid(policy.attempt_id),
      journal: null,
      sealRead: null,
    }
  const evaluationRead = await readTaskWorldAttemptEvaluation({
    projectRoot,
    store,
    policy,
    claimed: stored.claim !== null,
    attempt,
    baseFiles:
      snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v5"
        ? snapshot.reservation.request.workspace.base_files
        : null,
    ineligibility:
      attempt.gate === "attempt_recorded"
        ? taskWorldPatchIneligibility(attempt, observation)
        : null,
    dockerEvidence,
    ...(options.calibrations === undefined ? {} : { calibrations: options.calibrations }),
    ...(verifiedAcceptance === undefined ? {} : { verifiedAcceptance }),
  })
  // Before a recorded attempt any sealing outcome or acceptance record classifies as invalid; one
  // stored that early cannot be this attempt's, so nothing about the attempt can be verified.
  if (
    attempt.gate !== "attempt_recorded" &&
    evaluationRead.state.evaluation_reason === "evaluation_evidence_invalid"
  )
    return {
      state: taskWorldExecutionEvidenceInvalid(attempt.attempt_id),
      journal: null,
      sealRead: null,
    }
  return {
    state: { ...attempt, ...evaluationRead.state },
    journal: snapshot,
    sealRead: evaluationRead.sealRead,
    ...(dockerEvidence === undefined ? {} : { dockerEvidence }),
    ...(policy === null ? {} : { observation }),
    ...(dockerRead === undefined ? {} : { dockerRead }),
  }
}

/**
 * Reads the policy attempt's sealing outcome, its acceptance record and the acceptance
 * generations' journals without writing. A record or journal that fails its store's
 * verification, or names another seal, policy attempt, A2 test or inventory, is `invalid`.
 */
async function readTaskWorldAttemptEvaluation(
  input: Readonly<{
    projectRoot: string
    store: TaskWorldExecutionStore
    policy: TaskWorldAttemptPolicy
    claimed: boolean
    attempt: TaskWorldPiAttemptState
    /** The journaled request's base roster, which the acceptance copy starts from. */
    baseFiles: readonly TaskWorldBaseFile[] | null
    ineligibility: TaskWorldPatchIneligibility | null
    dockerEvidence?:
      | DockerEvidenceRead<DockerAttemptSnapshot>
      | DockerEvidenceRead<DockerPiLiveSnapshot>
    /** A pre-verified external patch seal when no Pi Docker attempt journal exists. */
    preVerifiedSeal?: TaskWorldPatchSeal
    liveObservationSession?: TaskWorldLiveObservationReadSession
    /** A verified publication read consumed within the enclosing evaluation operation. */
    verifiedAcceptance?: VerifiedAcceptanceRead
    calibrations?: ReadonlyMap<string, TaskWorldCalibrationPublicStored>
  }>,
): Promise<
  Readonly<{ state: TaskWorldAttemptEvaluationState; sealRead: VerifiedPatchSealRead | null }>
> {
  const { policy } = input
  let patchSealRead: VerifiedPatchSealRead | null = null
  let seal: TaskWorldPatchSealOutcome | "invalid" | null
  if (input.preVerifiedSeal !== undefined) {
    seal = input.preVerifiedSeal
  } else if (input.dockerEvidence === undefined) {
    seal = "invalid"
  } else {
    try {
      patchSealRead = await input.store.readPatchSeal({
        docker: input.dockerEvidence,
        ...(input.liveObservationSession === undefined
          ? {}
          : { liveObservationSession: input.liveObservationSession }),
      })
      seal = patchSealRead?.outcome ?? null
      const recordsPolicy = patchSealRead?.records.policy
      if (
        patchSealRead !== null &&
        (recordsPolicy?.content_digest !== policy.content_digest ||
          patchSealRead.docker.attempt_id !== policy.attempt_id)
      )
        seal = "invalid"
    } catch {
      seal = "invalid"
    }
  }
  let verifiedAcceptance = input.verifiedAcceptance ?? null
  let acceptance: TaskWorldAttemptAcceptance | "invalid" | null
  try {
    verifiedAcceptance ??= await (
      await openTaskWorldCalibrationStore(input.projectRoot, policy.task_id, policy.test_id)
    ).readAttemptAcceptance(input.calibrations?.get(policy.test_id))
    acceptance = verifiedAcceptance?.acceptance ?? null
  } catch {
    acceptance = "invalid"
  }
  if (
    verifiedAcceptance !== null &&
    (verifiedAcceptance.acceptance.task_id !== policy.task_id ||
      verifiedAcceptance.acceptance.test_id !== policy.test_id ||
      verifiedAcceptance.candidate.task_id !== policy.task_id ||
      verifiedAcceptance.candidate.test_id !== policy.test_id ||
      verifiedAcceptance.calibration.result?.content_digest !== policy.calibration_result_digest)
  )
    acceptance = "invalid"
  if (
    verifiedAcceptance !== null &&
    patchSealRead !== null &&
    (canonicalJson(verifiedAcceptance.namespace_identity) !==
      canonicalJson(patchSealRead.binding.namespace_identity) ||
      [...verifiedAcceptance.journals.values()].some(
        (journal) => journal.project_scope_id !== patchSealRead.docker.project_scope_id,
      ))
  )
    acceptance = "invalid"
  // A stored acceptance read carries the candidate and every journal needed to classify it.
  // Without a record, the candidate is still needed to decide whether a new generation may run.
  let candidate: TaskWorldAcceptanceCandidate | null = null
  if (verifiedAcceptance !== null) candidate = verifiedAcceptance.candidate
  else if (input.attempt.gate === "attempt_recorded")
    try {
      candidate = (
        await (
          await openTaskWorldAcceptanceStore(input.projectRoot, policy.task_id, policy.test_id)
        ).inspect()
      ).candidate
    } catch {
      candidate = null
    }
  let generations: readonly TaskWorldAcceptanceGeneration[] | "invalid" = []
  let firstAttemptId: string | null = null
  let notRun: TaskWorldEvaluationNotRun | "invalid" | null = null
  // The acceptance read's exact journal map is used for a stored record. With no acceptance record,
  // a fresh ordinary read supplies the generation state needed to decide whether to resume.
  let files: readonly TaskWorldBaseFile[] | null = null
  if (seal !== null && seal !== "invalid" && !isTaskWorldPatchRefusal(seal)) {
    // Named even when the test cannot be read, as its evidence is then unverifiable.
    const attemptIds =
      candidate === null
        ? taskWorldAttemptAcceptanceIds(policy, seal)
        : taskWorldAcceptanceGenerationIds(policy, seal, candidate)
    firstAttemptId = attemptIds[0] ?? null
    if (input.baseFiles === null || candidate === null) generations = "invalid"
    else {
      const sealed = seal
      const test = candidate
      const acceptanceFiles = taskWorldAttemptAcceptanceFiles(input.baseFiles, sealed)
      files = acceptanceFiles
      try {
        generations =
          verifiedAcceptance === null
            ? await readTaskWorldAcceptanceGenerations(
                await openDockerAttemptReader(input.projectRoot),
                policy,
                sealed,
                test,
                taskWorldBaseInventoryDigest(acceptanceFiles),
              )
            : await readTaskWorldAcceptanceGenerationsFromEvidence(
                policy,
                sealed,
                test,
                taskWorldBaseInventoryDigest(acceptanceFiles),
                verifiedAcceptance.journals,
              )
      } catch {
        generations = "invalid"
      }
    }
  }
  if (
    seal !== null &&
    seal !== "invalid" &&
    !isTaskWorldPatchRefusal(seal) &&
    files !== null &&
    acceptance !== null &&
    acceptance !== "invalid" &&
    (generations === "invalid" ||
      !attemptAcceptanceBound(acceptance, policy, seal, files, generations))
  )
    acceptance = "invalid"
  // Only an active isolated test with no record or generation needs this transient note. Once a
  // journal exists it speaks for itself, and a retired profile takes precedence over old notes.
  if (
    seal !== null &&
    seal !== "invalid" &&
    !isTaskWorldPatchRefusal(seal) &&
    acceptance === null &&
    generations !== "invalid" &&
    generations.length === 0 &&
    candidate?.schema === "goppi.task_world_acceptance_candidate.v2" &&
    !taskWorldAcceptanceProfileRetired(candidate)
  ) {
    // A note it cannot read is invalid evidence, not the same as no note.
    let note: TaskWorldEvaluationNotRun | null = null
    try {
      note = await input.store.readEvaluationNotRun()
    } catch {
      notRun = "invalid"
    }
    if (
      note !== null &&
      note.patch_seal_digest === seal.content_digest &&
      note.policy_attempt_id === policy.attempt_id &&
      note.acceptance_candidate_digest === policy.acceptance_candidate_digest &&
      note.attempt_id === taskWorldAcceptanceGenerationIds(policy, seal, candidate)[note.generation]
    )
      notRun = note
  }
  return {
    state: classifyTaskWorldAttemptEvaluation({
      attempt: input.attempt,
      ineligibility: input.ineligibility,
      claimed: input.claimed,
      seal,
      acceptance,
      generations,
      firstAttemptId,
      testProfileRetired: candidate !== null && taskWorldAcceptanceProfileRetired(candidate),
      ...(notRun === null
        ? {}
        : {
            notRun:
              notRun === "invalid"
                ? "invalid"
                : {
                    generation: notRun.generation,
                    reason_code: notRun.reason_code,
                  },
          }),
    }),
    sealRead: patchSealRead,
  }
}

/**
 * A live attempt's state in the shape every surface reads: its gate, process and cleanup facts,
 * its live outcome dimensions, the delta of its stored observation of the collected workspace,
 * and the same evaluation classification a fixture attempt has. The fixture ledger summary does
 * not apply (its prepared responses are no model success), so only the live ledger's collection
 * status is kept.
 */
async function readTaskWorldLiveExecutionAttempt(
  projectRoot: string,
  store: TaskWorldExecutionStore,
  live: TaskWorldLiveAttemptRead,
  calibrations?: ReadonlyMap<string, TaskWorldCalibrationPublicStored>,
  verifiedAcceptance?: VerifiedAcceptanceRead,
): Promise<
  Readonly<{
    state: TaskWorldExecutionAttemptState
    sealRead: VerifiedPatchSealRead | null
    dockerEvidence?: DockerEvidenceRead<DockerPiLiveSnapshot>
    observation?: TaskWorldPiLiveAttemptObservation | null
  }>
> {
  const invalid = () => ({
    state: {
      ...taskWorldExecutionEvidenceInvalid(live.attempt_id),
      live: TASK_WORLD_LIVE_ATTEMPT_UNKNOWN,
    },
    sealRead: null,
  })
  const records = live.records
  if (live.gate === "execution_evidence_invalid" || records === null) return invalid()
  if (records.evidence === undefined) return invalid()
  let liveObservationSession: TaskWorldLiveObservationReadSession | undefined
  let observation: TaskWorldPiLiveAttemptObservation | null = null
  if (records.snapshot !== null)
    try {
      liveObservationSession = await store.readLiveObservationSession(records.snapshot)
      if (live.gate === "attempt_recorded") observation = liveObservationSession.observation
    } catch {
      return invalid()
    }
  const journaled = records.snapshot
  const attempt: TaskWorldPiAttemptState = {
    gate: live.gate,
    attempt_id: live.attempt_id,
    provider: journaled === null ? null : OPENAI_COMPATIBLE_PROVIDER,
    outcome: live.outcome,
    exit_code: live.exit_code,
    binding_check: live.binding_check,
    cleanup: live.cleanup,
    ...(journaled?.gatewayRecoveryMissing ? { gateway_cleanup_unconfirmed: true as const } : {}),
    delta: liveDelta(live, observation),
    ledger: { status: journaled?.journal.ledger?.status ?? "not_recorded", summary: null },
    policy_attempt: live.policy_attempt,
    agent_execution: live.agent_execution,
    model_execution: journaled === null ? "not_started" : "live_provider_dimensions",
    live: live.live,
    declared_reported_cost: taskWorldDeclaredReportedCost(records.policy.max_reported_cost_usd),
  }
  const evaluation = await readTaskWorldAttemptEvaluation({
    projectRoot,
    store,
    policy: records.policy,
    claimed: records.claim !== null,
    attempt,
    baseFiles: journaled?.reservation.request.workspace.base_files ?? null,
    ineligibility:
      live.gate === "attempt_recorded" ? taskWorldLivePatchIneligibility(live, observation) : null,
    dockerEvidence: records.evidence,
    ...(liveObservationSession === undefined ? {} : { liveObservationSession }),
    ...(calibrations === undefined ? {} : { calibrations }),
    ...(verifiedAcceptance === undefined ? {} : { verifiedAcceptance }),
  })
  if (
    attempt.gate !== "attempt_recorded" &&
    evaluation.state.evaluation_reason === "evaluation_evidence_invalid"
  )
    return invalid()
  return {
    state: { ...attempt, ...evaluation.state },
    sealRead: evaluation.sealRead,
    dockerEvidence: records.evidence,
    observation,
  }
}

/** The result's delta from a live observation, cut to the path limit as a fixture delta is. */
function liveDelta(
  live: TaskWorldLiveAttemptRead,
  observation: TaskWorldPiLiveAttemptObservation | null,
): TaskWorldPiAttemptResult["delta"] {
  // A collected workspace whose delta is not derived yet shows none (evaluation derives it); a
  // recorded attempt without a collection never has one.
  if (observation === null)
    return live.gate === "attempt_recorded" && live.live.collection.state !== "accepted"
      ? { ...EMPTY_DELTA, status: "unavailable" }
      : EMPTY_DELTA
  const over = observation.changes.length > TASK_WORLD_RESULT_PATH_LIMIT
  return {
    status: over ? "unavailable" : observation.delta_status,
    scope: observation.scope,
    changed_paths: over ? [] : observation.changes.map((change) => change.path),
    scope_violations:
      observation.scope_violations.length > TASK_WORLD_RESULT_PATH_LIMIT
        ? observation.scope_violations.slice(0, 1)
        : [...observation.scope_violations],
  }
}
