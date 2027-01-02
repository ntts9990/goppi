import { addAbortListener } from "node:events"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import {
  calculatePairedTrajectoryPolicyDigest,
  createPairedTrajectoryRetentionPolicy,
  type PairedTrajectoryUnitIdentity,
  pairedTrajectoryCaptureProfileForRunner,
} from "../../binding/paired-trajectory.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import {
  developmentStageCaseIds,
  orderedDevelopmentStageCaseIds,
  partitionForDevelopmentStage,
} from "../../evalset/stage-partition.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import { assertGateStatement } from "../../measurement/document-version.js"
import {
  sealMeasurementReceiptReference,
  sealStageExecutionAttestation,
} from "../../measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatSetDigest,
} from "../../measurement/repeat-evidence.js"
import { ProjectArtifactTooLargeError, readProjectFile } from "../../project/artifacts.js"
import { assertNativeAutomationAllowed } from "../../project/automation-policy.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { GOPPI_LAYOUT } from "../../project/layout.js"
import { canonicalProjectRoot, isMissing } from "../../project/private-filesystem.js"
import {
  readWorkspaceAuthority,
  WorkspaceAuthorityError,
} from "../../project/workspace-authority-store.js"
import { reportsOutcome } from "../../runner/runner-report.js"
import type { LocalDockerExecutor } from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import type { LocalNativeExecutor } from "../../runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../runtime/native-executor.js"
import { PROJECT_CONFIG_MAX_BYTES } from "../config.js"
import { calculateRunId, parseCycleRequest, parseStageExecution } from "../cycle/boundaries.js"
import { executionBindingDigest } from "../cycle/execution-attestation.js"
import { runManualCycle, type StageExecutionRequest } from "../cycle/service.js"
import { ApplicationError } from "../errors.js"
import type { PackageMeasurement } from "../package-measurement.js"
import { assertArmScheduleCases, pairedSessionOrder, sealedFirstArms } from "./arm-schedule.js"
import {
  type LocalExecutionProgressEvent,
  reportLocalExecutionProgress,
  throwIfLocalExecutionCancelled,
} from "./cancellation.js"
import { readRunnerCost } from "./cost-coverage.js"
import {
  calculateExecutionScopeRunnerCeiling,
  calculateScopedExecutionIdentity,
  type LocalExecutionPauseStage,
  LocalExecutionScopeError,
  loadLocalExecutionScope,
  sealLocalExecutionScope,
  storeLocalExecutionScope,
} from "./execution-scope.js"
import {
  assertFixedProgramResumable,
  fixedProgramVersionToRecord,
  recordedFixedProgramVersion,
} from "./fixed-program-version.js"
import { admitHoldoutExposure, resolveHoldoutExposureBinding } from "./holdout-exposure.js"
import { loadLocalIntegrityKey } from "./integrity-key.js"
import {
  LocalRunInventoryPresenceError,
  verifyLocalRunInventoryPresence,
} from "./inventory-presence.js"
import {
  createIsolatedEvidencePort,
  createIsolatedEvidenceReadBudget,
  createIsolatedRunReadScopes,
} from "./isolated-evidence-port.js"
import { assertReusableStageProducerSources } from "./isolated-source-validation.js"
import {
  isLocalNativeCyclePlan,
  type LocalCyclePlan,
  localPlanArmSchedule,
  localPlanRequiresHoldoutReceipt,
  parseLocalCyclePlan,
} from "./local-plan.js"
import { resolveClaudeApiKey, verifyClaudeAccountPreflight } from "./native-claude-account.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import { prepareLocalNativeCycle } from "./native-preparation.js"
import { validateNativeHarnessSnapshot } from "./native-snapshot-validation.js"
import { recordLocalObservation } from "./observation-store.js"
import { receiptDisposition } from "./paired-attempt-classification.js"
import type { PairedTrajectoryCaptureFact } from "./paired-execution.js"
import { slotKey, unplannedImageSlots } from "./paired-run-projection.js"
import { createPairedTrajectorySourceContext } from "./paired-trajectory-context.js"
import {
  authenticatePairedTrajectoryAdmission,
  createPairedTrajectoryAdmission,
  PairedTrajectoryStoreError,
  recordPairedTrajectory as persistPairedTrajectory,
} from "./paired-trajectory-store.js"
import { settleTransportStreak } from "./paired-transport-policy.js"
import {
  assertCaseCostLimits,
  assertCaseOutputLimits,
  assertPiModelDeclaration,
  type PiModelRunner,
} from "./pi-declared-model.js"
import { assertValidPiProviderSelection, PiProfileError } from "./pi-profile.js"
import {
  isExecutablePiRunnerProfile,
  isLegacyPiRunnerProfile,
  isPiRunnerProfile,
  LegacyPiRuntimeUnavailableError,
} from "./pi-profile-descriptor.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import { checkExecutionPolicy, type GateStatement } from "./plan-policy.js"
import { prepareLocalDockerCycle } from "./preparation.js"
import {
  readAuthenticatedPairedStageEvidence,
  verifyLocalRepeatedEvidence,
  verifyLocalRepeatedStageEvidence,
} from "./repeat-replay.js"
import { recordLocalResumeReplay } from "./resume-replay-store.js"
import { assertLocalRunUnclaimed, claimLocalRun } from "./run-claim.js"
import { LocalRunIdentityConflictError } from "./run-identity-conflict.js"
import {
  assertPlannedRunInventoryCapacity,
  assertRunnerObservationClosure,
  loadLocalRunInventories,
  MAX_LOCAL_RUNNER_AUDIT_UNITS,
} from "./run-inventories.js"
import {
  type CurrentLocalRunReservation,
  calculateLocalRunReservationCoreDigest,
  createLocalRunReservation,
  type LocalReceiptObservation,
  type LocalRunReservation,
  type LocalRunResult,
  type LocalTransportWait,
  loadLocalRunReservation,
  loadLocalRunResult,
  localRunResultExists,
  reserveLocalRun,
  storeLocalRunResult,
} from "./run-store.js"
import {
  executeLocalStage,
  type GradeStoppedStage,
  LocalDockerStageError,
  type LocalRolloutBudgetLedger,
  type LocalSettledAnswer,
  type LocalStageContext,
} from "./stage.js"
import { createLocalStageStore } from "./stage-store.js"
import type { TransportWaitPorts } from "./transport-wait.js"
import { recordLocalTransportWait } from "./transport-wait-store.js"

