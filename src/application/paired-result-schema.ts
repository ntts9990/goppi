/** Wire types for the two additions to v4. The comparison rule checks values and recomputes
 * the entire result. Required-property order is part of the shared schema bytes. */
const text = { type: "string" }
const flag = { type: "boolean" }
const nullableFlag = { type: ["boolean", "null"] }
const name = { type: "string", pattern: "^[a-z][a-z0-9_]{0,127}$" }
const stage = { enum: ["held_in", "held_out"] }
function object(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false }
}
const marks = { other_claims_passed: flag }
const empty = object({})
export const comparisonWireSchema = object(
  {
    one_means: text,
    question: text,
    error_per_direction: text,
    improvement_threshold: text,
    margin: text,
    missing_outcomes: text,
    minimum_pairs: {
      type: "number",
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    },
    screen_requires: { type: "array", items: text, uniqueItems: true },
    maximum_case_drop_rate: text,
    independence_declared: nullableFlag,
    third_arm: flag,
    has_groups: flag,
    mixed_order_kept: nullableFlag,
    stages: object({
      held_in: { anyOf: [object({ screen_passed: flag, ...marks }), empty] },
      held_out: { anyOf: [object(marks), empty] },
    }),
  },
  [
    "screen_requires",
    "independence_declared",
    "third_arm",
    "has_groups",
    "mixed_order_kept",
    "stages",
  ],
)

import { stops } from "./live-execution/comparison-run.js"

export { stops }
export const blanks = [
  "infra",
  "verifier_infra",
  "exhausted_retries",
  "not_started",
  "unplanned_image",
  "abstained",
] as const
const count = { type: "integer", minimum: 0, maximum: 10000 }
const positive = { ...count, minimum: 1 }
const arm = object({
  failed: count,
  stopped: object(Object.fromEntries(stops.map((reason) => [reason, count]))),
  blanks: object(Object.fromEntries(blanks.map((reason) => [reason, positive])), []),
})
const change = object({ improved: count, worsened: count })
const counts = {
  anyOf: [
    object({
      stage,
      planned_cases: positive,
      rule: { enum: ["cases", "groups"] },
      units: positive,
      readings: object({
        blanks_for: change,
        blanks_against: change,
        strict: change,
        strict_without_blanks: change,
        recorded_without_blanks: change,
      }),
      slots: object({ baseline: arm, candidate: arm }),
      other_repeat_outcomes: count,
    }),
    { type: "null" },
  ],
}
export const resultWireSchema = object({
  schema: { const: "goppi.comparison_result.v1" },
  producer: object({
    name: { const: "goppi" },
    version: { type: "string", pattern: String.raw`^\d{1,9}\.\d{1,9}\.\d{1,9}[0-9a-z.+-]{0,64}$` },
  }),
  comparison_rule: { const: "goppi_eosa.comparison_question.v1" },
  question: { enum: ["improvement", "non_regression"] },
  result: name,
  reason: name,
  stage,
  screen_passed: nullableFlag,
  other_claims_passed: object({ held_in: nullableFlag, held_out: nullableFlag }),
  notices: { type: "array", items: name, uniqueItems: true, maxItems: 16 },
  counts,
  other_stage_counts: counts,
})
