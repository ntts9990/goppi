import type { LocalRolloutBudgetLedger, RunnerBudget } from "./arm-execution-contracts.js"
import type { ClaudePreviewRunner } from "./native-claude-preview.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import { declaresFreeTokens } from "./pi-declared-model.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import {
  PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
  PI_DEFAULT_MAX_TRANSPORT_FAILURES,
  PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
  PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
} from "./plan.js"
import type { TransportWaitRecord } from "./transport-wait.js"

export type RolloutRefusal = "budget" | "cost_unknown" | "transport_streak" | "transport_total"

/** A transport miss extends the streak; observed provider usage proves that it ended. */
export function settleTransportStreak(
  ledger: Pick<LocalRolloutBudgetLedger, "consecutiveTransportFailures">,
  outcome: "transport_failure" | "usage_observed",
): void {
  ledger.consecutiveTransportFailures =
    outcome === "transport_failure" ? ledger.consecutiveTransportFailures + 1 : 0
}

type Runner = LocalDockerCyclePlan["runner"] | LocalNativeCyclePlan["runner"] | ClaudePreviewRunner
type RolloutPolicyInput = Readonly<{
  budget: RunnerBudget
  budgetLedger: Pick<
    LocalRolloutBudgetLedger,
    | "attempts"
    | "piReportedCostUsd"
    | "attemptIds"
    | "costUnknown"
    | "consecutiveTransportFailures"
    | "transportFailures"
  >
  runner: Runner
}>

/**
 * Compares a cost with a limit. Costs are sums of binary fractions: eight attempts of 0.1 add up to
 * 0.7999999999999999, and three to 0.30000000000000004. A difference that small is rounding, so it
 * must neither start one more attempt below the limit nor discard an answer that reached it.
 */
export function compareCostWithLimit(
  costUsd: number,
  limitUsd: number,
): "below" | "equal" | "above" {
  if (Math.abs(costUsd - limitUsd) <= limitUsd * 1e-9) return "equal"
  return costUsd < limitUsd ? "below" : "above"
}

export function rolloutRefusal(input: RolloutPolicyInput): RolloutRefusal | undefined {
  const ledger = input.budgetLedger
  if (input.runner.profile !== "deterministic_node_conformance") {
    if (ledger.costUnknown) return "cost_unknown"
    if (ledger.consecutiveTransportFailures >= maxConsecutiveTransportFailures(input.runner)) {
      return "transport_streak"
    }
    if (ledger.transportFailures >= maxTransportFailures(input.runner)) return "transport_total"
  }
  if (
    ledger.attempts >= input.budget.maxRunnerAttempts ||
    (input.runner.profile !== "deterministic_node_conformance" &&
      compareCostWithLimit(ledger.piReportedCostUsd, input.budget.maxCostUsd) !== "below" &&
      // A cap of 0 holds for a model whose declared prices are 0, so it does not stop the run.
      !(ledger.piReportedCostUsd === 0 && declaresFreeTokens(input.runner)))
  ) {
    return "budget"
  }
  return undefined
}

export function reserveRollout(
  input: RolloutPolicyInput,
  attemptId: string,
): "reserved" | "recorded" | RolloutRefusal {
  if (input.budgetLedger.attemptIds.has(attemptId)) return "recorded"
  const refusal = rolloutRefusal(input)
  if (refusal !== undefined) return refusal
  input.budgetLedger.attemptIds.add(attemptId)
  input.budgetLedger.attempts += 1
  return "reserved"
}

export function transportWaitSeconds(runner: Runner): number {
  if (
    runner.profile !== "pi_0_84_4" &&
    runner.profile !== "pi_1_3_0" &&
    runner.profile !== "pi_1_8_0"
  )
    return PI_DEFAULT_TRANSPORT_WAIT_SECONDS
  return runner.transport_wait_seconds ?? PI_DEFAULT_TRANSPORT_WAIT_SECONDS
}

export function transportWaitTotalSeconds(runner: Runner): number {
  if (
    runner.profile !== "pi_0_84_4" &&
    runner.profile !== "pi_1_3_0" &&
    runner.profile !== "pi_1_8_0"
  )
    return PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS
  return runner.transport_wait_total_seconds ?? PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS
}

export function maxConsecutiveTransportFailures(runner: Runner): number {
  if (
    runner.profile !== "pi_0_84_4" &&
    runner.profile !== "pi_1_3_0" &&
    runner.profile !== "pi_1_8_0"
  )
    return PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES
  return runner.max_consecutive_transport_failures ?? PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES
}

export function maxTransportFailures(runner: Runner): number {
  if (
    runner.profile !== "pi_0_84_4" &&
    runner.profile !== "pi_1_3_0" &&
    runner.profile !== "pi_1_8_0"
  )
    return PI_DEFAULT_MAX_TRANSPORT_FAILURES
  return runner.max_transport_failures ?? PI_DEFAULT_MAX_TRANSPORT_FAILURES
}

export function transportStreakLimitation(limit: number): string {
  return `The runner endpoint answered connectivity probes but still failed at transport level on ${limit} consecutive attempts (agent_transport); waiting cannot clear a fault the probe does not see, so no fresh attempt started.`
}

export function transportTotalLimitation(limit: number): string {
  return `The run reached the plan's limit of ${limit} transport failures in total (agent_transport); each one is an attempt whose real spend may be unreported, so no fresh attempt started.`
}

export function transportOutageLimitation(wait: TransportWaitRecord): string {
  return `The runner endpoint stayed unreachable after a transport failure (agent_transport): ${wait.probes.length} connectivity probes over ${wait.waited_seconds}s of wall time exhausted the plan's per-outage transport wait budget of ${wait.budget_seconds}s, so no fresh attempt started.`
}

export function transportCeilingLimitation(waitedSeconds: number, ceilingSeconds: number): string {
  return `The run spent ${waitedSeconds}s of wall time waiting for the runner endpoint across its transport failures (agent_transport), which reached the plan's whole-run transport wait ceiling of ${ceilingSeconds}s, so no fresh attempt started.`
}
