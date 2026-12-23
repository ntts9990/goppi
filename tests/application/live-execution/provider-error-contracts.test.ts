import { describe, expect, it } from "vitest"

import { validateBaselineExchangeReceiptV2 } from "../../../src/application/baseline-discovery/projection.js"
import {
  attemptProviderError,
  ClaudeUnknownAttemptCostSchema,
  ProviderOutageSchema,
  UnknownAttemptCostSchema,
} from "../../../src/application/live-execution/attempt-accounting-contracts.js"
import {
  sealPreparedCase,
  verifyPreparedCase,
} from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { sealNativeProcessReceipt } from "../../../src/runtime/native-contracts.js"
import { DIGEST_A } from "../../contracts/fixtures.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture as prepared,
} from "./evaluation-checkpoint-fixtures.js"

const provider_error = { kind: "authentication", status_code: 401 } as const
const error_message = "401: Incorrect API key provided: fake-key****cdef"
const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
const pi = {
  kind: "transport_error",
  completed_assistant_messages: 0,
  lower_bound: { ...zero, pi_reported_cost_usd: 0 },
}
const claude = {
  ...pi,
  lower_bound: {
    ...zero,
    runner_reported_cost_usd: 0,
    cost_source: "claude_cli_unreported_transport_lower_bound",
    provider_billing_verified: false,
  },
}
const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0 }

function baselineReceipt(fields: Readonly<Record<string, unknown>>) {
  return {
    runner: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "baseline-attempt",
      request_digest: DIGEST_A,
      executable_digest: DIGEST_A,
      executable_source: "private_content_snapshot",
      profile_identity_digest: DIGEST_A,
      snapshot_digest: DIGEST_A,
      platform: "linux",
      architecture: "x64",
      process_instance_id: "a51a2e02-ebae-4f93-bd7b-b9d23a6b12c0",
      observed_pid: 4242,
      observed_pgid: 4242,
      observed_start_token: "start",
      termination_reason: "completed",
      exit_code: 0,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: 0, digest: DIGEST_A, truncated: false },
      stderr: { bytes: 0, digest: DIGEST_A, truncated: false },
      observed_started_at: "2026-10-12T00:00:00.000Z",
      observed_finished_at: "2026-10-12T00:00:01.000Z",
      duration_ms: 1000,
    }),
    ...fields,
  }
}

describe("records of a provider error", () => {
  it.each([
    ["a Pi attempt without an answer", UnknownAttemptCostSchema, pi],
    ["a Claude attempt without an answer", ClaudeUnknownAttemptCostSchema, claude],
    ["an attempt with an answer", ProviderOutageSchema, { completed_assistant_messages: 1 }],
  ])(
    "accept the new or the old form for %s, and refuse both or neither",
    (_label, schema, rest) => {
      for (const form of [{ provider_error }, { error_message }]) {
        const record = { ...rest, ...form }
        // The bytes of an old record stay the same, because its digest covers them.
        expect(schema.parse(record)).toEqual(record)
      }
      expect(schema.safeParse({ ...rest, provider_error, error_message }).success).toBe(false)
      expect(schema.safeParse(rest).success).toBe(false)
      for (const invalid of [
        { provider_error: { kind: "authentication", status_code: 500 } },
        { provider_error: { ...provider_error, message: error_message } },
        { error_message: "" },
      ])
        expect(schema.safeParse({ ...rest, ...invalid }).success).toBe(false)
    },
  )

  it("give one kind and status code by the same rule in every place", () => {
    const unknown_cost = UnknownAttemptCostSchema.parse({ ...pi, error_message })
    const runner_unknown_cost = ClaudeUnknownAttemptCostSchema.parse({ ...claude, provider_error })
    const provider_outage = ProviderOutageSchema.parse({
      error_message,
      completed_assistant_messages: 1,
    })
    for (const attempt of [{ unknown_cost }, { runner_unknown_cost }, { provider_outage }])
      expect(attemptProviderError(attempt)).toEqual(provider_error)
    expect(attemptProviderError({})).toBeUndefined()
  })
})

