import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import {
  type StageExecutionAttestation,
  StageExecutionAttestationSchema,
} from "../../measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatSetDigest,
  executionBindingDigest,
  verifyRepeatedEvidenceIdentity,
} from "../../measurement/repeat-evidence.js"
import type { CompletedStageExecution } from "./contracts.js"
import { CycleError } from "./errors.js"

export function parseExecutionAttestation(input: unknown): StageExecutionAttestation {
  const parsed = StageExecutionAttestationSchema.safeParse(input)
  if (!parsed.success) {
    throw new CycleError(
      "STAGE_RESULT_INVALID",
      { reason: "execution_attestation" },
      { cause: parsed.error },
    )
  }
  return parsed.data
}

export function verifyExecutionAttestation(
  execution: CompletedStageExecution,
  attestation: StageExecutionAttestation,
  expected: Readonly<{
    readonly runId: string
    readonly stage: DevelopmentStage
    readonly stageInputDigest: string
    readonly projectConfigDigest: string
    readonly caseIds: readonly string[]
    readonly expectedRepeats: number
  }>,
): void {
  if (execution.kind === "completed_repeats") {
    const registry = buildStageRepeatRegistry(execution.repeats)
    const valid =
      attestation.schema === "goppi.stage_execution_attestation.v2" &&
      attestation.run_id === expected.runId &&
      attestation.stage === expected.stage &&
      attestation.stage_input_digest === expected.stageInputDigest &&
      attestation.project_config_digest === expected.projectConfigDigest &&
      sameValues(
        [...attestation.case_ids].sort(compareText),
        [...expected.caseIds].sort(compareText),
      ) &&
      attestation.expected_repeats === expected.expectedRepeats &&
      attestation.repeat_set_digest === calculateRepeatSetDigest(registry) &&
      sameRegistry(attestation.repeats, registry) &&
      verifyRepeatedEvidenceIdentity(execution.repeats, {
        runId: expected.runId,
        stage: expected.stage,
        stageInputDigest: expected.stageInputDigest,
        expectedRepeats: expected.expectedRepeats,
      })
    if (!valid) throw new CycleError("STAGE_RESULT_INVALID", { reason: "execution_attestation" })
    return
  }
  const valid =
    attestation.schema === "goppi.stage_execution_attestation.v1" &&
    attestation.run_id === expected.runId &&
    attestation.stage === expected.stage &&
    attestation.stage_input_digest === expected.stageInputDigest &&
    attestation.project_config_digest === expected.projectConfigDigest &&
    sameValues(
      [...attestation.case_ids].sort(compareText),
      [...expected.caseIds].sort(compareText),
    ) &&
    attestation.baseline.evidence_digest === execution.baseline.content_digest &&
    attestation.baseline.trace_digest === execution.baseline.trace_digest &&
    attestation.baseline.binding_digest === executionBindingDigest(execution.baseline) &&
    execution.baseline.outcomes.every(
      (outcome) => outcome.run_id === expected.runId && outcome.variant_id === "baseline",
    ) &&
    attestation.candidate.evidence_digest === execution.candidate.content_digest &&
    attestation.candidate.trace_digest === execution.candidate.trace_digest &&
    attestation.candidate.binding_digest === executionBindingDigest(execution.candidate) &&
    execution.candidate.outcomes.every(
      (outcome) => outcome.run_id === expected.runId && outcome.variant_id === "candidate",
    )
  if (!valid) throw new CycleError("STAGE_RESULT_INVALID", { reason: "execution_attestation" })
}

export { executionBindingDigest } from "../../measurement/repeat-evidence.js"

function sameRegistry(left: readonly unknown[], right: readonly unknown[]): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
