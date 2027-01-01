import { join } from "node:path"
import type { StageArtifact } from "../../artifacts/contracts.js"
import { createFileStageArtifactStore } from "../../artifacts/store.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  orderedDevelopmentStageCaseIds,
  partitionForDevelopmentStage,
} from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { DocumentVersionError } from "../../measurement/document-version.js"
import type { MeasurementPolicyV2 } from "../../measurement/policy.js"
import type { StoredArtifactAttestation } from "../../measurement/stored-artifact-attestation.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { loadStoredProposal } from "../../proposals/load.js"
import {
  calculateRunId,
  calculateStageInputDigest,
  verifyReusableStageArtifact,
} from "../cycle/boundaries.js"
import { ManualCycleRequestSchema } from "../cycle/contracts.js"
import { advanceCycle, currentCycleStage, initialCycleState } from "../cycle/state-machine.js"
import { loadLocalExecutionScope } from "./execution-scope.js"
import { loadLocalIntegrityKey } from "./integrity-key.js"
import type { LocalCyclePlan } from "./local-plan.js"
import { type LocalNativeCyclePlan, loadLocalNativeCyclePlan } from "./native-plan.js"
import { declaredInputTypes } from "./pi-declared-model.js"
import { sealedComparisonLock } from "./plan-policy.js"
import {
  type AuthenticatedPairedStageEvidence,
  readAuthenticatedPairedStageEvidence,
} from "./repeat-replay.js"
import { loadLocalRunInventories } from "./run-inventories.js"
import { type LocalRunResult, loadLocalRunResult } from "./run-store.js"
import { readAuthenticatedLocalStageAttestation } from "./stage-store.js"
import { assertStoppedStageGradesMatchPlan } from "./stopped-stage-grades.js"

const EXPECTED_STAGES = ["same_batch", "held_in", "held_out"] as const
const DEFAULT_SOURCE_BYTES = 64 * 1_024 * 1_024
const DEFAULT_READ_MS = 30_000

