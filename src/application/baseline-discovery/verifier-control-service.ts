import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { assertNativeAutomationAllowed } from "../../project/automation-policy.js"
import { ProjectError } from "../../project/errors.js"
import { assertNativeRunPlaces } from "../../runtime/native-cache.js"
import {
  calculateAnyNativeRequestDigest,
  type NativeProcessReceipt,
  NativeProcessRequestSchema,
  NativeProcessRequestV2Schema,
} from "../../runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../runtime/native-executor.js"
import {
  createLocalVerifierExecutionPlanV2,
  parseLocalVerifierResponseV2,
} from "../../verifier/local-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../verifier/native-runtime-identity.js"
import { nativeRequestLimits } from "../live-execution/arm-requests.js"
import { throwIfLocalExecutionCancelled } from "../live-execution/cancellation.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { validateAnyNativeHarnessSnapshot } from "../live-execution/native-snapshot-validation.js"
import { assertVerifierImportsInside } from "../live-execution/native-verifier-imports.js"
import {
  type AttemptState,
  inspectBaselineActivity,
  readAttemptStates,
} from "./activity-inspection.js"
import {
  acquireBaselineActivity,
  type BaselineActivityTestHooks,
  finalizeBaselineActivity,
  scanBaselineActivity,
} from "./baseline-activity-admission.js"
import {
  BASELINE_ACTIVITY_LIMITS,
  type BaselineActivityInspectionData,
  type BaselineActivityReconciliationData,
  BaselineActivityReconciliationDataSchema,
  type BaselineActivityReconciliationSpec,
  BaselineActivityReconciliationSpecSchema,
  sealBaselineActivityAttestation,
  sealBaselineActivityReconciliationResult,
} from "./baseline-activity-contracts.js"
import { createBaselineActivityStore } from "./baseline-activity-store.js"
import { BaselineDiscoveryError } from "./errors.js"
import {
  loadAuthenticatedPreparedBaselineDiscoverySource,
  readAuthenticatedBaselineDiscoveryControlRecords,
} from "./service.js"
import {
  BASELINE_VERIFIER_CONTROL_LIMITS,
  type BaselineVerifierControlCommandData,
  BaselineVerifierControlCommandDataSchema,
  type BaselineVerifierControlIntent,
  type BaselineVerifierControlSuiteSpec,
  BaselineVerifierControlSuiteSpecSchema,
  type BaselineVerifierControlSummary,
  calculateBaselineVerifierControlSpecDigest,
  sealBaselineVerifierControlIntent,
  sealBaselineVerifierControlSummary,
} from "./verifier-control-contracts.js"
import { createBaselineVerifierControlStore } from "./verifier-control-store.js"

export type BaselineVerifierControlServiceTestHooks = Readonly<{
  activity?: BaselineActivityTestHooks
  afterIntent?: (intent: BaselineVerifierControlIntent) => void | Promise<void>
  beforeVerifierDispatch?: (ordinal: number) => void | Promise<void>
  beforeSummary?: (summary: BaselineVerifierControlSummary) => void | Promise<void>
  afterSummary?: (summary: BaselineVerifierControlSummary) => void | Promise<void>
}>

export type BaselineActivityReconciliationTestHooks = Pick<
  BaselineActivityTestHooks,
  "hostname" | "isProcessAlive"
> &
  Readonly<{
    afterReconciliationHistoryScan?: () => void | Promise<void>
    beforeActiveReservationRescan?: () => void | Promise<void>
    beforeExecuteResultCheck?: () => void | Promise<void>
    beforeExecuteReleaseCheck?: () => void | Promise<void>
    beforeCheckClosureCheck?: () => void | Promise<void>
  }>

