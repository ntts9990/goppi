import { describe, expect, it } from "vitest"
import {
  compareCostWithLimit,
  maxConsecutiveTransportFailures,
  maxTransportFailures,
  reserveRollout,
  rolloutRefusal,
  transportCeilingLimitation,
  transportOutageLimitation,
  transportStreakLimitation,
  transportTotalLimitation,
  transportWaitSeconds,
  transportWaitTotalSeconds,
} from "../../../src/application/live-execution/paired-transport-policy.js"
import type { LocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import {
  PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
  PI_DEFAULT_MAX_TRANSPORT_FAILURES,
  PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
  PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
} from "../../../src/application/live-execution/plan.js"
import type { TransportWaitRecord } from "../../../src/application/live-execution/transport-wait.js"

type PolicyLedger = Parameters<typeof rolloutRefusal>[0]["budgetLedger"]
type PolicyRunner = LocalDockerCyclePlan["runner"]
type PiPolicyRunner = Extract<PolicyRunner, { readonly profile: "pi_1_8_0" }>

function ledger(overrides: Partial<PolicyLedger> = {}): PolicyLedger {
  return {
    attempts: 0,
    piReportedCostUsd: 0,
    attemptIds: new Set<string>(),
    costUnknown: false,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    ...overrides,
  }
}

function piRunner(overrides: Partial<PiPolicyRunner> = {}): PiPolicyRunner {
  return {
    profile: "pi_1_8_0",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/bin/sh",
    network: "bridge",
    model: "example-model-1",
    credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
    ordinary_environment_names: [],
    pi_resources: { extension_entrypoints: [] },
    ...overrides,
  }
}

function deterministicRunner(): PolicyRunner {
  return {
    profile: "deterministic_node_conformance",
    image_repo_digest: `node@sha256:${"b".repeat(64)}`,
    executable: "/usr/local/bin/node",
    network: "none",
    ordinary_environment_names: [],
    credential_environment_names: [],
  }
}

describe("paired transport policy", () => {
  it("returns recorded before checking exhausted rollout budget", () => {
    const attemptIds = new Set(["attempt-1"])
    const input = {
      budget: { maxRunnerAttempts: 1, maxCostUsd: 100 },
      budgetLedger: ledger({ attempts: 1, attemptIds }),
      runner: piRunner(),
    }

    const result = reserveRollout(input, "attempt-1")

    expect(result).toBe("recorded")
    expect(input.budgetLedger.attempts).toBe(1)
    expect(input.budgetLedger.attemptIds).toBe(attemptIds)
  })

  it("keeps admission order for unknown cost, transport streak, total transport failures, then budget", () => {
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 0, maxCostUsd: 0 },
        budgetLedger: ledger({
          costUnknown: true,
          attempts: 99,
          piReportedCostUsd: 99,
          consecutiveTransportFailures: 99,
          transportFailures: 99,
        }),
        runner: piRunner(),
      }),
    ).toBe("cost_unknown")
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 99, maxCostUsd: 99 },
        budgetLedger: ledger({
          consecutiveTransportFailures: PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
          transportFailures: PI_DEFAULT_MAX_TRANSPORT_FAILURES,
        }),
        runner: piRunner(),
      }),
    ).toBe("transport_streak")
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 99, maxCostUsd: 99 },
        budgetLedger: ledger({ transportFailures: PI_DEFAULT_MAX_TRANSPORT_FAILURES }),
        runner: piRunner(),
      }),
    ).toBe("transport_total")
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 1, maxCostUsd: 100 },
        budgetLedger: ledger({ attempts: 1 }),
        runner: piRunner(),
      }),
    ).toBe("budget")
  })

  it("stops at the cost cap when the sum of the attempts is rounded below it", () => {
    const refusal = (attempts: number) =>
      rolloutRefusal({
        budget: { maxRunnerAttempts: 99, maxCostUsd: 0.8 },
        budgetLedger: ledger({
          attempts,
          piReportedCostUsd: Array.from({ length: attempts }, () => 0.1).reduce(
            (sum, cost) => sum + cost,
            0,
          ),
        }),
        runner: piRunner(),
      })

    expect(refusal(7)).toBeUndefined()
    expect(refusal(8)).toBe("budget")
  })

  it.each([
    [0.1 + 0.1 + 0.1, 0.3, "equal"],
    [0.7999999999999999, 0.8, "equal"],
    [0, 0, "equal"],
    [0.000001, 0, "above"],
    [0.2999, 0.3, "below"],
    [0.300001, 0.3, "above"],
    [0.000009, 0.00001, "below"],
  ] as const)("compares a cost of %d with a limit of %d as %s", (cost, limit, expected) => {
    expect(compareCostWithLimit(cost, limit)).toBe(expected)
  })

  it("reserves a fresh admitted attempt exactly once", () => {
    const input = {
      budget: { maxRunnerAttempts: 2, maxCostUsd: 100 },
      budgetLedger: ledger(),
      runner: piRunner(),
    }

    expect(reserveRollout(input, "attempt-1")).toBe("reserved")

    expect(input.budgetLedger.attempts).toBe(1)
    expect(input.budgetLedger.attemptIds.has("attempt-1")).toBe(true)
  })

  it("reads declared Pi limits and preserves defaults for unconfigured Pi and non-Pi runners", () => {
    const configured = piRunner({
      transport_wait_seconds: 7,
      transport_wait_total_seconds: 11,
      max_consecutive_transport_failures: 5,
      max_transport_failures: 13,
    })

    expect(transportWaitSeconds(configured)).toBe(7)
    expect(transportWaitTotalSeconds(configured)).toBe(11)
    expect(maxConsecutiveTransportFailures(configured)).toBe(5)
    expect(maxTransportFailures(configured)).toBe(13)
    expect(transportWaitSeconds(piRunner())).toBe(PI_DEFAULT_TRANSPORT_WAIT_SECONDS)
    expect(transportWaitTotalSeconds(deterministicRunner())).toBe(
      PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
    )
    expect(maxConsecutiveTransportFailures(deterministicRunner())).toBe(
      PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
    )
    expect(maxTransportFailures(deterministicRunner())).toBe(PI_DEFAULT_MAX_TRANSPORT_FAILURES)
  })

  it("applies declared transport and cost guards to Pi 1.3 instead of non-Pi defaults", () => {
    const runner = piRunner({
      transport_wait_seconds: 17,
      transport_wait_total_seconds: 29,
      max_consecutive_transport_failures: 2,
      max_transport_failures: 4,
    })

    expect(transportWaitSeconds(runner)).toBe(17)
    expect(transportWaitTotalSeconds(runner)).toBe(29)
    expect(maxConsecutiveTransportFailures(runner)).toBe(2)
    expect(maxTransportFailures(runner)).toBe(4)
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 99, maxCostUsd: 99 },
        budgetLedger: ledger({ consecutiveTransportFailures: 2 }),
        runner,
      }),
    ).toBe("transport_streak")
    expect(
      rolloutRefusal({
        budget: { maxRunnerAttempts: 99, maxCostUsd: 1 },
        budgetLedger: ledger({ piReportedCostUsd: 1 }),
        runner,
      }),
    ).toBe("budget")
  })

  it("renders exact limitation text for stored runs", () => {
    const wait: TransportWaitRecord = {
      schema: "goppi.transport_wait.v1",
      attempt_id: "attempt-1",
      started_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:40.000Z",
      outcome: "budget_exhausted",
      probes: [
        { delay_seconds: 0, connected: false, observed_at: "2026-01-01T00:00:00.000Z" },
        { delay_seconds: 60, connected: false, observed_at: "2026-01-01T00:01:00.000Z" },
      ],
      waited_seconds: 100,
      budget_seconds: 100,
    }

    expect(transportStreakLimitation(3)).toBe(
      "The runner endpoint answered connectivity probes but still failed at transport level on 3 consecutive attempts (agent_transport); waiting cannot clear a fault the probe does not see, so no fresh attempt started.",
    )
    expect(transportTotalLimitation(2)).toBe(
      "The run reached the plan's limit of 2 transport failures in total (agent_transport); each one is an attempt whose real spend may be unreported, so no fresh attempt started.",
    )
    expect(transportOutageLimitation(wait)).toBe(
      "The runner endpoint stayed unreachable after a transport failure (agent_transport): 2 connectivity probes over 100s of wall time exhausted the plan's per-outage transport wait budget of 100s, so no fresh attempt started.",
    )
    expect(transportCeilingLimitation(50, 50)).toBe(
      "The run spent 50s of wall time waiting for the runner endpoint across its transport failures (agent_transport), which reached the plan's whole-run transport wait ceiling of 50s, so no fresh attempt started.",
    )
  })
})
