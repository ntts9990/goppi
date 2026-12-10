import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { calculateVerifierLogicDigest } from "../../src/evalset/private-explore-contracts.js"
import {
  calculateLocalVerifierAnswerCommitment,
  calculateLocalVerifierInstructionDigest,
  calculateVerifierRuntimeDigest,
  createDockerVerifierExecutionPlanV2,
  type DockerVerifierPlanInputV2,
  dockerVerifierInputOverflow,
  inspectLocalVerifierRequestV2,
  parseDockerVerifierResponseV2,
  VerifierV2Error,
} from "../../src/verifier/docker-protocol.js"
import { createBindingRequest } from "../binding/fixtures.js"

describe("Docker verifier protocol v2", () => {
  it("binds exact task, answer, private body, logic identity, and runtime identity", () => {
    const original = expectedFixture()
    const verifierBody = "private verifier body"
    const verifierDigest = calculateVerifierLogicDigest({
      verifier_id: original.verifier.verifier_id,
      outcome: "binary",
      protocol: "json_stdio_v2",
      verifier_body: verifierBody,
    })
    const verifierRuntimeDigest = calculateVerifierRuntimeDigest({
      verifierLogicDigest: verifierDigest,
      imageRepoDigest: `verifier@example.invalid/verifier@sha256:${"a".repeat(64)}`,
      executable: "/app/verifier",
      argv: ["--strict"],
    })
    const expected = {
      ...original,
      verifier: { ...original.verifier, verifier_digest: verifierDigest },
      verifier_runtime_digest: verifierRuntimeDigest,
    }
    const observation = {
      schema: "goppi.runner_verification_observation.v1" as const,
      case_id: expected.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      instruction: "exact task",
      assistant_output: "exact answer",
      trace_digest: expected.trace_digest,
    }

    const plan = createDockerVerifierExecutionPlanV2({
      argv: ["--strict"],
      expected,
      verifierOutcome: "binary",
      observation,
      material: { instruction: "private instruction", verifierBody },
    })
    expect(Buffer.byteLength(plan.stdinContent)).toBe(1758)
    expect(createHash("sha256").update(plan.stdinContent).digest("hex")).toBe(
      "78df3c57ffe6c381ac31ee9fc41ba16c0c1dfe7b7a45226d0607d70a4d60c7bd",
    )
    const request = JSON.parse(plan.stdinContent)
    expect(request).toMatchObject({
      schema: "goppi.verifier_request.v2",
      expected: { verifier_runtime_digest: verifierRuntimeDigest },
      task: { instruction: "exact task", assistant_output: "exact answer" },
      material: { instruction: "private instruction", verifierBody },
    })
    expect(request.expected).not.toHaveProperty("outcome")
    expect(inspectLocalVerifierRequestV2(plan.stdinContent, "binary")).toEqual({
      expected: request.expected,
      ...calculateLocalVerifierAnswerCommitment("exact answer"),
      task_instruction_digest: calculateLocalVerifierInstructionDigest("exact task"),
      material_instruction_digest: calculateLocalVerifierInstructionDigest("private instruction"),
    })
    expect(() => inspectLocalVerifierRequestV2(` ${plan.stdinContent}`, "binary")).toThrow()
    expect(calculateLocalVerifierAnswerCommitment("\ud800").answer_digest).not.toBe(
      calculateLocalVerifierAnswerCommitment("\ud801").answer_digest,
    )

    const parsed = parseDockerVerifierResponseV2(
      JSON.stringify({
        schema: "goppi.verifier_response.v2",
        case_id: expected.case_id,
        run_id: expected.run_id,
        variant_id: expected.variant_id,
        config_hash: expected.config_hash,
        trace_digest: expected.trace_digest,
        verifier: expected.verifier,
        verifier_runtime_digest: verifierRuntimeDigest,
        outcome: { kind: "binary", value: true },
      }),
      expected,
    )
    expect(parsed).toMatchObject({ classification: "success", verdict: "pass" })
    if (!("outcome" in parsed)) throw new Error("expected outcome")
    expect(parsed.outcome.verifier.verifier_digest).toBe(verifierDigest)
    expect(parsed.outcome).not.toHaveProperty("verifier_runtime_digest")
  })

  it("rejects runtime substitution and preserves unknown as missing evidence", () => {
    const original = expectedFixture()
    const expected = {
      ...original,
      verifier_runtime_digest: `sha256:${"a".repeat(64)}`,
    }
    const response = {
      schema: "goppi.verifier_response.v2",
      case_id: expected.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      config_hash: expected.config_hash,
      trace_digest: expected.trace_digest,
      verifier: expected.verifier,
      verifier_runtime_digest: `sha256:${"b".repeat(64)}`,
      outcome: { kind: "unknown", reason: "cannot decide" },
    }
    expect(parseDockerVerifierResponseV2(JSON.stringify(response), expected)).toEqual({
      classification: "verifier",
      status: "verifier_identity_mismatch",
    })
    expect(
      parseDockerVerifierResponseV2(
        JSON.stringify({ ...response, verifier_runtime_digest: expected.verifier_runtime_digest }),
        expected,
      ),
    ).toMatchObject({
      classification: "verifier",
      status: "unknown_outcome",
      outcome: { outcome: { kind: "unknown", reason: "cannot decide" } },
    })
  })
})

