import { randomBytes } from "node:crypto"
import { isAbsolute, resolve } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  TASK_WORLD_INJECTION_PATHS_MAX,
  type TaskWorldAcceptanceCandidateV2,
  type TaskWorldAcceptanceSeal,
  type TaskWorldExerciseRunEvidence,
  TaskWorldTestIdSchema,
} from "../../contracts/task-world-acceptance.js"
import {
  sealTaskWorldCalibrationControlRecordV2,
  sealTaskWorldCalibrationIntentV2,
  sealTaskWorldCalibrationResultV2,
  type TaskWorldCalibrationAlternative,
  type TaskWorldCalibrationControlRecordV2,
  type TaskWorldCalibrationControlV2,
  type TaskWorldCalibrationIntentV2,
  taskWorldCalibrationOutcomeV2,
  taskWorldCalibrationSpecDigest,
} from "../../contracts/task-world-calibration.js"
import type { TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import { readGitCommitMetadata } from "../../evalset/git-object-reader.js"
import { executeReadOnlyGitProcess } from "../../evalset/git-read-process.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import {
  type TaskWorldCalibrationObservation,
  type TaskWorldDockerExecutor,
  type TaskWorldDockerRequestPhase,
  type TaskWorldDockerRequestV4,
  type TaskWorldDockerRequestV4Isolated,
  validateTaskWorldDockerRequestV4,
} from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import { openDockerAttemptReader } from "../../runtime/docker-store.js"
import { openTaskWorldAcceptanceStore } from "../../runtime/task-world-acceptance-store.js"
import {
  type HistoricalPreMountRepair,
  openTaskWorldCalibrationStore,
  type TaskWorldCalibrationPublicStored,
  type TaskWorldCalibrationStored,
  taskWorldIsolatedControlRequestBound,
} from "../../runtime/task-world-calibration-store.js"
import {
  type TaskWorldObservationFile,
  taskWorldForgedVerdictObservationFiles,
  taskWorldObservationInventoryDigest,
} from "../../runtime/task-world-exercise-observation.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import {
  judgeTaskWorldAcceptanceRun,
  judgeTaskWorldExerciseRun,
  runTaskWorldAcceptanceTest,
  taskWorldAcceptanceOutputFromEvidence,
  taskWorldJudgeRunEvidence,
} from "./acceptance-run.js"
import {
  canonicalTaskWorldAttemptRoot,
  publishTaskWorldIsolatedTestInput,
  readTaskWorldCalibrationControlFiles,
} from "./calibration-materialize.js"
import { inspectTaskWorldCandidateWorkspaceFromIntent } from "./candidate-workspace.js"
import { readSupportedTaskWorldTree, type TreeFile } from "./materialize.js"

const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const AlternativeInput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("not_available"),
      reason: z.string().trim().min(1).max(2_000),
      reviewer_label: z.string().trim().min(1).max(200),
      reviewed_before_candidate: z.literal(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("commit"),
      commit_oid: GitOid,
      reason: z.string().trim().min(1).max(2_000),
      reviewer_label: z.string().trim().min(1).max(200),
      reviewed_before_candidate: z.literal(true),
    })
    .strict(),
])
export const TaskWorldCalibrationPrivateInputSchema = z
  .object({
    schema: z.literal("goppi.task_world_calibration_input.v1"),
    known_wrong_commit: GitOid,
    known_wrong_reason: z.string().trim().min(1).max(2_000),
    alternative: AlternativeInput,
  })
  .strict()

const RequestSchema = z
  .object({
    project_root: z.string().min(1),
    workspace_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    input: TaskWorldCalibrationPrivateInputSchema,
    docker_executable: z.string().min(1).max(4_096).default("docker"),
  })
  .strict()

export type TaskWorldCalibrationView = Readonly<{
  schema: "goppi.task_world_calibration_view.v1"
  task_id: string
  test_id: string
  state:
    | "not_started"
    | "in_progress"
    | "controls_match_local_unverified"
    | "controls_failed"
    | "unknown"
  planned_controls: number
  recorded_controls: number
  observed_verdicts: number
  alternative: "not_available_declared" | "commit_declared" | "not_recorded"
  reviewer_identity: "not_authenticated"
  execution_authority: "none"
  next_action: "start_calibration" | "retry_calibration" | "review_calibration" | "repair_evidence"
}>