export class PairedRunProjectionError extends Error {
  readonly name = "PairedRunProjectionError"
  constructor(
    readonly code:
      | "PAIRED_EXPORT_UNSUPPORTED_SOURCE"
      | "PAIRED_EXPORT_SOURCE_INVALID"
      | "PAIRED_EXPORT_LIMIT_EXCEEDED",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export type AuthenticatedNativePairedRun = PairedRunSource &
  Readonly<{ plan: LocalNativeCyclePlan & { measurement_policy: MeasurementPolicyV2 } }>
export type PairedRunSource<T extends LocalCyclePlan = LocalNativeCyclePlan> = Readonly<{
  alias: string
  result: LocalRunResult
  plan: T
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>
  proposal: Awaited<ReturnType<typeof loadStoredProposal>>
  config: ReturnType<typeof ProjectConfigSchema.parse>
  stages: readonly (
    | Readonly<{
        executionStatus: "evaluated"
        artifact: Exclude<StageArtifact, { status: "closed" }>
        facts: AuthenticatedPairedStageEvidence
        localAttestation?: StoredArtifactAttestation
      }>
    | Readonly<{
        executionStatus: "closed"
        artifact: Extract<StageArtifact, { status: "closed" }>
        localAttestation?: StoredArtifactAttestation
      }>
  )[]
}>

/**
 * Authenticates the local control result, then validates the content-addressed stage facts it
 * references. Sealed runner/verifier identities describe the stored plan; they do not prove a
 * currently installed executable, provider identity, or external provenance.
 */
type ProjectionInput = {
  readonly projectRoot: string
  readonly alias: string
  readonly maxSourceBytes?: number
  readonly maxReadMs?: number
  readonly comparison?: boolean
  /** Read the local seals that bind each executed stage to its producer build. */
  readonly includeLocalStageAttestations?: boolean
}
export function loadAuthenticatedNativePairedRun(
  input: ProjectionInput & { comparison: true },
): Promise<PairedRunSource>
export function loadAuthenticatedNativePairedRun(
  input: ProjectionInput & { comparison?: false },
): Promise<AuthenticatedNativePairedRun>
export async function loadAuthenticatedNativePairedRun(
  input: ProjectionInput,
): Promise<PairedRunSource> {
  const alias = LocalAliasSchema.parse(input.alias)
  const budget: ReadProjectByteBudget = {
    remainingBytes: positiveLimit(input.maxSourceBytes, DEFAULT_SOURCE_BYTES),
  }
  const deadline = performance.now() + positiveLimit(input.maxReadMs, DEFAULT_READ_MS)
  const readOptions = { budget }
  try {
    checkDeadline(deadline)
    const key = await loadLocalIntegrityKey(input.projectRoot, { create: false, budget })
    const result = await loadLocalRunResult(input.projectRoot, alias, key, { readBudget: budget })
    checkDeadline(deadline)
    if (
      result.backend !== "native" ||
      result.reservation.backend !== "native" ||
      !["completed", "stopped"].includes(result.cycle.status) ||
      "next_stage" in result.cycle ||
      result.reservation.execution_scope_digest !== undefined
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
    if ((await loadLocalExecutionScope(input.projectRoot, alias, key, { budget })) !== undefined)
      throw new PairedRunProjectionError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")

    const plan = await loadLocalNativeCyclePlan(
      input.projectRoot,
      result.reservation.plan_digest,
      readOptions,
    )
    if (input.comparison) {
      if (!sealedComparisonLock(plan))
        throw new PairedRunProjectionError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
    } else if (plan.measurement_policy.schema !== "goppi.measurement_policy.v2")
      throw new PairedRunProjectionError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
    return await authenticatePairedStages(input, alias, result, plan, key, budget, deadline)
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    if (cause instanceof PairedRunProjectionError) throw cause
    if (isLimitFailure(cause))
      throw new PairedRunProjectionError("PAIRED_EXPORT_LIMIT_EXCEEDED", { cause })
    throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0 || value > fallback)
    throw new PairedRunProjectionError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  return value
}

function checkDeadline(deadline: number): void {
  if (performance.now() > deadline) throw new Error("PAIRED_EXPORT_READ_LIMIT_EXCEEDED")
}

function isLimitFailure(cause: unknown): boolean {
  const code = cause instanceof Error ? cause.message : ""
  return (
    code.includes("LIMIT_EXCEEDED") ||
    code.includes("TOO_LARGE") ||
    (typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      ["QUERY_READ_BUDGET_EXCEEDED", "ARTIFACT_TOO_LARGE"].includes(String(cause.code)))
  )
}

export function slotKey(stage: string, repeat: number, id: string, arm: string) {
  return JSON.stringify([stage, repeat, id, arm])
}

export function unplannedImageSlots({
  plan,
  result,
}: {
  plan: LocalCyclePlan
  result: Pick<LocalRunResult, "observations">
}) {
  const runner = plan.runner
  const images = new Set<string>()
  if ("provider" in runner && declaredInputTypes(runner) !== undefined) return images
  for (const item of result.observations) {
    if (item.operation === "runner" && item.image_delivery !== undefined)
      images.add(
        slotKey(
          item.stage,
          "repeat_index" in item ? item.repeat_index : 0,
          item.case_id,
          item.variant,
        ),
      )
  }
  return images
}

/** Replay the stage chain from authenticated source files, also for a local Docker view. */
export async function authenticatePairedStages<T extends LocalCyclePlan>(
  input: ProjectionInput,
  alias: string,
  result: LocalRunResult,
  plan: T,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
  deadline = performance.now() + DEFAULT_READ_MS,
) {
  const readOptions = { budget }
  if (input.comparison) {
    if (
      result.reservation.schema !== "goppi.local_run_reservation.v3" ||
      result.reservation.for_self_improvement_gate ||
      (result.cycle.schema === "goppi.manual_cycle_result.v2"
        ? result.cycle.expected_repeats
        : 1) !== plan.repeats
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    const inventory = await loadLocalRunInventories(
      input.projectRoot,
      result.reservation,
      key,
      budget,
    )
    if (
      canonicalJson(inventory.observations) !== canonicalJson(result.observations) ||
      canonicalJson(inventory.transportWaits) !== canonicalJson(result.transport_waits ?? []) ||
      canonicalJson(inventory.resumeReplays) !== canonicalJson(result.resume_replays ?? [])
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  }
  const resultProfile =
    plan.runner.profile === "deterministic_node_conformance"
      ? "synthetic_conformance"
      : plan.runner.profile
  if (result.profile !== resultProfile)
    throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    plan.approved_draft,
    readOptions,
  )
  if (input.comparison && result.stopped_stage_grades)
    assertStoppedStageGradesMatchPlan(result.stopped_stage_grades, {
      repeats: plan.repeats,
      stageCaseIds: orderedDevelopmentStageCaseIds(
        approved.partition,
        result.stopped_stage_grades.stage,
      ),
    })
  const proposal = await loadStoredProposal(input.projectRoot, plan.proposal, readOptions)
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(input.projectRoot, ".goppi/config.json", readOptions)),
  )
  checkDeadline(deadline)
  const artifacts = result.cycle.stage_artifacts
  if (
    artifacts.length < 1 ||
    artifacts.length > EXPECTED_STAGES.length ||
    artifacts.some((stage, index) => stage.stage !== EXPECTED_STAGES[index]) ||
    artifacts.slice(0, -1).some((stage) => stage.status !== "evaluated")
  )
    throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")

  const context = { plan, approved, proposal, config }
  const request = ManualCycleRequestSchema.parse({
    schema: "goppi.manual_cycle_request.v2",
    approved_draft_digest: plan.approved_draft,
    patch: proposal.manifest,
    execution_identity_digest: result.reservation.execution_identity_digest,
  })
  if (
    calculateRunId({
      request,
      approval: approved.receipt,
      projectConfigDigest: config.content_digest,
      gatePolicy: plan.gate_policy,
      measurementPolicy: plan.measurement_policy,
    }) !== result.cycle.run_id
  )
    throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  let machine = initialCycleState("proposed")
  const localAttestation = input.includeLocalStageAttestations
    ? (artifact: StageArtifact) =>
        readAuthenticatedLocalStageAttestation({
          projectRoot: input.projectRoot,
          key,
          executionIdentityDigest: result.reservation.execution_identity_digest,
          runId: artifact.run_id,
          stage: artifact.stage,
          stageInputDigest: artifact.stage_input_digest,
          artifact,
          readBudget: budget,
          deadline,
        })
    : undefined
  const images = unplannedImageSlots({ plan, result })
  const store = input.comparison
    ? createFileStageArtifactStore(join(input.projectRoot, ".goppi"), { budget })
    : undefined
  const stages = []
  let terminal: ReturnType<typeof advanceCycle> | undefined
  for (const [index, artifact] of artifacts.entries()) {
    checkDeadline(deadline)
    if (store) {
      const stored = await store.get(artifact.run_id, artifact.stage, artifact.stage_input_digest)
      if (stored?.content_digest !== artifact.content_digest)
        throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    }
    const expectedStage = currentCycleStage(machine)
    if (
      expectedStage !== artifact.stage ||
      calculateStageInputDigest(result.cycle.run_id, artifact.stage, machine) !==
        artifact.stage_input_digest
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    const facts =
      artifact.status === "closed"
        ? undefined
        : await readAuthenticatedPairedStageEvidence({
            projectRoot: input.projectRoot,
            stage: artifact,
            context,
            readOptions,
            deadline,
          })
    const primary = facts?.repeats[0]
    verifyReusableStageArtifact(request, approved, plan.gate_policy, artifact, {
      runId: result.cycle.run_id,
      stage: artifact.stage,
      stageInputDigest: artifact.stage_input_digest,
      state: machine,
      projectConfigDigest: config.content_digest,
      measurementPolicy: plan.measurement_policy,
      ...(primary && input.comparison
        ? {
            comparison: {
              primary,
              repeats: plan.repeats,
              independenceDeclared: plan.independence_declared ?? null,
              unplannedImage: (id, arm) => images.has(slotKey(artifact.stage, 0, id, arm)),
            },
          }
        : {}),
    })
    terminal = advanceCycle(machine, artifact)
    machine = terminal.state
    if (terminal.kind === "terminal" && index !== artifacts.length - 1)
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    if (artifact.status === "closed") {
      const attestation = await localAttestation?.(artifact)
      stages.push(
        Object.freeze({
          executionStatus: "closed" as const,
          artifact,
          ...(attestation === undefined ? {} : { localAttestation: attestation }),
        }),
      )
      continue
    }
    if (!facts) throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    if (
      facts.plannedCaseIds.some(
        (caseId) =>
          !approved.partition.assignments.some(
            (assignment) =>
              assignment.case_id === caseId &&
              assignment.split === partitionForDevelopmentStage(artifact.stage),
          ),
      )
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
    const attestation = await localAttestation?.(artifact)
    stages.push(
      Object.freeze({
        executionStatus: "evaluated" as const,
        artifact,
        facts,
        ...(attestation === undefined ? {} : { localAttestation: attestation }),
      }),
    )
  }
  checkDeadline(deadline)
  if (
    (result.cycle.status === "paused"
      ? terminal?.kind !== "continue" ||
        currentCycleStage(machine) !== result.cycle.next_stage ||
        result.cycle.classification !== "screened"
      : terminal?.kind !== "terminal" || terminal.classification !== result.cycle.classification) ||
    machine.lifecycle !== result.cycle.lifecycle_state ||
    (result.cycle.status === "completed" &&
      (result.cycle.classification !== "confirmed" ||
        artifacts.length !== 3 ||
        artifacts.some((artifact) => artifact.status !== "evaluated"))) ||
    (result.cycle.status === "stopped" &&
      result.cycle.classification !== "indeterminate" &&
      result.cycle.classification !== "rejected")
  )
    throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  return Object.freeze({ alias, result, plan, approved, proposal, config, stages })
}
