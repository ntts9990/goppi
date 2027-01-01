import type { z } from "zod"

import type { GateClaimPolicy } from "../../../evidence/gate-claim-policy.js"
import { classifyEvidence } from "../../../gates/classify-evidence.js"
import {
  type CommonPairedPolicySchema,
  calculateCommonPaired,
} from "../../../measurement/common-paired.js"
import { breaksFixedCondition } from "./service.js"
import type { ExternalStageSpec } from "./staged-contract.js"

/**
 * The part of a stage plan that decides its results. The gate, the export and `run verify-paired`
 * use the rules of this file, so an untouched export always gives the result that the gate sealed.
 */
export type StageRules = Readonly<{
  stage: "same_batch" | "held_in" | "held_out"
  split: "explore" | "confirm"
  case_ids: readonly string[]
  repeats: number
  verifier_profile: ExternalStageSpec["verifier_profile"]
  invariant_expected: string | null
  invariant_mismatch: "record" | "exclude"
  statistics_policy: z.infer<typeof CommonPairedPolicySchema>
  minimum_meaningful_improvement: number
}>

type StageResult =
  | Readonly<{ status: "observed"; value: 0 | 1 }>
  | Readonly<{ status: "missing"; reason: "verifier" | "unknown" }>
type Pair = Readonly<{ baseline: StageResult; candidate: StageResult }>

export const stageRules = (spec: ExternalStageSpec) => ({
  stage: spec.stage,
  split: spec.split,
  case_ids: spec.cases.map((item) => item.case_id),
  repeats: spec.repeats,
  verifier_profile: spec.verifier_profile,
  invariant_expected: spec.policy.invariant_expected,
  invariant_mismatch: spec.policy.invariant_mismatch,
  statistics_policy: spec.statistics_policy,
  minimum_meaningful_improvement: spec.minimum_meaningful_improvement,
})

/** Whether an attached primary arm breaks the fixed condition. An unattached arm is undefined. */
export function stageCondition(
  rules: Pick<StageRules, "invariant_expected">,
  invariants: readonly unknown[],
) {
  return {
    complete: invariants.every((value) => value !== undefined),
    mismatch: breaksFixedCondition({
      expected: rules.invariant_expected,
      attached: invariants.map((value) => value !== undefined),
      observed: invariants,
    }),
  }
}

/** The result of one slot. This is the only place that gives a missing result its reason. */
export function stageResult(
  slot: Readonly<{ graded: boolean; value: unknown; excluded: boolean }>,
): StageResult {
  const { graded, value, excluded } = slot
  if (!excluded && (value === 0 || value === 1)) return { status: "observed", value }
  return { status: "missing", reason: graded && !excluded ? "verifier" : "unknown" }
}

export function stageStatistics(rules: StageRules, pair: (caseId: string) => Pair) {
  return calculateCommonPaired(
    {
      schema: "goppi_eosa.paired_binary_common_input.v1",
      stage: rules.stage,
      split: rules.split,
      primary_repeat_index: 0,
      additional_repeat_slots_excluded: rules.case_ids.length * (rules.repeats - 1) * 2,
      cases: rules.case_ids.map((case_id) => {
        const { baseline, candidate } = pair(case_id)
        return { case_id, baseline, candidate }
      }),
    },
    rules.statistics_policy,
  )
}
type Statistics = ReturnType<typeof stageStatistics>

/**
 * A plan whose best possible result, with every case improved, does not reach its alpha. It cannot
 * measure the effect, whatever its cases show. The best result has the smallest p-value because
 * every sign vector that is extreme for it is extreme for each other result too.
 */
export function unreachableEffect(rules: StageRules) {
  if (rules.verifier_profile !== "goppi_exact_match_v1") return null
  const best = stageStatistics(rules, () => ({
    baseline: { status: "observed", value: 0 },
    candidate: { status: "observed", value: 1 },
  }))
  const { alpha } = rules.statistics_policy
  if (best.test === null || best.test.p_value <= alpha) return null
  return {
    reason: "alpha_unreachable" as const,
    planned_cases: rules.case_ids.length,
    smallest_p_value: best.test.p_value,
    alpha,
  }
}

export function stageEffectRead(rules: StageRules, statistics: Statistics) {
  if (rules.verifier_profile !== "goppi_exact_match_v1" || statistics.state !== "measured")
    return "not_measured"
  const passes =
    statistics.effect !== null &&
    statistics.effect >= rules.minimum_meaningful_improvement &&
    statistics.interval !== null &&
    statistics.interval.low > 0 &&
    statistics.test !== null &&
    statistics.test.p_value <= rules.statistics_policy.alpha
  if (passes) return "pass"
  return unreachableEffect(rules) === null ? "fail" : "not_measured"
}

type StageDecision = Readonly<{
  classification: "screened" | "indeterminate" | "rejected"
  reason_codes: readonly string[]
}>

