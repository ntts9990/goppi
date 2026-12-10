import { spawnSync } from "node:child_process"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateVerifierLogicDigest } from "../../src/evalset/private-explore-contracts.js"
import { createCompareVerifierProgram } from "../../src/verifier/compare-verifier-scripts.js"
import {
  createDockerVerifierExecutionPlanV2,
  createFinalVerifierExecutionPlanV2,
  type DockerVerifierPlanInputV2,
  type FinalVerifierPlanInputV2,
  finalVerifierInputOverflow,
  inspectFinalVerifierRequestV2,
  parseFinalVerifierResponseV2,
} from "../../src/verifier/docker-protocol.js"
import type { FinalVerifierExpectedV2 } from "../../src/verifier/final-expected.js"
import { createBindingRequest } from "../binding/fixtures.js"

const STDIN_LIMIT = 1_048_576
const digest = (character: string) => `sha256:${character.repeat(64)}`

describe("final verifier protocol v2", () => {
  it("binds the explicit final identity without development provenance", () => {
    const input = finalInput("exact answer", "private verifier body")
    const plan = createFinalVerifierExecutionPlanV2(input)
    const request = JSON.parse(plan.stdinContent)

    expect(request).toEqual({
      schema: "goppi.verifier_request.v2",
      expected: input.expected,
      task: { instruction: "private task", assistant_output: "exact answer" },
      material: { instruction: "private task", verifierBody: "private verifier body" },
    })
    expect(request.expected).toMatchObject({
      schema: "goppi.final_verifier_outcome.v1",
      data_role: "final",
      split: "sealed_test",
      context_digest: digest("1"),
      config_hash: digest("2"),
      version_config_digest: digest("3"),
      harness_version: digest("4"),
      snapshot_digest: digest("5"),
    })
    for (const developmentField of [
      "agent",
      "evalset_digest",
      "split_policy_digest",
      "assignment_digest",
      "outcome",
    ]) {
      expect(request.expected).not.toHaveProperty(developmentField)
    }

    const inspected = inspectFinalVerifierRequestV2(plan.stdinContent)
    expect(inspected.expected).toEqual(input.expected)
    expect(inspected.answer_utf8_bytes).toBe(Buffer.byteLength("exact answer"))
    expect(JSON.stringify(inspected)).not.toContain("private task")
    expect(JSON.stringify(inspected)).not.toContain("private verifier body")
    expect(JSON.stringify(inspected)).not.toContain("exact answer")

    const parsed = parseFinalVerifierResponseV2(
      response(input.expected, { kind: "binary", value: true }),
      input.expected,
    )
    expect(parsed).toEqual({
      classification: "success",
      verdict: "pass",
      outcome: {
        ...withoutRuntime(input.expected),
        outcome: { kind: "binary", value: true },
      },
    })
  })

  it("rejects malformed, scalar, and substituted responses while preserving non-verdicts", () => {
    const expected = finalInput("answer", "body").expected
    expect(parseFinalVerifierResponseV2("not-json", expected)).toEqual(protocolError())
    expect(
      parseFinalVerifierResponseV2(
        `${response(expected, { kind: "binary", value: true })}\n${response(expected, {
          kind: "binary",
          value: true,
        })}`,
        expected,
      ),
    ).toEqual(protocolError())
    expect(
      parseFinalVerifierResponseV2(response(expected, { kind: "scalar", value: 0.5 }), expected),
    ).toEqual(protocolError())
    expect(
      parseFinalVerifierResponseV2(
        response({ ...expected, context_digest: digest("9") }, { kind: "binary", value: true }),
        expected,
      ),
    ).toMatchObject({ classification: "success", verdict: "pass" })
    expect(
      parseFinalVerifierResponseV2(
        response({ ...expected, trace_digest: digest("9") }, { kind: "binary", value: true }),
        expected,
      ),
    ).toEqual({ classification: "verifier", status: "verifier_identity_mismatch" })

    expect(
      parseFinalVerifierResponseV2(
        response(expected, { kind: "indeterminate", reason: "answer_malformed" }),
        expected,
      ),
    ).toEqual({
      classification: "verifier",
      status: "unknown_outcome",
      outcome: {
        ...withoutRuntime(expected),
        outcome: { kind: "indeterminate", reason: "answer_malformed" },
      },
    })
  })

  it("uses the same empty-answer ownership boundary across final variants", () => {
    const variants = ["H0", "selected-candidate"]
    const body = "private verifier body"
    const longest = createFinalVerifierExecutionPlanV2(finalInput("", body, "selected-candidate"))
    const filling = "a".repeat(STDIN_LIMIT - Buffer.byteLength(longest.stdinContent, "utf8"))

    for (const variant of variants) {
      expect(finalVerifierInputOverflow(finalInput(filling, body, variant), variants)).toBe("none")
      expect(finalVerifierInputOverflow(finalInput(`${filling}a`, body, variant), variants)).toBe(
        "answer",
      )
    }
    expect(finalVerifierInputOverflow(finalInput("", '"'.repeat(600_000)), variants)).toBe("case")
  })

  it("runs an existing pinned compare verifier unchanged with a final expected identity", () => {
    const program = createCompareVerifierProgram({
      kind: "exact",
      expected: "42",
      normalize: "trim",
    })
    const input = finalInput("42", program.body, "H1", program.verifierId)
    const plan = createFinalVerifierExecutionPlanV2({ ...input, argv: program.argv })
    const result = spawnSync(process.execPath, [...plan.argv], {
      input: plan.stdinContent,
      encoding: "utf8",
      env: {},
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    if (result.error !== undefined) throw result.error

    expect(result.status).toBe(0)
    expect(parseFinalVerifierResponseV2(result.stdout, input.expected)).toMatchObject({
      classification: "success",
      verdict: "pass",
    })
  })

  it("keeps the legacy development request byte-for-byte unchanged", () => {
    const input = legacyInput()
    const plan = createDockerVerifierExecutionPlanV2(input)
    const expected = input.expected

    expect(plan.stdinContent).toBe(
      canonicalJson({
        schema: "goppi.verifier_request.v2",
        expected: {
          schema: expected.schema,
          case_id: expected.case_id,
          run_id: expected.run_id,
          variant_id: expected.variant_id,
          split: expected.split,
          agent: expected.agent,
          config_hash: expected.config_hash,
          verifier: expected.verifier,
          verifier_runtime_digest: expected.verifier_runtime_digest,
          trace_digest: expected.trace_digest,
          evalset_digest: expected.evalset_digest,
          split_policy_digest: expected.split_policy_digest,
          assignment_digest: expected.assignment_digest,
        },
        task: {
          instruction: input.observation.instruction,
          assistant_output: input.observation.assistant_output,
        },
        material: input.material,
      }),
    )
  })
})

function finalInput(
  answer: string,
  verifierBody: string,
  variantId = "H1",
  verifierId = "final-binary-v1",
): FinalVerifierPlanInputV2 {
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: verifierId,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: verifierBody,
  })
  const expected: FinalVerifierExpectedV2 = {
    schema: "goppi.final_verifier_outcome.v1",
    data_role: "final",
    context_digest: digest("1"),
    case_id: "t-case-1",
    run_id: digest("6"),
    variant_id: variantId,
    split: "sealed_test",
    config_hash: digest("2"),
    version_config_digest: digest("3"),
    harness_version: digest("4"),
    snapshot_digest: digest("5"),
    trace_digest: digest("7"),
    verifier: { verifier_id: verifierId, verifier_digest: verifierDigest },
    verifier_runtime_digest: digest("8"),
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
      instruction: "private task",
      assistant_output: answer,
      trace_digest: expected.trace_digest,
    },
    material: { instruction: "private task", verifierBody },
  }
}

function response(expected: FinalVerifierExpectedV2, outcome: unknown): string {
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    outcome,
  })
}

function withoutRuntime(expected: FinalVerifierExpectedV2) {
  const { verifier_runtime_digest: _runtimeDigest, ...outcome } = expected
  return outcome
}

function protocolError() {
  return { classification: "verifier", status: "verifier_protocol_error" }
}

function legacyInput(): DockerVerifierPlanInputV2 {
  const original = createBindingRequest().outcomes[0]
  if (original === undefined) throw new Error("fixture requires expected outcome")
  const verifierBody = "legacy private verifier body"
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: original.verifier.verifier_id,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: verifierBody,
  })
  const expected = {
    ...original,
    verifier: { ...original.verifier, verifier_digest: verifierDigest },
    verifier_runtime_digest: digest("9"),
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
      instruction: "legacy task",
      assistant_output: "legacy answer",
      trace_digest: expected.trace_digest,
    },
    material: { instruction: "legacy material task", verifierBody },
  }
}