export async function checkPreparedBaselineVerifierControls(input: {
  projectRoot: string
  alias: string
  specPath: string
  createExecutor?: typeof createLocalNativeExecutor
  signal?: AbortSignal
  testHooks?: BaselineVerifierControlServiceTestHooks
}): Promise<BaselineVerifierControlCommandData | BaselineActivityInspectionData> {
  throwIfLocalExecutionCancelled(input.signal)
  const budget = { remainingBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxMetadataBytes }
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false, budget })
  const spec = BaselineVerifierControlSuiteSpecSchema.parse(
    JSON.parse(
      await readProjectFile(input.projectRoot, input.specPath, {
        maxBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxSpecBytes,
        budget,
      }),
    ),
  )
  const specDigest = calculateBaselineVerifierControlSpecDigest(spec)
  const controlStore = createBaselineVerifierControlStore({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
  })
  const [existingIntent, existingSummary] = await Promise.all([
    controlStore.readIntent(spec.suite_id),
    controlStore.readSummary(spec.suite_id),
  ])
  if (existingSummary !== undefined) {
    const records = await readAuthenticatedBaselineDiscoveryControlRecords({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
    })
    assertSuiteBinding(input.alias, specDigest, existingIntent, existingSummary)
    const pending = await closeSummaryAdmission(input, budget, key, existingSummary)
    if (pending !== undefined) return pending
    // Goppi 0.0.5 ran the verifier in the project. Its result does not show that this one can run.
    await assertPreparedVerifierImportsInside(input.projectRoot, records)
    return projectSummary(existingSummary)
  }
  if (existingIntent !== undefined) {
    if (existingIntent.spec_digest !== specDigest)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
    let inspection = await inspectBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      suiteId: spec.suite_id,
      readContext: { key, budget },
      ...(input.testHooks?.activity === undefined
        ? {}
        : {
            testHooks: {
              ...(input.testHooks.activity.hostname === undefined
                ? {}
                : { hostname: input.testHooks.activity.hostname }),
              ...(input.testHooks.activity.isProcessAlive === undefined
                ? {}
                : { isProcessAlive: input.testHooks.activity.isProcessAlive }),
            },
          }),
    })
    if (
      inspection.owner_status === "same_host_not_live" &&
      (inspection.attempt_counts.reserved > 0 || inspection.attempt_counts.cleanup_pending > 0)
    ) {
      const executor = (input.createExecutor ?? createLocalNativeExecutor)({
        projectRoot: input.projectRoot,
        snapshotValidator: validateAnyNativeHarnessSnapshot,
      })
      for (const { attempt_id: attemptId } of existingIntent.controls)
        await executor.recover(attemptId)
      inspection = await inspectBaselineActivity({
        projectRoot: input.projectRoot,
        alias: input.alias,
        suiteId: spec.suite_id,
        readContext: { key, budget },
        ...(input.testHooks?.activity === undefined
          ? {}
          : {
              testHooks: {
                ...(input.testHooks.activity.hostname === undefined
                  ? {}
                  : { hostname: input.testHooks.activity.hostname }),
                ...(input.testHooks.activity.isProcessAlive === undefined
                  ? {}
                  : { isProcessAlive: input.testHooks.activity.isProcessAlive }),
              },
            }),
      })
    }
    if (
      inspection.owner_status === "same_host_not_live" &&
      inspection.attempt_counts.cleanup_pending === 0 &&
      inspection.attempt_counts.absent + inspection.attempt_counts.cleanup_complete ===
        inspection.attempt_counts.expected
    ) {
      const attempts = await readAttemptStates(
        input.projectRoot,
        existingIntent.controls.map(({ attempt_id: attemptId }) => attemptId),
        budget,
      )
      const summary = incompleteSummary(input.alias, existingIntent, attempts, key)
      await controlStore.writeSummary(summary)
      const pending = await closeSummaryAdmission(input, budget, key, summary)
      if (pending !== undefined) return pending
      return projectSummary(summary)
    }
    return inspection
  }

  await assertNativeAutomationAllowed(input.projectRoot)
  const prepared = await loadAuthenticatedPreparedBaselineDiscoverySource({
    projectRoot: input.projectRoot,
    alias: input.alias,
    budget,
  })
  if ((await controlStore.listSuiteIds()).length >= BASELINE_VERIFIER_CONTROL_LIMITS.maxSuites)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")

  const planned = planControls(spec, prepared)
  await assertPreparedVerifierImportsInside(input.projectRoot, prepared)
  const intent = sealBaselineVerifierControlIntent(
    {
      schema: "goppi.baseline_verifier_control_intent.v1",
      alias: input.alias,
      suite_id: spec.suite_id,
      preparation_digest: prepared.preparation.content_digest,
      input_binding_digest: prepared.preparation.input_binding_digest,
      spec_digest: specDigest,
      controls: planned.map(({ control, attemptId, requestDigest }) => ({
        control_id: control.control_id,
        case_id: control.case_id,
        expected_outcome: control.expected_outcome,
        attempt_id: attemptId,
        request_digest: requestDigest,
      })),
    },
    key,
  )
  let activity: Awaited<ReturnType<typeof acquireBaselineActivity>>
  try {
    activity = await acquireBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
      preparationDigest: prepared.preparation.content_digest,
      inputBindingDigest: prepared.preparation.input_binding_digest,
      operation: "check_verifier",
      suiteId: spec.suite_id,
      intentDigest: intent.content_digest,
      attemptIds: planned.map(({ attemptId }) => attemptId),
      ...(input.testHooks?.activity === undefined ? {} : { testHooks: input.testHooks.activity }),
    })
  } catch (cause) {
    if (cause instanceof BaselineDiscoveryError && cause.code === "BASELINE_DISCOVERY_BUSY") {
      const inspection = await inspectBaselineActivity({
        projectRoot: input.projectRoot,
        alias: input.alias,
        suiteId: spec.suite_id,
        readContext: { key, budget },
      })
      if (
        inspection.owner_status === "same_host_not_live" &&
        inspection.attempt_counts.expected >= 2 &&
        inspection.attempt_counts.absent === inspection.attempt_counts.expected
      ) {
        const scan = await scanBaselineActivity({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          preparationDigest: prepared.preparation.content_digest,
          inputBindingDigest: prepared.preparation.input_binding_digest,
        })
        if (scan.active === undefined) return inspection
        await finalizeBaselineActivity({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          reservation: scan.active,
          basis: "automatic_quiescent",
          closureDigest: calculateLengthPrefixedSha256([
            "goppi:baseline-verifier-control-preintent-release:v1",
            scan.active.content_digest,
          ]),
        })
        activity = await acquireBaselineActivity({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          preparationDigest: prepared.preparation.content_digest,
          inputBindingDigest: prepared.preparation.input_binding_digest,
          operation: "check_verifier",
          suiteId: spec.suite_id,
          intentDigest: intent.content_digest,
          attemptIds: planned.map(({ attemptId }) => attemptId),
          ...(input.testHooks?.activity === undefined
            ? {}
            : { testHooks: input.testHooks.activity }),
        })
      } else return inspection
    } else {
      throw cause
    }
  }
  try {
    throwIfLocalExecutionCancelled(input.signal)
    // Revalidate eligibility under admission before durable intent and the first verifier dispatch.
    await loadAuthenticatedPreparedBaselineDiscoverySource({
      projectRoot: input.projectRoot,
      alias: input.alias,
      budget,
    })
    throwIfLocalExecutionCancelled(input.signal)
    await assertNativeAutomationAllowed(input.projectRoot)
    await assertNativeRunPlaces(input.projectRoot)
    throwIfLocalExecutionCancelled(input.signal)
  } catch (cause) {
    await activity.release({
      basis: "automatic_quiescent",
      closureDigest: calculateLengthPrefixedSha256([
        "goppi:baseline-verifier-control-preintent-failure-release:v1",
        activity.reservation.content_digest,
      ]),
    })
    throw cause
  }
  await controlStore.writeIntent(intent)
  await input.testHooks?.afterIntent?.(intent)

  const executor = (input.createExecutor ?? createLocalNativeExecutor)({
    projectRoot: input.projectRoot,
    snapshotValidator: validateAnyNativeHarnessSnapshot,
  })
  const rows: BaselineVerifierControlSummary["rows"][number][] = []
  let operationalFailure = false
  for (const [ordinal, item] of planned.entries()) {
    if (operationalFailure || input.signal?.aborted) {
      rows.push(unstartedRow(item, input.signal?.aborted === true ? "cancellation" : "failure"))
      operationalFailure = true
      continue
    }
    await input.testHooks?.beforeVerifierDispatch?.(ordinal)
    await assertNativeAutomationAllowed(input.projectRoot)
    const execution = await executor.execute(item.request, {
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if ("cleanup" in execution && execution.cleanup === "pending")
      return inspectBaselineActivity({
        projectRoot: input.projectRoot,
        alias: input.alias,
        suiteId: spec.suite_id,
        readContext: { key, budget },
      })
    const row = observationRow(item, execution)
    rows.push(row)
    if (row.observed_category === "operational_failure") operationalFailure = true
  }
  const cancelled = input.signal?.aborted === true
  const controlsMatch =
    operationalFailure || cancelled ? null : rows.every(({ matched }) => matched === true)
  const summary = sealBaselineVerifierControlSummary(
    {
      schema: "goppi.baseline_verifier_control_summary.v1",
      alias: input.alias,
      suite_id: spec.suite_id,
      preparation_digest: prepared.preparation.content_digest,
      spec_digest: specDigest,
      intent_digest: intent.content_digest,
      evidence_scope: "verifier_control_observation",
      execution_status: cancelled
        ? "incomplete_terminal"
        : operationalFailure
          ? "operational_failure"
          : "completed",
      controls_match: controlsMatch,
      rows,
      goppi_runner_started: false,
      goppi_credential_resolver_called: false,
      goppi_model_credentials_injected: false,
      verifier_external_network_or_model_contact: "not_observed",
      evaluation_outcome: false,
      approval_created: false,
      grant_consumed: false,
    },
    key,
  )
  await input.testHooks?.beforeSummary?.(summary)
  await controlStore.writeSummary(summary)
  await input.testHooks?.afterSummary?.(summary)
  await activity.release({ basis: "owner_completed", closureDigest: summary.content_digest })
  return projectSummary(summary)
}

export async function reconcileBaselineActivity(input: {
  projectRoot: string
  alias: string
  attestationPath: string
  testHooks?: BaselineActivityReconciliationTestHooks | undefined
}): Promise<BaselineActivityReconciliationData | BaselineActivityInspectionData> {
  const budget = { remainingBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxMetadataBytes }
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false, budget })
  const spec = BaselineActivityReconciliationSpecSchema.parse(
    JSON.parse(
      await readProjectFile(input.projectRoot, input.attestationPath, {
        maxBytes: BASELINE_ACTIVITY_LIMITS.maxArtifactBytes,
        budget,
      }),
    ),
  )
  if (spec.run_alias !== input.alias)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  const records = await readAuthenticatedBaselineDiscoveryControlRecords({
    projectRoot: input.projectRoot,
    alias: input.alias,
    budget,
  })
  const activityStore = createBaselineActivityStore({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
  })
  const names = await activityStore.listReconciliationNames(spec.admission_generation)
  await input.testHooks?.afterReconciliationHistoryScan?.()
  let existingAttestation: ReturnType<typeof sealBaselineActivityAttestation> | undefined
  let existingGeneration: number | undefined
  for (const name of names.filter((value) => value.endsWith("-attestation.json"))) {
    const generation = Number(name.slice(0, 4))
    const candidate = await activityStore.readAttestation(spec.admission_generation, generation)
    if (candidate?.attestation_id !== spec.attestation_id) continue
    assertAttestationSpec(candidate, spec)
    existingAttestation = candidate
    existingGeneration = generation
    break
  }
  if (existingAttestation !== undefined && existingGeneration !== undefined) {
    const reservation = await activityStore.readReservation(spec.admission_generation)
    if (
      reservation === undefined ||
      reservation.content_digest !== spec.admission_reservation_digest
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
    if (spec.operation === "execute_baseline") {
      const result = await activityStore.readReconciliationResult(
        spec.admission_generation,
        existingGeneration,
      )
      if (result !== undefined) {
        assertReconciliationResultBinding(result, reservation, existingAttestation)
        const pending = await finalizeOperatorClosureFresh({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          reservation,
          attestation: existingAttestation,
          closureDigest: result.content_digest,
          targetDigest: spec.reconciliation_target_digest,
          operation: "execute_baseline",
          ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
        })
        if (pending !== undefined) return pending
        return projectExecuteReconciliation(result)
      }
    } else {
      const reconciliationResult = await activityStore.readReconciliationResult(
        spec.admission_generation,
        existingGeneration,
      )
      if (
        reconciliationResult?.operation === "check_verifier" &&
        reconciliationResult.reconciliation_status === "verifier_preintent_operator_attested"
      ) {
        assertReconciliationResultBinding(reconciliationResult, reservation, existingAttestation)
        const pending = await finalizeOperatorClosureFresh({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          reservation,
          attestation: existingAttestation,
          closureDigest: reconciliationResult.content_digest,
          targetDigest: spec.reconciliation_target_digest,
          operation: "check_verifier",
          suiteId: spec.suite_id as string,
          ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
        })
        if (pending !== undefined) return pending
        return projectPreIntentReconciliation(reconciliationResult)
      }
      const summary = await createBaselineVerifierControlStore({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key,
        budget,
      }).readSummary(spec.suite_id as string)
      if (summary !== undefined && summary.execution_status === "incomplete_operator_attested") {
        if (
          summary.alias !== input.alias ||
          summary.suite_id !== spec.suite_id ||
          summary.preparation_digest !== reservation.preparation_digest ||
          summary.intent_digest !== spec.intent_digest
        )
          throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
        const pending = await finalizeOperatorClosureFresh({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
          reservation,
          attestation: existingAttestation,
          closureDigest: summary.content_digest,
          targetDigest: spec.reconciliation_target_digest,
          operation: "check_verifier",
          suiteId: spec.suite_id as string,
          ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
        })
        if (pending !== undefined) return pending
        return projectCheckReconciliation(spec, summary, existingAttestation.content_digest)
      }
    }
  }
  const replayCompleted = () =>
    replayCompletedReconciliationAfterConcurrentRelease({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
      spec,
    })
  const completedAfterHistoryScan = await replayCompleted()
  if (completedAfterHistoryScan !== undefined) return completedAfterHistoryScan
  let inspection: BaselineActivityInspectionData
  try {
    inspection = await inspectBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      ...(spec.suite_id === null ? {} : { suiteId: spec.suite_id }),
      ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
      readContext: { key, budget },
    })
  } catch (cause) {
    const replay = await replayCompleted()
    if (replay !== undefined) return replay
    throw cause
  }
  if (
    inspection.operation !== spec.operation ||
    (existingAttestation === undefined &&
      inspection.activity_state_digest !== spec.activity_state_digest) ||
    inspection.reconciliation_target_digest !== spec.reconciliation_target_digest ||
    inspection.owner_status === "same_host_live" ||
    (spec.operation === "execute_baseline" && inspection.owner_status === "same_host_not_live")
  ) {
    const replay = await replayCompleted()
    return replay ?? inspection
  }
  if (records.consumption !== undefined || records.result !== undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
  await input.testHooks?.beforeActiveReservationRescan?.()
  const active = (
    await scanBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
      preparationDigest: records.preparation.content_digest,
      inputBindingDigest: records.preparation.input_binding_digest,
      ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
    })
  ).active
  if (active === undefined) {
    const completed = await replayCompleted()
    if (completed !== undefined) return completed
    await inspectBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      ...(spec.suite_id === null ? {} : { suiteId: spec.suite_id }),
      ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
      readContext: { key, budget },
    })
    const replay = await replayCompleted()
    if (replay !== undefined) return replay
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  }
  if (
    active.content_digest !== spec.admission_reservation_digest ||
    active.generation !== spec.admission_generation ||
    active.operation !== spec.operation ||
    active.suite_id !== spec.suite_id ||
    active.intent_digest !== spec.intent_digest ||
    active.preparation_digest !== spec.preparation_digest
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  const usedGenerations = new Set(names.map((name) => Number(name.slice(0, 4))))
  const generation =
    existingGeneration ??
    [...Array(BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAdmission).keys()].find(
      (candidate) => !usedGenerations.has(candidate),
    )
  if (generation === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  const attestation =
    existingAttestation ??
    sealBaselineActivityAttestation(
      {
        ...spec,
        schema: "goppi.baseline_activity_attestation.v1",
        attestation_generation: generation,
      },
      key,
    )
  if (existingAttestation === undefined) await activityStore.writeAttestation(attestation)

  if (spec.operation === "check_verifier") {
    await input.testHooks?.beforeCheckClosureCheck?.()
    let closureInspection: BaselineActivityInspectionData
    try {
      closureInspection = await inspectBaselineActivity({
        projectRoot: input.projectRoot,
        alias: input.alias,
        suiteId: spec.suite_id as string,
        ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
        readContext: { key, budget },
      })
    } catch (cause) {
      if (
        !isExpectedReconciliationGenerationDirectoryChange(
          cause,
          input.alias,
          spec.admission_generation,
        )
      )
        throw cause
      const recovered = await readExactSelectedPreIntentResultAfterClosureInspectionFailure({
        activityStore,
        reservation: active,
        attestation,
        attestationGeneration: generation,
        spec,
      })
      if (recovered === undefined) throw cause
      const pending = await finalizeOperatorClosureFresh({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key,
        budget,
        reservation: active,
        attestation: recovered.attestation,
        closureDigest: recovered.result.content_digest,
        targetDigest: spec.reconciliation_target_digest,
        operation: "check_verifier",
        suiteId: spec.suite_id as string,
        ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
      })
      if (pending !== undefined) throw cause
      return projectPreIntentReconciliation(recovered.result)
    }
    if (
      closureInspection.operation !== "check_verifier" ||
      closureInspection.reconciliation_target_digest !== spec.reconciliation_target_digest
    ) {
      const replay = await replayCompleted()
      return replay ?? closureInspection
    }
    const controlStore = createBaselineVerifierControlStore({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
    })
    const intent = await controlStore.readIntent(spec.suite_id as string)
    if (intent === undefined) {
      if (
        spec.intent_digest === null ||
        spec.intent_digest !== active.intent_digest ||
        inspection.attempt_counts.expected < 2 ||
        inspection.attempt_counts.absent !== inspection.attempt_counts.expected
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      const result = sealBaselineActivityReconciliationResult(
        {
          schema: "goppi.baseline_activity_reconciliation_result.v1",
          action: "baseline_reconcile_activity",
          alias: input.alias,
          operation: "check_verifier",
          suite_id: spec.suite_id,
          preparation_digest: records.preparation.content_digest,
          admission_generation: active.generation,
          attestation_generation: generation,
          admission_reservation_digest: active.content_digest,
          attestation_digest: attestation.content_digest,
          activity_state_digest: spec.activity_state_digest,
          reconciliation_target_digest: spec.reconciliation_target_digest,
          reconciliation_status: "verifier_preintent_operator_attested",
          grant_consumed: false,
          baseline_dispatch_started: false,
          native_state_mutated: false,
          authority_granted: false,
        },
        key,
      )
      await activityStore.writeReconciliationResult(result)
      const pending = await finalizeOperatorClosureFresh({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key,
        budget,
        reservation: active,
        attestation,
        closureDigest: result.content_digest,
        targetDigest: spec.reconciliation_target_digest,
        operation: "check_verifier",
        suiteId: spec.suite_id as string,
        ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
      })
      if (pending !== undefined) return pending
      return projectPreIntentReconciliation(result)
    }
    if (intent === undefined || intent.content_digest !== spec.intent_digest)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
    const storedSummary = await controlStore.readSummary(intent.suite_id)
    if (
      storedSummary !== undefined &&
      (storedSummary.execution_status !== "incomplete_operator_attested" ||
        storedSummary.intent_digest !== intent.content_digest)
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const summary =
      storedSummary ??
      incompleteSummary(
        input.alias,
        intent,
        await readAttemptStates(
          input.projectRoot,
          intent.controls.map(({ attempt_id: attemptId }) => attemptId),
          budget,
        ),
        key,
        "incomplete_operator_attested",
      )
    if (storedSummary === undefined) await controlStore.writeSummary(summary)
    const pending = await finalizeOperatorClosureFresh({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
      reservation: active,
      attestation,
      closureDigest: summary.content_digest,
      targetDigest: spec.reconciliation_target_digest,
      operation: "check_verifier",
      suiteId: spec.suite_id as string,
      ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
    })
    if (pending !== undefined) return pending
    return projectCheckReconciliation(spec, summary, attestation.content_digest)
  }

  await input.testHooks?.beforeExecuteResultCheck?.()
  const beforeExecuteReconciliation = await readAuthenticatedBaselineDiscoveryControlRecords({
    projectRoot: input.projectRoot,
    alias: input.alias,
    budget,
  })
  if (
    beforeExecuteReconciliation.consumption !== undefined ||
    beforeExecuteReconciliation.result !== undefined
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
  const result = sealBaselineActivityReconciliationResult(
    {
      schema: "goppi.baseline_activity_reconciliation_result.v1",
      action: "baseline_reconcile_activity",
      alias: input.alias,
      operation: "execute_baseline",
      suite_id: null,
      preparation_digest: records.preparation.content_digest,
      admission_generation: active.generation,
      attestation_generation: generation,
      admission_reservation_digest: active.content_digest,
      attestation_digest: attestation.content_digest,
      activity_state_digest: spec.activity_state_digest,
      reconciliation_target_digest: spec.reconciliation_target_digest,
      reconciliation_status: "preconsumption_operator_attested",
      grant_consumed: false,
      baseline_dispatch_started: false,
      native_state_mutated: false,
      authority_granted: false,
    },
    key,
  )
  await activityStore.writeReconciliationResult(result)
  const pending = await finalizeOperatorClosureFresh({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
    reservation: active,
    attestation,
    closureDigest: result.content_digest,
    targetDigest: spec.reconciliation_target_digest,
    operation: "execute_baseline",
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  })
  if (pending !== undefined) return pending
  return projectExecuteReconciliation(result)
}

type Prepared = Awaited<ReturnType<typeof loadAuthenticatedPreparedBaselineDiscoverySource>>
type PlannedControl = ReturnType<typeof planControls>[number]
type ExpectedOutcome = BaselineVerifierControlSuiteSpec["controls"][number]["expected_outcome"]

function assertPreparedVerifierImportsInside(
  projectRoot: string,
  { plan, preparation }: Pick<Prepared, "plan" | "preparation">,
): Promise<void> {
  return assertVerifierImportsInside(projectRoot, plan.verifier, [
    preparation.harness.reference.source_leaf_relative,
  ])
}

function planControls(spec: BaselineVerifierControlSuiteSpec, prepared: Prepared) {
  const privateById = new Map(prepared.privateCases.map((item) => [item.case_id, item]))
  const publicById = new Map(prepared.approved.evalset.cases.map((item) => [item.case_id, item]))
  let timeoutTotal = 0
  return spec.controls.map((control) => {
    const privateCase = privateById.get(control.case_id)
    const publicCase = publicById.get(control.case_id)
    if (privateCase === undefined || publicCase === undefined || privateCase.outcome !== "binary")
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
    const attemptId = calculateLengthPrefixedSha256([
      "goppi:baseline-verifier-control-attempt:v1",
      prepared.preparation.input_binding_digest,
      spec.suite_id,
      control.control_id,
    ]).slice(7)
    const expected = controlExpected(prepared, spec.suite_id, control.control_id, privateCase)
    const runtimeDigest = calculateNativeVerifierRuntimeDigest({
      verifierLogicDigest: expected.verifier.verifier_digest,
      executable: prepared.plan.verifier.executable,
      profileIdentityDigest: prepared.plan.verifier.profile_identity_digest,
      argv: prepared.plan.verifier.argv,
    })
    const plan = createLocalVerifierExecutionPlanV2({
      argv: prepared.plan.verifier.argv,
      expected: { ...expected, verifier_runtime_digest: runtimeDigest },
      verifierOutcome: privateCase.outcome,
      observation: {
        schema: "goppi.runner_verification_observation.v1",
        case_id: privateCase.case_id,
        run_id: expected.run_id,
        variant_id: expected.variant_id,
        instruction: privateCase.instruction,
        assistant_output: control.assistant_output,
        trace_digest: expected.trace_digest,
      },
      material: { instruction: privateCase.instruction, verifierBody: privateCase.verifier_body },
    })
    const limits = nativeRequestLimits(prepared.plan.resources, publicCase.budget.timeout_ms)
    const timeout = limits.workload_timeout_ms
    timeoutTotal += timeout
    if (timeoutTotal > BASELINE_VERIFIER_CONTROL_LIMITS.maxEffectiveTimeoutTotalMs)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
    const requestCommon = {
      attempt_id: attemptId,
      operation: "verifier",
      profile_identity_digest: prepared.plan.verifier.profile_identity_digest,
      executable: prepared.plan.verifier.executable,
      argv: plan.argv,
      harness_snapshot: prepared.preparation.harness.reference,
      working_directory_relative: ".",
      stdin: { content: plan.stdinContent, max_bytes: plan.stdinLimitBytes },
      environment: {},
      private_environment_names: [],
      limits,
    }
    const request =
      prepared.preparation.schema === "goppi.baseline_discovery_preparation.v2"
        ? NativeProcessRequestV2Schema.parse({
            ...requestCommon,
            schema: "goppi.native_process_request.v2",
          })
        : NativeProcessRequestSchema.parse({
            ...requestCommon,
            schema: "goppi.native_process_request.v1",
          })
    return Object.freeze({
      control,
      request,
      expected: { ...expected, verifier_runtime_digest: runtimeDigest },
      attemptId,
      requestDigest: calculateAnyNativeRequestDigest(request),
    })
  })
}

function controlExpected(
  prepared: Prepared,
  suiteId: string,
  controlId: string,
  privateCase: LocalPrivateCase,
): ExternalVerifierOutcome {
  const identity = calculateLengthPrefixedSha256([
    "goppi:baseline-verifier-control-identity:v1",
    prepared.preparation.run_id,
    suiteId,
    controlId,
  ])
  return {
    schema: "goppi.verifier_outcome.v1",
    case_id: privateCase.case_id,
    run_id: identity,
    variant_id: `control:${controlId}`,
    split: "held_in",
    agent: {
      version: prepared.preparation.harness.harness_version,
      manifest: prepared.preparation.harness.manifest,
    },
    config_hash: prepared.preparation.project_config_digest,
    verifier: {
      verifier_id: requiredPreparedCase(prepared, privateCase.case_id).verifier.verifier_id,
      verifier_digest: privateCase.verifier_digest,
    },
    trace_digest: calculateLengthPrefixedSha256([
      "goppi:baseline-verifier-control-trace:v1",
      identity,
    ]),
    evalset_digest: prepared.preparation.approved.evalset_digest,
    split_policy_digest: prepared.approved.partition.split_policy_digest,
    assignment_digest: prepared.preparation.approved.assignment_digest,
    outcome: { kind: "unknown", reason: "pending verifier control" },
  }
}

function requiredPreparedCase(prepared: Prepared, caseId: string) {
  const value = prepared.approved.evalset.cases.find(({ case_id: id }) => id === caseId)
  if (value === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  return value
}

function observationRow(
  item: PlannedControl,
  execution: Awaited<ReturnType<ReturnType<typeof createLocalNativeExecutor>["execute"]>>,
): BaselineVerifierControlSummary["rows"][number] {
  const expectedCategory = outcomeCategory(item.control.expected_outcome)
  if (execution.kind === "unavailable")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      undefined,
      "native_unavailable",
    )
  if (execution.kind !== "observed" || !execution.receipt.output_available)
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "output_unavailable",
    )
  if (execution.process.kind === "timeout")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_timeout",
    )
  if (execution.process.kind === "output_limit")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_output_limit",
    )
  if (execution.process.kind !== "completed")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_process_failure",
    )
  if (execution.process.exitCode !== 0 || execution.receipt.termination_reason !== "completed")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_exit_error",
    )
  // A response that is not UTF-8 is no JSON text (RFC 8259, 8.1): the verifier process failed, as
  // the arm's verifier classifies it.
  const responseText = execution.output.stdout.exactText()
  if (responseText === null)
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_process_failure",
    )
  const parsed = parseLocalVerifierResponseV2(responseText, item.expected)
  if (!("outcome" in parsed))
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      parsed.status === "verifier_identity_mismatch"
        ? "verifier_identity_mismatch"
        : "verifier_protocol_error",
    )
  const observed = parsed.outcome.outcome
  if (observed.kind === "scalar")
    return baseRow(
      item,
      expectedCategory,
      "operational_failure",
      null,
      execution,
      "verifier_protocol_error",
    )
  return baseRow(
    item,
    expectedCategory,
    outcomeCategory(observed),
    canonicalJson(observed) === canonicalJson(item.control.expected_outcome),
    execution,
    null,
  )
}

