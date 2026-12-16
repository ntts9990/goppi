import { lstatSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import type {
  TaskWorldAcceptanceCandidateV1,
  TaskWorldAcceptanceCandidateV2,
  TaskWorldAcceptanceSeal,
  TaskWorldAcceptanceStored,
  TaskWorldVerdictIntegrity,
} from "../../contracts/task-world-acceptance.js"
import {
  isTaskWorldPatchRefusal,
  sealTaskWorldAttemptAcceptance,
  sealTaskWorldAttemptAcceptanceV2,
  sealTaskWorldEvaluationNotRun,
  sealTaskWorldLivePatchRefusal,
  sealTaskWorldLivePatchSeal,
  sealTaskWorldPatchRefusal,
  sealTaskWorldPatchSeal,
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  type TaskWorldAcceptanceRunReason,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptAcceptanceV2,
  type TaskWorldAttemptEvaluationRefusal,
  type TaskWorldAttemptEvaluationResult,
  type TaskWorldEvaluationNotRun,
  type TaskWorldPatchSeal,
  type TaskWorldPatchSealOutcome,
  type TaskWorldPatchSealRefusalReason,
  TaskWorldPatchSealRefusalReasonSchema,
  taskWorldAttemptRawSha256,
  taskWorldIsolatedJudgeAttemptId,
  taskWorldPatchTooLarge,
  verifyTaskWorldAttemptEvaluationResult,
} from "../../contracts/task-world-attempt-evaluation.js"
import type {
  TaskWorldExecutionClaim,
  TaskWorldExecutionPolicy,
} from "../../contracts/task-world-execution.js"
import type {
  TaskWorldExecutionClaimV2,
  TaskWorldLiveExecutionPolicy,
} from "../../contracts/task-world-execution-v2.js"
import type { TaskWorldLiveAttempt } from "../../contracts/task-world-live-attempt.js"
import {
  TaskWorldTaskIdSchema,
  type TaskWorldTaskIntent,
  taskWorldAttemptEvaluable,
} from "../../contracts/task-world-task.js"
import {
  type DockerErrorCode,
  type TaskWorldBaseFile,
  type TaskWorldCalibrationObservation,
  type TaskWorldDockerExecutor,
  type TaskWorldDockerRequestV4,
  type TaskWorldDockerRequestV4Isolated,
  taskWorldBaseInventoryDigest,
  taskWorldPiGatewayCredentialNames,
  validateTaskWorldDockerRequestV4,
} from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import type { DockerPiLiveSnapshot } from "../../runtime/docker-pi-live-journal.js"
import {
  type DockerAttemptSnapshot,
  type DockerEvidenceRead,
  openDockerAttemptReader,
  type TaskWorldPiAttemptObservation,
  type TaskWorldPiFileChange,
  taskWorldPiAfterFiles,
} from "../../runtime/docker-store.js"
import { inspectTaskWorldPiControlsSource } from "../../runtime/docker-workspace-source.js"
import { openTaskWorldAcceptanceStore } from "../../runtime/task-world-acceptance-store.js"
import {
  openTaskWorldCalibrationStore,
  type VerifiedAcceptanceRead,
} from "../../runtime/task-world-calibration-store.js"
import {
  openTaskWorldExecutionStore,
  type TaskWorldExecutionStore,
  type TaskWorldExecutionStored,
  type TaskWorldExecutionStoredV2,
  type TaskWorldExternalSubmissionStored,
  type VerifiedPatchSealRead,
} from "../../runtime/task-world-execution-store.js"
import type { TaskWorldPiLiveAttemptObservation } from "../../runtime/task-world-pi-live-observation.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import {
  isEmptyTaskWorldDirectory,
  readTaskWorldWorkspaceFile,
  scanTaskWorldCollectedWorkspace,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../runtime/task-world-workspace-reader.js"
import {
  judgeTaskWorldAcceptanceRun,
  judgeTaskWorldExerciseRun,
  runTaskWorldAcceptanceTest,
  type TaskWorldAcceptanceOutput,
  taskWorldAcceptanceOutputFromEvidence,
  taskWorldAcceptanceRunUnobserved,
  taskWorldJudgeRunEvidence,
} from "./acceptance-run.js"
import {
  readTaskWorldAcceptanceState,
  taskWorldTaskVerdictIntegrity,
} from "./acceptance-service.js"
import {
  canonicalTaskWorldAttemptRoot,
  publishTaskWorldIsolatedTestInput,
  readTaskWorldSelectedBaseFiles,
  type TaskWorldAttemptCopyFile,
} from "./calibration-materialize.js"
import {
  readTaskWorldAcceptanceGenerations,
  readTaskWorldExecutionAttempt,
  readTaskWorldExecutionAttemptJournal,
  readTaskWorldExecutionAttemptWithAcceptance,
  type TaskWorldAcceptanceGeneration,
  type TaskWorldAttemptPolicy,
  type TaskWorldExecutionAttemptState,
  taskWorldAcceptanceGenerationIds,
  taskWorldAttemptAcceptanceFiles,
  taskWorldAttemptAcceptanceIds,
  taskWorldAttemptAcceptanceRequestBound,
  taskWorldAttemptEvaluationNextAction,
  taskWorldIsolatedAttemptRequestBound,
  taskWorldPiAttemptRoot,
} from "./execution-attempt.js"
import { taskWorldLivePatchIneligibility } from "./execution-attempt-live.js"
import { observeTaskWorldLiveAttempt } from "./execution-observation-live.js"
import { taskWorldPiBaseFiles } from "./execution-request.js"
import { taskWorldPiLiveAttemptRoot } from "./execution-request-live.js"
import { readTaskWorldTask } from "./task-service.js"

const RequestSchema = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    /** Evaluator-only root of the acceptance copy, apart from the project, source, task and Pi copy. */
    workspace_root: z.string().min(1),
    docker_executable: z.string().min(1).max(4_096).default("docker"),
  })
  .strict()
const LAST_GENERATION = TASK_WORLD_ACCEPTANCE_GENERATIONS - 1

export type TaskWorldAttemptEvaluationOptions = Readonly<{
  signal?: AbortSignal
  /**
   * @internal Admits an attempt whose gateway and relay ran the live pod's test profile, so tests
   * can exercise the live seal and acceptance path. Its seal still records it as no live evidence.
   * Production wiring never sets it.
   */
  testProfileEvidence?: "admitted"
  /** @internal Test replacement for the Docker acceptance executor; production wiring never sets it. */
  createExecutor?: (
    input: Readonly<{ projectRoot: string; workspaceRoot: string; dockerExecutable: string }>,
  ) => TaskWorldDockerExecutor
}>
// A stopped copy whose reread fails with these lost, replaced or linked an entry `60` had read.
const COPY_CHANGED_ERRORS: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"])
// A `.git` placeholder that fails with these is gone, replaced, or closed to the evaluator.
const GIT_PLACEHOLDER_CHANGED_ERRORS: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
])

