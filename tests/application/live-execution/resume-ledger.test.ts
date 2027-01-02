import { describe, expect, it } from "vitest"

import { resumeBudgetLedger } from "../../../src/application/live-execution/cycle.js"
import type {
  LocalReceiptObservation,
  LocalTransportWait,
} from "../../../src/application/live-execution/run-store.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const PI_1_3_0 = { profile: "pi_1_3_0" } as const

describe("resumed rollout budget ledger", () => {
  it("keeps the cost known when the only attempt without usage was a transport failure", () => {
    const ledger = resumeBudgetLedger(PI_1_3_0, [
      runner("attempt-completed", {
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          pi_reported_cost_usd: 0.125,
        },
      }),
      runner("attempt-transport", { unknown_cost: transportCost() }),
    ])

    // The transport failure recorded what its cost is known to be, a bound of zero, so the
    // resume may continue. The run total stays a lower bound because that attempt adds nothing.
    expect(ledger.costUnknown).toBe(false)
    expect(ledger.attempts).toBe(2)
    expect(ledger.piReportedCostUsd).toBeCloseTo(0.125, 12)
    expect(ledger.usageKnownAttemptIds).toEqual(new Set(["attempt-completed"]))
  })

  it("still stops fail-closed when an attempt recorded neither usage nor a bound", () => {
    expect(resumeBudgetLedger(PI_1_3_0, [runner("attempt-unreadable", {})]).costUnknown).toBe(true)
  })

  it("leaves no outage pending, because a resume is itself the operator acting", () => {
    const ledger = resumeBudgetLedger(PI_1_3_0, [
      runner("attempt-1", { unknown_cost: transportCost() }),
      runner("attempt-2", { unknown_cost: transportCost() }),
    ])

    // The first fresh attempt would fail and wait again if the link were still down, so a
    // resume owes no wait for an outage it did not observe end.
    expect(ledger.pendingTransportOutage).toBeUndefined()
    // The streak is order-dependent and stored observations carry no order, so it starts at
    // zero here; the arm loop rebuilds it as it walks past these attempts.
    expect(ledger.consecutiveTransportFailures).toBe(0)
  })

  /**
   * The whole-run cap and the whole-run wait ceiling would each be reset by a restart if they
   * were rebuilt from nothing, and a flapping link would get a fresh allowance per crash. Both
   * totals are order-free, so they are rebuilt from what is stored, including a wait a crash
   * cut short while it was still `waiting`.
   */
  it("rebuilds the transport failure total and the wait time already spent", () => {
    const ledger = resumeBudgetLedger(
      PI_1_3_0,
      [
        runner("attempt-1", { unknown_cost: transportCost() }),
        runner("attempt-2", {
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0.1 },
        }),
        runner("attempt-3", { unknown_cost: transportCost() }),
      ],
      [wait("attempt-1", "connected", 105), wait("attempt-3", "waiting", 600)],
    )

    expect(ledger.transportFailures).toBe(2)
    expect(ledger.transportWaitedSeconds).toBe(705)
  })

  it("hands every stored runner attempt to the arm loop so none is executed twice", () => {
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0.1 }
    const transport = runner("attempt-transport", { unknown_cost: transportCost() })
    const settled = runner("attempt-settled", { usage })
    const verifier = { ...runner("attempt-verifier", {}), operation: "verifier" as const }

    const ledger = resumeBudgetLedger(PI_1_3_0, [transport, settled, verifier])

    expect([...(ledger.recordedAttempts?.keys() ?? [])]).toEqual([
      "attempt-transport",
      "attempt-settled",
    ])
    expect(ledger.recordedAttempts?.get("attempt-transport")).toEqual({
      receipt: transport.receipt,
      unknownCost: transportCost(),
    })
    expect(ledger.recordedAttempts?.get("attempt-settled")).toEqual({
      receipt: settled.receipt,
      usage,
    })
  })

  it("knows whether an attempt of the first process had an outcome", () => {
    type Report = LocalReceiptObservation["runner_report"]
    const ended = (reason: "completed" | "aborted" | "timeout", runner_report?: Report) => {
      const observation = runner("attempt-1", {})
      const { content_digest: _digest, ...receipt } = observation.receipt
      return resumeBudgetLedger({ profile: "claude_code_2_1_341_native" }, [
        {
          ...observation,
          receipt: sealDockerProcessReceipt({
            ...(receipt as Parameters<typeof sealDockerProcessReceipt>[0]),
            termination_reason: reason,
          }),
          ...(runner_report === undefined ? {} : { runner_report }),
        },
      ]).hasOutcome
    }
    expect(resumeBudgetLedger(PI_1_3_0, []).hasOutcome).toBe(false)
    expect(ended("completed", { cli_version: "2.1.341" })).toBe(true)
    expect(
      ended("completed", { error: "error_max_turns", exit_code: 1, agent_failure: "agent_budget" }),
    ).toBe(true)
    expect(ended("timeout", {})).toBe(true)
    // Missing: an error of the provider, a refusal of the model, a stop, and Ctrl-C.
    expect(ended("completed", { error: "overloaded", http_status: 529 })).toBe(false)
    expect(ended("completed", { exit_code: 1 })).toBe(false)
    expect(ended("completed", { stop: "tools_changed" })).toBe(false)
    expect(ended("aborted", { cli_version: "2.1.341" })).toBe(false)
    expect(ended("completed")).toBe(false)
  })

  it("ignores verifier attempts, which never spend runner budget", () => {
    const ledger = resumeBudgetLedger(PI_1_3_0, [
      { ...runner("attempt-verifier", {}), operation: "verifier" as const },
    ])

    expect(ledger.attempts).toBe(0)
    expect(ledger.costUnknown).toBe(false)
  })
})

function wait(
  attemptId: string,
  outcome: LocalTransportWait["outcome"],
  waitedSeconds: number,
): LocalTransportWait {
  return {
    schema: "goppi.transport_wait.v1",
    attempt_id: attemptId,
    started_at: "2026-09-16T00:00:00.000Z",
    ended_at: "2026-09-16T00:10:00.000Z",
    outcome,
    budget_seconds: 1_800,
    waited_seconds: waitedSeconds,
    probes: [
      {
        delay_seconds: 0,
        connected: outcome === "connected",
        observed_at: "2026-09-16T00:00:00.000Z",
      },
    ],
  }
}

function transportCost(): NonNullable<LocalReceiptObservation["unknown_cost"]> {
  return {
    kind: "transport_error",
    error_message: "Connection error.",
    completed_assistant_messages: 0,
    lower_bound: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      pi_reported_cost_usd: 0,
    },
  }
}

function runner(
  attemptId: string,
  extra: Partial<Pick<LocalReceiptObservation, "usage" | "unknown_cost">>,
): LocalReceiptObservation {
  return {
    stage: "same_batch",
    variant: "baseline",
    case_id: "resume-case",
    operation: "runner",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: attemptId,
      request_digest: DIGEST,
      image_repo_digest: `node@${DIGEST}`,
      image_id: DIGEST,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: DIGEST,
      stderr_digest: DIGEST,
      observed_started_at: "2026-09-16T00:00:00.000Z",
      observed_finished_at: "2026-09-16T00:00:01.000Z",
      duration_ms: 1_000,
    }),
    ...extra,
  }
}