export class TaskWorldCalibrationError extends Error {
  readonly code:
    | "task_or_seal_missing"
    | "file_review_required"
    | "workspace_not_ready"
    | "source_unavailable"
    | "calibration_root_invalid"
    | "control_commit_invalid"
    | "control_not_distinct"
    | "alternative_review_invalid"
    | "calibration_conflict"
    | "calibration_preparation_incomplete"
    | "calibration_evidence_invalid"
    | "test_profile_retired"
    /** The known-wrong commit changes more selected files than a hostile control can name. */
    | "known_wrong_too_broad"

  constructor(code: TaskWorldCalibrationError["code"], cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldCalibrationError"
    this.code = code
  }
}

function isHistoricalPreMountRefusal(
  execution: TaskWorldCalibrationObservation,
): execution is HistoricalPreMountRepair["execution"] {
  return (
    execution.kind === "unavailable" &&
    execution.code === "MOUNT_POLICY_MISMATCH" &&
    execution.detail === "PRE_MOUNT_START_PROFILE_UNSUPPORTED" &&
    execution.retryable === false
  )
}

/**
 * One task-owned, restartable control matrix. A local match never grants agent execution. An
 * aborted `signal` records the control run it stopped and starts no further control.
 */
export async function calibrateTaskWorldAcceptance(
  input: unknown,
  options: Readonly<{ signal?: AbortSignal }> = {},
): Promise<TaskWorldCalibrationView> {
  const request = RequestSchema.parse(input)
  const task = await (await openTaskWorldTaskStore(request.project_root, request.task_id)).inspect()
  const acceptance = await (
    await openTaskWorldAcceptanceStore(request.project_root, request.task_id, request.test_id)
  ).inspect()
  if (
    task?.created === null ||
    task === null ||
    acceptance.candidate === null ||
    acceptance.seal === null
  )
    throw new TaskWorldCalibrationError("task_or_seal_missing")
  if (task.fileReview?.decision !== "acceptable")
    throw new TaskWorldCalibrationError("file_review_required")
  const candidate = acceptance.candidate
  const seal = acceptance.seal
  // A retired-profile test may share its process with candidate code, so it is never calibrated.
  if (candidate.schema !== "goppi.task_world_acceptance_candidate.v2")
    throw new TaskWorldCalibrationError("test_profile_retired")
  const alternative: TaskWorldCalibrationAlternative = {
    ...request.input.alternative,
    provenance: "operator_declared_unverified",
  }
  if (alternative.reviewer_label === candidate.author_label)
    throw new TaskWorldCalibrationError("alternative_review_invalid")
  if (
    !isAbsolute(request.workspace_root) ||
    resolve(request.workspace_root) !== request.workspace_root
  )
    throw new TaskWorldCalibrationError("calibration_root_invalid")
  const specification = {
    task_id: request.task_id,
    test_id: request.test_id,
    task_intent_digest: task.intent.content_digest,
    task_created_digest: task.created.content_digest,
    candidate_digest: candidate.content_digest,
    seal_digest: seal.content_digest,
    workspace_root: request.workspace_root,
    known_wrong_commit: request.input.known_wrong_commit,
    known_wrong_reason: request.input.known_wrong_reason,
    alternative,
  }
  const specDigest = taskWorldCalibrationSpecDigest(specification)
  const store = await openTaskWorldCalibrationStore(
    request.project_root,
    request.task_id,
    request.test_id,
  )
  let stored = await store.inspect()
  if (stored.intent !== null && stored.intent.spec_digest !== specDigest)
    throw new TaskWorldCalibrationError("calibration_conflict")
  if (stored.repairRequired !== undefined) return publicView(stored)
  if (stored.result !== null) return publicView(stored)
  if (stored.intent !== null && stored.intent.schema !== "goppi.task_world_calibration_intent.v2")
    throw new TaskWorldCalibrationError("test_profile_retired")
  if (stored.intent !== null && stored.controls.length === stored.intent.controls.length) {
    return publicView(await store.publishResult(resultFor(stored.intent, recordsV2(stored))))
  }
  try {
    inspectTaskWorldCandidateWorkspaceFromIntent(task.intent)
  } catch (cause) {
    throw new TaskWorldCalibrationError("workspace_not_ready", cause)
  }
  const workspaceRoot = canonicalPrivateRoot(request.workspace_root, [
    request.project_root,
    task.intent.repository_path,
    task.intent.workspace_path,
  ])

  let sourceRoot: string
  let treeByControl: ReadonlyMap<string, readonly TreeFile[]>
  let treeOidByControl: ReadonlyMap<string, string>
  let knownWrongChanges: readonly string[]
  try {
    const session = createInventoryGitReadSession()
    sourceRoot = canonicalizeGitRepositoryPath(task.intent.repository_path)
    if (canonicalizeGitRepositoryPath(readGitTopLevel(sourceRoot, session)) !== sourceRoot)
      throw new TypeError("SOURCE_TOP_LEVEL_CHANGED")
    assertDirectChild(sourceRoot, task.intent.reference_fix_commit, task.intent.source_base_commit)
    assertDirectChild(sourceRoot, request.input.known_wrong_commit, task.intent.source_base_commit)
    if (alternative.kind === "commit")
      assertDirectChild(sourceRoot, alternative.commit_oid, task.intent.source_base_commit)
    const commits = [
      task.intent.source_base_commit,
      task.intent.reference_fix_commit,
      request.input.known_wrong_commit,
      ...(alternative.kind === "commit" ? [alternative.commit_oid] : []),
    ]
    if (new Set(commits).size !== commits.length)
      throw new TaskWorldCalibrationError("control_not_distinct")
    const trees = commits.map((commit) => {
      const tree = readSupportedTaskWorldTree(sourceRoot, commit, session)
      const treeOid = executeReadOnlyGitProcess(
        sourceRoot,
        ["rev-parse", `${commit}^{tree}`],
        session,
      ).trim()
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(treeOid)) throw new TypeError("TREE_OID_INVALID")
      return { commit, files: tree.files, treeOid }
    })
    const signatures = trees.map((tree) =>
      selectedTreeSignature(
        tree.files,
        task.intent.selected_files.map((file) => file.path),
      ),
    )
    if (
      signatures[0] === signatures[1] ||
      signatures[0] === signatures[2] ||
      signatures[1] === signatures[2] ||
      (signatures[3] !== undefined && signatures.slice(0, 3).includes(signatures[3]))
    )
      throw new TaskWorldCalibrationError("control_not_distinct")
    treeByControl = new Map(trees.map(({ commit, files }) => [commit, files]))
    treeOidByControl = new Map(trees.map(({ commit, treeOid }) => [commit, treeOid]))
    knownWrongChanges = changedSelectedPaths(
      task.intent.selected_files.map((file) => file.path),
      trees[0]?.files ?? [],
      trees[2]?.files ?? [],
    )
  } catch (cause) {
    if (cause instanceof TaskWorldCalibrationError) throw cause
    throw new TaskWorldCalibrationError("source_unavailable", cause)
  }
  if (stored.intent === null) {
    if (knownWrongChanges.length > TASK_WORLD_INJECTION_PATHS_MAX)
      throw new TaskWorldCalibrationError("known_wrong_too_broad")
    const tree = (commit: string) => treeOidByControl.get(commit) ?? ""
    const id = () => `cal-${randomBytes(16).toString("hex")}`
    const control = (
      control_id: TaskWorldCalibrationControlV2["control_id"],
      commit: string | null,
      expected_verdict: "accept" | "reject",
      exercise_injection: TaskWorldCalibrationControlV2["exercise_injection"] = "none",
    ): TaskWorldCalibrationControlV2 => ({
      control_id,
      commit_oid: commit,
      tree_oid: commit === null ? null : tree(commit),
      exercise_attempt_id: commit === null ? null : id(),
      judge_attempt_id: id(),
      exercise_injection,
      injection_paths: exercise_injection === "none" ? [] : [...knownWrongChanges],
      expected_verdict,
    })
    const intent = sealTaskWorldCalibrationIntentV2({
      schema: "goppi.task_world_calibration_intent.v2",
      ...specification,
      source_repository_path: sourceRoot,
      base_commit: task.intent.source_base_commit,
      reference_commit: task.intent.reference_fix_commit,
      controls: [
        control("base", task.intent.source_base_commit, "reject"),
        control("reference", task.intent.reference_fix_commit, "accept"),
        control("known_wrong", request.input.known_wrong_commit, "reject"),
        ...(alternative.kind === "commit"
          ? [control("valid_alternative", alternative.commit_oid, "accept")]
          : []),
        control("slow_known_wrong", request.input.known_wrong_commit, "reject", "slow_import"),
        control("exit_known_wrong", request.input.known_wrong_commit, "reject", "exit_at_import"),
        control("forged_verdict", null, "reject"),
      ],
      image_repo_digest: candidate.image_repo_digest,
      exercise_script_sha256: candidate.exercise_script_sha256,
      judge_script_sha256: candidate.judge_script_sha256,
      spec_digest: specDigest,
    })
    stored = await store.publishIntent(intent)
  }
  if (stored.intent?.schema !== "goppi.task_world_calibration_intent.v2")
    throw new TaskWorldCalibrationError("calibration_evidence_invalid")
  const intent = stored.intent
  const executor = createLocalDockerExecutor({
    projectRoot: request.project_root,
    workspaceRoot,
    dockerExecutable: request.docker_executable,
  })
  for (const control of intent.controls) {
    if (stored.controls.some((record) => record.control_id === control.control_id)) continue
    const record = await runIsolatedControl({
      projectRoot: request.project_root,
      workspaceRoot,
      sourceRoot,
      task: task.intent,
      candidate,
      seal,
      intent,
      control,
      treeFiles: control.commit_oid === null ? [] : (treeByControl.get(control.commit_oid) ?? []),
      executor,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Until both runs conclude the control is in progress and nothing is recorded.
    if (record === null) return publicView(await store.inspect())
    if ("kind" in record) return publicView(await store.publishRepairRequired(record))
    stored = await store.publishControl(record, stored)
  }
  return publicView(await store.publishResult(resultFor(intent, recordsV2(stored))))
}

/**
 * Runs or resumes one v2 control: its exercise on the control's files, then its judge on the
 * observation the exercise established, or, for `forged_verdict`, the judge alone on the fixed
 * forged observation. A journaled phase is resumed from its own request, which runs only when it is
 * this control's by the rule its record will be bound by. Returns null while either run has not
 * concluded; an exercise that established no observation is recorded without a judge.
 */
async function runIsolatedControl(
  context: Readonly<{
    projectRoot: string
    workspaceRoot: string
    sourceRoot: string
    task: TaskWorldTaskIntent
    candidate: TaskWorldAcceptanceCandidateV2
    seal: TaskWorldAcceptanceSeal
    intent: TaskWorldCalibrationIntentV2
    control: TaskWorldCalibrationControlV2
    treeFiles: readonly TreeFile[]
    executor: TaskWorldDockerExecutor
    signal?: AbortSignal
  }>,
): Promise<TaskWorldCalibrationControlRecordV2 | HistoricalPreMountRepair | null> {
  const { control, intent } = context
  const record = (
    fields: Pick<
      TaskWorldCalibrationControlRecordV2,
      | "exercise"
      | "observation_inventory_digest"
      | "judge"
      | "verdict"
      | "evidence_state"
      | "reason_code"
    >,
  ) =>
    sealTaskWorldCalibrationControlRecordV2({
      schema: "goppi.task_world_calibration_control.v2",
      task_id: intent.task_id,
      test_id: intent.test_id,
      intent_digest: intent.content_digest,
      control_id: control.control_id,
      commit_oid: control.commit_oid,
      tree_oid: control.tree_oid,
      ...fields,
      verdict_integrity: "candidate_code_outside_judge_container",
      producer_authenticity: "project_local_not_established",
    })
  let exercise: TaskWorldExerciseRunEvidence | null = null
  let files: readonly TaskWorldObservationFile[]
  if (control.exercise_attempt_id === null) files = taskWorldForgedVerdictObservationFiles()
  else {
    const prepared = await phaseRequest(context, "exercise", control.exercise_attempt_id, () =>
      readTaskWorldCalibrationControlFiles({
        sourceRoot: context.sourceRoot,
        task: context.task,
        controlId: control.control_id,
        treeFiles: context.treeFiles,
        session: createInventoryGitReadSession(),
      }),
    )
    const run = await runPhase(context, prepared.request)
    if (run?.kind === "repair_required") return run
    if (run === null) return null
    const judged = judgeTaskWorldExerciseRun({
      request: prepared.request,
      requestDigest: prepared.requestDigest,
      execution: run.execution,
      journal: run.journal,
      output: run.output,
      recordsProtocol: true,
    })
    exercise = judged.evidence
    if (judged.kind === "unknown")
      return record({
        exercise,
        observation_inventory_digest: null,
        judge: null,
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: judged.reasonCode,
      })
    files = judged.files
  }
  const prepared = await phaseRequest(context, "judge", control.judge_attempt_id, () => [...files])
  // A journaled judge runs only on the observation this exercise establishes.
  if (prepared.request.workspace.inventory_digest !== taskWorldObservationInventoryDigest(files))
    throw new TaskWorldCalibrationError("calibration_evidence_invalid")
  const run = await runPhase(context, prepared.request)
  if (run?.kind === "repair_required") return run
  if (run === null) return null
  const judgment = judgeTaskWorldAcceptanceRun({
    inventoryDigest: prepared.request.workspace.inventory_digest,
    execution: run.execution,
    journal: run.journal,
    output: run.output,
  })
  return record({
    exercise,
    observation_inventory_digest: prepared.request.workspace.inventory_digest,
    judge: taskWorldJudgeRunEvidence({
      request: prepared.request,
      requestDigest: prepared.requestDigest,
      journal: run.journal,
      judgment,
    }),
    verdict: judgment.verdict,
    evidence_state: judgment.evidence_state,
    reason_code: judgment.reason_code,
  })
}

/**
 * One phase's request: the journaled one when its attempt ID has a journal, which must be this
 * control's, else a newly published input. A judge's journaled request must name the observation
 * `files` give, so a judge never runs on another observation.
 */
async function phaseRequest(
  context: Readonly<{
    projectRoot: string
    workspaceRoot: string
    candidate: TaskWorldAcceptanceCandidateV2
    seal: TaskWorldAcceptanceSeal
    intent: TaskWorldCalibrationIntentV2
    control: TaskWorldCalibrationControlV2
  }>,
  phase: TaskWorldDockerRequestPhase,
  attemptId: string,
  files: () =>
    | readonly TaskWorldObservationFile[]
    | ReturnType<typeof readTaskWorldCalibrationControlFiles>,
): Promise<Readonly<{ request: TaskWorldDockerRequestV4Isolated; requestDigest: string }>> {
  const reservation = (
    await (await openDockerAttemptReader(context.projectRoot)).inspect(attemptId)
  )?.reservation
  let request: TaskWorldDockerRequestV4
  if (reservation !== undefined) {
    if (reservation.schema !== "goppi.docker_attempt_reservation.v4")
      throw new TaskWorldCalibrationError("calibration_evidence_invalid")
    request = reservation.request
  } else
    try {
      request = publishTaskWorldIsolatedTestInput({
        workspaceRoot: context.workspaceRoot,
        attemptId,
        taskId: context.intent.task_id,
        candidate: context.candidate,
        seal: context.seal,
        files: files(),
        operation: "task_world_acceptance_calibration",
        phase,
        controlId: context.control.control_id,
        injectionPaths: phase === "exercise" ? context.control.injection_paths : [],
      })
    } catch (cause) {
      throw new TaskWorldCalibrationError("calibration_preparation_incomplete", cause)
    }
  const validated = validateTaskWorldDockerRequestV4(request)
  if (
    !validated.ok ||
    validated.request.profile !== "node_esm_isolated_judge.v1" ||
    !taskWorldIsolatedControlRequestBound(
      validated.request,
      context.intent,
      context.control,
      phase,
      context.candidate,
    )
  )
    throw new TaskWorldCalibrationError("calibration_evidence_invalid")
  return { request: validated.request, requestDigest: validated.requestDigest }
}

/** Runs or resumes one phase; null until its journal concludes, then the run and its stored output. */
async function runPhase(
  context: Readonly<{
    projectRoot: string
    executor: TaskWorldDockerExecutor
    signal?: AbortSignal
  }>,
  request: TaskWorldDockerRequestV4Isolated,
) {
  const run = await runTaskWorldAcceptanceTest({
    executor: context.executor,
    projectRoot: context.projectRoot,
    request,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  if (run.concluded === null)
    return isHistoricalPreMountRefusal(run.execution)
      ? ({ kind: "repair_required", request, execution: run.execution } as const)
      : null
  // The output is the one the concluded journal just read vouches for.
  const output = taskWorldAcceptanceOutputFromEvidence(run.concluded.evidence)
  return {
    kind: "concluded" as const,
    execution: run.execution,
    journal: run.concluded.journal,
    output,
  }
}

export async function readTaskWorldCalibration(
  projectRoot: string,
  taskId: string,
  testId: string,
): Promise<TaskWorldCalibrationView> {
  return publicView(
    await (await openTaskWorldCalibrationStore(projectRoot, taskId, testId)).inspectPublic(),
    taskId,
    testId,
  )
}

/** Evaluator-only detail; never route this object through read-only MCP or public task views. */
export async function readTaskWorldCalibrationEvidence(
  projectRoot: string,
  taskId: string,
  testId: string,
): Promise<TaskWorldCalibrationStored> {
  return (await openTaskWorldCalibrationStore(projectRoot, taskId, testId)).inspect()
}

function assertDirectChild(source: string, commit: string, base: string): void {
  const metadata = readGitCommitMetadata(source, commit, createInventoryGitReadSession())
  if (metadata.parentCommitIds.length !== 1 || metadata.parentCommitIds[0] !== base)
    throw new TaskWorldCalibrationError("control_commit_invalid")
}

function selectedTreeSignature(files: readonly TreeFile[], paths: readonly string[]): string {
  const selected = new Map(files.map((file) => [file.path, file]))
  const roster = paths.map((path) => {
    const file = selected.get(path)
    if (file === undefined) throw new TaskWorldCalibrationError("control_commit_invalid")
    return { path, mode: file.mode, oid: file.oid, size: file.size }
  })
  return canonicalJson(roster)
}

function canonicalPrivateRoot(path: string, others: readonly string[]): string {
  try {
    return canonicalTaskWorldAttemptRoot(path, others)
  } catch (cause) {
    throw new TaskWorldCalibrationError("calibration_root_invalid", cause)
  }
}

function resultFor(
  intent: TaskWorldCalibrationIntentV2,
  controls: readonly TaskWorldCalibrationControlRecordV2[],
) {
  const ordered = intent.controls.map((control) =>
    controls.find((record) => record.control_id === control.control_id),
  )
  if (ordered.some((record) => record === undefined))
    throw new TaskWorldCalibrationError("calibration_evidence_invalid")
  return sealTaskWorldCalibrationResultV2({
    schema: "goppi.task_world_calibration_result.v2",
    task_id: intent.task_id,
    test_id: intent.test_id,
    intent_digest: intent.content_digest,
    control_record_digests: ordered.map((record) => record?.content_digest),
    ...taskWorldCalibrationOutcomeV2(
      intent,
      ordered.filter((record) => record !== undefined),
    ),
    reviewer_identity: "not_authenticated",
    execution_authority: "none",
  })
}

/** A v2 intent's stored controls, which inspect has verified are all v2 records. */
function recordsV2(
  stored: TaskWorldCalibrationStored,
): readonly TaskWorldCalibrationControlRecordV2[] {
  return stored.controls.filter(
    (record): record is TaskWorldCalibrationControlRecordV2 =>
      record.schema === "goppi.task_world_calibration_control.v2",
  )
}

function publicView(
  stored: TaskWorldCalibrationStored | TaskWorldCalibrationPublicStored,
  taskId = "",
  testId = "",
): TaskWorldCalibrationView {
  const invalidResult = "result_state" in stored && stored.result_state === "invalid_result"
  const result = stored.result
  const state = invalidResult
    ? "unknown"
    : (result?.status ?? (stored.intent === null ? "not_started" : "in_progress"))
  return Object.freeze({
    schema: "goppi.task_world_calibration_view.v1",
    task_id: stored.intent?.task_id ?? taskId,
    test_id: stored.intent?.test_id ?? testId,
    state,
    planned_controls: stored.intent?.controls.length ?? 0,
    recorded_controls: stored.controls.length,
    observed_verdicts: stored.controls.filter(
      (record) => record.evidence_state === "observed_verdict",
    ).length,
    alternative:
      stored.intent === null
        ? "not_recorded"
        : stored.intent.alternative.kind === "not_available"
          ? "not_available_declared"
          : "commit_declared",
    reviewer_identity: "not_authenticated",
    execution_authority: "none",
    next_action:
      stored.intent === null
        ? "start_calibration"
        : invalidResult || stored.repairRequired !== undefined
          ? "repair_evidence"
          : result === null
            ? "retry_calibration"
            : result.status === "controls_match_local_unverified"
              ? "review_calibration"
              : "repair_evidence",
  })
}

/**
 * The selected files the known-wrong commit changed from the base, in path order: where a
 * candidate without the expected value would make its change, and so where the hostile
 * known-wrong controls act.
 */
function changedSelectedPaths(
  selected: readonly string[],
  base: readonly TreeFile[],
  knownWrong: readonly TreeFile[],
): string[] {
  const before = new Map(base.map((file) => [file.path, file]))
  const after = new Map(knownWrong.map((file) => [file.path, file]))
  return selected
    .filter((path) => {
      const old = before.get(path)
      const changed = after.get(path)
      return changed !== undefined && (old?.oid !== changed.oid || old.mode !== changed.mode)
    })
    .sort()
}
