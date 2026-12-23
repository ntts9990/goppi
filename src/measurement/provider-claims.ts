import type { HardFailure, MeasurementRead } from "../contracts/common.js"
import type { DevelopmentStage } from "../contracts/stage.js"
import { type EvidenceSignal, EvidenceSignalSchema } from "../evidence/measurement.js"
import type { ConditionAudit } from "./condition-audit.js"
import type { ConfirmationReadinessResult } from "./confirmation-readiness.js"
import {
  type MeasurementOutput,
  parseMeasurementOutput,
  type StableMeasurementClaim,
} from "./contracts.js"
import { exactMcNemar, minimumDiscordanceForMidP, tangoScoreInterval } from "./fixed-horizon.js"
import type { MissingnessSensitivityResult } from "./missingness-sensitivity.js"
import type { PairedBinarySample } from "./paired.js"
import type { MeasurementPolicy } from "./policy.js"

export const PAIRED_BINARY_SCORE_METHOD = "paired_binary_score_v1" as const

type ClaimContext = Readonly<{
  stage: DevelopmentStage
  hard_failures: readonly HardFailure[]
  candidate_predeclared: boolean
}>

export function buildCompleteMeasurement(
  context: ClaimContext,
  sample: PairedBinarySample,
  policy: MeasurementPolicy,
  audit: ConditionAudit,
  sensitivity: MissingnessSensitivityResult,
  readiness: ConfirmationReadinessResult,
): MeasurementOutput {
  const fixedPolicy = policy.fixed_horizon
  const informationReady = sample.observed_pairs >= fixedPolicy.minimum_pairs
  const interval = tangoScoreInterval(
    sample.counts,
    policy.schema === "goppi.measurement_policy.v2"
      ? 2 * fixedPolicy.alpha
      : Math.min(2 * fixedPolicy.alpha, 0.999_999),
  )
  const target = targetImprovement(context.stage, sample, policy)
  const nonRegressionRead = nonRegressionClaimRead(
    context.stage,
    informationReady,
    interval.low,
    fixedPolicy.non_inferiority_margin,
    sensitivity.confirmation_eligible,
  )
  const informationLimit =
    policy.schema === "goppi.measurement_policy.v2"
      ? `at least ${fixedPolicy.minimum_pairs} complete primary pairs are required`
      : `at least ${fixedPolicy.minimum_pairs} complete primary pairs and sufficient discordance are required`
  const stageLimit = "this claim is not evaluated at the current stage"
  return measurement(audit, [
    claim("catastrophe_absence", context.hard_failures.length === 0 ? "pass" : "fail", {
      kind: "reliability",
      score: context.hard_failures.length === 0 ? 1 : 0,
    }),
    claim(
      "target_improvement",
      target.read,
      target.evidence,
      target.read === "not_measured"
        ? [context.stage === "held_in" ? informationLimit : stageLimit]
        : [],
    ),
    claim(
      "non_regression",
      nonRegressionRead,
      { kind: "interval", ...interval },
      nonRegressionRead === "not_measured"
        ? context.stage === "held_out"
          ? [informationLimit, ...sensitivity.reasons]
          : [stageLimit]
        : [],
    ),
    claim(
      "confirmation_readiness",
      readiness.read,
      { kind: "reliability", score: readiness.read === "pass" ? 1 : 0 },
      readiness.reasons,
    ),
    claim("evaluation_reliability", "not_measured", { kind: "reliability", score: 0 }, [
      "repeat and A/A reliability are measured by the reliability provider",
    ]),
    claim("data_completeness", "pass", {
      kind: "counts",
      expected: sample.expected_pairs,
      observed: sample.observed_pairs,
    }),
    claim("selection_validity", context.candidate_predeclared ? "pass" : "fail", {
      kind: "reliability",
      score: context.candidate_predeclared ? 1 : 0,
    }),
  ])
}

export function buildFailClosedMeasurement(
  context: ClaimContext,
  audit: ConditionAudit,
  completenessRead: MeasurementRead,
  limitations: readonly string[],
): MeasurementOutput {
  return measurement(audit, [
    claim(
      "catastrophe_absence",
      context.hard_failures.length > 0 ? "fail" : "not_measured",
      { kind: "reliability", score: 0 },
      limitations,
    ),
    claim("target_improvement", "not_measured", { kind: "reliability", score: 0 }, limitations),
    claim(
      "non_regression",
      "not_measured",
      { kind: "interval", estimate: 0, level: 0.9, low: -1, high: 1 },
      limitations,
    ),
    claim("confirmation_readiness", "not_measured", { kind: "reliability", score: 0 }, limitations),
    claim("evaluation_reliability", "not_measured", { kind: "reliability", score: 0 }, limitations),
    claim(
      "data_completeness",
      completenessRead,
      { kind: "counts", expected: audit.expected_pairs, observed: audit.audited_pairs },
      limitations,
    ),
    claim("selection_validity", "not_measured", { kind: "reliability", score: 0 }, limitations),
  ])
}

