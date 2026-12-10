import { describe, expect, it } from "vitest"
import {
  type ArmUnitTerminal,
  finalizeArmUnit,
  finalizeFinalArmUnit,
  resolveArmUnitTerminalLifecycle,
} from "../../../src/application/live-execution/arm-unit-terminal.js"
import type { ExternalVerifierOutcome } from "../../../src/binding/types.js"
import type { FinalVerifierExpectedV2 } from "../../../src/verifier/final-expected.js"

const A = `sha256:${"a".repeat(64)}`

describe("arm unit terminal finalization", () => {
  it.each([
    [{ kind: "runner_failure", disposition: "infra" }, false, "not_started", "absent"],
    [{ kind: "runner_answer_failure", detail: "no_answer" }, false, "not_started", "absent"],
    [{ kind: "verifier_answer_overflow" }, true, "not_started", "present"],
    [{ kind: "verifier_process_failure" }, true, "attempted", "present"],
    [{ kind: "verifier_protocol_failure" }, true, "attempted", "present"],
    [
      { kind: "verifier_result", outcome: { kind: "binary", value: true } },
      true,
      "attempted",
      "present",
    ],
  ] as const)(
    "resolves the %s lifecycle correlation",
    (terminal, answerSettled, verifierKind, answerSettlement) => {
      const verifier =
        verifierKind === "attempted"
          ? { kind: verifierKind, opaqueAttempt: "preserved" }
          : { kind: verifierKind }
      expect(resolveArmUnitTerminalLifecycle(terminal, answerSettled, verifier)).toEqual({
        terminalKind: terminal.kind,
        answerSettlement,
        verifier,
      })
    },
  )

  it.each([
    [{ kind: "runner_failure", disposition: "infra" }, true, "not_started"],
    [{ kind: "runner_failure", disposition: "infra" }, false, "attempted"],
    [{ kind: "verifier_answer_overflow" }, false, "not_started"],
    [{ kind: "verifier_answer_overflow" }, true, "attempted"],
    [{ kind: "verifier_process_failure" }, false, "attempted"],
    [{ kind: "verifier_process_failure" }, true, "not_started"],
    [{ kind: "verifier_result", outcome: { kind: "binary", value: true } }, false, "attempted"],
    [{ kind: "verifier_result", outcome: { kind: "binary", value: true } }, true, "not_started"],
  ] as const)("rejects an invalid %s lifecycle correlation", (terminal, answerSettled, kind) => {
    expect(resolveArmUnitTerminalLifecycle(terminal, answerSettled, { kind })).toBeUndefined()
  })

  it.each([
    [
      { kind: "runner_failure", disposition: "infra" },
      { kind: "unknown", reason: "infra" },
    ],
    [
      { kind: "runner_failure", disposition: "agent_timeout" },
      { kind: "unknown", reason: "agent_timeout" },
    ],
    [
      { kind: "runner_failure", disposition: "agent_budget" },
      { kind: "unknown", reason: "agent_budget" },
    ],
    [
      { kind: "runner_failure", disposition: "agent_transport" },
      { kind: "unknown", reason: "agent_transport" },
    ],
    [
      { kind: "runner_answer_failure", detail: "no_answer" },
      { kind: "unknown", reason: "agent_answer", detail: "no_answer" },
    ],
    [
      { kind: "runner_answer_failure", detail: "answer_byte_limit" },
      { kind: "unknown", reason: "agent_answer", detail: "answer_byte_limit" },
    ],
    [
      { kind: "verifier_answer_overflow" },
      { kind: "unknown", reason: "agent_answer", detail: "answer_byte_limit" },
    ],
    [{ kind: "verifier_process_failure" }, { kind: "unknown", reason: "verifier_infra" }],
    [{ kind: "verifier_protocol_failure" }, { kind: "unknown", reason: "verifier_infra" }],
  ] as const)("maps %j without requesting parsed-outcome persistence", (terminal, outcome) => {
    expect(finalizeArmUnit(expected(), terminal)).toEqual({
      outcome: { ...expected(), outcome },
    })
  })

  it("keeps a failed producer after the settled runner answer and before any verifier", () => {
    const producer = { kind: "attempted", attemptId: "producer-attempt" } as const
    const terminal = {
      kind: "producer_failure",
      disposition: "agent_timeout",
      producer,
    } as const
    expect(resolveArmUnitTerminalLifecycle(terminal, true, { kind: "not_started" })).toEqual({
      terminalKind: "producer_failure",
      answerSettlement: "present",
      producer,
      verifier: { kind: "not_started" },
    })
    expect(
      resolveArmUnitTerminalLifecycle(terminal, false, { kind: "not_started" }),
    ).toBeUndefined()
    expect(resolveArmUnitTerminalLifecycle(terminal, true, { kind: "attempted" })).toBeUndefined()
    expect(finalizeArmUnit(expected(), terminal).outcome.outcome).toEqual({
      kind: "unknown",
      reason: "agent_timeout",
    })
  })

  it("distinguishes a rejected patch before producer from a source-bound invalid output", () => {
    const rejectedPatch = {
      kind: "producer_answer_failure",
      detail: "answer_malformed",
      producer: { kind: "not_started" },
    } as const
    const invalidOutput = {
      kind: "producer_answer_failure",
      detail: "candidate_output_invalid",
      producer: { kind: "attempted", attemptId: "producer-attempt" },
    } as const
    for (const terminal of [rejectedPatch, invalidOutput]) {
      expect(resolveArmUnitTerminalLifecycle(terminal, true, { kind: "not_started" })).toEqual({
        terminalKind: "producer_answer_failure",
        answerSettlement: "present",
        producer: terminal.producer,
        verifier: { kind: "not_started" },
      })
      expect(finalizeArmUnit(expected(), terminal).outcome.outcome).toEqual({
        kind: "unknown",
        reason: "agent_answer",
        detail: terminal.detail,
      })
    }
  })

  it.each([
    [{ kind: "binary", value: true }, true],
    [{ kind: "scalar", value: 0.5 }, false],
  ] as const)("preserves a verifier %s result", (outcome, recordParsedOutcome) => {
    const result = { ...expected(), outcome } satisfies ExternalVerifierOutcome
    expect(finalizeArmUnit(expected(), { kind: "verifier_result", outcome })).toStrictEqual({
      outcome: result,
      ...(recordParsedOutcome ? { parsedOutcome: result, safeSourceOutcome: result } : {}),
    })
  })

  it("routes a documented answer refusal to a sanitized agent failure", () => {
    const result = {
      ...expected(),
      outcome: { kind: "indeterminate", reason: "answer_not_json" },
    } satisfies ExternalVerifierOutcome
    expect(
      finalizeArmUnit(expected(), { kind: "verifier_result", outcome: result.outcome }),
    ).toEqual({
      outcome: {
        ...result,
        outcome: {
          kind: "indeterminate",
          reason: "agent_answer",
          detail: "answer_not_json",
        },
      },
      parsedOutcome: result,
      safeSourceOutcome: result,
    })
  })

  it("preserves a known verifier infrastructure source without requesting the legacy callback", () => {
    const result = {
      ...expected(),
      outcome: { kind: "indeterminate", reason: "companion_test_indeterminate" },
    } satisfies ExternalVerifierOutcome
    expect(
      finalizeArmUnit(expected(), { kind: "verifier_result", outcome: result.outcome }),
    ).toEqual({
      outcome: {
        ...result,
        outcome: {
          kind: "indeterminate",
          reason: "verifier_infra",
          detail: "companion_test_indeterminate",
        },
      },
      safeSourceOutcome: result,
    })
  })

  it("replaces verifier free text with a fixed infrastructure token", () => {
    const result = {
      ...expected(),
      outcome: { kind: "unknown", reason: "PRIVATE VERIFIER OUTPUT" },
    } satisfies ExternalVerifierOutcome
    expect(
      finalizeArmUnit(expected(), { kind: "verifier_result", outcome: result.outcome }),
    ).toEqual({
      outcome: {
        ...result,
        outcome: {
          kind: "unknown",
          reason: "verifier_infra",
          detail: "unrecognized_verifier_reason",
        },
      },
    })
  })

  it("rejects a forced malformed terminal without serializing private or cyclic input", () => {
    const malformed: { kind: string; private: string; self?: unknown } = {
      kind: "forced-malformed",
      private: "PRIVATE_TERMINAL_CANARY",
    }
    malformed.self = malformed

    expect(() => finalizeArmUnit(expected(), malformed as ArmUnitTerminal)).toThrowError(
      new TypeError("unexpected arm unit terminal"),
    )
  })

  it("attaches the same runner terminal meaning to final-only evidence", () => {
    const finalized = finalizeFinalArmUnit(finalExpected(), {
      kind: "runner_failure",
      disposition: "agent_timeout",
    })
    expect(finalized).toMatchObject({
      outcome: {
        schema: "goppi.final_verifier_outcome.v1",
        data_role: "final",
        split: "sealed_test",
        context_digest: A,
        config_hash: A,
        version_config_digest: A,
        outcome: { kind: "unknown", reason: "agent_timeout" },
      },
    })
    expect(finalized).not.toHaveProperty("parsedSourceOutcome")
    expect(finalized).not.toHaveProperty("safeSourceOutcome")
    expect(JSON.stringify(finalized)).not.toContain("evalset_digest")
    expect(JSON.stringify(finalized)).not.toContain("assignment_digest")
  })

  it("keeps permitted final verifier source separate from sanitized public meaning", () => {
    const refusal = finalizeFinalArmUnit(finalExpected(), {
      kind: "verifier_result",
      outcome: { kind: "indeterminate", reason: "answer_not_json" },
    })
    expect(refusal.outcome.outcome).toEqual({
      kind: "indeterminate",
      reason: "agent_answer",
      detail: "answer_not_json",
    })
    expect(refusal.parsedSourceOutcome).toEqual({
      kind: "indeterminate",
      reason: "answer_not_json",
    })

    const unknown = finalizeFinalArmUnit(finalExpected(), {
      kind: "verifier_result",
      outcome: { kind: "unknown", reason: "PRIVATE_VERIFIER_CANARY" },
    })
    expect(unknown.outcome.outcome).toEqual({
      kind: "unknown",
      reason: "verifier_infra",
      detail: "unrecognized_verifier_reason",
    })
    expect(unknown).not.toHaveProperty("safeSourceOutcome")
    expect(JSON.stringify(unknown)).not.toContain("PRIVATE_VERIFIER_CANARY")
  })

  it("rejects scalar final results while preserving legacy scalar behavior", () => {
    expect(() =>
      finalizeFinalArmUnit(finalExpected(), {
        kind: "verifier_result",
        outcome: { kind: "scalar", value: 0.5 },
      }),
    ).toThrow("FINAL_VERIFIER_SCALAR_UNSUPPORTED")
    expect(
      finalizeArmUnit(expected(), {
        kind: "verifier_result",
        outcome: { kind: "scalar", value: 0.5 },
      }).outcome.outcome,
    ).toEqual({ kind: "scalar", value: 0.5 })
  })
})

function finalExpected(): FinalVerifierExpectedV2 {
  return {
    schema: "goppi.final_verifier_outcome.v1",
    data_role: "final",
    context_digest: A,
    case_id: "case-a",
    run_id: "run-a",
    variant_id: "H1",
    split: "sealed_test",
    config_hash: A,
    version_config_digest: A,
    harness_version: A,
    snapshot_digest: A,
    trace_digest: A,
    verifier: { verifier_id: "verifier-a", verifier_digest: A },
    verifier_runtime_digest: A,
  }
}

function expected(): ExternalVerifierOutcome {
  return {
    schema: "goppi.verifier_outcome.v1",
    case_id: "case-a",
    run_id: "run-a",
    variant_id: "candidate",
    split: "held_in",
    agent: {
      version: A,
      manifest: {
        system_prompt: A,
        tool_descriptions: A,
        tool_implementations: A,
        middleware: A,
        skills: A,
        subagents: A,
        memory: A,
      },
    },
    config_hash: A,
    verifier: { verifier_id: "verifier-a", verifier_digest: A },
    trace_digest: A,
    evalset_digest: A,
    split_policy_digest: A,
    assignment_digest: A,
    outcome: { kind: "unknown", reason: "pending external verification" },
  }
}