/** Classify only this config read; permission and path-boundary errors stay intact. */
export async function readCycleProjectConfig(projectRoot: string) {
  let text: string
  try {
    text = await readProjectFile(projectRoot, GOPPI_LAYOUT.config, {
      maxBytes: PROJECT_CONFIG_MAX_BYTES,
    })
  } catch (cause) {
    if (isMissing(cause)) throw new ApplicationError("PROJECT_CONFIG_MISSING", {}, { cause })
    if (cause instanceof ProjectArtifactTooLargeError)
      throw new ApplicationError("PROJECT_CONFIG_TOO_LARGE", {}, { cause })
    throw cause
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (cause) {
    if (cause instanceof SyntaxError)
      throw new ApplicationError("PROJECT_CONFIG_INVALID", {}, { cause })
    throw cause
  }
  const parsed = ProjectConfigSchema.safeParse(value)
  if (!parsed.success)
    throw new ApplicationError("PROJECT_CONFIG_INVALID", {}, { cause: parsed.error })
  return parsed.data
}

/**
 * Rebuilds the run-level ledger from the attempts and waits already stored under this run id.
 *
 * An attempt with neither observed usage nor a recorded unknown cost leaves the run's spend
 * unaccounted, so the run refuses every further paid attempt. A transport failure is not such
 * an attempt: it recorded a zero lower bound, which is what its cost is known to be, so a
 * resume may continue past it.
 *
 * What survives a restart and what does not:
 * - Order-free totals are rebuilt: attempts, spend, the whole-run transport failure count
 *   and the wall time already spent waiting, including a wait a crash cut short.
 * - The transport streak starts at zero here. A reused completed stage restores its ordered
 *   runner outcomes before the next stage starts; an incomplete stage rebuilds its own streak
 *   as the arm loop walks recorded attempts in their original order.
 * - No outage is pending. The operator has just acted, a wait cut short is not resumed, and
 *   the first fresh attempt would fail and wait again if the link were still down.
 * - Every stored runner attempt is handed to the arm loop, which decides its unit from the
 *   stored observation instead of running it again. A unit that loses its answer that way is
 *   recorded and sealed as `resume_replays`, and the run view names the count.
 */
export function resumeBudgetLedger(
  runner: Pick<LocalCyclePlan["runner"], "profile"> & PiModelRunner,
  prior: readonly LocalReceiptObservation[],
  priorWaits: readonly LocalTransportWait[] = [],
): LocalRolloutBudgetLedger {
  const runners = prior.filter((observation) => observation.operation === "runner")
  const readings = runners.map((observation) => readRunnerCost(runner, observation))
  return {
    attempts: runners.length,
    attemptIds: new Set(runners.map((observation) => observation.receipt.attempt_id)),
    usageKnownAttemptIds: new Set(
      runners
        .filter((_observation, index) => readings[index]?.known === true)
        .map((observation) => observation.receipt.attempt_id),
    ),
    piReportedCostUsd: readings.reduce((sum, reading) => sum + reading.atLeastUsd, 0),
    costUnknown:
      (isPiRunnerProfile(runner.profile) || runner.profile === "claude_code_2_1_341_native") &&
      runners.some(
        (observation, index) =>
          readings[index]?.known !== true &&
          !["transport_error", "open_request"].includes(
            (observation.unknown_cost ?? observation.runner_unknown_cost)?.kind ?? "",
          ),
      ),
    assumedCostUsd: runners.reduce(
      (sum, { unknown_cost: cost }) =>
        sum + (cost?.kind === "open_request" ? cost.at_most.cost_usd : 0),
      0,
    ),
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: runners.filter(
      (observation) =>
        (observation.unknown_cost ?? observation.runner_unknown_cost)?.kind === "transport_error",
    ).length,
    transportWaitedSeconds: priorWaits.reduce((sum, wait) => sum + wait.waited_seconds, 0),
    // The first process had these outcomes, also when the resumed run counts them as missing.
    hasOutcome: runners.some(
      ({ receipt, runner_report }) =>
        receiptDisposition(receipt) !== "infra" ||
        // A canceled attempt has no error in its report either.
        (receipt.termination_reason === "completed" &&
          runner_report !== undefined &&
          reportsOutcome(runner_report)),
    ),
    recordedAttempts: new Map(
      runners.map((observation) => {
        const usage = observation.runner_usage ?? observation.usage
        const unknownCost = observation.runner_unknown_cost ?? observation.unknown_cost
        return [
          observation.receipt.attempt_id,
          {
            receipt: observation.receipt,
            ...(usage === undefined ? {} : { usage }),
            ...(unknownCost === undefined ? {} : { unknownCost }),
            ...(observation.runner_report === undefined
              ? {}
              : { runnerReport: observation.runner_report }),
            ...(observation.selected_model === undefined
              ? {}
              : { selectedModel: observation.selected_model }),
          },
        ] as const
      }),
    ),
  }
}

/**
 * Counts the transport streak of a reused stage again, session by session in the order the
 * sessions ran according to the sealed arm schedule of the plan.
 */
function restoreReusedStageTransportStreak(
  ledger: LocalRolloutBudgetLedger,
  observations: readonly LocalReceiptObservation[],
  stage: DevelopmentStage,
  approved: ApprovedEvalsetBundle,
  plan: LocalCyclePlan,
): void {
  const runners = new Map<string, LocalReceiptObservation>()
  for (const observation of observations) {
    if (observation.operation !== "runner" || observation.stage !== stage) continue
    const repeatIndex = "repeat_index" in observation ? observation.repeat_index : 0
    const key = `${repeatIndex}\u0000${observation.variant}\u0000${observation.case_id}`
    if (runners.has(key)) throw new LocalDockerStageError("EXECUTION_CONFLICT")
    runners.set(key, observation)
  }
  const caseIds = orderedDevelopmentStageCaseIds(approved.partition, stage)
  const schedule = localPlanArmSchedule(plan)
  let visited = 0
  for (let repeatIndex = 0; repeatIndex < plan.repeats; repeatIndex += 1) {
    const firstArms = sealedFirstArms(schedule, stage, repeatIndex, caseIds)
    for (const { arm, caseId } of pairedSessionOrder(caseIds, firstArms)) {
      const runner = runners.get(`${repeatIndex}\u0000${arm}\u0000${caseId}`)
      if (runner === undefined) throw new LocalDockerStageError("EXECUTION_CONFLICT")
      visited += 1
      if ((runner.unknown_cost ?? runner.runner_unknown_cost)?.kind === "transport_error") {
        settleTransportStreak(ledger, "transport_failure")
      } else if (
        runner.usage !== undefined ||
        runner.runner_usage !== undefined ||
        runner.unknown_cost?.kind === "open_request"
      ) {
        settleTransportStreak(ledger, "usage_observed")
      }
    }
  }
  if (visited !== runners.size) throw new LocalDockerStageError("EXECUTION_CONFLICT")
}

type LocalCycleInput = GateStatement &
  Readonly<{
    projectRoot: string
    plan: LocalCyclePlan
    runAlias: string
    resolveCredential: () => Promise<Readonly<Record<string, string>>>
    dockerExecutable?: string
    signal?: AbortSignal
    onProgress?: (event: LocalExecutionProgressEvent) => void
    transportWait?: TransportWaitPorts
    pauseAfterStage?: LocalExecutionPauseStage
    onSettledAnswer?: (fact: LocalSettledAnswer) => Promise<void> | void
    /** Application composition seam for deterministic native process fixtures. */
    nativeExecutor?: LocalNativeExecutor
    /** Test-only crash seam after execution/capture and before immutable stage publication. */
    beforeStagePublication?: () => void
    /** Fixture seam: the package measurement that records each stage's build, not this process's. */
    packageMeasurement?: PackageMeasurement
  }>
export function runLocalDockerCycle(
  input: LocalCycleInput & Readonly<{ plan: LocalDockerCyclePlan }>,
): Promise<LocalRunResult> {
  return runLocalCycle(input)
}
async function assertPreparedAuthority(root: string, expected: string | undefined): Promise<void> {
  const actual = await readWorkspaceAuthority(root)
  if (actual?.binding_digest !== expected)
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INVALID")
}

export function runLocalNativeCycle(
  input: Omit<LocalCycleInput, "plan" | "dockerExecutable"> &
    Readonly<{ plan: LocalNativeCyclePlan }>,
): Promise<LocalRunResult> {
  return runLocalCycle(input)
}
export async function runLocalCycle(requested: LocalCycleInput): Promise<LocalRunResult> {
  throwIfLocalExecutionCancelled(requested.signal)
  const plan = parseLocalCyclePlan(requested.plan)
  const input = isLocalNativeCyclePlan(plan)
    ? { ...requested, projectRoot: await canonicalProjectRoot(requested.projectRoot) }
    : requested
  if (input.pauseAfterStage !== undefined && !isLocalNativeCyclePlan(plan))
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID")
  if (isLegacyPiRunnerProfile(plan.runner.profile)) {
    // An absent project has no stored alias to replay. Preserve the historical no-write
    // legacy-runtime refusal before any project lookup can classify the absent root differently.
    try {
      await lstat(input.projectRoot)
    } catch (cause) {
      if (isMissing(cause)) throw new LegacyPiRuntimeUnavailableError()
      throw cause
    }
  }
  const opened = await openLocalRun(input, plan)
  if (opened.sealed !== undefined) return opened.sealed
  await checkExecutionPolicy(
    input.projectRoot,
    plan,
    requested,
    opened.prior === undefined ? "start" : "continue",
  )
  // The refusals up to the claim only read, so they leave the project as they found it. A live
  // controller of the alias is refused first: it may still be initializing the inventory below.
  await assertLocalRunUnclaimed(input.projectRoot, input.runAlias)
  if (opened.prior !== undefined) await assertResumable(input.projectRoot, opened.prior)
  if (isLegacyPiRunnerProfile(plan.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  if (
    plan.runner.profile !== "deterministic_node_conformance" &&
    plan.runner.profile !== "claude_code_2_1_341_native"
  ) {
    assertValidPiProviderSelection({
      provider: plan.runner.provider,
      model: plan.runner.model,
      credentialEnvName: plan.runner.credential_environment_names[0],
      endpoint: plan.runner.endpoint,
    })
    if (plan.runner.provider !== OPENAI_COMPATIBLE_PROVIDER)
      throw new PiProfileError("INVALID_PROVIDER", "New model calls require openai_compatible")
    assertPiModelDeclaration(plan.runner)
  }
  let claimed = input
  if (plan.runner.profile === "claude_code_2_1_341_native") {
    const { runner } = plan
    await verifyClaudeAccountPreflight(runner, input.signal)
    // A new run reads the key before the claim, so a missing key leaves the alias free for the next
    // try. A resumed run holds its alias already, and it can have no model call left.
    const apiKey = () => resolveClaudeApiKey(runner, input.resolveCredential)
    const known = opened.prior === undefined ? await apiKey() : undefined
    claimed = { ...input, resolveCredential: async () => known ?? (await apiKey()) }
  }
  if (isLocalNativeCyclePlan(plan)) await assertNativeAutomationAllowed(input.projectRoot)
  const config = await readCycleProjectConfig(input.projectRoot)
  if (
    !isLocalNativeCyclePlan(plan) &&
    (await readWorkspaceAuthority(input.projectRoot)) !== undefined
  )
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_BACKEND_UNSUPPORTED")
  throwIfLocalExecutionCancelled(input.signal)
  const claim = await claimLocalRun(input.projectRoot, input.runAlias)
  try {
    return await runClaimedLocalCycle(claimed, plan, config)
  } finally {
    // Released after a stop with workload cleanup pending too. That attempt's journal still names
    // its owner, so the next controller starts no new attempt before it: it stops at that attempt
    // while the owner lives, or already at the stage audit for a Pi runner attempt without an
    // observation.
    await claim.release()
  }
}

async function runClaimedLocalCycle(
  input: LocalCycleInput,
  plan: LocalCyclePlan,
  config: Awaited<ReturnType<typeof readCycleProjectConfig>>,
): Promise<LocalRunResult> {
  // The controller that held the alias before this one may have sealed, failed or died since the
  // reads above, so the run is read again under the claim.
  const opened = await openLocalRun(input, plan)
  if (opened.sealed !== undefined) return opened.sealed
  if (opened.prior !== undefined) await assertResumable(input.projectRoot, opened.prior)
  const priorReservation = opened.prior?.reservation
  const existingKey = opened.prior?.key
  const prepared = isLocalNativeCyclePlan(plan)
    ? { backend: "native" as const, ...(await prepareLocalNativeCycle({ ...input, plan })) }
    : {
        backend: "docker" as const,
        plan,
        ...(await prepareDockerRun({ ...input, plan }, priorReservation !== undefined)),
      }
  assertCaseCostLimits(plan.runner, prepared.approved.evalset.cases)
  assertCaseOutputLimits(plan.runner, prepared.approved.evalset.cases)
  throwIfLocalExecutionCancelled(input.signal)
  // A sealed schedule must be for this partition, checked for every stage before any session.
  assertArmScheduleCases(
    localPlanArmSchedule(plan),
    developmentStageCaseIds(prepared.approved.partition),
  )
  const stageCaseCounts = {
    same_batch: orderedDevelopmentStageCaseIds(prepared.approved.partition, "same_batch").length,
    held_in: orderedDevelopmentStageCaseIds(prepared.approved.partition, "held_in").length,
    held_out: orderedDevelopmentStageCaseIds(prepared.approved.partition, "held_out").length,
  }
  const isolatedReadScopes =
    prepared.backend === "docker" &&
    prepared.approved.evalset.cases.some((item) => item.candidate_call_digest !== undefined)
      ? createIsolatedRunReadScopes(stageCaseCounts, prepared.plan.repeats)
      : undefined
  if (priorReservation === undefined && input.pauseAfterStage !== undefined)
    assertPlannedRunInventoryCapacity({
      stageCaseCounts,
      repeats: prepared.plan.repeats,
      reachableStages:
        input.pauseAfterStage === "same_batch"
          ? (["same_batch"] as const)
          : (["same_batch", "held_in"] as const),
    })
  const key = existingKey ?? (await loadLocalIntegrityKey(input.projectRoot, { create: true }))
  throwIfLocalExecutionCancelled(input.signal)
  const scope =
    prepared.backend === "native"
      ? await resolveNativeExecutionScope({
          projectRoot: input.projectRoot,
          alias: input.runAlias,
          plan: prepared.plan,
          prepared,
          key,
          ...(input.pauseAfterStage === undefined
            ? {}
            : { requestedPauseAfterStage: input.pauseAfterStage }),
          ...(priorReservation === undefined ? {} : { priorReservation }),
        })
      : undefined
  const reachableStages =
    scope?.pause_after_stage === "same_batch"
      ? (["same_batch"] as const)
      : scope?.pause_after_stage === "held_in"
        ? (["same_batch", "held_in"] as const)
        : (["same_batch", "held_in", "held_out"] as const)
  if (priorReservation === undefined)
    assertPlannedRunInventoryCapacity({
      stageCaseCounts,
      repeats: prepared.plan.repeats,
      reachableStages,
    })
  const executionIdentityDigest =
    scope?.scoped_execution_identity_digest ?? prepared.executionIdentityDigest
  const request = parseCycleRequest({
    schema: "goppi.manual_cycle_request.v2",
    approved_draft_digest: plan.approved_draft,
    patch: prepared.proposal.manifest,
    execution_identity_digest: executionIdentityDigest,
    ...(scope === undefined ? {} : { pause_after_stage: scope.pause_after_stage }),
  })
  const runId = calculateRunId({
    request,
    approval: prepared.approved.receipt,
    projectConfigDigest: config.content_digest,
    measurementPolicy: plan.measurement_policy,
    gatePolicy: plan.gate_policy,
  })
  const reservationCore = {
    backend: prepared.backend,
    alias: input.runAlias,
    plan_digest: plan.content_digest,
    execution_identity_digest: executionIdentityDigest,
    run_id: runId,
    workspace_namespace: prepared.workspaceNamespace,
    baseline_snapshot_digest:
      prepared.backend === "native"
        ? prepared.snapshots.baseline.reference.source_digest
        : prepared.snapshots.baseline.bind.source_digest,
    candidate_snapshot_digest:
      prepared.backend === "native"
        ? prepared.snapshots.candidate.reference.source_digest
        : prepared.snapshots.candidate.bind.source_digest,
    ...(scope === undefined ? {} : { execution_scope_digest: scope.content_digest }),
  }
  const retentionPolicy = createPairedTrajectoryRetentionPolicy(3 * plan.repeats * 2)
  const captureEnabled =
    prepared.backend === "native" && isExecutablePiRunnerProfile(plan.runner.profile)
  const trajectoryAdmission = captureEnabled
    ? createPairedTrajectoryAdmission(
        {
          cycle_run_id: runId,
          plan_digest: plan.content_digest,
          execution_identity_digest: executionIdentityDigest,
          core_reservation_digest: calculateLocalRunReservationCoreDigest(reservationCore),
          capture_profile: pairedTrajectoryCaptureProfileForRunner(plan.runner.profile),
          planned_repeat_count: plan.repeats,
          planned_unit_count: retentionPolicy.planned_unit_count,
          retention_policy: retentionPolicy,
          policy_digest: calculatePairedTrajectoryPolicyDigest(retentionPolicy),
        },
        key,
      )
    : undefined
  let reservation = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    ...reservationCore,
    ...(plan.measurement_policy.schema === "goppi.measurement_policy.v2"
      ? { for_self_improvement_gate: true as const }
      : {}),
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: localPlanRequiresHoldoutReceipt(plan) ? "required" : "prohibited",
    },
    ...(trajectoryAdmission === undefined ? {} : { trajectory_admission: trajectoryAdmission }),
  })
  let publication: "created" | "existing"
  try {
    ;({ reservation, publication } = await reserveLocalRun(
      input.projectRoot,
      reservation,
      key,
      fixedProgramVersionToRecord({
        backend: prepared.backend,
        runnerProfile: plan.runner.profile,
        cases: prepared.approved.evalset.cases,
      }),
    ))
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
      throw new LocalRunIdentityConflictError("execution", { cause })
    throw cause
  }
  if (
    calculateLocalRunReservationCoreDigest(reservation) !==
    calculateLocalRunReservationCoreDigest(reservationCore)
  )
    throw new LocalRunIdentityConflictError("execution")
  // Under the claim, the reservation was read again, so only a writer that takes no claim (an
  // earlier Goppi) can have published this alias since.
  if (publication === "existing" && priorReservation === undefined) {
    if (await localRunResultExists(input.projectRoot, reservation.run_id))
      return replaySealedLocalCycle(input, plan, reservation, key)
    throw new ProjectError("RUN_ALREADY_RESERVED", { digest: runId })
  }
  const admittedTrajectory =
    reservation.trajectory_admission === undefined
      ? undefined
      : authenticatePairedTrajectoryAdmission(reservation.trajectory_admission, key)
  if (
    admittedTrajectory !== undefined &&
    (admittedTrajectory.core_reservation_digest !==
      calculateLocalRunReservationCoreDigest(reservation) ||
      admittedTrajectory.cycle_run_id !== runId ||
      admittedTrajectory.plan_digest !== plan.content_digest ||
      admittedTrajectory.execution_identity_digest !== executionIdentityDigest ||
      admittedTrajectory.planned_repeat_count !== plan.repeats)
  )
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  const trajectoryPlan =
    isLocalNativeCyclePlan(plan) && isExecutablePiRunnerProfile(plan.runner.profile)
      ? plan
      : undefined
  const trajectoryRunner =
    trajectoryPlan !== undefined && "model" in trajectoryPlan.runner
      ? trajectoryPlan.runner
      : undefined
  if (scope !== undefined)
    await publishScopeForReservation(input.projectRoot, reservation, scope, key)
  const priorInventories = await loadLocalRunInventories(input.projectRoot, reservation, key)
  // An existing incomplete v3 run must account for every retained runner attempt before any
  // stage lookup can repair artifacts or a later stage can spend again.
  const resumeAudit =
    priorReservation === undefined ? undefined : { remainingEntries: MAX_LOCAL_RUNNER_AUDIT_UNITS }
  const observationsByAttempt = new Map(
    priorInventories.observations.map((observation) => [
      observation.receipt.attempt_id,
      observation,
    ]),
  )
  const budgetLedger = resumeBudgetLedger(
    plan.runner,
    priorInventories.observations,
    priorInventories.transportWaits,
  )
  // Set when a stage stopped early. From then on the stop is a fact: a signal no longer keeps the
  // stage from closing or the result from being sealed, it only ends the grading. The grading runs
  // after the stage is closed on disk, so a process that dies in it seals a later result without
  // the grades and starts no session again.
  let gradeStoppedStage: GradeStoppedStage | undefined
  const throwIfCancelledBeforeStop = () => {
    if (gradeStoppedStage === undefined) throwIfLocalExecutionCancelled(input.signal)
  }
  // Package scans follow the same cancellation boundary as publication. A stop owns its
  // seal, so later cancellation must leave even an in-flight measurement running.
  const { signal } = input
  const measurementCancellation = new AbortController()
  const localStore = createLocalStageStore({
    projectRoot: input.projectRoot,
    key,
    executionIdentityDigest,
    verifyArtifact: (artifact) =>
      verifyLocalRepeatedStageEvidence(
        input.projectRoot,
        plan.content_digest,
        artifact,
        prepared.backend,
      ),
    beforePublish: () => {
      throwIfCancelledBeforeStop()
      input.beforeStagePublication?.()
    },
    afterBeforePublish: throwIfCancelledBeforeStop,
    beforeSeal: throwIfCancelledBeforeStop,
    beforeCommit: throwIfCancelledBeforeStop,
    ...(signal === undefined ? {} : { signal: measurementCancellation.signal }),
    ...(input.packageMeasurement === undefined
      ? {}
      : { packageMeasurement: input.packageMeasurement }),
  })
  let dockerExecutor: LocalDockerExecutor | undefined
  let nativeExecutor: LocalNativeExecutor | undefined
  let credential: Promise<Readonly<Record<string, string>>> | undefined
  let credentialFailure: unknown
  const privateEnvironment = async () => {
    try {
      credential ??= input.resolveCredential().then((resolved) => Object.freeze({ ...resolved }))
      return await credential
    } catch (cause) {
      credentialFailure = cause
      throw cause
    }
  }
  // Binds the receipt to the reservation identity and the exact approved bundle of the stage.
  const admitHeldOutRelease =
    (stageRequest: StageExecutionRequest) => async (cases: readonly LocalPrivateCase[]) => {
      throwIfLocalExecutionCancelled(input.signal)
      await admitHoldoutExposure({
        projectRoot: input.projectRoot,
        key,
        identity: {
          run_id: stageRequest.run_id,
          plan_digest: plan.content_digest,
          execution_identity_digest: executionIdentityDigest,
          approved_draft_digest: plan.approved_draft,
          evalset_digest: stageRequest.approved.evalset.content_digest,
          assignment_digest: stageRequest.approved.partition.assignment_digest,
          baseline_snapshot_digest: reservation.baseline_snapshot_digest,
          candidate_snapshot_digest: reservation.candidate_snapshot_digest,
          planned_repeats: plan.repeats,
        },
        cases,
      })
    }
  // Reservation is durable before this fence. Authority activation publishes its required
  // marker before its second clean-state audit, so neither side can miss the other.
  if (prepared.backend === "native")
    await assertPreparedAuthority(input.projectRoot, prepared.workspaceAuthorityBindingDigest)
  const imageSlots = unplannedImageSlots({
    plan,
    result: { observations: priorInventories.observations },
  })
  // Nothing between here and the `finally` below may throw, or the listener would stay.
  if (signal?.aborted) measurementCancellation.abort(signal.reason)
  const abortMeasurement =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => measurementCancellation.abort(signal.reason))
  const cycle = await runManualCycle(request, {
    ...(plan.measurement_policy.schema === "goppi.measurement_policy.v3"
      ? {
          comparison: {
            repeats: plan.repeats,
            independenceDeclared: plan.independence_declared ?? null,
            unplannedImage: (stage, id, arm, repeatIndex) =>
              imageSlots.has(slotKey(stage, repeatIndex, id, arm)),
            primary: async (stage, approved) => {
              const facts = await readAuthenticatedPairedStageEvidence({
                projectRoot: input.projectRoot,
                stage,
                context: { plan, approved, proposal: prepared.proposal, config },
              })
              const primary = facts.repeats[0]
              if (!primary) throw new Error("LOCAL_REPEAT_STAGE_MISMATCH")
              return primary
            },
          },
        }
      : {}),
    observeStageMicroseconds: () => Math.round(performance.now() * 1000),
    context: {
      projectFile: join(input.projectRoot, "goppi.project.json"),
      projectConfigDigest: config.content_digest,
      measurementPolicy: plan.measurement_policy,
      gatePolicy: plan.gate_policy,
      artifactAttestationKey: key,
    },
    ...localStore,
    artifactStore:
      resumeAudit === undefined
        ? localStore.artifactStore
        : {
            ...localStore.artifactStore,
            get: async (runId, stage, stageInputDigest) => {
              if (runId !== reservation.run_id) throw new LocalRunInventoryPresenceError()
              await assertRunnerObservationClosure({
                projectRoot: input.projectRoot,
                backend: prepared.backend,
                runId,
                stage,
                stageInputDigest,
                approved: prepared.approved,
                repeatCount: plan.repeats,
                observationsByAttempt,
                audit: resumeAudit,
                // Stage execution time never consumes the next lookup's scan allowance.
                deadline: performance.now() + 30_000,
                blockUnaccountedSpend:
                  isPiRunnerProfile(plan.runner.profile) ||
                  plan.runner.profile === "claude_code_2_1_341_native",
              })
              const artifact = await localStore.artifactStore.get(runId, stage, stageInputDigest)
              if (artifact !== undefined && prepared.backend === "docker")
                await assertReusableStageProducerSources({
                  projectRoot: input.projectRoot,
                  reservation,
                  plan: plan as LocalDockerCyclePlan,
                  artifact,
                  observations: priorInventories.observations,
                  key,
                })
              return artifact
            },
          },
    onReusedStage: (stage, approved) =>
      restoreReusedStageTransportStreak(
        budgetLedger,
        priorInventories.observations,
        stage,
        approved,
        plan,
      ),
    executeStage: async (stageRequest) => {
      if (prepared.backend === "native")
        await assertPreparedAuthority(input.projectRoot, prepared.workspaceAuthorityBindingDigest)
      throwIfLocalExecutionCancelled(input.signal)
      reportLocalExecutionProgress(input.onProgress, {
        phase: "stage_started",
        stage: stageRequest.stage,
        run_id: stageRequest.run_id,
      })
      throwIfLocalExecutionCancelled(input.signal)
      // Entirely reusable stages never resolve a model credential or construct a Docker executor.
      const commonStage = {
        ...(input.forSelfImprovementGate ? { forSelfImprovementGate: true } : {}),
        projectRoot: input.projectRoot,
        budgetLedger,
        ...(scope === undefined ? {} : { maxRunnerAttempts: scope.max_fresh_runner_attempts }),
        ...(input.onSettledAnswer === undefined
          ? {}
          : { recordSettledAnswer: input.onSettledAnswer }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(isExecutablePiRunnerProfile(plan.runner.profile) ||
        plan.runner.profile === "claude_code_2_1_341_native"
          ? { privateEnvironment }
          : {}),
        ...(localPlanRequiresHoldoutReceipt(plan)
          ? { admitHeldOutRelease: admitHeldOutRelease(stageRequest) }
          : {}),
        recordObservation: async (observation: LocalReceiptObservation) => {
          await recordLocalObservation(input.projectRoot, reservation, observation, key)
          if (plan.measurement_policy.schema === "goppi.measurement_policy.v3")
            for (const slot of unplannedImageSlots({
              plan,
              result: { observations: [observation] },
            }))
              imageSlots.add(slot)
        },
        recordTransportWait: (wait: import("./transport-wait.js").TransportWaitRecord) =>
          recordLocalTransportWait(input.projectRoot, reservation, wait, key),
        ...(input.transportWait === undefined ? {} : { transportWait: input.transportWait }),
        ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
        recordResumeReplay: (attemptId: string) =>
          recordLocalResumeReplay(input.projectRoot, reservation, attemptId, key),
        onStageStopped: (grade: GradeStoppedStage) => {
          gradeStoppedStage = grade
          abortMeasurement?.[Symbol.dispose]()
        },
        ...(admittedTrajectory === undefined ||
        trajectoryPlan === undefined ||
        trajectoryRunner === undefined
          ? {}
          : {
              recordPairedTrajectory: async (fact: PairedTrajectoryCaptureFact) => {
                const caseIds = fact.bundle.outcomes.map(({ case_id }) => case_id)
                const unit = pairedTrajectoryUnit(runId, fact)
                const context = createPairedTrajectorySourceContext({
                  planDigest: plan.content_digest,
                  executionIdentityDigest,
                  approvedDraftDigest: plan.approved_draft,
                  evalsetDigest: stageRequest.approved.evalset.content_digest,
                  splitPolicyDigest: stageRequest.approved.partition.split_policy_digest,
                  assignmentDigest: stageRequest.approved.partition.assignment_digest,
                  configDigest: config.content_digest,
                  runnerProfile: "pi_1_8_0",
                  runnerModel: trajectoryRunner.model,
                  runnerBaseIdentityDigest: trajectoryRunner.profile_identity_digest,
                  verifier: trajectoryPlan.verifier,
                  baselineSnapshotDigest: reservation.baseline_snapshot_digest,
                  candidateSnapshotDigest: reservation.candidate_snapshot_digest,
                  harness: fact.identity.harnessIdentities[fact.arm],
                  primaryPolicyDigest: plan.measurement_policy_digest,
                  rolloutBudget: stageRequest.patch.constraints.rollout_budget,
                  declaredRepeats: trajectoryPlan.repeats,
                  caseIds,
                })
                const needsResumeEvidence = fact.caseOrigins.some(
                  ({ origin }) => origin === "receipt_derived",
                )
                const resumeInventories = needsResumeEvidence
                  ? await loadLocalRunInventories(input.projectRoot, reservation, key)
                  : undefined
                const observations = resumeInventories?.observations ?? []
                const replayAttemptIds = resumeInventories?.resumeReplays ?? []
                await persistPairedTrajectory({
                  projectRoot: input.projectRoot,
                  admission: admittedTrajectory,
                  fact: {
                    unit,
                    context,
                    bundle: fact.bundle,
                    trace: fact.trace,
                    evalset: stageRequest.approved.evalset,
                    receipt: stageRequest.approved.partition,
                    expected_case_ids: caseIds,
                    case_origins: fact.caseOrigins,
                    verifier_observations: fact.verifierObservations,
                  },
                  resumeEvidence: {
                    observations: observations.flatMap((observation) =>
                      observation.operation === "runner" &&
                      observation.stage === unit.stage &&
                      observation.variant === unit.arm &&
                      ("repeat_index" in observation
                        ? observation.repeat_index === unit.repeat_index &&
                          observation.repeat_run_id === unit.repeat_run_id
                        : unit.repeat_index === 0)
                        ? [
                            {
                              unit,
                              case_id: observation.case_id,
                              operation: "runner" as const,
                              attempt_id: observation.receipt.attempt_id,
                              recorded_disposition:
                                observation.unknown_cost?.kind === "transport_error"
                                  ? ("agent_transport" as const)
                                  : receiptDisposition(observation.receipt),
                            },
                          ]
                        : [],
                    ),
                    replay_attempt_ids: replayAttemptIds,
                  },
                  key,
                })
              },
            }),
      }
      let stageContext: LocalStageContext
      switch (prepared.backend) {
        case "native":
          nativeExecutor ??=
            input.nativeExecutor ??
            createLocalNativeExecutor({
              projectRoot: input.projectRoot,
              snapshotValidator: validateNativeHarnessSnapshot,
              refuseWithoutPlace: true,
            })
          stageContext = {
            ...commonStage,
            backend: "native",
            plan: prepared.plan,
            snapshots: prepared.snapshots,
            execute: nativeExecutor,
            piProfilesByArm: prepared.piProfilesByArm,
            ...(prepared.claudePromptByArm === undefined
              ? {}
              : { claudePromptByArm: prepared.claudePromptByArm }),
          }
          break
        case "docker": {
          const isolatedDeclared = stageRequest.approved.evalset.cases.some(
            (item) => item.candidate_call_digest !== undefined,
          )
          const isolatedCaseCount = orderedDevelopmentStageCaseIds(
            stageRequest.approved.partition,
            stageRequest.stage,
          ).length
          if (isolatedDeclared && (isolatedCaseCount < 1 || isolatedCaseCount > 200))
            throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
          let isolatedEvidencePort:
            | (() => ReturnType<typeof createIsolatedEvidencePort>)
            | undefined
          if (isolatedDeclared) {
            const readScope = isolatedReadScopes?.get(stageRequest.stage)
            if (readScope === undefined || readScope.currentCaseCount !== isolatedCaseCount)
              throw new LocalDockerStageError("EXECUTION_CONFLICT")
            const existing = await loadLocalRunInventories(input.projectRoot, reservation, key)
            const maxAtStageEnd =
              readScope.existingObservationEntries +
              3 * 2 * isolatedCaseCount * prepared.plan.repeats
            if (existing.observations.length > maxAtStageEnd)
              throw new LocalDockerStageError("EXECUTION_CONFLICT")
            isolatedEvidencePort = () =>
              createIsolatedEvidencePort({
                projectRoot: input.projectRoot,
                reservation,
                key,
                readBudget: createIsolatedEvidenceReadBudget(readScope),
              })
          }
          dockerExecutor ??= createLocalDockerExecutor({
            projectRoot: input.projectRoot,
            dockerExecutable: input.dockerExecutable ?? "docker",
          })
          stageContext = {
            ...commonStage,
            plan: prepared.plan,
            snapshots: prepared.snapshots,
            execute: dockerExecutor,
            piProfilesByCaseId: prepared.piProfilesByCaseId,
            ...(isolatedEvidencePort === undefined ? {} : { isolatedEvidencePort }),
          }
          break
        }
        default:
          return assertNever(prepared)
      }
      const execution = await executeLocalStage(stageRequest, stageContext)
      if (prepared.backend === "native")
        await assertPreparedAuthority(input.projectRoot, prepared.workspaceAuthorityBindingDigest)
      if (credentialFailure !== undefined) throw credentialFailure
      throwIfCancelledBeforeStop()
      reportLocalExecutionProgress(input.onProgress, {
        phase: "stage_completed",
        stage: stageRequest.stage,
        run_id: stageRequest.run_id,
      })
      return execution
    },
    attestExecution: async (execution, stageRequest) => {
      if (prepared.backend === "native")
        await assertPreparedAuthority(input.projectRoot, prepared.workspaceAuthorityBindingDigest)
      throwIfLocalExecutionCancelled(input.signal)
      return attestLocalExecution(input.projectRoot, execution, stageRequest)
    },
    storeMeasurementReceipt: async (receipt) => {
      throwIfLocalExecutionCancelled(input.signal)
      await writeImmutableProjectJson(
        input.projectRoot,
        `.goppi/evidence/measurements/${receipt.content_digest.slice(7)}.json`,
        receipt,
      )
      return sealMeasurementReceiptReference({
        schema: "goppi.measurement_receipt_reference.v1",
        run_id: receipt.run_id,
        stage: receipt.stage,
        stage_input_digest: receipt.stage_input_digest,
        receipt_digest: receipt.content_digest,
        storage_key_digest: calculateLengthPrefixedSha256([
          "goppi:local-measurement-storage:v1",
          receipt.content_digest,
        ]),
      })
    },
  }).finally(() => abortMeasurement?.[Symbol.dispose]())
  const stoppedStageGrades = await gradeStoppedStage?.()
  const finalInventories = await loadLocalRunInventories(input.projectRoot, reservation, key)
  const observations = finalInventories.observations
  // Sealed into the result so the downtime travels with the run rather than beside it. Omitted
  // when the run never waited, which keeps the bytes of results sealed before waits existed.
  const transportWaits = finalInventories.transportWaits
  // Sealed for the same reason: a resumed run must say what the resume cost rather than let
  // those units read as infrastructure failures. Omitted for a run that never paid it.
  const resumeReplays = finalInventories.resumeReplays
  throwIfCancelledBeforeStop()
  const common = {
    backend: prepared.backend,
    reservation,
    cycle,
    profile:
      plan.runner.profile === "deterministic_node_conformance"
        ? "synthetic_conformance"
        : plan.runner.profile,
    observations,
    ...(transportWaits.length === 0 ? {} : { transport_waits: transportWaits }),
    ...(resumeReplays.length === 0 ? {} : { resume_replays: resumeReplays }),
    // Written only when a stage stopped and a session of it was graded or its grading was cut off,
    // which keeps the bytes of every other result. The gate and the measurement never read it.
    ...(stoppedStageGrades === undefined ? {} : { stopped_stage_grades: stoppedStageGrades }),
  } as const
  const persistResult = async (value: Parameters<typeof storeLocalRunResult>[1]) => {
    if (prepared.backend === "native")
      await assertPreparedAuthority(input.projectRoot, prepared.workspaceAuthorityBindingDigest)
    return storeLocalRunResult(input.projectRoot, value, key)
  }
  if (localPlanRequiresHoldoutReceipt(plan)) {
    const holdoutExposure = await resolveHoldoutExposureBinding(
      input.projectRoot,
      runId,
      key,
      cycle.stage_artifacts.some(
        (artifact) => partitionForDevelopmentStage(artifact.stage) === "confirm",
      ),
    )
    return persistResult({
      schema: "goppi.local_run_result.v4",
      ...common,
      holdout_exposure: holdoutExposure,
    })
  }
  return persistResult({
    schema: "goppi.local_run_result.v4",
    ...common,
  })
}