export function claimsToSignals(output: MeasurementOutput): readonly EvidenceSignal[] {
  return output.claims.map((item) =>
    EvidenceSignalSchema.parse(
      item.evidence.kind === "interval"
        ? {
            kind: "interval",
            claim_id: item.claim_id,
            read: item.read,
            method: PAIRED_BINARY_SCORE_METHOD,
            estimand: "candidate_minus_baseline_binary_success_rate",
            estimate: item.evidence.estimate,
            interval: {
              level: item.evidence.level,
              low: item.evidence.low,
              high: item.evidence.high,
            },
            two_sided_level: item.evidence.level,
            one_sided_confidence: 1 - (1 - item.evidence.level) / 2,
            direction: "lower",
          }
        : {
            kind: "reliability",
            claim_id: item.claim_id,
            read: item.read,
            method: "paired_binary_audit_v1",
            score:
              item.evidence.kind === "counts"
                ? item.evidence.expected === 0
                  ? 0
                  : item.evidence.observed / item.evidence.expected
                : item.evidence.kind === "reliability"
                  ? item.evidence.score
                  : 0,
          },
    ),
  )
}

/**
 * Reads the improvement rule of the policy on one set of paired counts, as the held-in stage
 * reads it. The local comparison result calls it for each direction, so that one rule decides
 * `better` and, with the two arms exchanged, `worse`.
 */
export function readImprovementRule(
  sample: Pick<PairedBinarySample, "counts" | "observed_pairs">,
  policy: MeasurementPolicy,
): MeasurementRead {
  return targetImprovement("held_in", sample, policy).read
}

function targetImprovement(
  stage: DevelopmentStage,
  sample: Pick<PairedBinarySample, "counts" | "observed_pairs">,
  policy: MeasurementPolicy,
) {
  const informationReady = sample.observed_pairs >= policy.fixed_horizon.minimum_pairs
  if (policy.schema !== "goppi.measurement_policy.v2")
    return legacyTargetImprovement(stage, informationReady, sample, policy.fixed_horizon.alpha)
  const interval = tangoScoreInterval(sample.counts, 2 * policy.fixed_horizon.alpha)
  return {
    read: declaredTargetImprovementRead(
      stage,
      informationReady,
      interval.low,
      policy.fixed_horizon.minimum_meaningful_improvement,
    ),
    evidence: { kind: "interval" as const, ...interval },
  }
}

function targetImprovementRead(
  stage: DevelopmentStage,
  informationReady: boolean,
  midPValue: number,
  alpha: number,
): MeasurementRead {
  if (stage !== "held_in" || !informationReady) return "not_measured"
  return midPValue <= alpha ? "pass" : "fail"
}

function legacyTargetImprovement(
  stage: DevelopmentStage,
  informationReady: boolean,
  sample: Pick<PairedBinarySample, "counts">,
  alpha: number,
) {
  const mcnemar = exactMcNemar(sample.counts)
  return {
    read: targetImprovementRead(
      stage,
      informationReady && mcnemar.discordant >= minimumDiscordanceForMidP(alpha),
      mcnemar.mid_p_value,
      alpha,
    ),
    evidence: { kind: "reliability" as const, score: 1 - mcnemar.mid_p_value },
  }
}

function declaredTargetImprovementRead(
  stage: DevelopmentStage,
  informationReady: boolean,
  low: number,
  minimumMeaningfulImprovement: number,
): MeasurementRead {
  if (stage !== "held_in" || !informationReady) return "not_measured"
  return low > minimumMeaningfulImprovement ? "pass" : "fail"
}

function nonRegressionClaimRead(
  stage: DevelopmentStage,
  informationReady: boolean,
  low: number,
  margin: number,
  sensitivityReady: boolean,
): MeasurementRead {
  if (stage !== "held_out" || !informationReady) return "not_measured"
  return low > -margin && sensitivityReady ? "pass" : "not_measured"
}

function claim(
  claimId: StableMeasurementClaim,
  read: MeasurementRead,
  evidence: unknown,
  limitations: readonly string[] = [],
) {
  const effects = {
    catastrophe_absence: "disqualifying",
    target_improvement: "validity",
    non_regression: "validity",
    confirmation_readiness: "validity",
    evaluation_reliability: "validity",
    data_completeness: "validity",
    selection_validity: "validity",
  } as const
  return { claim_id: claimId, read, gate_effect: effects[claimId], evidence, limitations }
}

function measurement(audit: ConditionAudit, claims: readonly unknown[]): MeasurementOutput {
  return parseMeasurementOutput({
    schema: "goppi.measurement_output.v1",
    profile: "stable",
    condition_audit: audit,
    claims,
  })
}
