import type { z } from "zod"
import { z as zod } from "zod"

import { type VerifierEvidenceBundle, VerifierEvidenceBundleSchema } from "../binding/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../contracts/stage.js"

const REPEAT_RUN_DOMAIN = "goppi:local-stage-repeat-run:v1"
const REPEAT_REGISTRY_DOMAIN = "goppi:stage-repeat-registry:v1"
const EXECUTION_BINDING_DOMAIN = "goppi:stage-execution-binding:v1"

export const MIN_REPEATED_EXECUTIONS = 2
export const MAX_REPEATED_EXECUTIONS = 100

export const ExecutionVariantAttestationSchema = zod
  .object({
    evidence_digest: DigestSchema,
    trace_digest: DigestSchema,
    binding_digest: DigestSchema,
  })
  .strict()
  .readonly()

export type ExecutionVariantAttestation = z.infer<typeof ExecutionVariantAttestationSchema>

export const StageRepeatRegistryEntrySchema = zod
  .object({
    repeat_index: zod
      .number()
      .int()
      .min(0)
      .max(MAX_REPEATED_EXECUTIONS - 1),
    repeat_run_id: DigestSchema,
    baseline: ExecutionVariantAttestationSchema,
    candidate: ExecutionVariantAttestationSchema,
  })
  .strict()
  .readonly()

export type StageRepeatRegistryEntry = z.infer<typeof StageRepeatRegistryEntrySchema>

export const StageRepeatRegistrySchema = zod
  .array(StageRepeatRegistryEntrySchema)
  .min(MIN_REPEATED_EXECUTIONS)
  .max(MAX_REPEATED_EXECUTIONS)
  .readonly()
  .superRefine((entries, context) => {
    entries.forEach((entry, index) => {
      if (entry.repeat_index !== index) {
        context.addIssue({
          code: "custom",
          path: [index, "repeat_index"],
          message: "repeat registry indices must be contiguous and ascending",
        })
      }
    })
    if (new Set(entries.map((entry) => entry.repeat_run_id)).size !== entries.length) {
      context.addIssue({ code: "custom", message: "repeat run IDs must be unique" })
    }
  })

export type StageRepeatRegistry = z.infer<typeof StageRepeatRegistrySchema>

export const CompletedRepeatEvidenceSchema = zod
  .object({
    repeat_index: zod
      .number()
      .int()
      .min(0)
      .max(MAX_REPEATED_EXECUTIONS - 1),
    repeat_run_id: DigestSchema,
    baseline: VerifierEvidenceBundleSchema,
    candidate: VerifierEvidenceBundleSchema,
  })
  .strict()
  .readonly()

export type CompletedRepeatEvidence = z.infer<typeof CompletedRepeatEvidenceSchema>

export function calculateRepeatRunId(
  input: Readonly<{
    readonly runId: string
    readonly stage: DevelopmentStage
    readonly stageInputDigest: string
    readonly repeatIndex: number
  }>,
): string {
  const parsed = zod
    .object({
      runId: DigestSchema,
      stage: DevelopmentStageSchema,
      stageInputDigest: DigestSchema,
      repeatIndex: zod
        .number()
        .int()
        .min(0)
        .max(MAX_REPEATED_EXECUTIONS - 1),
    })
    .strict()
    .parse(input)
  return calculateLengthPrefixedSha256([
    REPEAT_RUN_DOMAIN,
    parsed.runId,
    parsed.stage,
    parsed.stageInputDigest,
    String(parsed.repeatIndex),
  ])
}

export function executionBindingDigest(bundle: VerifierEvidenceBundle): string {
  return calculateLengthPrefixedSha256([
    EXECUTION_BINDING_DOMAIN,
    canonicalJson({
      evidence_digest: bundle.content_digest,
      trace_digest: bundle.trace_digest,
      outcomes: [...bundle.outcomes]
        .sort((left, right) => compareText(left.case_id, right.case_id))
        .map((outcome) => ({
          case_id: outcome.case_id,
          run_id: outcome.run_id,
          variant_id: outcome.variant_id,
          stage: outcome.split,
          trace_digest: outcome.trace_digest,
          verifier: outcome.verifier,
          harness: outcome.agent,
          config_hash: outcome.config_hash,
          outcome: outcome.outcome,
        })),
    }),
  ])
}

export function buildStageRepeatRegistry(
  repeats: readonly CompletedRepeatEvidence[],
): StageRepeatRegistry {
  return StageRepeatRegistrySchema.parse(
    repeats.map((repeat) => ({
      repeat_index: repeat.repeat_index,
      repeat_run_id: repeat.repeat_run_id,
      baseline: bundleReference(repeat.baseline),
      candidate: bundleReference(repeat.candidate),
    })),
  )
}

export function calculateRepeatSetDigest(registry: StageRepeatRegistry): string {
  const parsed = StageRepeatRegistrySchema.parse(registry)
  return calculateLengthPrefixedSha256([REPEAT_REGISTRY_DOMAIN, canonicalJson(parsed)])
}

export function verifyStageRepeatRegistryIdentity(
  registry: StageRepeatRegistry,
  expected: Readonly<{
    readonly runId: string
    readonly stage: DevelopmentStage
    readonly stageInputDigest: string
  }>,
): boolean {
  return registry.every(
    (entry, repeatIndex) =>
      entry.repeat_index === repeatIndex &&
      entry.repeat_run_id ===
        calculateRepeatRunId({
          ...expected,
          repeatIndex,
        }),
  )
}

export function verifyRepeatedEvidenceIdentity(
  repeats: readonly CompletedRepeatEvidence[],
  expected: Readonly<{
    readonly runId: string
    readonly stage: DevelopmentStage
    readonly stageInputDigest: string
    readonly expectedRepeats: number
  }>,
): boolean {
  if (
    !Number.isInteger(expected.expectedRepeats) ||
    expected.expectedRepeats < MIN_REPEATED_EXECUTIONS ||
    expected.expectedRepeats > MAX_REPEATED_EXECUTIONS ||
    repeats.length !== expected.expectedRepeats
  ) {
    return false
  }
  return repeats.every((repeat, repeatIndex) => {
    const repeatRunId = calculateRepeatRunId({
      runId: expected.runId,
      stage: expected.stage,
      stageInputDigest: expected.stageInputDigest,
      repeatIndex,
    })
    return (
      repeat.repeat_index === repeatIndex &&
      repeat.repeat_run_id === repeatRunId &&
      repeat.baseline.outcomes.every(
        (outcome) => outcome.run_id === repeatRunId && outcome.variant_id === "baseline",
      ) &&
      repeat.candidate.outcomes.every(
        (outcome) => outcome.run_id === repeatRunId && outcome.variant_id === "candidate",
      )
    )
  })
}

function bundleReference(bundle: VerifierEvidenceBundle): ExecutionVariantAttestation {
  return {
    evidence_digest: bundle.content_digest,
    trace_digest: bundle.trace_digest,
    binding_digest: executionBindingDigest(bundle),
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