/**
 * Seals the policy attempt's patch, then runs its sealed acceptance test on it. For a fixture
 * attempt sealing rereads the stopped attempt copy, the root `.git` placeholder, the Pi controls
 * and the task workspace; a changed copy, placeholder or controls is a recorded refusal. For a live
 * attempt it first derives the observation of the collected workspace, then rereads that copy and
 * the task workspace; a changed collected copy is a recorded refusal.
 * The test runs through the v4 owner calibration uses, on a separate evaluator-only copy of the
 * base files with the sealed bytes applied, under at most three `acc-` generations: one call
 * starts at most one new generation, only after a run whose start was not observed, and a
 * journaled generation is always resumed from its own request. It takes no grant as input and
 * consumes or extends none (only the stored grant record is read, to check the claim's binding),
 * never starts Pi or the gateway, contacts no provider, and writes neither the task workspace nor
 * the attempt copy. It returns a result and never rejects for an evaluation failure. An aborted
 * `signal` lets a seal in progress finish, reserves no new run and stops a started one through the
 * executor's own end, which records it: a run whose start was observed stays final.
 */
export async function evaluateTaskWorldPiAttempt(
  input: unknown,
  options: TaskWorldAttemptEvaluationOptions = {},
): Promise<TaskWorldAttemptEvaluationResult> {
  const request = RequestSchema.parse(input)
  const projectRoot = request.project_root
  const finish = async (
    refusals: readonly TaskWorldAttemptEvaluationRefusal[],
    executorCode: DockerErrorCode | null = null,
    verifiedAcceptance?: VerifiedAcceptanceRead,
  ) => {
    const acceptance =
      verifiedAcceptance === undefined
        ? await readTaskWorldAcceptanceState(projectRoot, request.task_id).catch(() => null)
        : null
    const state =
      verifiedAcceptance === undefined
        ? await readTaskWorldExecutionAttempt(projectRoot, request.task_id)
        : await readTaskWorldExecutionAttemptWithAcceptance(
            projectRoot,
            request.task_id,
            verifiedAcceptance,
          )
    const verdictIntegrity =
      verifiedAcceptance === undefined
        ? taskWorldTaskVerdictIntegrity(acceptance?.status.status ?? "profile_retired")
        : taskWorldTaskVerdictIntegrity(
            verifiedAcceptance.candidate.schema === "goppi.task_world_acceptance_candidate.v1"
              ? "profile_retired"
              : "controls_match_local_unverified",
          )
    return evaluationResult(request.task_id, refusals, executorCode, state, verdictIntegrity)
  }
  // 1. The policy (or external submission) and the current sealed test and calibration.
  // A task reserves its attempt under a fixture (v1), live (v3), or external submission, never more than one.
  let store: TaskWorldExecutionStore
  let stored: TaskWorldExecutionStored
  let live: TaskWorldExecutionStoredV2
  let external: TaskWorldExternalSubmissionStored
  try {
    store = await openTaskWorldExecutionStore(projectRoot, request.task_id)
    stored = await store.inspect()
    live = stored.policy === null ? await store.inspectV2() : NO_LIVE_RECORDS
    external =
      stored.policy === null && live.policy === null
        ? await store.inspectExternalSubmission()
        : NO_EXTERNAL_RECORDS
  } catch {
    return finish(["execution_evidence_invalid"])
  }
  const policy: TaskWorldAttemptPolicy | null = stored.policy ?? live.policy ?? external.submission
  const claim = stored.claim ?? live.claim
  if (policy === null) return finish(["policy_missing"])
  // A live attempt's delta is its observation of the collected workspace, derived once here.
  if (live.policy !== null)
    try {
      await observeTaskWorldLiveAttempt(projectRoot, request.task_id)
    } catch {
      return finish(["execution_evidence_invalid"])
    }
  // 2. A concluded, eligible attempt or external submission, as every surface classifies it.
  const executionRead = await readTaskWorldExecutionAttemptJournal(projectRoot, request.task_id)
  const state = executionRead.state
  if (state.gate === "execution_evidence_invalid") return finish(["execution_evidence_invalid"])
  if (state.gate !== "attempt_recorded") return finish(["attempt_not_recorded"])
  const expectedProvider =
    external.submission !== null
      ? "external_submission"
      : live.policy === null
        ? "fixture"
        : OPENAI_COMPATIBLE_PROVIDER
  if (state.provider !== expectedProvider) return finish(["provider_profile_not_enabled"])
  if (
    (external.submission === null && claim === null) ||
    state.patch_receipt === "unknown" ||
    state.evaluation_reason === "evaluation_evidence_invalid"
  )
    return finish(["evaluation_evidence_invalid"])
  // Only an internal test seam admits a test-profile attempt; every surface still reads it as no
  // live evidence, and its seal records that.
  const testProfileAdmitted =
    options.testProfileEvidence === "admitted" &&
    state.patch_receipt === "not_eligible" &&
    state.evaluation_reason === "test_profile_not_live_evidence"
  if (state.patch_receipt === "not_eligible" && !testProfileAdmitted) {
    const refused = TaskWorldPatchSealRefusalReasonSchema.safeParse(state.evaluation_reason)
    return finish([refused.success ? refused.data : "attempt_not_eligible"])
  }
  // A recorded acceptance run is final for this seal.
  if (!testProfileAdmitted && !taskWorldAttemptEvaluable(state.patch_receipt, state.acceptance_run))
    return finish([])
  // A retired test starts no new run, so nothing is sealed for one.
  if (state.evaluation_reason === "test_profile_retired") return finish(["test_profile_retired"])
  let inputs: SealInputs
  if (external.submission !== null && external.seal !== null) {
    let intent: TaskWorldTaskIntent | null
    try {
      intent = await readTaskIntent(projectRoot, request.task_id)
    } catch {
      return finish(["execution_evidence_invalid"])
    }
    if (intent === null) return finish(["execution_evidence_invalid"])
    inputs = {
      kind: "ready",
      seal: external.seal,
      baseFiles: taskWorldPiBaseFiles(intent),
      attemptRoot: null,
      intent,
    }
  } else if (live.policy === null || live.claim === null) {
    const evidence = executionRead.dockerEvidence
    const observation = executionRead.observation
    if (
      evidence === undefined ||
      evidence.kind !== "present" ||
      evidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
      observation === undefined ||
      observation === null ||
      !("workspace_identity" in observation)
    )
      return finish(["execution_evidence_invalid"])
    inputs = await fixtureSealInputs(
      projectRoot,
      request.task_id,
      store,
      state,
      stored,
      evidence as DockerEvidenceRead<DockerAttemptSnapshot>,
      observation as TaskWorldPiAttemptObservation,
      executionRead.sealRead,
    )
  } else {
    const evidence = executionRead.dockerEvidence
    const observation = executionRead.observation
    if (
      evidence === undefined ||
      evidence.kind !== "present" ||
      evidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v6" ||
      observation === undefined ||
      observation === null ||
      !("collected_workspace" in observation)
    )
      return finish(["execution_evidence_invalid"])
    inputs = await liveSealInputs(projectRoot, request.task_id, store, state, {
      policy: live.policy,
      claim: live.claim,
      testProfileAdmitted,
      dockerEvidence: evidence as DockerEvidenceRead<DockerPiLiveSnapshot>,
      observation: observation as TaskWorldPiLiveAttemptObservation,
      verifiedSeal: executionRead.sealRead,
    })
  }
  if (inputs.kind === "refused") return finish(inputs.refusals)
  const { seal, baseFiles, attemptRoot, intent } = inputs

  // The acceptance copy holds the task's selected base bytes with the sealed bytes applied.
  const files = taskWorldAttemptAcceptanceFiles(baseFiles, seal)
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  if (taskWorldBaseInventoryDigest(taskWorldPiBaseFiles(intent)) !== seal.base_inventory_digest)
    return finish(["evaluation_evidence_invalid"])
  let root: string
  try {
    root = canonicalTaskWorldAttemptRoot(request.workspace_root, [
      projectRoot,
      intent.repository_path,
      intent.workspace_path,
      ...(attemptRoot === null ? [] : [attemptRoot]),
    ])
  } catch {
    return finish(["evaluation_root_invalid"])
  }
  let acceptance: TaskWorldAcceptanceStored
  try {
    acceptance = await (
      await openTaskWorldAcceptanceStore(projectRoot, policy.task_id, policy.test_id)
    ).inspect()
  } catch {
    return finish(["evaluation_inputs_unavailable"])
  }
  const candidate = acceptance.candidate
  const testSeal = acceptance.seal
  if (
    candidate === null ||
    testSeal === null ||
    candidate.content_digest !== policy.acceptance_candidate_digest ||
    testSeal.content_digest !== policy.acceptance_seal_digest
  )
    return finish(["execution_evidence_invalid"])
  let generations: readonly TaskWorldAcceptanceGeneration[]
  try {
    generations = await readTaskWorldAcceptanceGenerations(
      await openDockerAttemptReader(projectRoot),
      policy,
      seal,
      candidate,
      inventoryDigest,
    )
  } catch {
    return finish(["evaluation_evidence_invalid"])
  }
  const run =
    candidate.schema === "goppi.task_world_acceptance_candidate.v2"
      ? await evaluateIsolatedAttempt({
          projectRoot,
          root,
          dockerExecutable: request.docker_executable,
          policy,
          seal,
          intent,
          files,
          inventoryDigest,
          candidate,
          testSeal,
          generations,
          recordNotRun: (note) => store.recordEvaluationNotRun(note),
          ...(options.createExecutor === undefined
            ? {}
            : { createExecutor: options.createExecutor }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      : await resumeRetiredAttempt({
          projectRoot,
          root,
          dockerExecutable: request.docker_executable,
          policy,
          seal,
          files,
          inventoryDigest,
          candidate,
          generations,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
  return finish(run.refusals, run.executorCode, run.verifiedAcceptance)
}

/**
 * What one call returns. `executorCode` names only a run this call could not conclude: a call that
 * records a run returns what any later call reads from that record, so it is null there.
 */
type AcceptanceCallOutcome = Readonly<{
  refusals: readonly TaskWorldAttemptEvaluationRefusal[]
  executorCode: DockerErrorCode | null
  /** False when the executor refused the run before it reserved the run's journal. */
  journaled?: boolean
  /** Exact post-publication read, consumed by the enclosing evaluation operation. */
  verifiedAcceptance?: VerifiedAcceptanceRead
}>

/** The record fields every acceptance record of this seal shares, whichever profile ran. */
function acceptanceRecordFields(policy: TaskWorldAttemptPolicy, seal: TaskWorldPatchSeal) {
  return {
    task_id: policy.task_id,
    test_id: policy.test_id,
    policy_attempt_id: policy.attempt_id,
    patch_seal_digest: seal.content_digest,
    acceptance_candidate_digest: policy.acceptance_candidate_digest,
    acceptance_seal_digest: policy.acceptance_seal_digest,
    calibration_result_digest: policy.calibration_result_digest,
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    producer_authenticity: "project_local_not_established",
  } as const
}

/**
 * The isolated-judge acceptance of a sealed patch. A generation runs the exercise on the acceptance
 * copy; an exercise that established an observation hands it to the judge in a separate container,
 * created after the exercise's is removed, and only the judge's output yields the verdict. An
 * exercise whose start was not observed starts the next generation, at most three; a judge whose
 * start was not observed is tried again on the same observation, at most three times. Any other
 * concluded run is final, so neither candidate code nor a judge is run again to pick a verdict.
 */
async function evaluateIsolatedAttempt(
  input: Readonly<{
    projectRoot: string
    root: string
    dockerExecutable: string
    policy: TaskWorldAttemptPolicy
    seal: TaskWorldPatchSeal
    intent: TaskWorldTaskIntent
    files: readonly TaskWorldBaseFile[]
    inventoryDigest: string
    candidate: TaskWorldAcceptanceCandidateV2
    testSeal: TaskWorldAcceptanceSeal
    generations: readonly TaskWorldAcceptanceGeneration[]
    /** Durably names why a refused new generation has no run, for the stored result. */
    recordNotRun: (note: TaskWorldEvaluationNotRun) => Promise<void>
    createExecutor?: TaskWorldAttemptEvaluationOptions["createExecutor"]
    signal?: AbortSignal
  }>,
): Promise<AcceptanceCallOutcome> {
  const { candidate, generations, policy, projectRoot, root, seal } = input
  const ids = taskWorldAcceptanceGenerationIds(policy, seal, candidate)
  const fields = {
    schema: "goppi.task_world_attempt_acceptance.v2",
    ...acceptanceRecordFields(policy, seal),
    verdict_integrity: "candidate_code_outside_judge_container",
  } as const
  const done = (refusals: readonly TaskWorldAttemptEvaluationRefusal[]) => ({
    refusals,
    executorCode: null,
  })
  // A patch that removes every file is a deterministic apply failure, recorded without a run.
  if (input.files.length === 0) {
    if (generations.length > 0) return done(["evaluation_evidence_invalid"])
    return publishAttemptAcceptance(projectRoot, policy, () =>
      sealTaskWorldAttemptAcceptanceV2({
        ...fields,
        generation: 0,
        attempt_id: ids[0],
        judge_try: null,
        exercise: null,
        observation_inventory_digest: null,
        judge: null,
        verdict: "unknown",
        evidence_state: "not_run",
        reason_code: "apply_no_files",
        apply_status: "apply_failed",
      }),
    )
  }
  const executor = (input.createExecutor ?? createLocalDockerExecutor)({
    projectRoot,
    workspaceRoot: root,
    dockerExecutable: input.dockerExecutable,
  })
  const latest = generations.at(-1)
  const startsNew =
    latest === undefined || (latest.state === "unobserved" && latest.generation < LAST_GENERATION)
  const generation =
    latest === undefined ? 0 : startsNew ? latest.generation + 1 : latest.generation
  const exerciseId = ids[generation]
  if (exerciseId === undefined) return done(["evaluation_evidence_invalid"])
  const exercise = await isolatedPhaseRequest({
    root,
    phase: "exercise",
    attemptId: exerciseId,
    journal: startsNew ? null : (latest?.journal ?? null),
    publish: () =>
      publishTaskWorldIsolatedTestInput({
        workspaceRoot: root,
        attemptId: exerciseId,
        taskId: policy.task_id,
        candidate,
        seal: input.testSeal,
        files: sealedTaskWorldFiles(readTaskWorldSelectedBaseFiles(input.intent), seal),
        operation: "task_world_attempt_acceptance",
        phase: "exercise",
        controlId: "attempt_patch",
        injectionPaths: [],
      }),
    bound: (request) =>
      taskWorldIsolatedAttemptRequestBound(
        request,
        policy,
        candidate,
        "exercise",
        exerciseId,
        input.inventoryDigest,
      ),
  })
  if ("refusals" in exercise) return exercise
  const exerciseRun = await runAcceptancePhase(
    projectRoot,
    executor,
    exercise.request,
    input.signal,
  )
  if ("refusals" in exerciseRun) {
    // The executor refused a new generation before its journal, so no journal shows it: the stored
    // result names why the sealed patch has no run yet, until a later call reserves it. A failed
    // write is returned as a refusal because the result cannot be stored honestly.
    if (startsNew && exerciseRun.journaled === false && exerciseRun.executorCode !== null) {
      try {
        await input.recordNotRun(
          sealTaskWorldEvaluationNotRun({
            schema: "goppi.task_world_evaluation_not_run.v1",
            task_id: policy.task_id,
            test_id: policy.test_id,
            policy_attempt_id: policy.attempt_id,
            patch_seal_digest: seal.content_digest,
            acceptance_candidate_digest: policy.acceptance_candidate_digest,
            generation,
            attempt_id: exerciseId,
            reason_code: exerciseRun.executorCode.toLowerCase(),
          }),
        )
      } catch {
        return {
          refusals: ["evaluation_record_unavailable"],
          executorCode: exerciseRun.executorCode,
        }
      }
    }
    return exerciseRun
  }
  // A run whose start was not observed is not a verdict; the next call may start another.
  if (exerciseRun.unobserved && generation < LAST_GENERATION)
    return { refusals: [], executorCode: exerciseRun.executorCode }
  const judgedExercise = judgeTaskWorldExerciseRun({
    request: exercise.request,
    requestDigest: exercise.requestDigest,
    execution: exerciseRun.execution,
    journal: exerciseRun.journal,
    output: exerciseRun.output,
    recordsProtocol: false,
  })
  const record = (
    rest: Pick<
      TaskWorldAttemptAcceptanceV2,
      | "judge_try"
      | "observation_inventory_digest"
      | "judge"
      | "verdict"
      | "evidence_state"
      | "reason_code"
    >,
  ) =>
    publishAttemptAcceptance(projectRoot, policy, () =>
      sealTaskWorldAttemptAcceptanceV2({
        ...fields,
        generation,
        attempt_id: exerciseId,
        exercise: judgedExercise.evidence,
        ...rest,
        apply_status: "applied",
      }),
    )
  const withoutJudge = async (reasonCode: TaskWorldAcceptanceRunReason) =>
    record({
      judge_try: null,
      observation_inventory_digest: null,
      judge: null,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: reasonCode,
    })
  // Any other concluded exercise is final, even without output: the candidate code may have run.
  if (exerciseRun.unobserved) return withoutJudge("evaluation_attempts_exhausted")
  if (judgedExercise.kind === "unknown") return withoutJudge(judgedExercise.reasonCode)
  const observation = judgedExercise.observationInventoryDigest
  const judges = startsNew ? [] : (generations[generation]?.judges ?? [])
  const lastJudge = judges.at(-1)
  const judgeStartsNew =
    lastJudge === undefined ||
    (lastJudge.state === "unobserved" && lastJudge.judge_try < TASK_WORLD_JUDGE_TRIES - 1)
  const judgeTry =
    lastJudge === undefined ? 0 : judgeStartsNew ? lastJudge.judge_try + 1 : lastJudge.judge_try
  const judgeId = taskWorldIsolatedJudgeAttemptId(exerciseId, judgeTry)
  const judge = await isolatedPhaseRequest({
    root,
    phase: "judge",
    attemptId: judgeId,
    journal: judgeStartsNew ? null : (lastJudge?.journal ?? null),
    publish: () =>
      publishTaskWorldIsolatedTestInput({
        workspaceRoot: root,
        attemptId: judgeId,
        taskId: policy.task_id,
        candidate,
        seal: input.testSeal,
        files: judgedExercise.files,
        operation: "task_world_attempt_acceptance",
        phase: "judge",
        controlId: "attempt_patch",
        injectionPaths: [],
      }),
    bound: (request) =>
      taskWorldIsolatedAttemptRequestBound(
        request,
        policy,
        candidate,
        "judge",
        judgeId,
        observation,
      ),
  })
  if ("refusals" in judge) return judge
  const judgeRun = await runAcceptancePhase(projectRoot, executor, judge.request, input.signal)
  if ("refusals" in judgeRun) return judgeRun
  // A judge whose start was not observed judged nothing; the next call tries again.
  if (judgeRun.unobserved && judgeTry < TASK_WORLD_JUDGE_TRIES - 1)
    return { refusals: [], executorCode: judgeRun.executorCode }
  const judgment = judgeTaskWorldAcceptanceRun({
    inventoryDigest: observation,
    execution: judgeRun.execution,
    journal: judgeRun.journal,
    output: judgeRun.output,
  })
  return record({
    judge_try: judgeTry,
    observation_inventory_digest: observation,
    judge: taskWorldJudgeRunEvidence({
      request: judge.request,
      requestDigest: judge.requestDigest,
      journal: judgeRun.journal,
      judgment,
    }),
    ...(judgeRun.unobserved
      ? {
          verdict: "unknown",
          evidence_state: "operational_unknown",
          reason_code: "evaluation_attempts_exhausted",
        }
      : {
          verdict: judgment.verdict,
          evidence_state: judgment.evidence_state,
          reason_code: judgment.reason_code,
        }),
  })
}

/**
 * One phase's request: a journaled one is resumed from its own request and keeps the root it was
 * reserved with; otherwise a new input is published. Either must be this seal's run of the phase.
 */
async function isolatedPhaseRequest(
  input: Readonly<{
    root: string
    phase: "exercise" | "judge"
    attemptId: string
    journal: DockerAttemptSnapshot | null
    publish: () => TaskWorldDockerRequestV4
    bound: (request: TaskWorldDockerRequestV4) => boolean
  }>,
): Promise<
  | Readonly<{ request: TaskWorldDockerRequestV4Isolated; requestDigest: string }>
  | AcceptanceCallOutcome
> {
  let request: TaskWorldDockerRequestV4
  if (input.journal === null)
    try {
      request = input.publish()
    } catch {
      return { refusals: ["evaluation_inputs_unavailable"], executorCode: null }
    }
  else {
    const journaled = input.journal.reservation
    if (journaled.schema !== "goppi.docker_attempt_reservation.v4")
      return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
    if (
      journaled.request.workspace.canonical_path !== join(input.root, input.attemptId, "workspace")
    )
      return { refusals: ["evaluation_root_invalid"], executorCode: null }
    request = journaled.request
  }
  const validated = validateTaskWorldDockerRequestV4(request)
  if (
    !validated.ok ||
    validated.request.profile !== "node_esm_isolated_judge.v1" ||
    validated.request.phase !== input.phase ||
    !input.bound(validated.request)
  )
    return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
  return { request: validated.request, requestDigest: validated.requestDigest }
}

/**
 * Runs or resumes one v4 run, a phase or a retired-profile run, until the shared rule concludes
 * it, then reads its vouched output; a read that may clear is retried by the next call.
 */
async function runAcceptancePhase(
  projectRoot: string,
  executor: TaskWorldDockerExecutor,
  request: TaskWorldDockerRequestV4,
  signal: AbortSignal | undefined,
): Promise<
  | Readonly<{
      execution: TaskWorldCalibrationObservation
      journal: DockerAttemptSnapshot
      output: TaskWorldAcceptanceOutput
      unobserved: boolean
      executorCode: DockerErrorCode | null
    }>
  | AcceptanceCallOutcome
> {
  let run: Awaited<ReturnType<typeof runTaskWorldAcceptanceTest>>
  try {
    run = await runTaskWorldAcceptanceTest({
      executor,
      projectRoot,
      request,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch {
    return { refusals: ["evaluation_record_unavailable"], executorCode: null }
  }
  const executorCode = run.execution.kind === "unavailable" ? run.execution.code : null
  // Until the shared rule concludes it the run is in progress and nothing is recorded.
  if (run.concluded === null) return { refusals: [], executorCode, journaled: run.journaled }
  const { journal, evidence } = run.concluded
  let output: TaskWorldAcceptanceOutput
  try {
    output = taskWorldAcceptanceOutputFromEvidence(evidence)
  } catch {
    return { refusals: ["evaluation_record_unavailable"], executorCode: null }
  }
  return {
    execution: run.execution,
    journal,
    output,
    unobserved: await taskWorldAcceptanceRunUnobserved(journal, async () => output),
    executorCode,
  }
}

/**
 * The retired profile: its test may share a process with candidate code, so no new run starts. A
 * generation journaled before the profile was retired is resumed and judged from its own request
 * under its own rules and records `candidate_code_shares_test_process`, so it still concludes.
 */
async function resumeRetiredAttempt(
  input: Readonly<{
    projectRoot: string
    root: string
    dockerExecutable: string
    policy: TaskWorldAttemptPolicy
    seal: TaskWorldPatchSeal
    files: readonly TaskWorldBaseFile[]
    inventoryDigest: string
    candidate: TaskWorldAcceptanceCandidateV1
    generations: readonly TaskWorldAcceptanceGeneration[]
    signal?: AbortSignal
  }>,
): Promise<AcceptanceCallOutcome> {
  const { candidate, generations, policy, projectRoot, root, seal } = input
  const attemptIds = taskWorldAttemptAcceptanceIds(policy, seal)
  const latest = generations.at(-1)
  const startsNew =
    latest === undefined || (latest.state === "unobserved" && latest.generation < LAST_GENERATION)
  if (input.files.length === 0 || startsNew || latest === undefined)
    return { refusals: ["test_profile_retired"], executorCode: null }
  const generation = latest.generation
  const attemptId = attemptIds[generation]
  if (attemptId === undefined)
    return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
  const journaled = latest.journal.reservation
  if (journaled.schema !== "goppi.docker_attempt_reservation.v4")
    return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
  // The one journaled attempt keeps the root it was reserved with.
  if (journaled.request.workspace.canonical_path !== join(root, attemptId, "workspace"))
    return { refusals: ["evaluation_root_invalid"], executorCode: null }
  const dockerRequest = journaled.request
  const validated = validateTaskWorldDockerRequestV4(dockerRequest)
  if (
    !validated.ok ||
    !taskWorldAttemptAcceptanceRequestBound(dockerRequest, policy, candidate, input.inventoryDigest)
  )
    return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
  const run = await runAcceptancePhase(
    projectRoot,
    createLocalDockerExecutor({
      projectRoot,
      workspaceRoot: root,
      dockerExecutable: input.dockerExecutable,
    }),
    dockerRequest,
    input.signal,
  )
  if ("refusals" in run) return run
  const { execution, executorCode, journal, output, unobserved } = run
  // An unobserved start would need a new generation, which the retired profile never starts.
  if (unobserved && generation < LAST_GENERATION)
    return { refusals: ["test_profile_retired"], executorCode }
  // Any other concluded run is final, even without output: the candidate code may have run.
  const judgment = judgeTaskWorldAcceptanceRun({
    inventoryDigest: dockerRequest.workspace.inventory_digest,
    execution,
    journal,
    output,
  })
  return publishAttemptAcceptance(projectRoot, policy, () =>
    sealTaskWorldAttemptAcceptance({
      schema: "goppi.task_world_attempt_acceptance.v1",
      ...acceptanceRecordFields(policy, seal),
      verdict_integrity: "candidate_code_shares_test_process",
      generation,
      attempt_id: attemptId,
      request_digest: validated.requestDigest,
      workspace_inventory_digest: dockerRequest.workspace.inventory_digest,
      loader_source_sha256: taskWorldAttemptRawSha256(dockerRequest.argv[2]),
      termination_reason: journal.receipt?.termination_reason ?? null,
      exit_code: journal.receipt?.exit_code ?? null,
      ...judgment,
      ...(unobserved
        ? {
            verdict: "unknown",
            evidence_state: "operational_unknown",
            reason_code: "evaluation_attempts_exhausted",
          }
        : {}),
      apply_status: "applied",
    }),
  )
}

type SealInputs =
  | Readonly<{
      kind: "ready"
      seal: TaskWorldPatchSeal
      /** The journaled request's base roster, which the acceptance copy starts from. */
      baseFiles: readonly TaskWorldBaseFile[]
      attemptRoot: string | null
      intent: TaskWorldTaskIntent
    }>
  | Readonly<{ kind: "refused"; refusals: readonly TaskWorldAttemptEvaluationRefusal[] }>

const NO_LIVE_RECORDS: TaskWorldExecutionStoredV2 = Object.freeze({
  policy: null,
  grant: null,
  claim: null,
})

const NO_EXTERNAL_RECORDS: TaskWorldExternalSubmissionStored = Object.freeze({
  submission: null,
  seal: null,
})

/**
 * A fixture attempt's v5 journal, `60` observation and the task intent, then its stored seal or a
 * new one from the stopped attempt copy.
 */
async function fixtureSealInputs(
  projectRoot: string,
  taskId: string,
  store: TaskWorldExecutionStore,
  state: TaskWorldExecutionAttemptState,
  stored: TaskWorldExecutionStored,
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
  observation: TaskWorldPiAttemptObservation,
  verifiedSeal: VerifiedPatchSealRead | null,
): Promise<SealInputs> {
  const refused = (refusal: TaskWorldAttemptEvaluationRefusal): SealInputs => ({
    kind: "refused",
    refusals: [refusal],
  })
  const { policy, claim } = stored
  if (policy === null || claim === null) return refused("evaluation_evidence_invalid")
  if (state.patch_receipt === "sealed") {
    const verified = verifiedSeal
    if (
      verified === null ||
      verified.outcome.schema !== "goppi.task_world_patch_seal.v1" ||
      verified.docker.kind !== "present" ||
      verified.docker.attempt_id !== policy.attempt_id ||
      verified.records.policy?.content_digest !== policy.content_digest ||
      verified.records.claim?.content_digest !== claim.content_digest ||
      verified.docker.value.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
      verified.observation === null
    )
      return refused("evaluation_evidence_invalid")
    const reservation = verified.docker.value.reservation
    const attemptRoot = taskWorldPiAttemptRoot(reservation.request)
    if (attemptRoot === null) return refused("execution_evidence_invalid")
    return {
      kind: "ready",
      seal: verified.outcome,
      baseFiles: reservation.request.workspace.base_files,
      attemptRoot,
      intent: verified.binding.task.intent,
    }
  }
  const snapshot = evidence.kind === "present" ? evidence.value : null
  let intent: TaskWorldTaskIntent | null
  try {
    intent = await readTaskIntent(projectRoot, taskId)
  } catch {
    return refused("execution_evidence_invalid")
  }
  const reservation = snapshot?.reservation
  if (
    snapshot === null ||
    reservation?.schema !== "goppi.docker_attempt_reservation.v5" ||
    observation === null ||
    intent === null
  )
    return refused("execution_evidence_invalid")
  // A fixture profile's gateway holds no credential; one that held a provider credential is a
  // live attempt, which only the live path seals.
  if (taskWorldPiGatewayCredentialNames(reservation.request.profile)?.length !== 0)
    return refused("provider_profile_not_enabled")
  const attemptRoot = taskWorldPiAttemptRoot(reservation.request)
  if (attemptRoot === null) return refused("execution_evidence_invalid")
  const ready = (seal: TaskWorldPatchSeal): SealInputs => ({
    kind: "ready",
    seal,
    baseFiles: reservation.request.workspace.base_files,
    attemptRoot,
    intent,
  })
  const sealed = await sealTaskWorldAttemptPatch({
    projectRoot,
    store,
    policy,
    claim,
    snapshot,
    observation,
    attemptRoot,
  })
  return typeof sealed === "string" ? refused(sealed) : ready(sealed)
}

/**
 * A live attempt's v6 journal, its observation of the collected workspace and the task intent,
 * then its stored live seal or a new one from the collected copy. The collected copy holds only
 * what the candidate left in the volume: the candidate never held the provider key, and the
 * gateway withheld any response its Q5 scan matched, so an eligible attempt's patch was produced
 * without the key in reach.
 */
async function liveSealInputs(
  projectRoot: string,
  taskId: string,
  store: TaskWorldExecutionStore,
  state: TaskWorldExecutionAttemptState,
  records: Readonly<{
    policy: TaskWorldLiveExecutionPolicy
    claim: TaskWorldExecutionClaimV2
    testProfileAdmitted: boolean
    dockerEvidence: DockerEvidenceRead<DockerPiLiveSnapshot>
    observation: TaskWorldPiLiveAttemptObservation | null
    verifiedSeal: VerifiedPatchSealRead | null
  }>,
): Promise<SealInputs> {
  const refused = (refusal: TaskWorldAttemptEvaluationRefusal): SealInputs => ({
    kind: "refused",
    refusals: [refusal],
  })
  if (state.patch_receipt === "sealed") {
    const verified = records.verifiedSeal
    if (
      verified === null ||
      verified.outcome.schema !== "goppi.task_world_patch_seal.v2" ||
      verified.docker.kind !== "present" ||
      verified.docker.attempt_id !== records.policy.attempt_id ||
      verified.records.policy?.content_digest !== records.policy.content_digest ||
      verified.records.claim?.content_digest !== records.claim.content_digest ||
      verified.docker.value.reservation.schema !== "goppi.docker_attempt_reservation.v6" ||
      verified.observation === null
    )
      return refused("evaluation_evidence_invalid")
    const attemptRoot = taskWorldPiLiveAttemptRoot(verified.docker.value.reservation.request)
    if (attemptRoot === null) return refused("execution_evidence_invalid")
    return {
      kind: "ready",
      seal: verified.outcome,
      baseFiles: verified.docker.value.reservation.request.workspace.base_files,
      attemptRoot,
      intent: verified.binding.task.intent,
    }
  }
  const snapshot = records.dockerEvidence.kind === "present" ? records.dockerEvidence.value : null
  const observation = records.observation
  let intent: TaskWorldTaskIntent | null
  try {
    intent = await readTaskIntent(projectRoot, taskId)
  } catch {
    return refused("execution_evidence_invalid")
  }
  if (snapshot === null || intent === null) return refused("execution_evidence_invalid")
  const attemptRoot = taskWorldPiLiveAttemptRoot(snapshot.reservation.request)
  if (attemptRoot === null) return refused("execution_evidence_invalid")
  // The admitted test profile still passes every other live rule.
  if (
    records.testProfileAdmitted &&
    state.live !== undefined &&
    taskWorldLivePatchIneligibility(
      { ...state, live: state.live },
      observation,
      "test_profile_admitted",
    ) !== null
  )
    return refused("attempt_not_eligible")
  const ready = (seal: TaskWorldPatchSeal): SealInputs => ({
    kind: "ready",
    seal,
    baseFiles: snapshot.reservation.request.workspace.base_files,
    attemptRoot,
    intent,
  })
  if (state.live === undefined) return refused("execution_evidence_invalid")
  // The collected copy could not be scanned now; a later evaluation derives the delta again.
  if (observation === null) return refused("patch_seal_unavailable")
  const sealed = await sealTaskWorldLiveAttemptPatch({
    projectRoot,
    store,
    policy: records.policy,
    claim: records.claim,
    snapshot,
    observation,
    attemptRoot,
    evidence: state.live.evidence,
  })
  return typeof sealed === "string" ? refused(sealed) : ready(sealed)
}

/**
 * Seals a live attempt's patch from its collected workspace, which must still hold exactly the
 * live observation's after states; one observed to differ is a recorded refusal. A task workspace
 * that changed can be repaired, and a read that failed now may be retried, so neither is recorded.
 */
async function sealTaskWorldLiveAttemptPatch(
  input: Readonly<{
    projectRoot: string
    store: TaskWorldExecutionStore
    policy: TaskWorldLiveExecutionPolicy
    claim: TaskWorldExecutionClaimV2
    snapshot: DockerPiLiveSnapshot
    observation: TaskWorldPiLiveAttemptObservation
    attemptRoot: string
    evidence: TaskWorldLiveAttempt["evidence"]
  }>,
): Promise<TaskWorldPatchSeal | TaskWorldAttemptEvaluationRefusal> {
  const { snapshot, observation, store } = input
  const receipt = snapshot.receipt
  const collected = snapshot.journal.collected
  if (
    receipt === null ||
    collected?.status !== "accepted" ||
    (input.evidence !== "live" && input.evidence !== "test_profile_not_live_evidence")
  )
    return "execution_evidence_invalid"
  const evidence = input.evidence
  const binding = {
    task_id: input.policy.task_id,
    attempt_id: input.policy.attempt_id,
    policy_digest: input.policy.content_digest,
    claim_digest: input.claim.content_digest,
    request_digest: snapshot.reservation.request_digest,
    receipt_digest: receipt.content_digest,
    observation_digest: observation.content_digest,
    base_inventory_digest: snapshot.reservation.request.workspace.base_inventory_digest,
    writer_exclusivity: "same_user_not_excluded",
    producer_authenticity: "project_local_not_established",
  } as const
  if (taskWorldPatchTooLarge(observation.changes)) return "patch_too_large"
  const changes = readSealedChanges(
    join(input.attemptRoot, collected.destination_leaf),
    snapshot.reservation.request.workspace.base_files,
    observation.changes,
    scanTaskWorldCollectedWorkspace,
  )
  if (changes === "changed")
    return settleSealOutcome(store, () =>
      sealTaskWorldLivePatchRefusal({
        schema: "goppi.task_world_patch_refusal.v2",
        ...binding,
        reason: "collected_workspace_changed",
      }),
    )
  if (changes === "unreadable") return "patch_seal_unavailable"
  const task = await readTaskWorldTask(input.projectRoot, input.policy.task_id, true).catch(
    () => null,
  )
  if (task?.workspace_integrity !== "matches_record") return "task_workspace_changed"
  return settleSealOutcome(store, () =>
    sealTaskWorldLivePatchSeal({
      schema: "goppi.task_world_patch_seal.v2",
      ...binding,
      termination_reason: receipt.termination_reason,
      exit_code: receipt.exit_code,
      changes,
      collected_workspace: "matches_observation",
      task_workspace: "matches_record",
      provider_turn: "complete",
      program_evidence: evidence,
      producer: "pi_process_live_provider",
      attribution: "unattributed",
    }),
  )
}

/**
 * Sealing steps 3-7 in order, after the size cap from `60`. A copy, `.git` placeholder or controls
 * observed to differ is a deterministic refusal, recorded as the attempt's one sealing outcome; a
 * changed task workspace can be repaired, and an input that could not be read now (an access or
 * I/O failure, the reread's time cap, or a file that changed while it was read) may be read again,
 * so neither is recorded. A candidate that leaves enough empty directories to push the reread near
 * its time cap can keep sealing retryable; it never seals or accepts that way (E4a reviews the
 * eligibility headroom). Same-user writers are not excluded between these reads.
 */
async function sealTaskWorldAttemptPatch(
  input: Readonly<{
    projectRoot: string
    store: TaskWorldExecutionStore
    policy: TaskWorldExecutionPolicy
    claim: TaskWorldExecutionClaim
    snapshot: DockerAttemptSnapshot
    observation: TaskWorldPiAttemptObservation
    attemptRoot: string
  }>,
): Promise<TaskWorldPatchSeal | TaskWorldAttemptEvaluationRefusal> {
  const { snapshot, observation, store } = input
  const reservation = snapshot.reservation
  const receipt = snapshot.receipt
  if (reservation.schema !== "goppi.docker_attempt_reservation.v5" || receipt === null)
    return "execution_evidence_invalid"
  const binding = {
    task_id: input.policy.task_id,
    attempt_id: input.policy.attempt_id,
    policy_digest: input.policy.content_digest,
    claim_digest: input.claim.content_digest,
    request_digest: reservation.request_digest,
    receipt_digest: receipt.content_digest,
    observation_digest: observation.content_digest,
    base_inventory_digest: reservation.request.workspace.base_inventory_digest,
    writer_exclusivity: "same_user_not_excluded",
    producer_authenticity: "project_local_not_established",
  } as const
  const refuse = async (reason: TaskWorldPatchSealRefusalReason) =>
    settleSealOutcome(store, () =>
      sealTaskWorldPatchRefusal({
        schema: "goppi.task_world_patch_refusal.v1",
        ...binding,
        reason,
      }),
    )
  // The classification refuses this first; it is checked again before any byte is read.
  if (taskWorldPatchTooLarge(observation.changes)) return "patch_too_large"
  const workspace = reservation.request.workspace.canonical_path
  const changes = readSealedChanges(
    workspace,
    reservation.request.workspace.base_files,
    observation.changes,
  )
  if (changes === "changed") return refuse("attempt_copy_changed")
  if (changes === "unreadable") return "patch_seal_unavailable"
  const git = gitPlaceholderState(join(workspace, ".git"))
  if (git === "changed") return refuse("unexpected_git_entry")
  if (git === "unreadable") return "patch_seal_unavailable"
  // L12: the controls may have been changed and restored while the candidate ran; that is unseen.
  const controls = await inspectTaskWorldPiControlsSource(input.attemptRoot, reservation.request)
  if (controls === "changed") return refuse("controls_changed")
  if (controls === "unreadable") return "patch_seal_unavailable"
  const task = await readTaskWorldTask(input.projectRoot, input.policy.task_id, true).catch(
    () => null,
  )
  if (task?.workspace_integrity !== "matches_record") return "task_workspace_changed"
  return settleSealOutcome(store, () =>
    sealTaskWorldPatchSeal({
      schema: "goppi.task_world_patch_seal.v1",
      ...binding,
      termination_reason: receipt.termination_reason,
      exit_code: receipt.exit_code,
      changes,
      attempt_copy: "matches_observation",
      controls: "matches_request",
      git_entry: "absent",
      task_workspace: "matches_record",
      producer: "pi_process_fixture_provider",
      attribution: "unattributed",
    }),
  )
}

/**
 * Publishes the attempt's one sealing outcome. A concurrent evaluation that recorded an outcome
 * first wins, whether its seal or its refusal; a failure with none stored is a retryable refusal.
 */
async function settleSealOutcome(
  store: TaskWorldExecutionStore,
  build: () => TaskWorldPatchSealOutcome,
): Promise<TaskWorldPatchSeal | TaskWorldAttemptEvaluationRefusal> {
  let outcome: TaskWorldPatchSealOutcome
  try {
    outcome = build()
  } catch {
    return "evaluation_evidence_invalid"
  }
  let settled: TaskWorldPatchSealOutcome | null = outcome
  try {
    settled = (await store.publishPatchSealVerified(outcome)).read.outcome
  } catch {
    settled = (await store.readPatchSeal().catch(() => null))?.outcome ?? null
  }
  if (settled === null) return "patch_seal_unavailable"
  return isTaskWorldPatchRefusal(settled) ? settled.reason : settled
}

/**
 * The stopped copy's added and modified bytes with the observed change states, read through the
 * scan's stable descriptor read. `changed`: the copy no longer holds exactly the observed after
 * states, holds an entry, a size or a count the scan never admits, or lost, replaced or linked an
 * entry. `unreadable`: an access or I/O failure, the scan's time cap, or an entry that changed
 * between two stats of one read left it unknown, and a later read may succeed.
 */
function readSealedChanges(
  workspace: string,
  base: Parameters<typeof taskWorldPiAfterFiles>[0],
  observed: readonly TaskWorldPiFileChange[],
  scan: typeof scanTaskWorldWorkspace = scanTaskWorldWorkspace,
): TaskWorldPatchSeal["changes"][number][] | "changed" | "unreadable" {
  try {
    if (
      canonicalJson(scan(workspace).files) !== canonicalJson(taskWorldPiAfterFiles(base, observed))
    )
      return "changed"
    const changes: TaskWorldPatchSeal["changes"][number][] = []
    for (const change of observed) {
      if (change.after === null) {
        changes.push({ ...change, after_base64: null })
        continue
      }
      const bytes = readTaskWorldWorkspaceFile(workspace, change.path)
      if (
        bytes.length !== change.after.size_bytes ||
        taskWorldAttemptRawSha256(bytes) !== change.after.sha256
      )
        return "changed"
      changes.push({ ...change, after_base64: bytes.toString("base64") })
    }
    return changes
  } catch (cause) {
    if (!(cause instanceof TaskWorldWorkspaceReadError)) return "unreadable"
    return cause.failure === "refused" ||
      (cause.failure === "system" && COPY_CHANGED_ERRORS.has(cause.errno ?? ""))
      ? "changed"
      : "unreadable"
  }
}

/**
 * The root `.git` placeholder is still the empty directory the evaluator made, owned by this
 * process's effective user, or `changed`: filled, replaced, given to another owner, or closed to
 * this user. The candidate controls it and `60` never reads it, so a placeholder this user cannot
 * open is a change; only another failure leaves it `unreadable`. The copy's reread runs first and
 * requires a real directory here, so a placeholder already gone, a file or a link at that read is
 * recorded as a changed copy.
 */
function gitPlaceholderState(path: string): "empty" | "changed" | "unreadable" {
  try {
    const stats = lstatSync(path)
    if (!stats.isDirectory() || stats.uid !== process.geteuid?.()) return "changed"
    return isEmptyTaskWorldDirectory(path) ? "empty" : "changed"
  } catch (cause) {
    const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined
    return typeof code === "string" && GIT_PLACEHOLDER_CHANGED_ERRORS.has(code)
      ? "changed"
      : "unreadable"
  }
}

/**
 * Publishes the one acceptance record. A record a concurrent evaluation wrote first is the same
 * result when it judged the same journaled run (attempt, request and receipt) to the same verdict:
 * which process concluded the run may change only its reason. A record with another run or
 * verdict is a conflict. A record that cannot be built, or a write that failed with nothing
 * stored, is reported, never thrown.
 */
async function publishAttemptAcceptance(
  projectRoot: string,
  policy: TaskWorldAttemptPolicy,
  build: () => TaskWorldAttemptAcceptance,
): Promise<AcceptanceCallOutcome> {
  let record: TaskWorldAttemptAcceptance
  try {
    record = build()
  } catch {
    return { refusals: ["evaluation_evidence_invalid"], executorCode: null }
  }
  try {
    const store = await openTaskWorldCalibrationStore(projectRoot, policy.task_id, policy.test_id)
    try {
      const publication = await store.publishAttemptAcceptanceVerified(record)
      return {
        refusals: [],
        executorCode: null,
        verifiedAcceptance: publication.read,
      }
    } catch {
      const existing = await store.readAttemptAcceptance().catch(() => null)
      if (existing === null)
        return { refusals: ["evaluation_record_unavailable"], executorCode: null }
      return canonicalJson(judgedRun(existing.acceptance)) === canonicalJson(judgedRun(record))
        ? { refusals: [], executorCode: null, verifiedAcceptance: existing }
        : { refusals: ["evaluation_evidence_invalid"], executorCode: null }
    }
  } catch {
    return { refusals: ["evaluation_record_unavailable"], executorCode: null }
  }
}

/** The journaled runs a record judged and the verdict it gave; which process concluded may differ. */
function judgedRun(record: TaskWorldAttemptAcceptance) {
  return record.schema === "goppi.task_world_attempt_acceptance.v2"
    ? [
        record.schema,
        record.attempt_id,
        record.exercise?.request_digest ?? null,
        record.exercise?.process_receipt_digest ?? null,
        record.judge?.attempt_id ?? null,
        record.judge?.request_digest ?? null,
        record.judge?.process_receipt_digest ?? null,
        record.verdict,
      ]
    : [
        record.schema,
        record.attempt_id,
        record.request_digest,
        record.process_receipt_digest,
        record.verdict,
      ]
}

async function readTaskIntent(
  projectRoot: string,
  taskId: string,
): Promise<TaskWorldTaskIntent | null> {
  return (await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect())?.intent ?? null
}

/** The base bytes with each sealed change applied: modified replaced, added added, deleted removed. */
function sealedTaskWorldFiles(
  base: readonly TaskWorldAttemptCopyFile[],
  seal: TaskWorldPatchSeal,
): TaskWorldAttemptCopyFile[] {
  const files = new Map(base.map((file) => [file.path, file]))
  for (const change of seal.changes) {
    if (change.after === null || change.after_base64 === null) files.delete(change.path)
    else
      files.set(change.path, {
        path: change.path,
        mode: change.after.mode,
        bytes: Buffer.from(change.after_base64, "base64"),
      })
  }
  return [...files.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
}

function evaluationResult(
  taskId: string,
  refusals: readonly TaskWorldAttemptEvaluationRefusal[],
  executorCode: DockerErrorCode | null,
  state: TaskWorldExecutionAttemptState,
  verdictIntegrity: TaskWorldVerdictIntegrity,
): TaskWorldAttemptEvaluationResult {
  const next = taskWorldAttemptEvaluationNextAction(state)
  return verifyTaskWorldAttemptEvaluationResult({
    schema: "goppi.task_world_attempt_evaluation_result.v1",
    task_id: taskId,
    attempt_id: state.attempt_id,
    evaluation_attempt_id: state.evaluation_attempt_id,
    execution_gate: state.gate,
    patch_receipt: state.patch_receipt,
    acceptance_run: state.acceptance_run,
    reason_code: state.evaluation_reason,
    refusals,
    executor_code: executorCode,
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    verdict_integrity: verdictIntegrity,
    // A changed task workspace blocks sealing until it is repaired; goppi task show names a new
    // task when only a new run of a retired test would remain.
    next_action: refusals.includes("task_workspace_changed")
      ? "repair_workspace"
      : next === null || next === "create_new_task"
        ? "show_task"
        : next,
  })
}