function baseRow(
  item: PlannedControl,
  expectedCategory: ReturnType<typeof outcomeCategory>,
  observedCategory: BaselineVerifierControlSummary["rows"][number]["observed_category"],
  matched: boolean | null,
  execution?: { receipt?: NativeProcessReceipt },
  operationalCode: BaselineVerifierControlSummary["rows"][number]["operational_code"] = null,
): BaselineVerifierControlSummary["rows"][number] {
  return {
    control_id: item.control.control_id,
    expected_category: expectedCategory,
    observed_category: observedCategory,
    matched,
    operational_code: operationalCode,
    attempt_id: item.attemptId,
    request_digest: item.requestDigest,
    receipt_digest: execution?.receipt === undefined ? null : execution.receipt.content_digest,
  }
}

function unstartedRow(
  item: PlannedControl,
  reason: "failure" | "cancellation",
): BaselineVerifierControlSummary["rows"][number] {
  return baseRow(
    item,
    outcomeCategory(item.control.expected_outcome),
    reason === "failure"
      ? "not_started_after_operational_failure"
      : "not_started_after_cancellation",
    null,
    undefined,
    "not_started",
  )
}

function outcomeCategory(outcome: ExpectedOutcome) {
  if (outcome.kind === "binary")
    return outcome.value ? ("binary_true" as const) : ("binary_false" as const)
  return outcome.kind
}

