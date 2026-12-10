import { describe, expect, it } from "vitest"

import type { ExternalVerifierOutcome } from "../../src/binding/types.js"
import type { ProcessResult } from "../../src/runtime/process-executor.js"
import type { TrustedExecutionPort } from "../../src/runtime/secure-executor.js"
import {
  calculateConfiguredVerifierDigest,
  runExternalVerifier,
} from "../../src/verifier/protocol.js"
import { createBindingRequest } from "../binding/fixtures.js"
import { createProcessExecutionDouble } from "../runtime/execution-double.js"

describe("runExternalVerifier", () => {
  it("passes private material only in the verifier request and returns a typed outcome", async () => {
    // Given
    const binding = createBindingRequest()
    const originalExpected = binding.outcomes[0]
    if (originalExpected === undefined) throw new Error("fixture requires an outcome")
    const script = [
      "if(process.argv.length!==1)process.exit(9)",
      "const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'))",
      "if('outcome' in r.expected)process.exit(9)",
      "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v1',case_id:r.expected.case_id,run_id:r.expected.run_id,variant_id:r.expected.variant_id,config_hash:r.expected.config_hash,trace_digest:r.expected.trace_digest,verifier:r.expected.verifier,outcome:{kind:'binary',value:true}}))",
    ].join(";")
    const material = { instruction: "private-confirm-instruction", verifierBody: "private-body" }
    const argv = ["-e", script]
    const expected = {
      ...originalExpected,
      verifier: {
        ...originalExpected.verifier,
        verifier_digest: await calculateConfiguredVerifierDigest({
          executable: process.execPath,
          argv,
          verifierBody: material.verifierBody,
        }),
      },
    }

    // When
    const execute = createProcessExecutionDouble((request) => {
      expect(request.argv).toEqual(argv)
      expect(request.stdin?.content).toContain("private-confirm-instruction")
      expect(request.stdin?.content).toContain("private-body")
      expect(request.stdin?.content).not.toContain('"outcome"')
      return completed(verifierResponse(expected, { kind: "binary", value: true }))
    })
    const result = await runExternalVerifier(
      {
        executable: process.execPath,
        argv,
        timeoutMs: 10_000,
        outputLimitBytes: 8_192,
        environment: {},
        environmentAllowlist: [],
        expected,
        material,
      },
      execute,
    )

    // Then
    expect(result).toMatchObject({ classification: "success", verdict: "pass" })
    expect(JSON.stringify(result)).not.toContain("private-confirm")
    expect(JSON.stringify(result)).not.toContain("private-body")
  })

  it.each([
    ["case", { case_id: "substituted-case" }],
    ["run", { run_id: "substituted-run" }],
    ["variant", { variant_id: "substituted-variant" }],
    ["config", { config_hash: `sha256:${"c".repeat(64)}` }],
    ["trace", { trace_digest: `sha256:${"d".repeat(64)}` }],
    [
      "verifier",
      {
        verifier: {
          verifier_id: "substituted-verifier",
          verifier_digest: `sha256:${"e".repeat(64)}`,
        },
      },
    ],
  ])("rejects %s identity substitution in a verifier response", async (_label, mutation) => {
    // Given
    const binding = createBindingRequest()
    const originalExpected = binding.outcomes[0]
    if (originalExpected === undefined) throw new Error("fixture requires an outcome")
    const script = [
      "const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'))",
      `const response={schema:'goppi.verifier_response.v1',case_id:r.expected.case_id,run_id:r.expected.run_id,variant_id:r.expected.variant_id,config_hash:r.expected.config_hash,trace_digest:r.expected.trace_digest,verifier:r.expected.verifier,...${JSON.stringify(mutation)},outcome:{kind:'binary',value:true}}`,
      "process.stdout.write(JSON.stringify(response))",
    ].join(";")
    const argv = ["-e", script]
    const material = { instruction: "private", verifierBody: "approved-verifier" }
    const expected = {
      ...originalExpected,
      verifier: {
        ...originalExpected.verifier,
        verifier_digest: await calculateConfiguredVerifierDigest({
          executable: process.execPath,
          argv,
          verifierBody: material.verifierBody,
        }),
      },
    }

    // When
    const execute = createProcessExecutionDouble(() =>
      completed(verifierResponse(expected, { kind: "binary", value: true }, mutation)),
    )
    const result = await runExternalVerifier(
      {
        executable: process.execPath,
        argv,
        timeoutMs: 10_000,
        outputLimitBytes: 8_192,
        environment: {},
        environmentAllowlist: [],
        expected,
        material,
      },
      execute,
    )

    // Then
    expect(result).toMatchObject({
      classification: "verifier",
      status: "verifier_identity_mismatch",
    })
    expect(result).not.toHaveProperty("outcome")
  })

  it("rejects a configured verifier command whose digest is not approved", async () => {
    // Given
    const binding = createBindingRequest()
    const expected = binding.outcomes[0]
    if (expected === undefined) throw new Error("fixture requires an outcome")

    // When
    const result = await runExternalVerifier(
      {
        executable: "/definitely/missing/should-not-spawn",
        argv: [],
        timeoutMs: 10_000,
        outputLimitBytes: 1_024,
        environment: {},
        environmentAllowlist: [],
        expected,
        material: { instruction: "private", verifierBody: "unapproved-verifier" },
      },
      blockedExecution(),
    )

    // Then
    expect(result).toEqual({
      classification: "verifier",
      status: "verifier_identity_mismatch",
    })
  })
})

function blockedExecution(): TrustedExecutionPort {
  return async () => ({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
}

function completed(stdout: string): ProcessResult {
  return { kind: "completed", exitCode: 0, stdout, stderr: "" }
}

function verifierResponse(
  expected: ExternalVerifierOutcome,
  outcome: Readonly<
    | { readonly kind: "binary"; readonly value: boolean }
    | { readonly kind: "unknown"; readonly reason: string }
  >,
  mutation: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    schema: "goppi.verifier_response.v1",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    ...mutation,
    outcome,
  })
}
