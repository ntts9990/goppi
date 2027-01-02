import { describe, expect, it } from "vitest"
import {
  COST_UNKNOWN_LIMITATION,
  EARLY_STOP_CAUSES,
  type EarlyStopCause,
  earlyStopCauseOfLimitation,
  earlyStopGuidance,
  GRADING_ENDS,
  gradingEndNote,
  INSTRUCTION_UNREPRESENTABLE_LIMITATION,
  ROLLOUT_BUDGET_LIMITATION,
  RUNNER_UNAVAILABLE_LIMITATION,
  selectedModelChangedLimitation,
  TRANSPORT_PROBE_UNAVAILABLE_LIMITATION,
  transportCeilingLimitation,
  transportOutageLimitation,
  transportStreakLimitation,
  transportTotalLimitation,
  VERIFIER_UNAVAILABLE_LIMITATION,
} from "../../../src/application/live-execution/early-stop.js"
import * as transportPolicy from "../../../src/application/live-execution/paired-transport-policy.js"
import { RUNNER_STOPS, runnerStopLimitation } from "../../../src/runner/runner-report.js"

/**
 * One limitation for each cause, as the session loop writes it. The stop receipts of stored runs
 * carry these texts and the run view reads the cause back from them, so each one must lead to
 * its own cause.
 */
const LIMITATION_OF: Readonly<Record<EarlyStopCause, string>> = {
  cost_unknown: COST_UNKNOWN_LIMITATION,
  rollout_budget: ROLLOUT_BUDGET_LIMITATION,
  transport_streak: transportStreakLimitation(3),
  transport_total: transportTotalLimitation(12),
  transport_outage: transportOutageLimitation({
    probes: [1, 2],
    waited_seconds: 90,
    budget_seconds: 60,
  }),
  transport_wait_ceiling: transportCeilingLimitation(600, 600),
  transport_probe_unavailable: TRANSPORT_PROBE_UNAVAILABLE_LIMITATION,
  instruction_unrepresentable: INSTRUCTION_UNREPRESENTABLE_LIMITATION,
  runner_unavailable: RUNNER_UNAVAILABLE_LIMITATION,
  runner_stop: runnerStopLimitation({ stop: "api_key_refused" }),
  selected_model_changed: selectedModelChangedLimitation(
    { provider: "openai_compatible", model: "example-model-1" },
    [{ provider: "openai_compatible", model: "bigger-model" }],
  ),
  verifier_unavailable: VERIFIER_UNAVAILABLE_LIMITATION,
}

describe("early stop causes", () => {
  it.each(EARLY_STOP_CAUSES)("reads %s back from the limitation a stop records", (cause) => {
    expect(earlyStopCauseOfLimitation(LIMITATION_OF[cause])).toBe(cause)
  })

  it("keeps the limitation texts that stored stop receipts and goppi aa compare", () => {
    // Sealed in stop receipts since 0.0.3; a changed text would leave stored runs unexplained.
    expect(LIMITATION_OF).toMatchObject({
      cost_unknown: "Prior paid runner usage is unavailable; no fresh attempt started.",
      rollout_budget: "The approved rollout budget was exhausted before all stage attempts.",
      runner_unavailable: "runner unavailable",
      verifier_unavailable: "verifier unavailable",
      transport_streak:
        "The runner endpoint answered connectivity probes but still failed at transport level on 3 consecutive attempts (agent_transport); waiting cannot clear a fault the probe does not see, so no fresh attempt started.",
      transport_total:
        "The run reached the plan's limit of 12 transport failures in total (agent_transport); each one is an attempt whose real spend may be unreported, so no fresh attempt started.",
      transport_outage:
        "The runner endpoint stayed unreachable after a transport failure (agent_transport): 2 connectivity probes over 90s of wall time exhausted the plan's per-outage transport wait budget of 60s, so no fresh attempt started.",
      transport_wait_ceiling:
        "The run spent 600s of wall time waiting for the runner endpoint across its transport failures (agent_transport), which reached the plan's whole-run transport wait ceiling of 600s, so no fresh attempt started.",
    })
    // The transport policy still offers the builders under their earlier names.
    expect(transportPolicy.transportStreakLimitation(3)).toBe(LIMITATION_OF.transport_streak)
    expect(transportPolicy.transportTotalLimitation(12)).toBe(LIMITATION_OF.transport_total)
  })

  it.each(RUNNER_STOPS)("reads every runner stop back from its sealed text: %s", (stop) => {
    expect(earlyStopCauseOfLimitation(runnerStopLimitation({ stop }))).toBe("runner_stop")
  })

  it("keeps the text that stop receipts of 0.0.6 carry for a runner stop", () => {
    expect(LIMITATION_OF.runner_stop).toBe(
      "The provider refused the API key that Goppi gave to Claude Code; no later case started.",
    )
  })

  it("does not advise a larger limit when the approved one ended the run", () => {
    for (const cause of ["rollout_budget", "cost_unknown"] as const) {
      const { next_step: nextStep } = earlyStopGuidance(cause)
      expect(nextStep).toContain(
        "A person must decide whether to start a new run and which limit it has.",
      )
      expect(nextStep).not.toMatch(/larger|raise|increase/iu)
    }
    expect(earlyStopGuidance("cost_unknown").explanation).toContain("counted maximum")
  })

  it("names no cause for a text that is not an early stop of the session loop", () => {
    for (const text of [
      "",
      "hard failure: regression",
      "The run spent 5s on something else.",
      "The run reached the plan's limit of 3 repeats.",
      "runner unavailable.",
    ])
      expect(earlyStopCauseOfLimitation(text)).toBeUndefined()
  })

  it.each(EARLY_STOP_CAUSES)("says why %s stopped the run and what a person can do", (cause) => {
    const guidance = earlyStopGuidance(cause)
    expect(guidance.cause).toBe(cause)
    expect(guidance.explanation.length).toBeGreaterThan(20)
    expect(guidance.next_step.length).toBeGreaterThan(20)
    // No guidance tells a person to run the stopped run again or promises a result.
    expect(`${guidance.explanation} ${guidance.next_step}`).not.toMatch(/retry|resume|rerun/iu)
  })

  it("names what a new run costs, only possible steps, and every session that can have cost money", () => {
    expect(earlyStopGuidance("cost_unknown").next_step).toContain(
      "A new run starts every selected session again and costs money again.",
    )
    // The Claude account runner has no endpoint in its plan.
    expect(earlyStopGuidance("transport_probe_unavailable").next_step).toContain(
      "If this runner accepts an endpoint, declare it in the plan; otherwise check the provider connection.",
    )
    expect(earlyStopGuidance("runner_unavailable").next_step).toContain("provider's usage record")
  })

  it.each(GRADING_ENDS)("says that the grading ended early for %s", (end) => {
    expect(gradingEndNote(end)).toContain("before every finished session had a verdict")
  })
})
