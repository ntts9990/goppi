import { z } from "zod"

import type { PiCostSource, PiInputTypes, PiRequestApi } from "../../contracts/pi-declared-model.js"
import {
  type PiModelRunner,
  type PiObservedUsage,
  type PiUsageReading,
  readPiUsage,
  type SentThinkingLevel,
} from "./pi-declared-model.js"

export type CostCoverageEntry = Readonly<{
  operation: string
  hasUsage: boolean
  terminationReason: string
  exitCode: number | null
  /** The provider ended the attempt after at least one billed response. */
  providerOutage?: boolean
}>

/**
 * Whether an attempt can have used more than it reported. Goppi or the provider ended it early, so a
 * request that was still open left no usage.
 */
export function mayHideUsage(attempt: Omit<CostCoverageEntry, "operation" | "hasUsage">): boolean {
  return (
    attempt.terminationReason !== "completed" ||
    attempt.exitCode !== 0 ||
    attempt.providerOutage === true
  )
}

/** Coverage of reported usage; verifier attempts count only when a verifier reports usage. */
export function summarizeCostCoverage(entries: readonly CostCoverageEntry[]) {
  let runnerAttempts = 0
  let runnerAttemptsWithUsage = 0
  let verifierAttempts = 0
  let verifierAttemptsWithUsage = 0
  let partialUsageAttempts = 0
  for (const entry of entries) {
    if (entry.operation === "runner") {
      runnerAttempts += 1
      if (entry.hasUsage) runnerAttemptsWithUsage += 1
    } else if (entry.operation === "verifier") {
      verifierAttempts += 1
      if (entry.hasUsage) verifierAttemptsWithUsage += 1
    }
    if (entry.hasUsage && mayHideUsage(entry)) {
      partialUsageAttempts += 1
    }
  }
  return {
    runnerAttempts,
    runnerAttemptsWithUsage,
    verifierAttempts,
    verifierAttemptsWithUsage,
    partialUsageAttempts,
    lowerBound:
      runnerAttemptsWithUsage < runnerAttempts ||
      (verifierAttemptsWithUsage > 0 && verifierAttemptsWithUsage < verifierAttempts) ||
      partialUsageAttempts > 0,
  }
}

type RunnerCostRecord = Readonly<{
  usage?: PiObservedUsage | undefined
  runner_usage?: Readonly<{ runner_reported_cost_usd: number }> | undefined
  unknown_cost?:
    | Readonly<{ kind: string; lower_bound: NonNullable<PiUsageReading["lower_bound"]> }>
    | undefined
}>

/** What one stored runner attempt cost: its whole cost when `known`, and otherwise at least this. */
export function readRunnerCost(
  runner: PiModelRunner,
  attempt: RunnerCostRecord,
): Readonly<{ known: boolean; atLeastUsd: number; source: PiCostSource | null }> {
  if (attempt.runner_usage !== undefined)
    return { known: true, atLeastUsd: attempt.runner_usage.runner_reported_cost_usd, source: null }
  const { cost, cost_source: source, lower_bound: lowerBound } = readPiUsage(runner, attempt)
  return {
    known: cost !== null,
    atLeastUsd: cost ?? lowerBound?.pi_reported_cost_usd ?? 0,
    source,
  }
}

/** The largest relative error that adding the costs of a run can leave in a floating-point total. */
const SUM_NOISE = 1e-13

/**
 * A cost for human text, for example `$0.3` for a stored 0.30000000000000004. Only the noise of a
 * floating-point sum goes away. Up to 12 significant digits, every other digit stays, and a very
 * small cost does not become 0.
 */
export function costText(usd: number): string {
  const clean = Number(usd.toPrecision(12))
  const shown = Math.abs(usd - clean) <= Math.abs(usd) * SUM_NOISE ? clean : usd
  const [digits = "", exponent = "0"] = shown.toExponential().split("e")
  const places = digits.replace(/^-?\d\.?/, "").length - Number(exponent)
  // `toFixed` writes a small cost without an exponent. It accepts at most 100 places.
  return `$${places > 0 && places <= 100 ? shown.toFixed(places) : String(shown)}`
}

