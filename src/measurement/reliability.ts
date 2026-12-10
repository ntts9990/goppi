import type { MeasurementRead } from "../contracts/common.js"
import { type EvidenceSignal, EvidenceSignalSchema } from "../evidence/measurement.js"
import { type MeasurementOutput, parseMeasurementOutput } from "./contracts.js"
import {
  type AaCalibrationV2,
  binomialExceedanceProbability,
  compareBinomialTail,
  type ReliabilityRequest,
  ReliabilityRequestSchema,
} from "./reliability-contracts.js"

export type {
  AaCalibrationV2,
  AaPipelineReplay,
  ReliabilityRequest,
} from "./reliability-contracts.js"
export { binomialExceedanceProbability } from "./reliability-contracts.js"

export type RepeatObservation = Readonly<{
  case_id: string
  repeat_index: number
  variant: "baseline" | "candidate"
  condition_digest: string
  outcome: boolean
}>

export type RepeatBundle = Readonly<{
  case_id: string
  repeat_index: number
  baseline?: Readonly<{ condition_digest: string; outcome: boolean }>
  candidate?: Readonly<{ condition_digest: string; outcome: boolean }>
}>

type AaResult = Readonly<{
  planned_splits: number
  measured_splits: number
  false_positives: number
  false_positive_rate: number
  pseudo_measured_splits: number
  pseudo_false_positives: number
  exceeded_tolerance: boolean
  limitations: readonly string[]
}>

export type ReliabilityResult = Readonly<{
  read: MeasurementRead
  repeat_agreement: number
  flaky_groups: readonly string[]
  aa: Omit<AaResult, "exceeded_tolerance" | "limitations">
  limitations: readonly string[]
}>

export function aggregateRepeats(
  observations: readonly RepeatObservation[],
): readonly RepeatBundle[] {
  const bundles = new Map<string, RepeatBundle>()
  for (const observation of observations) {
    const key = `${observation.case_id}\u0000${observation.repeat_index}`
    const current = bundles.get(key) ?? {
      case_id: observation.case_id,
      repeat_index: observation.repeat_index,
    }
    bundles.set(key, {
      ...current,
      [observation.variant]: {
        condition_digest: observation.condition_digest,
        outcome: observation.outcome,
      },
    })
  }
  return [...bundles.values()].sort(
    (left, right) =>
      compareText(left.case_id, right.case_id) || left.repeat_index - right.repeat_index,
  )
}

export function evaluateReliability(input: ReliabilityRequest): ReliabilityResult {
  const request = ReliabilityRequestSchema.parse(input)
  const repeat = evaluateRepeatAgreement(request)
  const aa = evaluateAaCalibration(request.aa_replays)
  const limitations = [
    ...repeat.limitations,
    ...aa.limitations,
    ...calibrationPolicyLimitations(request),
    ...(request.condition_audit.status === "pass"
      ? []
      : ["condition audit must pass before evaluation reliability can be read"]),
    ...(request.expected_repeats >= 2
      ? []
      : ["at least two repeats per case and variant are required"]),
    ...(aa.planned_splits >= request.policy.minimum_splits
      ? []
      : [`at least ${request.policy.minimum_splits} predeclared true A/A splits are required`]),
  ]
  const summary = {
    repeat_agreement: repeat.agreement,
    flaky_groups: repeat.flakyGroups,
    aa: {
      planned_splits: aa.planned_splits,
      measured_splits: aa.measured_splits,
      false_positives: aa.false_positives,
      false_positive_rate: aa.false_positive_rate,
      pseudo_measured_splits: aa.pseudo_measured_splits,
      pseudo_false_positives: aa.pseudo_false_positives,
    },
    limitations: [...new Set(limitations)].sort(compareText),
  }
  if (summary.limitations.length > 0) return { read: "not_measured", ...summary }
  if (aa.exceeded_tolerance) return { read: "fail", ...summary }
  return {
    read: repeat.agreement >= request.policy.minimum_agreement ? "pass" : "warn",
    ...summary,
  }
}

function calibrationPolicyLimitations(request: ReliabilityRequest): readonly string[] {
  const falseFailBound = request.policy.max_false_fail_probability
  if (falseFailBound === undefined)
    return ["true A/A false-fail bound is absent from the measurement policy"]

  const limitations: string[] = []
  for (const replay of request.aa_replays) {
    const { planned_splits: splits, max_false_positives: tolerance } = replay.policy
    if (replay.policy.nominal_fpr !== request.policy.alpha)
      limitations.push("true A/A nominal false-positive rate differs from measurement policy")
    if (replay.policy.max_false_fail_probability !== falseFailBound)
      limitations.push("true A/A false-fail bound differs from measurement policy")
    const currentTail = compareBinomialTail(
      binomialExceedanceProbability(splits, request.policy.alpha, tolerance),
      falseFailBound,
      splits,
    )
    if (currentTail === "exceeds")
      limitations.push("true A/A tolerance violates the measurement-policy false-fail bound")
    if (currentTail === "uncertain")
      limitations.push("true A/A false-fail bound is numerically unresolved")
    if (tolerance > 0) {
      const predecessorTail = compareBinomialTail(
        binomialExceedanceProbability(splits, request.policy.alpha, tolerance - 1),
        falseFailBound,
        splits,
      )
      if (predecessorTail === "within")
        limitations.push("true A/A tolerance exceeds the minimal exact-binomial threshold")
      if (predecessorTail === "uncertain")
        limitations.push("true A/A threshold minimality is numerically unresolved")
    }
  }
  return limitations
}