async function attestLocalExecution(
  projectRoot: string,
  raw: unknown,
  request: StageExecutionRequest,
) {
  const execution = parseStageExecution(raw)
  if (execution.kind === "stopped") throw new Error("LOCAL_STAGE_NOT_COMPLETED")
  const bundles =
    execution.kind === "completed"
      ? [execution.baseline, execution.candidate]
      : execution.repeats.flatMap((repeat) => [repeat.baseline, repeat.candidate])
  await Promise.all(
    bundles.map((bundle) =>
      writeImmutableProjectJson(
        projectRoot,
        `.goppi/evidence/verifier/${bundle.content_digest.slice(7)}.json`,
        bundle,
      ),
    ),
  )
  if (execution.kind === "completed_repeats") {
    const repeats = buildStageRepeatRegistry(execution.repeats)
    return sealStageExecutionAttestation({
      schema: "goppi.stage_execution_attestation.v2",
      run_id: request.run_id,
      stage: request.stage,
      stage_input_digest: request.stage_input_digest,
      project_config_digest: request.project_config_digest,
      case_ids: execution.repeats[0]?.baseline.outcomes.map((outcome) => outcome.case_id),
      expected_repeats: repeats.length,
      repeats,
      repeat_set_digest: calculateRepeatSetDigest(repeats),
    })
  }
  const variant = (bundle: typeof execution.baseline) => ({
    evidence_digest: bundle.content_digest,
    trace_digest: bundle.trace_digest,
    binding_digest: executionBindingDigest(bundle),
  })
  return sealStageExecutionAttestation({
    schema: "goppi.stage_execution_attestation.v1",
    run_id: request.run_id,
    stage: request.stage,
    stage_input_digest: request.stage_input_digest,
    project_config_digest: request.project_config_digest,
    case_ids: execution.baseline.outcomes.map((outcome) => outcome.case_id),
    baseline: variant(execution.baseline),
    candidate: variant(execution.candidate),
  })
}

