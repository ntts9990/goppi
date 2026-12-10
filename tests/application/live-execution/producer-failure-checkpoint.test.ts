import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import { sealPreparedCase } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import {
  type ProducerFailurePayload,
  ProducerFailurePayloadSchema,
  type ProducerFailurePayloadV3,
  ProducerFailurePayloadV3Schema,
  sealProducerFailure,
  sealProducerFailureV3,
  verifyAnyProducerFailure,
  verifyProducerFailure,
} from "../../../src/application/live-execution/producer-failure-checkpoint.js"
import { DIGEST_A } from "../../contracts/fixtures.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture,
} from "./evaluation-checkpoint-fixtures.js"

function failure(
  raw: Uint8Array = Buffer.from("not JSON"),
  overrides: Partial<ProducerFailurePayload> = {},
): ProducerFailurePayload {
  const prepared = sealPreparedCase(preparedCaseFixture(), key)
  return {
    schema: "goppi.isolated_json_producer_failure.v1",
    run_id: prepared.run_id,
    stage: prepared.stage,
    stage_input_digest: prepared.stage_input_digest,
    repeat_count: prepared.repeat_count,
    repeat_index: prepared.repeat_index,
    evidence_run_id: prepared.evidence_run_id,
    arm: prepared.arm,
    case_id: prepared.case_id,
    evalset_digest: prepared.evalset_digest,
    candidate_call_digest: prepared.candidate_call_digest,
    prepared_case_digest: prepared.content_digest,
    producer_attempt_id: "d".repeat(64),
    producer_request_digest: DIGEST_A,
    producer_receipt_digest: prepared.runner_receipt_digest,
    detail: "candidate_output_invalid",
    raw_stdout_base64: Buffer.from(raw).toString("base64"),
    raw_stdout_bytes: raw.byteLength,
    raw_stdout_sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
    ...overrides,
  }
}