export function evaluationReliabilitySignal(result: ReliabilityResult): EvidenceSignal {
  return EvidenceSignalSchema.parse({
    kind: "reliability",
    claim_id: "evaluation_reliability",
    read: result.read,
    method: "sealed_true_aa_repeat_v2",
    score: result.repeat_agreement * (1 - result.aa.false_positive_rate),
  })
}

export function applyEvaluationReliability(
  measurement: MeasurementOutput,
  result: ReliabilityResult,
): MeasurementOutput {
  return parseMeasurementOutput({
    ...measurement,
    claims: measurement.claims.map((claim) =>
      claim.claim_id === "evaluation_reliability"
        ? {
            ...claim,
            read: result.read,
            evidence: {
              kind: "reliability",
              score: result.repeat_agreement * (1 - result.aa.false_positive_rate),
            },
            limitations: result.limitations,
          }
        : claim,
    ),
  })
}

function evaluateRepeatAgreement(request: ReliabilityRequest): Readonly<{
  agreement: number
  flakyGroups: readonly string[]
  limitations: readonly string[]
}> {
  const expectedCases = [...new Set(request.expected_case_ids)].sort(compareText)
  const byGroup = new Map<string, boolean[]>()
  for (const observation of request.observations) {
    const key = `${observation.variant}\u0000${observation.case_id}`
    const group = byGroup.get(key) ?? []
    group[observation.repeat_index] = observation.outcome
    byGroup.set(key, group)
  }
  let agreeingPairs = 0
  let comparedPairs = 0
  const flakyGroups: string[] = []
  const limitations: string[] = []
  for (const variant of ["baseline", "candidate"] as const) {
    for (const caseId of expectedCases) {
      const key = `${variant}\u0000${caseId}`
      const values = byGroup.get(key) ?? []
      let complete = values.length === request.expected_repeats
      for (let index = 0; complete && index < request.expected_repeats; index += 1) {
        if (values[index] === undefined) complete = false
      }
      if (!complete) {
        limitations.push("one or more predeclared repeat groups are incomplete")
        continue
      }
      let groupFlaky = false
      for (let left = 0; left < values.length; left += 1) {
        for (let right = left + 1; right < values.length; right += 1) {
          comparedPairs += 1
          if (values[left] === values[right]) agreeingPairs += 1
          else groupFlaky = true
        }
      }
      if (groupFlaky) flakyGroups.push(key)
    }
  }
  return {
    agreement: comparedPairs === 0 ? 0 : agreeingPairs / comparedPairs,
    flakyGroups: flakyGroups.sort(compareText),
    limitations: [...new Set(limitations)],
  }
}

function evaluateAaCalibration(calibrations: readonly AaCalibrationV2[]): AaResult {
  let plannedSplits = 0
  let measuredSplits = 0
  let falsePositives = 0
  let pseudoMeasuredSplits = 0
  let pseudoFalsePositives = 0
  let exceededTolerance = false
  const limitations: string[] = []

  for (const calibration of calibrations) {
    plannedSplits += calibration.policy.planned_splits
    let batchMeasured = 0
    let batchFalsePositives = 0
    for (const split of calibration.true_aa) {
      switch (split.status) {
        case "completed":
          batchMeasured += 1
          if (split.decision.classification === "confirmed") batchFalsePositives += 1
          break
        case "stopped":
        case "incomplete":
        case "digest_invalid":
          limitations.push(`true A/A split ${split.split_id} was ${split.status}`)
          break
      }
    }
    if (calibration.true_aa.length < calibration.policy.planned_splits) {
      limitations.push("true A/A evidence is missing one or more predeclared splits")
    }
    measuredSplits += batchMeasured
    falsePositives += batchFalsePositives
    exceededTolerance ||= batchFalsePositives > calibration.policy.max_false_positives

    for (const split of calibration.pseudo_aa) {
      switch (split.status) {
        case "completed":
          pseudoMeasuredSplits += 1
          if (split.decision.classification === "confirmed") pseudoFalsePositives += 1
          break
        case "stopped":
        case "incomplete":
        case "digest_invalid":
          break
      }
    }
  }

  return {
    planned_splits: plannedSplits,
    measured_splits: measuredSplits,
    false_positives: falsePositives,
    false_positive_rate: measuredSplits === 0 ? 0 : falsePositives / measuredSplits,
    pseudo_measured_splits: pseudoMeasuredSplits,
    pseudo_false_positives: pseudoFalsePositives,
    exceeded_tolerance: exceededTolerance,
    limitations: [...new Set(limitations)].sort(compareText),
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
