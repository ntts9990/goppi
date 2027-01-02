import { z } from "zod"

import {
  PiCostSourceSchema,
  PiInputTypesSchema,
  PiRequestApiSchema,
} from "../../contracts/pi-declared-model.js"
import { type CutAnswerCounts, countCutAnswers } from "../live-execution/answer-stop.js"
import type { UnknownCostBudget } from "../live-execution/cost-coverage.js"
import { imageCountsCanBeWrong } from "../live-execution/image-delivery.js"
import type { LimitStops } from "../live-execution/limit-stops.js"
import {
  declaredInputTypes,
  isUnpricedZeroCost,
  type PiModelRunner,
  SentThinkingLevelSchema,
  sentRequestApi,
  sentThinkingLevel,
} from "../live-execution/pi-declared-model.js"
import type { BaselineDiscoveryResult } from "./contracts.js"

/**
 * How to read the cost and the reasoning level of a stored baseline result. It is made again from
 * the plan at each reading, because Goppi 0.0.5 and earlier stored a cost of 0 for a model whose
 * price it did not know, and stored a level that the requests did not carry.
 */
export const BaselineRunnerReadingSchema = z
  .object({
    schema: z.literal("goppi.baseline_runner_reading.v1"),
    /** `lower_bound`: the run used at least this much, and the total is unknown. */
    cost_status: z.enum(["reported_estimate", "lower_bound", "unknown"]),
    cost_usd: z.number().finite().nonnegative().nullable(),
    /** `null` means that the record names no source. */
    cost_source: PiCostSourceSchema.nullable(),
    provider_billing_verified: z.literal(false),
    /** `null` means that this runner has no Pi reasoning level, or that no record states it. */
    thinking_level_sent: SentThinkingLevelSchema.nullable(),
    /** The API of the model requests; absent for a runner whose plan cannot select one. */
    request_api: PiRequestApiSchema.optional(),
    /** Absent for a plan that does not declare image input: its requests carry only text. */
    input_types: PiInputTypesSchema.optional(),
    /** Only for a result with images whose plan has an extension, which can change the model. */
    image_counts_can_be_wrong: z.literal(true).optional(),
  })
  .strict()
  .readonly()
  .superRefine((reading, context) => {
    if ((reading.cost_status === "unknown") !== (reading.cost_usd === null))
      context.addIssue({ code: "custom", message: "an unknown cost must be null" })
  })

export type BaselineRunnerReading = z.infer<typeof BaselineRunnerReadingSchema>

/** What a reading adds to a stored result from its plan and its receipts. */
export type StoredBaselineReading = Readonly<{
  runner_reading: BaselineRunnerReading
  limit_stops?: LimitStops
  unknown_cost_budget?: UnknownCostBudget
}>

/**
 * `runner` is the runner of the result's plan. Without it, the reading uses what the result states
 * itself. A result of Goppi 0.0.5 or earlier, or of another provider, states no cost source.
 */
export function readBaselineRunner(
  runner: PiModelRunner | undefined,
  result: BaselineDiscoveryResult,
): BaselineRunnerReading {
  const requestApi = runner === undefined ? undefined : sentRequestApi(runner)
  const inputTypes = runner === undefined ? undefined : declaredInputTypes(runner)
  return BaselineRunnerReadingSchema.parse({
    schema: "goppi.baseline_runner_reading.v1",
    ...readCost(runner, result),
    provider_billing_verified: false,
    thinking_level_sent: readThinkingLevel(runner, result),
    ...(requestApi === undefined ? {} : { request_api: requestApi }),
    ...(inputTypes === undefined ? {} : { input_types: inputTypes }),
    ...(runner === undefined || !("image_delivery" in result)
      ? {}
      : imageCountsCanBeWrong(result.image_delivery, runner)),
  })
}

/** An older result, and the result of another runner, did not check any answer. */
export function readBaselineCutAnswers(result: BaselineDiscoveryResult): CutAnswerCounts {
  return (
    (result.schema === "goppi.baseline_discovery_result.v2" ? result.cut_answers : undefined) ??
    countCutAnswers([], result.planned_cases)
  )
}

function readThinkingLevel(
  runner: PiModelRunner | undefined,
  result: BaselineDiscoveryResult,
): BaselineRunnerReading["thinking_level_sent"] {
  if (runner === undefined)
    return result.schema === "goppi.baseline_discovery_result.v2"
      ? (result.thinking_level_sent ?? null)
      : null
  return runner.profile?.startsWith("pi_") === true ? (sentThinkingLevel(runner) ?? null) : null
}

function readCost(
  runner: PiModelRunner | undefined,
  result: BaselineDiscoveryResult,
): Pick<BaselineRunnerReading, "cost_status" | "cost_usd" | "cost_source"> {
  const [cost, source] =
    result.schema === "goppi.baseline_discovery_result.v1"
      ? [result.pi_reported_cost_usd, undefined]
      : [result.runner_reported_cost_usd, result.cost_source]
  if (
    cost === null ||
    (result.cost_is_lower_bound && cost === 0) ||
    (result.fresh_runner_attempts_started > 0 &&
      // Without the plan, nothing says whether a 0 without a source was a price or a missing price.
      (runner === undefined
        ? cost === 0 && source === undefined
        : isUnpricedZeroCost(runner, cost, source)))
  )
    return { cost_status: "unknown", cost_usd: null, cost_source: null }
  return {
    cost_status: result.cost_is_lower_bound ? "lower_bound" : "reported_estimate",
    cost_usd: cost,
    cost_source: source ?? null,
  }
}