function incompleteSummary(
  alias: string,
  intent: BaselineVerifierControlIntent,
  attempts: readonly AttemptState[],
  key: Uint8Array,
  executionStatus: "incomplete_terminal" | "incomplete_operator_attested" = "incomplete_terminal",
): BaselineVerifierControlSummary {
  const byAttempt = new Map(attempts.map((attempt) => [attempt.attempt_id, attempt]))
  return sealBaselineVerifierControlSummary(
    {
      schema: "goppi.baseline_verifier_control_summary.v1",
      alias,
      suite_id: intent.suite_id,
      preparation_digest: intent.preparation_digest,
      spec_digest: intent.spec_digest,
      intent_digest: intent.content_digest,
      evidence_scope: "verifier_control_observation",
      execution_status: executionStatus,
      controls_match: null,
      rows: intent.controls.map((row) => {
        const attempt = byAttempt.get(row.attempt_id)
        const nonAbsent = attempt !== undefined && attempt.state !== "absent"
        return {
          control_id: row.control_id,
          expected_category: outcomeCategory(row.expected_outcome),
          observed_category: nonAbsent
            ? ("operational_failure" as const)
            : ("not_started_after_operational_failure" as const),
          matched: null,
          operational_code: nonAbsent
            ? attempt?.state === "receipted"
              ? "output_unavailable"
              : "activity_unresolved"
            : "not_started",
          attempt_id: row.attempt_id,
          request_digest: row.request_digest,
          receipt_digest: attempt?.state === "receipted" ? attempt.receipt_digest : null,
        }
      }),
      goppi_runner_started: false,
      goppi_credential_resolver_called: false,
      goppi_model_credentials_injected: false,
      verifier_external_network_or_model_contact: "not_observed",
      evaluation_outcome: false,
      approval_created: false,
      grant_consumed: false,
    },
    key,
  )
}