/** Which program reported the cost of a run. The runner decides it, also when no cost is there. */
export function costReporter(profile: string | undefined): string {
  return profile === "claude_code_2_1_341_native" ? "Claude CLI-reported" : "Pi-reported"
}

export function costSourceText(source: PiCostSource | null | undefined): string {
  if (source === "user_declared_token_prices")
    return "calculated from the token prices that the user declared in the plan"
  return source === "provider_reported" ? "reported by the provider for each response" : ""
}

export function requestApiText(api: PiRequestApi): string {
  return `API of the model requests: ${api === "responses" ? "Responses" : "Chat Completions"}`
}

/** Goppi shows this only for a plan that states it. The words do not say that the provider agrees. */
export function inputTypesText(types: PiInputTypes): string {
  return `Input types that the plan declares for the model: ${types.join(", ")}`
}

/** Pi 1.8.0 does not give Goppi the model name of a response of this API, so a result says so. */
export function uncheckedModelNameLines(api: PiRequestApi | undefined): readonly string[] {
  return api === "responses"
    ? ["Response model names: not checked. Pi does not report them for the Responses API."]
    : []
}

export function thinkingLevelText(level: SentThinkingLevel): string {
  return `Reasoning level in the model requests: ${level === "not_sent" ? "not sent" : level}`
}

/**
 * Sessions whose cost is unknown and the total maximum that the budget counted for them. Kept
 * apart from any reported cost: this is an upper bound for budget admission, not a bill or a
 * reported estimate.
 */
export const UnknownCostBudgetSchema = z
  .object({
    unknown_cost_sessions: z.number().int().positive(),
    sessions_counted_at_maximum: z.number().int().positive(),
    budget_counted_maximum_usd: z.number().finite().nonnegative(),
  })
  .strict()
  .readonly()
  .refine(
    (value) => value.sessions_counted_at_maximum <= value.unknown_cost_sessions,
    "counted sessions cannot exceed unknown-cost sessions",
  )
export type UnknownCostBudget = z.infer<typeof UnknownCostBudgetSchema>

export function summarizeUnknownCostBudget(
  unknownCostSessions: number,
  openRequestCosts: readonly Readonly<{
    kind: string
    at_most?: Readonly<{ cost_usd: number }>
  }>[],
): UnknownCostBudget | undefined {
  let counted = 0
  let maxUsd = 0
  for (const cost of openRequestCosts) {
    if (cost.kind !== "open_request" || cost.at_most === undefined) continue
    counted += 1
    maxUsd += cost.at_most.cost_usd
  }
  if (counted === 0 || !Number.isFinite(maxUsd)) return undefined
  return {
    unknown_cost_sessions: Math.max(unknownCostSessions, counted),
    sessions_counted_at_maximum: counted,
    budget_counted_maximum_usd: maxUsd,
  }
}

/**
 * One line for screens and reports when the budget counted at least one unknown-cost session at
 * its calculated maximum. Uses "at most" and never presents the amount as a reported cost.
 */
export function unknownCostBudgetLines(summary: UnknownCostBudget | undefined): readonly string[] {
  if (summary === undefined) return []
  const amount = costText(summary.budget_counted_maximum_usd)
  const uncounted = summary.unknown_cost_sessions - summary.sessions_counted_at_maximum
  if (uncounted === 0)
    return [
      `Unknown-cost sessions: ${summary.unknown_cost_sessions} (budget counted at most ${amount}; not included in reported cost).`,
    ]
  return [
    `Unknown-cost sessions: ${summary.unknown_cost_sessions} (${summary.sessions_counted_at_maximum} counted against the budget at most ${amount}; ${uncounted} without a calculated maximum; not included in reported cost).`,
  ]
}
