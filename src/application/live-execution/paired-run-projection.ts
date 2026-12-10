import type { StageArtifact } from "../../artifacts/contracts.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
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
import { type LocalNativeCyclePlan, loadLocalNativeCyclePlan } from "./native-plan.js"
import {
  type AuthenticatedPairedStageEvidence,
  readAuthenticatedPairedStageEvidence,
} from "./repeat-replay.js"
import { type LocalRunResult, loadLocalRunResult } from "./run-store.js"
import { readAuthenticatedLocalStageAttestation } from "./stage-store.js"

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

export type AuthenticatedNativePairedRun = Readonly<{
  alias: string
  result: LocalRunResult
  plan: LocalNativeCyclePlan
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
export async function loadAuthenticatedNativePairedRun(input: {
  readonly projectRoot: string
  readonly alias: string
  readonly maxSourceBytes?: number
  readonly maxReadMs?: number
  /** V2-only: read the local seals that bind each executed stage to its producer build. */
  readonly includeLocalStageAttestations?: boolean
}): Promise<AuthenticatedNativePairedRun> {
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
    const stages = []
    let terminal: ReturnType<typeof advanceCycle> | undefined
    for (const [index, artifact] of artifacts.entries()) {
      checkDeadline(deadline)
      const expectedStage = currentCycleStage(machine)
      if (
        expectedStage !== artifact.stage ||
        calculateStageInputDigest(result.cycle.run_id, artifact.stage, machine) !==
          artifact.stage_input_digest
      )
        throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
      verifyReusableStageArtifact(request, approved, plan.gate_policy, artifact, {
        runId: result.cycle.run_id,
        stage: artifact.stage,
        stageInputDigest: artifact.stage_input_digest,
        state: machine,
        projectConfigDigest: config.content_digest,
        measurementPolicy: plan.measurement_policy,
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
      const facts = await readAuthenticatedPairedStageEvidence({
        projectRoot: input.projectRoot,
        stage: artifact,
        context,
        readOptions,
        deadline,
      })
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
      terminal?.kind !== "terminal" ||
      terminal.classification !== result.cycle.classification ||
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
  } catch (cause) {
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