function projectSummary(
  summary: BaselineVerifierControlSummary,
): BaselineVerifierControlCommandData {
  const observed = summary.rows.filter(
    ({ observed_category: value }) => !value.startsWith("not_started"),
  ).length
  const matched = summary.rows.filter(({ matched: value }) => value === true).length
  return BaselineVerifierControlCommandDataSchema.parse({
    schema: "goppi.baseline_verifier_control_result.v1",
    action: "baseline_check_verifier",
    alias: summary.alias,
    suite_id: summary.suite_id,
    execution_status: summary.execution_status,
    controls_match: summary.controls_match,
    counts: {
      planned: summary.rows.length,
      observed,
      matched,
      unstarted: summary.rows.length - observed,
    },
    controls: summary.rows.map(
      ({ control_id, expected_category, observed_category, matched, operational_code }) => ({
        control_id,
        expected_category,
        observed_category,
        matched,
        operational_code,
      }),
    ),
    evidence_scope: summary.evidence_scope,
    goppi_runner_started: false,
    goppi_credential_resolver_called: false,
    goppi_model_credentials_injected: false,
    verifier_external_network_or_model_contact: "not_observed",
    grant_consumed: false,
    evaluation_outcome: false,
    approval_created: false,
    calibration_established: false,
    verifier_execution_scope: "trusted_local_unsandboxed",
    next_command:
      summary.execution_status === "completed" && summary.controls_match === true
        ? `goppi baseline execute --run ${summary.alias} --authorization '<private-grant.json>'`
        : summary.execution_status === "completed"
          ? `goppi baseline check-verifier --run ${summary.alias} --spec '<new-private-controls.json>'`
          : `goppi baseline inspect-activity --run ${summary.alias} --suite ${summary.suite_id}`,
  })
}