export type StageSequenceRow = Readonly<{
  reservation_count: number
  attachment_sequence: number | null
  grade_sequence: number | null
}>

/** Maximum journal events read for a staged import (`staged.ts` and `read-summary.ts`). */
export const STAGED_JOURNAL_MAX_EVENTS = 2000
/** A staged journal always starts with one review event at sequence 1. */
export const STAGED_REVIEW_SEQUENCE = 1
/** Each evaluated stage closes with close, evidence, and gate before the next stage opens. */
export const STAGED_STAGE_CLOSING_EVENTS = 3

/**
 * Exact sequence bounds of one evaluated stage in a contiguous staged journal (`1..N <= 2000`),
 * given `previousBoundary` (`1` for `same_batch`, or the prior stage's `gate` sequence), total
 * `reserve` events, and total attached (and graded) slots.
 */
export function stagedStageEventSpan(
  previousBoundary: number,
  totalReserves: number,
  attachedSlots: number,
): Readonly<{ lastSlotSequence: number; gateSequence: number }> | null {
  if (
    !Number.isSafeInteger(previousBoundary) ||
    previousBoundary < STAGED_REVIEW_SEQUENCE ||
    !Number.isSafeInteger(totalReserves) ||
    totalReserves < 0 ||
    !Number.isSafeInteger(attachedSlots) ||
    attachedSlots < 0
  )
    return null
  const lastSlotSequence = previousBoundary + totalReserves + attachedSlots * 2
  const gateSequence = lastSlotSequence + STAGED_STAGE_CLOSING_EVENTS
  if (!Number.isSafeInteger(gateSequence) || gateSequence > STAGED_JOURNAL_MAX_EVENTS) return null
  return { lastSlotSequence, gateSequence }
}

/**
 * Validates that one evaluated stage's exported sequences (`attachment_sequence`, `grade_sequence`)
 * and `reservation_count` values can be produced by a contiguous `staged.ts` journal (`1..N <= 2000`)
 * starting after `previousBoundary`, and returns this stage's exact `gate` sequence number (or
 * `null` when no journal accepted by `staged.ts` can produce these sequences). Enforces both the
 * lower bound (Hall prefix capacity for `review` / prior `gate` and all `reservation_count`
 * reserves strictly before each attachment) and the upper bound (every exported sequence lies in
 * `[previousBoundary + 1, lastSlotSequence]` and `gateSequence <= STAGED_JOURNAL_MAX_EVENTS`).
 */
export function stagedStageGateSequence(
  previousBoundary: number,
  rows: readonly StageSequenceRow[],
): number | null {
  if (!Number.isSafeInteger(previousBoundary) || previousBoundary < STAGED_REVIEW_SEQUENCE)
    return null
  const exported: number[] = []
  const attached: { attach: number; reserves: number }[] = []
  let totalReserves = 0
  for (const row of rows) {
    if (!Number.isSafeInteger(row.reservation_count) || row.reservation_count < 0) return null
    totalReserves += row.reservation_count
    const { attachment_sequence: attach, grade_sequence: grade } = row
    if (attach === null && grade === null) continue
    if (
      attach === null ||
      grade === null ||
      !Number.isSafeInteger(attach) ||
      !Number.isSafeInteger(grade) ||
      row.reservation_count < 1 ||
      attach <= previousBoundary ||
      grade <= attach
    )
      return null
    exported.push(attach, grade)
    attached.push({ attach, reserves: row.reservation_count })
  }
  const span = stagedStageEventSpan(previousBoundary, totalReserves, attached.length)
  if (span === null) return null
  exported.sort((a, b) => a - b)
  if ((exported.at(-1) ?? previousBoundary) > span.lastSlotSequence) return null
  for (let index = 1; index < exported.length; index += 1) {
    if (exported[index] === exported[index - 1]) return null
  }
  attached.sort((a, b) => a.attach - b.attach)
  let exportedCount = 0
  let requiredReserves = 0
  for (const item of attached) {
    while (exportedCount < exported.length && (exported[exportedCount] ?? 0) <= item.attach) {
      exportedCount += 1
    }
    requiredReserves += item.reserves
    if (item.attach - previousBoundary < exportedCount + requiredReserves) return null
  }
  return span.gateSequence
}

/**
 * The gate decision of a stage: the shared decision for its signals. External evidence cannot
 * confirm a change, so only a held-out stage that would be `confirmed` is held back.
 */
export function classifyStage(
  policy: GateClaimPolicy,
  stage: StageRules["stage"],
  evidence: Pick<Parameters<typeof classifyEvidence>[1], "signals" | "hard_failures">,
): StageDecision {
  const { signals, hard_failures } = evidence
  const { classification, reason_codes } = classifyEvidence(policy, {
    basis: stage,
    signals,
    hard_failures,
  })
  return classification === "confirmed"
    ? { classification: "indeterminate", reason_codes: ["external_origin_unverified"] }
    : { classification, reason_codes }
}