describe("Docker verifier input overflow", () => {
  const STDIN_LIMIT = 1_048_576
  const ARMS = ["baseline", "candidate"] as const

  it("fits an ordinary request and blames the answer only for bytes the answer adds", () => {
    const input = planInput("exact answer", "private verifier body")
    expect(dockerVerifierInputOverflow(input, ARMS)).toBe("none")

    // The request with an empty answer is the case's share; the answer may fill the rest exactly.
    const caseBytes = Buffer.byteLength(
      createDockerVerifierExecutionPlanV2(planInput("", "private verifier body")).stdinContent,
      "utf8",
    )
    const filling = "a".repeat(STDIN_LIMIT - caseBytes)
    expect(dockerVerifierInputOverflow(planInput(filling, "private verifier body"), ARMS)).toBe(
      "none",
    )
    expect(
      createDockerVerifierExecutionPlanV2(planInput(filling, "private verifier body"))
        .stdinLimitBytes,
    ).toBe(STDIN_LIMIT)
    expect(
      dockerVerifierInputOverflow(planInput(`${filling}a`, "private verifier body"), ARMS),
    ).toBe("answer")
  })

  it("counts the answer as the request carries it, escaped", () => {
    // 600 kB of quotes is well within the answer field, but twice that once escaped.
    expect(dockerVerifierInputOverflow(planInput('"'.repeat(600_000), "body"), ARMS)).toBe("answer")
    expect(dockerVerifierInputOverflow(planInput("a".repeat(600_000), "body"), ARMS)).toBe("none")
    // Over the field limit on its own.
    expect(dockerVerifierInputOverflow(planInput("a".repeat(STDIN_LIMIT + 1), "body"), ARMS)).toBe(
      "answer",
    )
  })

  it("blames the case when even an empty answer does not fit", () => {
    expect(dockerVerifierInputOverflow(planInput("", '"'.repeat(600_000)), ARMS)).toBe("case")
    expect(dockerVerifierInputOverflow(planInput("a".repeat(10), '"'.repeat(600_000)), ARMS)).toBe(
      "case",
    )
    expect(dockerVerifierInputOverflow(planInput("", "a".repeat(STDIN_LIMIT + 1)), ARMS)).toBe(
      "case",
    )
  })

  /**
   * The variant id is the one part of the request that differs between arms, and `candidate` is a
   * byte longer than `baseline`. Sized under both, one answer at the exact boundary is judged the
   * same in each arm, and the request actually sent for either still fits.
   */
  it("draws the answer boundary at the same size for both arms", () => {
    const body = "private verifier body"
    const longest = createDockerVerifierExecutionPlanV2(planInput("", body, "candidate"))
    const filling = "a".repeat(STDIN_LIMIT - Buffer.byteLength(longest.stdinContent, "utf8"))

    for (const arm of ARMS) {
      expect(dockerVerifierInputOverflow(planInput(filling, body, arm), ARMS)).toBe("none")
      expect(
        Buffer.byteLength(
          createDockerVerifierExecutionPlanV2(planInput(filling, body, arm)).stdinContent,
          "utf8",
        ),
      ).toBeLessThanOrEqual(STDIN_LIMIT)
      expect(dockerVerifierInputOverflow(planInput(`${filling}a`, body, arm), ARMS)).toBe("answer")
    }
    // The baseline request with the longer answer would still fit on its own; it is refused so
    // that both arms draw the line at the same byte.
    expect(() =>
      createDockerVerifierExecutionPlanV2(planInput(`${filling}a`, body, "baseline")),
    ).not.toThrow()
    // Without the other arm's id the check would be looser for the shorter one.
    expect(dockerVerifierInputOverflow(planInput(`${filling}a`, body, "baseline"), [])).toBe("none")
  })

  it("throws every other plan refusal as it is", () => {
    const input = planInput("answer", "body")
    const tampered = {
      ...input,
      material: { ...input.material, verifierBody: "a different body" },
    }
    expect(() => dockerVerifierInputOverflow(tampered, ARMS)).toThrow(VerifierV2Error)
    expect(() => dockerVerifierInputOverflow(tampered, ARMS)).toThrow(
      "VERIFIER_LOGIC_IDENTITY_MISMATCH",
    )
  })
})

function planInput(
  answer: string,
  verifierBody: string,
  variantId = "candidate",
): DockerVerifierPlanInputV2 {
  const original = { ...expectedFixture(), variant_id: variantId }
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: original.verifier.verifier_id,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: verifierBody,
  })
  const expected = {
    ...original,
    verifier: { ...original.verifier, verifier_digest: verifierDigest },
    verifier_runtime_digest: calculateVerifierRuntimeDigest({
      verifierLogicDigest: verifierDigest,
      imageRepoDigest: `verifier@example.invalid/verifier@sha256:${"a".repeat(64)}`,
      executable: "/app/verifier",
      argv: [],
    }),
  }
  return {
    argv: [],
    expected,
    verifierOutcome: "binary",
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: expected.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      instruction: "task",
      assistant_output: answer,
      trace_digest: expected.trace_digest,
    },
    material: { instruction: "task", verifierBody },
  }
}

function expectedFixture() {
  const expected = createBindingRequest().outcomes[0]
  if (expected === undefined) throw new Error("fixture requires expected outcome")
  return expected
}
