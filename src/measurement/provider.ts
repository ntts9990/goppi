import { z } from "zod"

import { HardFailureSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import type { ConditionAudit } from "./condition-audit.js"
import { type MeasurementOutput, parseMeasurementOutput } from "./contracts.js"
import { checkGoppiDocumentVersion, readRemovedDocumentVersion } from "./document-version.js"
import { assessBinaryMissingnessSensitivity } from "./missingness-sensitivity.js"
import { pairStableBinary } from "./paired.js"
import { MeasurementRequestSchema } from "./policy.js"
import { auditRawInput, completeAudit, incompleteAudit } from "./provider-audit.js"
import { buildCompleteMeasurement, buildFailClosedMeasurement } from "./provider-claims.js"
import { assessProviderConfirmation } from "./provider-confirmation.js"
import { toReliabilityObservations } from "./provider-reliability-input.js"
import {
  accountingFromSample,
  buildProviderResult,
  failClosedAccounting,
  failClosedMissingness,
  type StableMeasurementProviderResult,
} from "./provider-result.js"
import {
  applyEvaluationReliability,
  evaluateReliability,
  evaluationReliabilitySignal,
} from "./reliability.js"
import { AaPipelineReplaySchema } from "./reliability-contracts.js"

const ProviderInputSchema = z
  .object({
    stage: DevelopmentStageSchema,
    expected_case_ids: z
      .array(z.string().trim().min(1))
      .min(1)
      .readonly()
      .refine((ids) => new Set(ids).size === ids.length, { message: "duplicate expected case ID" }),
    hard_failures: z.array(HardFailureSchema).readonly(),
    candidate_predeclared: z.boolean(),
    aa_replays: z.array(AaPipelineReplaySchema).readonly().optional(),
    confirmation_evidence: z.unknown().optional(),
    request: z.unknown(),
  })
  .strict()
  .readonly()

export type StableMeasurementProviderInput = z.input<typeof ProviderInputSchema>
export type { ProviderAccounting, StableMeasurementProviderResult } from "./provider-result.js"

export function measureStableBinary(
  input: StableMeasurementProviderInput,
): StableMeasurementProviderResult {
  const provider = ProviderInputSchema.parse(input)
  const parsed = MeasurementRequestSchema.safeParse(provider.request)
  if (
    !parsed.success ||
    parsed.data.input.profile !== "stable" ||
    parsed.data.policy.profile !== "stable"
  ) {
    const audit = auditRawInput(provider.request, provider.expected_case_ids)
    return failClosedResult({
      provider,
      audit,
      completeness_read: audit.audited_pairs < audit.expected_pairs ? "fail" : "not_measured",
      limitations: contractLimitations(provider.request, parsed),
    })
  }

  const request = parsed.data
  const pairing = pairStableBinary(request.input, [...provider.expected_case_ids].sort())
  if (pairing.kind === "not_measured") {
    const dropRate = pairing.missing_pairs / pairing.expected_pairs
    const audit =
      pairing.missing_pairs === 0
        ? completeAudit(pairing.expected_pairs)
        : incompleteAudit(pairing.expected_pairs, pairing.observed_pairs)
    return failClosedResult({
      provider,
      audit,
      completeness_read:
        dropRate > request.policy.completeness.maximum_case_drop_rate ? "fail" : "not_measured",
      limitations: pairing.limitations,
      policy: request.policy.fixed_horizon,
    })
  }

  const audit = auditRawInput(provider.request, provider.expected_case_ids)
  if (audit.status === "fail") {
    return failClosedResult({
      provider,
      audit,
      completeness_read: "fail",
      limitations: ["paired conditions do not match"],
      policy: request.policy.fixed_horizon,
    })
  }
  const dropRate = pairing.sample.missing_pairs / pairing.sample.expected_pairs
  const maximumArmDifference = request.policy.completeness.maximum_case_drop_rate
  const sensitivity = assessBinaryMissingnessSensitivity(pairing.sample.primary_tasks, {
    one_sided_alpha: request.policy.fixed_horizon.alpha,
    non_inferiority_margin: request.policy.fixed_horizon.non_inferiority_margin,
    maximum_arm_missing_rate_difference: maximumArmDifference,
  })
  const readiness = assessProviderConfirmation({
    policy: request.policy.confirmation,
    fixed_alpha: request.policy.fixed_horizon.alpha,
    sample: pairing.sample,
    evidence: provider.confirmation_evidence,
  })
  const completeMeasurement = buildCompleteMeasurement(
    provider,
    pairing.sample,
    request.policy,
    audit,
    sensitivity,
    readiness,
  )
  const baseMeasurement = withCompleteness({
    measurement: completeMeasurement,
    read: dropRate <= request.policy.completeness.maximum_case_drop_rate ? "pass" : "fail",
    sample: pairing.sample,
    limitations: pairing.limitations,
  })
  const reliability =
    provider.aa_replays === undefined
      ? undefined
      : evaluateReliability({
          expected_case_ids: [...provider.expected_case_ids],
          expected_repeats: request.input.expected_repeats,
          observations: toReliabilityObservations(request.input.observations),
          aa_replays: provider.aa_replays,
          policy: request.policy.aa,
          condition_audit: audit,
        })
  const measurement =
    reliability === undefined
      ? baseMeasurement
      : applyEvaluationReliability(baseMeasurement, reliability)
  return buildProviderResult(measurement, {
    runs_per_task: request.input.expected_repeats,
    accounting: accountingFromSample(pairing.sample),
    missingness_sensitivity: sensitivity,
    confirmation_readiness: readiness,
    ...(reliability === undefined
      ? {}
      : { reliability_signal: evaluationReliabilitySignal(reliability) }),
  })
}

type FailClosedInput = Readonly<{
  provider: z.output<typeof ProviderInputSchema>
  audit: ConditionAudit
  completeness_read: "fail" | "not_measured"
  limitations: readonly string[]
  policy?: Readonly<{ alpha: number; non_inferiority_margin: number }>
}>

function failClosedResult(input: FailClosedInput): StableMeasurementProviderResult {
  const common =
    input.limitations.length > 0 ? input.limitations : ["stable prerequisites were not satisfied"]
  const measurement = buildFailClosedMeasurement(
    input.provider,
    input.audit,
    input.completeness_read,
    common,
  )
  const facts = failClosedAccounting(
    input.provider.request,
    input.provider.expected_case_ids,
    input.audit,
  )
  const missingness = failClosedMissingness(input.provider.expected_case_ids, input.policy)
  return buildProviderResult(measurement, {
    ...facts,
    missingness_sensitivity: missingness,
    confirmation_readiness: {
      read: "not_measured",
      reasons: ["stable_prerequisites_unavailable"],
      power_guaranteed: false,
    },
  })
}

type CompletenessUpdate = Readonly<{
  measurement: MeasurementOutput
  read: "pass" | "fail"
  sample: Extract<ReturnType<typeof pairStableBinary>, { kind: "complete" }>["sample"]
  limitations: readonly string[]
}>

function withCompleteness(update: CompletenessUpdate): MeasurementOutput {
  return parseMeasurementOutput({
    ...update.measurement,
    claims: update.measurement.claims.map((claim) =>
      claim.claim_id === "data_completeness"
        ? {
            ...claim,
            read: update.read,
            evidence: {
              kind: "counts",
              expected: update.sample.planned_primary_pairs,
              observed: update.sample.primary_complete_pairs,
            },
            limitations: update.limitations,
          }
        : claim,
    ),
  })
}

function contractLimitations(
  request: unknown,
  parsed: ReturnType<typeof MeasurementRequestSchema.safeParse>,
): readonly string[] {
  if (
    typeof request === "object" &&
    request !== null &&
    !Array.isArray(request) &&
    Object.hasOwn(request, "policy")
  ) {
    const removedVersion = readRemovedDocumentVersion(
      (request as Readonly<Record<string, unknown>>)["policy"],
    )
    if (removedVersion !== undefined) {
      const checked = checkGoppiDocumentVersion({ version: removedVersion, action: "read" })
      if (checked.kind === "refused") return [`${checked.code}: ${checked.message}`]
    }
  }
  return parsed.success
    ? ["stable profile is required"]
    : [...new Set(parsed.error.issues.map((issue) => issue.message))].sort()
}