function pairedTrajectoryUnit(
  cycleRunId: string,
  fact: PairedTrajectoryCaptureFact,
): PairedTrajectoryUnitIdentity {
  const stageRunId = fact.identity.runId
  return {
    cycle_run_id: cycleRunId,
    stage_run_id: stageRunId,
    stage: fact.identity.logicalStage,
    stage_input_digest: fact.identity.stageInputDigest,
    repeat_index: fact.identity.repeat?.index ?? 0,
    repeat_run_id: fact.identity.repeat?.runId ?? stageRunId,
    arm: fact.arm,
  }
}

function assertNever(value: never): never {
  throw new TypeError(`Unexpected cycle backend: ${JSON.stringify(value)}`)
}

/** The alias's sealed run, replayed, or its unfinished current reservation with the key. */
async function openLocalRun(
  input: LocalCycleInput,
  plan: LocalCyclePlan,
): Promise<
  | Readonly<{ sealed: LocalRunResult; prior?: undefined }>
  | Readonly<{
      sealed?: undefined
      prior?: Readonly<{ reservation: CurrentLocalRunReservation; key: Uint8Array }>
    }>
> {
  const reservation = await loadOptionalReservation(input.projectRoot, input.runAlias)
  if (reservation === undefined) return {}
  assertReservationMatchesPlan(reservation, plan)
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false })
  if (await localRunResultExists(input.projectRoot, reservation.run_id))
    return { sealed: await replaySealedLocalCycle(input, plan, reservation, key) }
  if (reservation.schema !== "goppi.local_run_reservation.v3")
    throw new LocalRunInventoryPresenceError()
  if (plan.measurement_policy.schema === "goppi.measurement_policy.v2")
    assertGateStatement(
      "continue",
      input.forSelfImprovementGate,
      reservation.for_self_improvement_gate,
    )
  return { prior: { reservation, key } }
}