describe("isolated JSON producer failure checkpoint", () => {
  it("seals invalid raw stdout deterministically and authenticates every private field", () => {
    const first = sealProducerFailure(failure(), key)
    const second = sealProducerFailure(failure(), key)

    expect(second).toEqual(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(verifyProducerFailure(first, key)).toEqual(first)
    expect(() => verifyProducerFailure(first, new Uint8Array(32).fill(8))).toThrow(
      "PRODUCER_FAILURE_AUTHENTICATION_FAILED",
    )
    expect(() =>
      verifyProducerFailure({ ...first, producer_attempt_id: "e".repeat(64) }, key),
    ).toThrow()
    expect(() => verifyProducerFailure({ ...first, authentication_tag: DIGEST_A }, key)).toThrow(
      "PRODUCER_FAILURE_AUTHENTICATION_FAILED",
    )
  })

  it.each([
    ["invalid JSON", Buffer.from("not JSON")],
    ["duplicate JSON key", Buffer.from('{"x":1,"x":2}')],
    ["invalid UTF-8", Buffer.from([0xc3, 0x28])],
  ])("accepts %s established directly from bounded raw bytes", (_label, raw) => {
    const sealed = sealProducerFailure(failure(raw), key)

    expect(sealed.raw_stdout_base64).toBe(raw.toString("base64"))
    expect(sealed.raw_stdout_bytes).toBe(raw.byteLength)
    expect(verifyProducerFailure(sealed, key)).toEqual(sealed)
  })

  it.each([Buffer.from("null"), Buffer.from("{}"), Buffer.from('{"value":1}')])(
    "rejects raw stdout that satisfies the candidate JSON contract",
    (raw) => {
      expect(ProducerFailurePayloadSchema.safeParse(failure(raw)).success).toBe(false)
      expect(() => sealProducerFailure(failure(raw), key)).toThrow()
    },
  )

  it("rejects noncanonical, mismatched, and oversized raw evidence", () => {
    expect(
      ProducerFailurePayloadSchema.safeParse(failure(undefined, { raw_stdout_base64: "abc" }))
        .success,
    ).toBe(false)
    expect(() => sealProducerFailure(failure(undefined, { raw_stdout_bytes: 1 }), key)).toThrow()
    expect(() =>
      sealProducerFailure(failure(undefined, { raw_stdout_sha256: DIGEST_A }), key),
    ).toThrow()
    expect(() => sealProducerFailure(failure(Buffer.alloc(64 * 1_024 + 1, 0xff)), key)).toThrow()
  })
})

/** A v3 failure: the v1 fields with a credential scan, keeping raw bytes only within the cap. */
function failureV3(
  raw: Uint8Array,
  keepBytes = raw.byteLength <= 64 * 1_024,
): ProducerFailurePayloadV3 {
  const { raw_stdout_base64: base64, ...base } = failure(raw)
  return {
    ...base,
    ...(keepBytes ? { raw_stdout_base64: base64 } : {}),
    schema: "goppi.isolated_json_producer_failure.v3",
    credential_scan: {
      policy: "goppi.credential_leak_scan.v1",
      passed: true,
      source: "producer_stdout_stderr",
      producer_receipt_digest: base.producer_receipt_digest,
      stdout_digest: DIGEST_A,
      stderr_digest: DIGEST_A,
      credential_count: 0,
      credential_set_tag: DIGEST_A,
    },
  }
}

describe("isolated JSON producer failure checkpoint v3", () => {
  const overCap = Buffer.from(JSON.stringify({ value: "a".repeat(64 * 1_024) }))

  it("keeps only the size and digest of output over the cap, and still reads v1", () => {
    const sealed = sealProducerFailureV3(failureV3(overCap), key)

    expect(sealed).not.toHaveProperty("raw_stdout_base64")
    expect(sealed.raw_stdout_bytes).toBe(overCap.byteLength)
    expect(sealed.raw_stdout_sha256).toBe(
      `sha256:${createHash("sha256").update(overCap).digest("hex")}`,
    )
    expect(verifyAnyProducerFailure(sealed, key)).toEqual(sealed)
    expect(() => verifyAnyProducerFailure(sealed, new Uint8Array(32).fill(8))).toThrow(
      "PRODUCER_FAILURE_AUTHENTICATION_FAILED",
    )
    const historical = sealProducerFailure(failure(), key)
    expect(verifyAnyProducerFailure(historical, key)).toEqual(historical)
  })

  it("keeps the bytes of invalid output within the cap, as v2 did", () => {
    const raw = Buffer.from([0xc3, 0x28])
    const sealed = sealProducerFailureV3(failureV3(raw), key)

    expect(sealed.raw_stdout_base64).toBe(raw.toString("base64"))
    expect(verifyAnyProducerFailure(sealed, key)).toEqual(sealed)
    expect(ProducerFailurePayloadV3Schema.safeParse(failureV3(Buffer.from("{}"))).success).toBe(
      false,
    )
  })

  it("keeps the bytes exactly when they fit the cap", () => {
    // Within the cap without its bytes, and over it with them, are both refused.
    expect(
      ProducerFailurePayloadV3Schema.safeParse(failureV3(Buffer.from("not JSON"), false)).success,
    ).toBe(false)
    const atCap = Buffer.alloc(64 * 1_024, 0x61)
    expect(ProducerFailurePayloadV3Schema.safeParse(failureV3(atCap, true)).success).toBe(true)
    expect(ProducerFailurePayloadV3Schema.safeParse(failureV3(atCap, false)).success).toBe(false)
    const justOver = Buffer.alloc(64 * 1_024 + 1, 0x61)
    expect(ProducerFailurePayloadV3Schema.safeParse(failureV3(justOver, true)).success).toBe(false)
    expect(ProducerFailurePayloadV3Schema.safeParse(failureV3(justOver, false)).success).toBe(true)
  })
})