function assertSuiteBinding(
  alias: string,
  specDigest: string,
  intent: BaselineVerifierControlIntent | undefined,
  summary: BaselineVerifierControlSummary,
) {
  if (
    intent === undefined ||
    intent.alias !== alias ||
    summary.alias !== alias ||
    intent.spec_digest !== specDigest ||
    summary.spec_digest !== specDigest ||
    summary.intent_digest !== intent.content_digest
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
}

function assertAttestationSpec(
  attestation: ReturnType<typeof sealBaselineActivityAttestation>,
  spec: Omit<BaselineActivityReconciliationSpec, "schema">,
) {
  for (const key of [
    "run_alias",
    "operation",
    "suite_id",
    "preparation_digest",
    "intent_digest",
    "admission_reservation_digest",
    "admission_generation",
    "activity_state_digest",
    "reconciliation_target_digest",
    "operator_id",
    "attested_at",
    "decision",
    "statement",
  ] as const)
    if (attestation[key] !== spec[key])
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
}

function assertReconciliationResultBinding(
  result: import("./baseline-activity-contracts.js").BaselineActivityReconciliationResult,
  reservation: import("./baseline-activity-contracts.js").BaselineActivityReservation,
  attestation: ReturnType<typeof sealBaselineActivityAttestation>,
) {
  if (
    result.alias !== reservation.alias ||
    result.operation !== reservation.operation ||
    result.suite_id !== reservation.suite_id ||
    result.preparation_digest !== reservation.preparation_digest ||
    result.admission_generation !== reservation.generation ||
    result.admission_reservation_digest !== reservation.content_digest ||
    result.attestation_generation !== attestation.attestation_generation ||
    result.attestation_digest !== attestation.content_digest ||
    result.activity_state_digest !== attestation.activity_state_digest ||
    result.reconciliation_target_digest !== attestation.reconciliation_target_digest
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
}

function isExpectedReconciliationGenerationDirectoryChange(
  cause: unknown,
  alias: string,
  admissionGeneration: number,
): boolean {
  if (!(cause instanceof Error) || cause.message !== "BASELINE_ACTIVITY_HISTORY_INVALID")
    return false
  const pathFailure = cause.cause
  if (!(pathFailure instanceof ProjectError)) return false
  const { artifact } = pathFailure.context
  return (
    pathFailure.code === "PATH_INVALID" &&
    artifact ===
      `.goppi/baseline-discoveries/${alias}/activity-reconciliations/${String(admissionGeneration).padStart(8, "0")}` &&
    pathFailure.cause instanceof Error &&
    pathFailure.cause.message === "DIRECTORY_CHANGED"
  )
}

async function readExactSelectedPreIntentResultAfterClosureInspectionFailure(input: {
  activityStore: ReturnType<typeof createBaselineActivityStore>
  reservation: import("./baseline-activity-contracts.js").BaselineActivityReservation
  attestation: ReturnType<typeof sealBaselineActivityAttestation>
  attestationGeneration: number
  spec: Omit<BaselineActivityReconciliationSpec, "schema">
}): Promise<
  | Readonly<{
      attestation: ReturnType<typeof sealBaselineActivityAttestation>
      result: import("./baseline-activity-contracts.js").BaselineActivityReconciliationResult
    }>
  | undefined
> {
  const selectedAttestation = await input.activityStore.readAttestation(
    input.spec.admission_generation,
    input.attestationGeneration,
  )
  if (
    selectedAttestation !== undefined &&
    (selectedAttestation.attestation_generation !== input.attestationGeneration ||
      selectedAttestation.content_digest !== input.attestation.content_digest)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  if (selectedAttestation === undefined) return undefined
  try {
    assertAttestationSpec(selectedAttestation, input.spec)
  } catch {
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  }
  const result = await input.activityStore.readReconciliationResult(
    input.spec.admission_generation,
    input.attestationGeneration,
  )
  if (result === undefined) return undefined
  assertReconciliationResultBinding(result, input.reservation, selectedAttestation)
  return { attestation: selectedAttestation, result }
}

function projectCheckReconciliation(
  spec: {
    run_alias: string
    activity_state_digest: string
    reconciliation_target_digest: string
    admission_reservation_digest: string
  },
  summary: BaselineVerifierControlSummary,
  attestationDigest: string,
): BaselineActivityReconciliationData {
  return BaselineActivityReconciliationDataSchema.parse({
    schema: "goppi.baseline_activity_reconciliation_output.v1",
    action: "baseline_reconcile_activity",
    alias: spec.run_alias,
    operation: "check_verifier",
    suite_id: summary.suite_id,
    reconciliation_status: "verifier_controls_incomplete_operator_attested",
    activity_state_digest: spec.activity_state_digest,
    reconciliation_target_digest: spec.reconciliation_target_digest,
    controls_match: null,
    preparation_digest: summary.preparation_digest,
    admission_reservation_digest: spec.admission_reservation_digest,
    attestation_digest: attestationDigest,
    summary_digest: summary.content_digest,
    grant_consumed: false,
    baseline_dispatch_started: false,
    quiescence_basis: "operator_attestation",
    quiescence_observed: false,
    native_state_mutated: false,
    authority_granted: false,
    next_command: `goppi baseline check-verifier --run ${spec.run_alias} --spec '<new-private-controls.json>'`,
  })
}

function projectExecuteReconciliation(
  result: import("./baseline-activity-contracts.js").BaselineActivityReconciliationResult,
): BaselineActivityReconciliationData {
  if (
    result.operation !== "execute_baseline" ||
    result.reconciliation_status !== "preconsumption_operator_attested"
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  return BaselineActivityReconciliationDataSchema.parse({
    schema: "goppi.baseline_activity_reconciliation_output.v1",
    action: "baseline_reconcile_activity",
    alias: result.alias,
    operation: "execute_baseline",
    suite_id: null,
    reconciliation_status: "preconsumption_operator_attested",
    activity_state_digest: result.activity_state_digest,
    reconciliation_target_digest: result.reconciliation_target_digest,
    preparation_digest: result.preparation_digest,
    admission_reservation_digest: result.admission_reservation_digest,
    attestation_digest: result.attestation_digest,
    reconciliation_result_digest: result.content_digest,
    grant_consumed: false,
    baseline_dispatch_started: false,
    quiescence_basis: "operator_attestation",
    quiescence_observed: false,
    native_state_mutated: false,
    authority_granted: false,
    next_command: `goppi baseline execute --run ${result.alias} --authorization '<private-grant.json>'`,
  })
}

function projectPreIntentReconciliation(
  result: import("./baseline-activity-contracts.js").BaselineActivityReconciliationResult,
): BaselineActivityReconciliationData {
  if (
    result.operation !== "check_verifier" ||
    result.suite_id === null ||
    result.reconciliation_status !== "verifier_preintent_operator_attested"
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  return BaselineActivityReconciliationDataSchema.parse({
    schema: "goppi.baseline_activity_reconciliation_output.v1",
    action: "baseline_reconcile_activity",
    alias: result.alias,
    operation: "check_verifier",
    suite_id: result.suite_id,
    reconciliation_status: "verifier_preintent_operator_attested",
    activity_state_digest: result.activity_state_digest,
    reconciliation_target_digest: result.reconciliation_target_digest,
    preparation_digest: result.preparation_digest,
    admission_reservation_digest: result.admission_reservation_digest,
    attestation_digest: result.attestation_digest,
    reconciliation_result_digest: result.content_digest,
    grant_consumed: false,
    baseline_dispatch_started: false,
    quiescence_basis: "operator_attestation",
    quiescence_observed: false,
    native_state_mutated: false,
    authority_granted: false,
    next_command: `goppi baseline check-verifier --run ${result.alias} --spec '<private-controls.json>'`,
  })
}

async function closeSummaryAdmission(
  input: { projectRoot: string; alias: string },
  budget: ReadProjectByteBudget,
  key: Uint8Array,
  summary: BaselineVerifierControlSummary,
) {
  const scan = await scanBaselineActivity({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
    preparationDigest: summary.preparation_digest,
    inputBindingDigest:
      (
        await createBaselineVerifierControlStore({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key,
          budget,
        }).readIntent(summary.suite_id)
      )?.input_binding_digest ?? "",
  })
  if (scan.active?.operation === "check_verifier" && scan.active.suite_id === summary.suite_id) {
    if (summary.execution_status === "incomplete_operator_attested") {
      const activityStore = createBaselineActivityStore({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key,
        budget,
      })
      const names = await activityStore.listReconciliationNames(scan.active.generation)
      const attestations = await Promise.all(
        names
          .filter((name) => name.endsWith("-attestation.json"))
          .map((name) =>
            activityStore.readAttestation(scan.active?.generation ?? -1, Number(name.slice(0, 4))),
          ),
      )
      const attestation = attestations
        .filter(
          (value) => value?.operation === "check_verifier" && value.suite_id === summary.suite_id,
        )
        .at(-1)
      if (attestation === undefined)
        return inspectBaselineActivity({
          projectRoot: input.projectRoot,
          alias: input.alias,
          suiteId: summary.suite_id,
          readContext: { key, budget },
        })
      return finalizeOperatorClosureFresh({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key,
        budget,
        reservation: scan.active,
        attestation,
        closureDigest: summary.content_digest,
        targetDigest: attestation.reconciliation_target_digest,
        operation: "check_verifier",
        suiteId: summary.suite_id,
      })
    }
    await finalizeBaselineActivity({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
      reservation: scan.active,
      basis: "owner_completed",
      closureDigest: summary.content_digest,
    })
  }
  return undefined
}

async function finalizeOperatorClosureFresh(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  reservation: import("./baseline-activity-contracts.js").BaselineActivityReservation
  attestation: ReturnType<typeof sealBaselineActivityAttestation>
  closureDigest: string
  targetDigest: string
  operation: "check_verifier" | "execute_baseline"
  suiteId?: string
  testHooks?: BaselineActivityReconciliationTestHooks
}): Promise<BaselineActivityInspectionData | undefined> {
  const closure = await scanBaselineActivity({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key: input.key,
    budget: input.budget,
    preparationDigest: input.reservation.preparation_digest,
    inputBindingDigest: input.reservation.input_binding_digest,
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  })
  const existingRelease = closure.releases.find(
    (release) => release.generation === input.reservation.generation,
  )
  if (existingRelease !== undefined) {
    if (
      existingRelease.closure_digest !== input.closureDigest ||
      existingRelease.attestation_digest !== input.attestation.content_digest
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    return undefined
  }
  if (input.operation === "execute_baseline") await input.testHooks?.beforeExecuteReleaseCheck?.()
  else await input.testHooks?.beforeCheckClosureCheck?.()
  if (input.operation === "execute_baseline") {
    const records = await readAuthenticatedBaselineDiscoveryControlRecords({
      projectRoot: input.projectRoot,
      alias: input.alias,
      budget: input.budget,
    })
    if (records.consumption !== undefined || records.result !== undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
  }
  const inspection = await inspectBaselineActivity({
    projectRoot: input.projectRoot,
    alias: input.alias,
    ...(input.suiteId === undefined ? {} : { suiteId: input.suiteId }),
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
    readContext: { key: input.key, budget: input.budget },
  })
  if (
    inspection.operation !== input.operation ||
    inspection.reconciliation_target_digest !== input.targetDigest
  ) {
    const replay = await replayCompletedReconciliationAfterConcurrentRelease({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key: input.key,
      budget: input.budget,
      spec: input.attestation,
      expectedClosureDigest: input.closureDigest,
    })
    if (replay === undefined) return inspection
    return undefined
  }
  await finalizeBaselineActivity({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key: input.key,
    budget: input.budget,
    reservation: input.reservation,
    basis: "operator_attested",
    closureDigest: input.closureDigest,
    attestationDigest: input.attestation.content_digest,
  })
  return undefined
}

async function replayCompletedReconciliationAfterConcurrentRelease(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  spec: Omit<BaselineActivityReconciliationSpec, "schema">
  expectedClosureDigest?: string
}): Promise<BaselineActivityReconciliationData | undefined> {
  const activityStore = createBaselineActivityStore({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key: input.key,
    budget: input.budget,
  })
  const [reservation, release] = await Promise.all([
    activityStore.readReservation(input.spec.admission_generation),
    activityStore.readRelease(input.spec.admission_generation),
  ])
  if (reservation === undefined || release === undefined) return undefined
  if (
    reservation.alias !== input.alias ||
    reservation.generation !== input.spec.admission_generation ||
    reservation.content_digest !== input.spec.admission_reservation_digest ||
    reservation.preparation_digest !== input.spec.preparation_digest ||
    reservation.operation !== input.spec.operation ||
    reservation.suite_id !== input.spec.suite_id ||
    reservation.intent_digest !== input.spec.intent_digest
  )
    return undefined
  if (
    release.alias !== reservation.alias ||
    release.preparation_digest !== reservation.preparation_digest ||
    release.operation !== reservation.operation ||
    release.generation !== reservation.generation ||
    release.reservation_digest !== reservation.content_digest ||
    release.owner_instance_id !== reservation.owner.instance_id ||
    release.release_basis !== "operator_attested" ||
    release.attestation_digest === null ||
    (input.expectedClosureDigest !== undefined &&
      release.closure_digest !== input.expectedClosureDigest)
  )
    return undefined

  const names = await activityStore.listReconciliationNames(input.spec.admission_generation)
  for (const name of names.filter((value) => value.endsWith("-attestation.json"))) {
    const generation = Number(name.slice(0, 4))
    const attestation = await activityStore.readAttestation(
      input.spec.admission_generation,
      generation,
    )
    if (attestation?.attestation_id !== input.spec.attestation_id) continue
    if (attestation.attestation_generation !== generation)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    assertAttestationSpec(attestation, input.spec)
    const result = await activityStore.readReconciliationResult(
      input.spec.admission_generation,
      generation,
    )
    if (result !== undefined) {
      assertReconciliationResultBinding(result, reservation, attestation)
      if (
        release.attestation_digest !== attestation.content_digest ||
        release.closure_digest !== result.content_digest
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      return result.operation === "execute_baseline"
        ? projectExecuteReconciliation(result)
        : projectPreIntentReconciliation(result)
    }
    if (input.spec.operation !== "check_verifier" || input.spec.suite_id === null) return undefined
    const summary = await createBaselineVerifierControlStore({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key: input.key,
      budget: input.budget,
    }).readSummary(input.spec.suite_id)
    if (
      summary === undefined ||
      summary.execution_status !== "incomplete_operator_attested" ||
      summary.alias !== input.alias ||
      summary.suite_id !== input.spec.suite_id ||
      summary.preparation_digest !== reservation.preparation_digest ||
      summary.intent_digest !== input.spec.intent_digest
    )
      return undefined
    if (
      release.attestation_digest !== attestation.content_digest ||
      release.closure_digest !== summary.content_digest
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    return projectCheckReconciliation(input.spec, summary, attestation.content_digest)
  }
  return undefined
}
