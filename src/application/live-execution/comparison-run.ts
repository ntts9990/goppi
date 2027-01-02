import { z } from "zod"
import { answerComparisonQuestion } from "../../measurement/comparison-question.js"
import { plannedDisposition } from "../../measurement/planned-disposition.js"
import { assertArmScheduleCases, pairedSessionOrder } from "./arm-schedule.js"
import type { LocalCyclePlan } from "./local-plan.js"
import {
  PairedRunProjectionError,
  type PairedRunSource,
  slotKey,
  unplannedImageSlots,
} from "./paired-run-projection.js"
import { sealedComparisonLock } from "./plan-policy.js"

type ComparisonRow = Readonly<{
  stage: string
  repeat_index: number
  arm: "baseline" | "candidate"
  case_id: string
  evidence_digest: string
  result:
    | Readonly<{ status: "observed"; verifier_value: boolean }>
    | Readonly<{ status: "missing" | "endpoint_failure"; reason: string }>
}>

/** The local reader only needs the slot fields. No assignment salt, export or producer build. */
export function localComparisonRows(source: ComparisonSource) {
  const images = unplannedImageSlots(source)
  const rows: ComparisonRow[] = []
  for (const stage of source.stages) {
    if (stage.executionStatus !== "evaluated" || stage.artifact.stage === "same_batch") continue
    for (const repeat of stage.facts.repeats)
      for (const arm of ["baseline", "candidate"] as const) {
        const bundle = repeat[arm]
        for (const item of bundle.outcomes) {
          const disposition = plannedDisposition(
            item.outcome,
            bundle.content_digest,
            images.has(slotKey(stage.artifact.stage, repeat.repeatIndex, item.case_id, arm)),
          )
          if (disposition.kind === "observed" && disposition.outcome.kind !== "binary")
            throw new TypeError("COMPARISON_NEEDS_PASS_OUTCOMES")
          rows.push({
            stage: stage.artifact.stage,
            arm,
            case_id: item.case_id,
            repeat_index: repeat.repeatIndex,
            evidence_digest: bundle.content_digest,
            result:
              disposition.kind === "observed"
                ? { status: "observed", verifier_value: disposition.outcome.value === true }
                : { status: disposition.kind, reason: disposition.reason },
          })
        }
      }
  }
  return rows
}
const Claims = z.strictObject({ other_claims_passed: z.boolean() })
const Empty = z.strictObject({})
export const ComparisonSchema = z.strictObject({
  one_means: z.literal("pass"),
  question: z.enum(["non_regression", "improvement"]),
  error_per_direction: z.string(),
  improvement_threshold: z.string(),
  missing_outcomes: z.enum(["refuse", "count_against_candidate"]),
  margin: z.string().optional(),
  minimum_pairs: z.int().positive().optional(),
  maximum_case_drop_rate: z.string().optional(),
  screen_requires: z.array(z.string()).readonly(),
  third_arm: z.literal(false),
  has_groups: z.literal(false),
  independence_declared: z.boolean().nullable(),
  mixed_order_kept: z.boolean().nullable(),
  stages: z.strictObject({
    held_in: z.union([Claims.extend({ screen_passed: z.boolean() }), Empty]),
    held_out: z.union([Claims, Empty]),
  }),
})
type SessionStart = Readonly<{
  stage: string
  operation: string
  repeat_index?: number
  case_id: string
  variant: string
  receipt: { observed_started_at: string | null }
}>
/** Read the first session of each primary slot, including sessions before a resume. */
export function mixedOrderKept(
  schedule: LocalCyclePlan["arm_schedule"],
  rows: readonly Pick<ComparisonRow, "stage" | "repeat_index" | "arm" | "case_id" | "result">[],
  observations: readonly SessionStart[],
): boolean | null {
  const slots = new Map(
    rows
      .filter((row) => row.stage !== "same_batch" && row.repeat_index === 0)
      .map((row) => [slotKey(row.stage, 0, row.case_id, row.arm), row.result]),
  )
  if (!slots.size) return null
  const starts = new Map<string, number>()
  for (const item of observations) {
    if (item.operation !== "runner" || (item.repeat_index ?? 0) !== 0) continue
    const key = slotKey(item.stage, 0, item.case_id, item.variant)
    if (!starts.has(key)) starts.set(key, Date.parse(item.receipt.observed_started_at ?? ""))
  }
  let previous: number | undefined
  let unknown = false
  for (const stage of schedule.stages) {
    if (stage.stage === "same_batch") continue
    for (const { caseId: id, arm } of pairedSessionOrder(
      stage.case_ids,
      stage.repeats[0]?.first_arms ?? [],
    )) {
      const key = slotKey(stage.stage, 0, id, arm)
      const result = slots.get(key)
      if (!result) continue
      slots.delete(key)
      const time = starts.get(key)
      if (time === undefined || !Number.isFinite(time)) {
        if (result.status !== "missing") unknown = true
        continue
      }
      if (previous !== undefined && time < previous) return false
      if (previous === time) unknown = true
      previous = time
    }
  }
  if (slots.size) throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  return unknown || previous === undefined ? null : true
}