describe("the receipt of a baseline case that holds a provider error", () => {
  const newOutage = { provider_error, completed_assistant_messages: 1 }
  const oldOutage = { errorMessage: error_message, completedAssistantMessages: 1 }

  it.each([
    ["pi_1_8_0", { runner_unknown_cost: { ...pi, provider_error } }],
    ["pi_1_8_0", { runner_unknown_cost: { ...pi, error_message } }],
    ["claude_code_2_1_341_native", { runner_unknown_cost: { ...claude, provider_error } }],
    ["claude_code_2_1_341_native", { runner_unknown_cost: { ...claude, error_message } }],
    ["pi_1_8_0", { runner_usage: usage, runner_provider_outage: newOutage }],
    ["pi_1_8_0", { runner_usage: usage, runner_provider_outage: oldOutage }],
  ] as const)("is read for %s in the new and the old form", (profile, fields) => {
    const receipt = baselineReceipt(fields)
    expect(validateBaselineExchangeReceiptV2(receipt, profile)).toEqual(receipt)
  })

  it.each([
    { runner_unknown_cost: pi },
    { runner_unknown_cost: { ...pi, provider_error, error_message } },
    { runner_usage: usage, runner_provider_outage: { completed_assistant_messages: 1 } },
    { runner_usage: usage, runner_provider_outage: { ...newOutage, error_message } },
    { runner_usage: usage, runner_provider_outage: { ...newOutage, ...oldOutage } },
  ])("is refused with both forms or neither: %j", (fields) => {
    expect(() => validateBaselineExchangeReceiptV2(baselineReceipt(fields), "pi_1_8_0")).toThrow()
  })
})

describe("the trace of an isolated case that ended with a provider error", () => {
  const {
    answer: _answer,
    usage: _usage,
    ...failed
  } = prepared({
    origin: "receipt_derived",
    disposition: "agent_transport",
    answer: undefined,
    usage: undefined,
  })
  const KIND = "goppi.observation.provider_error_kind"
  const CODE = "goppi.observation.provider_error_status_code"
  const LEGACY = "goppi.observation.transport_error"

  /** The case with these attributes in place of the ones that describe its provider error. */
  function withAttributes(attributes: Readonly<Record<string, string>>) {
    const trace = structuredClone(failed.trace) as unknown as {
      resourceSpans: {
        scopeSpans: { spans: { attributes: { key: string; value: unknown }[] }[] }[]
      }[]
    }
    const span = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    if (span === undefined) throw new Error("the fixture has one span")
    span.attributes = [
      ...span.attributes.filter(({ key: name }) => ![KIND, CODE, LEGACY].includes(name)),
      ...Object.entries(attributes).map(([name, stringValue]) => ({
        key: name,
        value: { stringValue },
      })),
    ]
    const changed = trace as unknown as typeof failed.trace
    return { ...failed, trace: changed, trace_digest: calculateTraceDigest(changed) }
  }

  it.each([
    ["a kind and a code", { [KIND]: "authentication", [CODE]: "401" }],
    ["a kind without a code", { [KIND]: "timeout", [CODE]: "unknown" }],
    ["the text of an old record", { [LEGACY]: "401: old text" }],
  ])("is accepted with %s", (_label, attributes) => {
    const sealed = sealPreparedCase(withAttributes(attributes), key)
    expect(verifyPreparedCase(sealed, key)).toEqual(sealed)
  })

  it.each<[string, Readonly<Record<string, string>>]>([
    ["neither form", {}],
    ["both forms", { [KIND]: "authentication", [CODE]: "401", [LEGACY]: "401: old text" }],
    ["a kind alone", { [KIND]: "timeout" }],
    ["a code alone", { [CODE]: "401" }],
    ["a kind that contradicts its code", { [KIND]: "unknown", [CODE]: "401" }],
    ["text in the place of the kind", { [KIND]: "401: text", [CODE]: "401" }],
    ["text in the place of the code", { [KIND]: "unknown", [CODE]: "401: text" }],
    ["a code in another notation", { [KIND]: "authentication", [CODE]: "4.01e2" }],
    ["an empty old text", { [LEGACY]: "" }],
  ])("is refused with %s", (_label, attributes) => {
    expect(() => sealPreparedCase(withAttributes(attributes), key)).toThrow()
  })
})