/**
 * An unfinished run resumes only while its inventory is present and it began with this goppi's
 * fixed programs, checked before any stage is reused or any attempt rebuilt, which would run the
 * current fixed programs beside the ones the run began with.
 */
async function assertResumable(
  root: string,
  prior: Readonly<{ reservation: CurrentLocalRunReservation; key: Uint8Array }>,
): Promise<void> {
  const marker = await verifyLocalRunInventoryPresence(root, prior.reservation, prior.key)
  assertFixedProgramResumable(recordedFixedProgramVersion(marker, prior.reservation))
}

async function loadOptionalReservation(
  root: string,
  alias: string,
): Promise<LocalRunReservation | undefined> {
  try {
    return await loadLocalRunReservation(root, alias)
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
}

async function replaySealedLocalCycle(
  input: LocalCycleInput,
  plan: LocalCyclePlan,
  reservation: LocalRunReservation,
  key: Uint8Array,
): Promise<LocalRunResult> {
  assertReservationMatchesPlan(reservation, plan)
  const completed = await loadLocalRunResult(input.projectRoot, input.runAlias, key)
  if (input.pauseAfterStage !== undefined) {
    const scope = await loadLocalExecutionScope(input.projectRoot, input.runAlias, key)
    if (scope?.pause_after_stage !== input.pauseAfterStage)
      throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT")
  }
  await verifyLocalRepeatedEvidence(input.projectRoot, completed)
  throwIfLocalExecutionCancelled(input.signal)
  return completed
}

/** A reserved run whose stored snapshot differs was started by another version or with other inputs. */
async function prepareDockerRun(
  input: Parameters<typeof prepareLocalDockerCycle>[0],
  reserved: boolean,
): ReturnType<typeof prepareLocalDockerCycle> {
  try {
    return await prepareLocalDockerCycle(input)
  } catch (cause) {
    if (reserved && cause instanceof Error && cause.message === "DOCKER_SNAPSHOT_DIGEST_MISMATCH")
      throw new LocalRunIdentityConflictError("execution", { cause })
    throw cause
  }
}

function assertReservationMatchesPlan(
  reservation: LocalRunReservation,
  plan: LocalCyclePlan,
): void {
  const backend = isLocalNativeCyclePlan(plan) ? "native" : "docker"
  if (
    reservation.plan_digest !== plan.content_digest ||
    (reservation.backend ?? "docker") !== backend
  )
    throw new LocalRunIdentityConflictError("plan")
}

async function resolveNativeExecutionScope(
  input: Readonly<{
    projectRoot: string
    alias: string
    plan: LocalNativeCyclePlan
    prepared: Awaited<ReturnType<typeof prepareLocalNativeCycle>>
    key: Uint8Array
    requestedPauseAfterStage?: LocalExecutionPauseStage
    priorReservation?: LocalRunReservation
  }>,
) {
  const existing = await loadLocalExecutionScope(input.projectRoot, input.alias, input.key)
  if (existing !== undefined) {
    const expectedCeiling = calculateExecutionScopeRunnerCeiling(
      input.prepared.approved.partition.assignments,
      input.plan.repeats,
      existing.pause_after_stage,
    )
    if (
      existing.plan_digest !== input.plan.content_digest ||
      existing.base_execution_identity_digest !== input.prepared.executionIdentityDigest ||
      existing.approved_draft_digest !== input.plan.approved_draft ||
      existing.evalset_digest !== input.prepared.approved.evalset.content_digest ||
      existing.assignment_digest !== input.prepared.approved.partition.assignment_digest ||
      existing.max_fresh_runner_attempts !== expectedCeiling ||
      (input.requestedPauseAfterStage !== undefined &&
        input.requestedPauseAfterStage !== existing.pause_after_stage) ||
      (input.priorReservation !== undefined &&
        input.priorReservation.execution_identity_digest !==
          existing.scoped_execution_identity_digest)
    )
      throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT")
    return existing
  }
  if (input.priorReservation !== undefined) {
    if (input.requestedPauseAfterStage === undefined) {
      if (
        input.priorReservation.execution_identity_digest !== input.prepared.executionIdentityDigest
      )
        throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_REQUIRED")
      return undefined
    }
    const recovered = createNativeExecutionScope(input, input.requestedPauseAfterStage)
    if (
      input.priorReservation.execution_identity_digest !==
        recovered.scoped_execution_identity_digest ||
      input.priorReservation.execution_scope_digest !== recovered.content_digest ||
      input.priorReservation.plan_digest !== input.plan.content_digest
    )
      throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT")
    return recovered
  }
  if (input.requestedPauseAfterStage === undefined) return undefined
  return createNativeExecutionScope(input, input.requestedPauseAfterStage)
}

function createNativeExecutionScope(
  input: Readonly<{
    alias: string
    plan: LocalNativeCyclePlan
    prepared: Awaited<ReturnType<typeof prepareLocalNativeCycle>>
    key: Uint8Array
  }>,
  pauseAfterStage: LocalExecutionPauseStage,
) {
  const maxFreshRunnerAttempts = calculateExecutionScopeRunnerCeiling(
    input.prepared.approved.partition.assignments,
    input.plan.repeats,
    pauseAfterStage,
  )
  const scopedExecutionIdentityDigest = calculateScopedExecutionIdentity({
    baseExecutionIdentityDigest: input.prepared.executionIdentityDigest,
    pauseAfterStage,
    maxFreshRunnerAttempts,
  })
  return sealLocalExecutionScope(
    {
      schema: "goppi.local_execution_scope.v1",
      alias: input.alias,
      backend: "native",
      plan_digest: input.plan.content_digest,
      base_execution_identity_digest: input.prepared.executionIdentityDigest,
      scoped_execution_identity_digest: scopedExecutionIdentityDigest,
      approved_draft_digest: input.plan.approved_draft,
      evalset_digest: input.prepared.approved.evalset.content_digest,
      assignment_digest: input.prepared.approved.partition.assignment_digest,
      pause_after_stage: pauseAfterStage,
      max_fresh_runner_attempts: maxFreshRunnerAttempts,
    },
    input.key,
  )
}

async function publishScopeForReservation(
  root: string,
  reservation: LocalRunReservation,
  scope: ReturnType<typeof sealLocalExecutionScope>,
  key: Uint8Array,
): Promise<void> {
  if (
    reservation.execution_scope_digest !== scope.content_digest ||
    reservation.execution_identity_digest !== scope.scoped_execution_identity_digest ||
    reservation.plan_digest !== scope.plan_digest
  )
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT")
  const existing = await loadLocalExecutionScope(root, reservation.alias, key)
  if (existing === undefined) await storeLocalExecutionScope(root, scope, key)
  else if (existing.content_digest !== scope.content_digest)
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT")
}