type ComparisonSource = PairedRunSource<LocalCyclePlan>

export function comparisonInputs(source: ComparisonSource, rows: readonly ComparisonRow[]) {
  const cases = (split: string) =>
    source.approved.partition.assignments
      .filter((item) => item.split === split)
      .map((item) => item.case_id)
  const explore = cases("explore")
  assertArmScheduleCases(source.plan.arm_schedule, {
    same_batch: explore,
    held_in: explore,
    held_out: cases("confirm"),
  })
  const lock = sealedComparisonLock(source.plan)
  if (!lock) throw new PairedRunProjectionError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
  for (const stage of source.stages) {
    if (stage.executionStatus !== "evaluated") continue
    const planned = source.plan.arm_schedule.stages.find(
      (item) => item.stage === stage.artifact.stage,
    )
    const actual = new Set(stage.facts.plannedCaseIds)
    if (
      !planned ||
      planned.case_ids.length !== actual.size ||
      planned.case_ids.some((id) => !actual.has(id)) ||
      stage.facts.repeats.length !== source.plan.repeats
    )
      throw new PairedRunProjectionError("PAIRED_EXPORT_SOURCE_INVALID")
  }
  const claims = (name: "held_in" | "held_out") => {
    const stage = source.stages.find((value) => value.artifact.stage === name)
    if (stage?.executionStatus !== "evaluated") return {}
    return {
      other_claims_passed: stage.artifact.evidence.hard_failures.length === 0,
      ...(name === "held_in"
        ? { screen_passed: stage.artifact.decision.classification === "screened" }
        : {}),
    }
  }
  const comparison = {
    ...lock.locked_policy,
    screen_requires: lock.screen_requires,
    third_arm: false,
    has_groups: false,
    independence_declared: source.plan.independence_declared ?? null,
    mixed_order_kept: mixedOrderKept(source.plan.arm_schedule, rows, source.result.observations),
    stages: { held_in: claims("held_in"), held_out: claims("held_out") },
  }
  return ComparisonSchema.parse(comparison)
}
export function pairedComparisonAnswer(
  execution: {
    comparison: z.infer<typeof ComparisonSchema>
    stages: readonly {
      stage: string
      execution_status: "evaluated" | "closed" | "not_run"
      planned_case_count: number
    }[]
  },
  rows: readonly ComparisonRow[],
) {
  const { comparison } = execution
  const stageRecord = (name: "held_in" | "held_out") => {
    const stage = execution.stages.find((item) => item.stage === name)
    if (!stage) throw new TypeError("PAIRED_EXCHANGE_STAGE_MISSING")
    const state = stage.execution_status
    if (state !== "evaluated")
      return {
        state,
        cases: Array.from({ length: stage.planned_case_count }, (_, index) => ({
          case: name + "\n" + index,
        })),
      }
    const selected = rows.filter((row) => row.stage === name)
    const cases = selected
      .filter((row) => row.arm === "baseline" && row.repeat_index === 0)
      .map((row) => ({ case: row.case_id }))
    const outcomes = selected.map((row) => ({
      case: row.case_id,
      arm: row.arm,
      repeat: row.repeat_index,
      run: row.evidence_digest,
      outcome:
        row.result.status === "observed"
          ? row.result.verifier_value
            ? "pass"
            : "fail"
          : row.result.reason,
    }))
    return { state, cases, outcomes, ...comparison.stages[name] }
  }
  const answer = answerComparisonQuestion({
    ...comparison,
    source: "goppi",
    stages: { held_in: stageRecord("held_in"), held_out: stageRecord("held_out") },
  })
  if (answer.kind === "refused") throw new TypeError(answer.code)
  return answer
}

export const stops = ["agent_timeout", "agent_budget", "agent_build", "agent_answer"] as const
