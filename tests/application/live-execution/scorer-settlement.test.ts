import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import { sealPreparedCase } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { sealProducerOutput } from "../../../src/application/live-execution/producer-output-checkpoint.js"
import {
  ScorerSettlementCheckpointSchema,
  sealScorerSettlement,
  verifyScorerSettlement,
} from "../../../src/application/live-execution/scorer-settlement.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateVerifierLogicDigest } from "../../../src/evalset/private-explore-contracts.js"
import { createCanonicalAuthenticatedRecord } from "../../../src/project/authenticated-content.js"
import {
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"
import {
  calculateVerifierRuntimeDigest,
  parseDockerVerifierResponseV2,
} from "../../../src/verifier/docker-protocol.js"
import { DIGEST_A } from "../../contracts/fixtures.js"
import { capturedStream } from "../../runtime/captured-output.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture,
} from "./evaluation-checkpoint-fixtures.js"
import { producerOutputFixture } from "./producer-output-fixture.js"
import { scorerSettlementFixture as fixture, scorerResponse } from "./scorer-settlement-fixture.js"

describe("isolated JSON scorer settlement", () => {
  it("settles an existing pre-NFC scorer without changing its pinned program", () => {
    const input = fixture({}, `node@${DIGEST_A}`, 0, true)
    const settled = sealScorerSettlement(input, key)
    expect(settled.parsed_result).toMatchObject({ classification: "success", verdict: "pass" })
    expect(verifyScorerSettlement(settled, input, key)).toEqual(settled)
  })
  it("seals the original response, parsed verdict and source links with stable bytes", () => {
    const input = fixture()
    const first = sealScorerSettlement(input, key)
    const second = sealScorerSettlement(input, key)

    expect(second).toEqual(first)
    expect(first.parsed_result).toMatchObject({
      classification: "success",
      verdict: "pass",
      outcome: { outcome: { kind: "binary", value: true } },
    })
    expect(first.producer_output_digest).toBe(input.producer.content_digest)
    expect(first.prepared_case_digest).toBe(input.prepared.content_digest)
    expect(verifyScorerSettlement(first, input, key)).toEqual(first)
    const bytes = `${canonicalJson(first)}\n`
    expect({
      content_digest: first.content_digest,
      authentication_tag: first.authentication_tag,
      bytes: Buffer.byteLength(bytes),
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    }).toEqual({
      content_digest: "sha256:57663a17b819fa84f0998b944b47540daacbf5ad5a3ce5e15b8111043f5bb30a",
      authentication_tag: "sha256:1a0847dee07f6ac3e12777fe772eff708c60bac5a6abe2fb0edc9f9e920ce801",
      bytes: 3973,
      sha256: "sha256:22fc1c9f35673280b43c54df1dd2f5ce02ded5dd8a84ca889b979e0fab915ac0",
    })
  })

  it("binds a settled response to its receipt only as text with UTF-8 bytes", () => {
    // The scorer wrote a U+FFFD of its own: exact text, whose bytes the receipt names.
    const input = fixture({
      response_text: scorerResponse(fixture().expected, { kind: "unknown", reason: "\uFFFD" }),
    })
    const settlement = sealScorerSettlement(input, key)
    expect(verifyScorerSettlement(settlement, input, key)).toEqual(settlement)
    // The same signed record with a lone surrogate for it. WHATWG's UTF-8 encode gives both texts
    // U+FFFD's bytes, but only the first has UTF-8 bytes (ECMAScript isWellFormed), so the record
    // is refused before its text could bind to those bytes.
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = settlement
    const lone = JSON.parse(JSON.stringify(payload), (_key, value: unknown) =>
      typeof value === "string" ? value.replaceAll("\uFFFD", "\uD800") : value,
    ) as typeof payload
    expect(lone.response_text).toContain("\uD800")
    const resigned = createCanonicalAuthenticatedRecord(
      "goppi:isolated-json-scorer-settlement:v1",
      "goppi:isolated-json-scorer-auth:v1\0",
      lone,
      key,
    )
    expect(() => verifyScorerSettlement(resigned, input, key)).toThrow("response invalid")
  })

  it("requires the complete ordered prepared set for a multi-case arm trace", () => {
    const input = fixture({}, undefined, 1)
    const settlement = sealScorerSettlement(input, key)
    expect(input.prepared_case_set).toHaveLength(2)
    expect(input.expected.trace_digest).not.toBe(input.prepared.trace_digest)
    expect(settlement.prepared_set_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(verifyScorerSettlement(settlement, input, key)).toEqual(settlement)
    expect(() =>
      sealScorerSettlement({ ...input, prepared_case_set: [input.prepared] }, key),
    ).toThrow("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
    expect(() =>
      verifyScorerSettlement(
        settlement,
        { ...input, prepared_case_set: [...input.prepared_case_set].reverse() },
        key,
      ),
    ).toThrow("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
    const otherCallDigest = input.approved.evalset.cases.find(
      (item) => item.case_id === "case-003",
    )?.candidate_call_digest
    if (otherCallDigest === undefined) throw new Error("missing approved second call")
    const otherArm = sealPreparedCase(
      preparedCaseFixture({
        case_id: "case-003",
        arm: "baseline",
        evalset_digest: input.prepared.evalset_digest,
        candidate_call_digest: otherCallDigest,
        verifier_digest: input.prepared.verifier_digest,
      }),
      key,
    )
    expect(() =>
      sealScorerSettlement({ ...input, prepared_case_set: [input.prepared, otherArm] }, key),
    ).toThrow("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = settlement
    const resigned = createCanonicalAuthenticatedRecord(
      "goppi:isolated-json-scorer-settlement:v1",
      "goppi:isolated-json-scorer-auth:v1\0",
      { ...payload, prepared_set_digest: DIGEST_A },
      key,
    )
    expect(ScorerSettlementCheckpointSchema.safeParse(resigned).success).toBe(true)
    expect(() => verifyScorerSettlement(resigned, input, key)).toThrow(
      "SCORER_SETTLEMENT_SOURCE_MISMATCH",
    )
  })

  it("retains ordinary failure and unknown, and does not promote a protocol mismatch", () => {
    const input = fixture()
    const fail = sealScorerSettlement(
      fixture({ response_text: scorerResponse(input.expected, { kind: "binary", value: false }) }),
      key,
    )
    const unknown = sealScorerSettlement(
      fixture({
        response_text: scorerResponse(input.expected, { kind: "unknown", reason: "not enough" }),
      }),
      key,
    )
    const mismatch = sealScorerSettlement(
      fixture({
        response_text: scorerResponse(
          { ...input.expected, verifier_runtime_digest: DIGEST_A },
          { kind: "binary", value: true },
        ),
      }),
      key,
    )
    const malformed = sealScorerSettlement(fixture({ response_text: "{}" }), key)
    const scalar = sealScorerSettlement(
      fixture({ response_text: scorerResponse(input.expected, { kind: "scalar", value: 1 }) }),
      key,
    )
    expect(fail.parsed_result).toMatchObject({ classification: "verifier", verdict: "fail" })
    expect(unknown.parsed_result).toMatchObject({
      classification: "verifier",
      status: "unknown_outcome",
    })
    expect(mismatch.parsed_result).toEqual({
      classification: "verifier",
      status: "verifier_identity_mismatch",
    })
    expect(malformed.parsed_result).toEqual({
      classification: "verifier",
      status: "verifier_protocol_error",
    })
    expect(scalar.parsed_result).toEqual({
      classification: "verifier",
      status: "verifier_protocol_error",
    })
  })

  it("rejects a different expected identity, producer content or changed parsed result", () => {
    const input = fixture()
    const checkpoint = sealScorerSettlement(input, key)
    expect(() =>
      sealScorerSettlement({ ...input, expected: { ...input.expected, case_id: "other" } }, key),
    ).toThrow("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
    const changedIdentities = [
      {
        ...input.expected,
        agent: { ...input.expected.agent, version: input.expected.config_hash },
      },
      {
        ...input.expected,
        agent: {
          ...input.expected.agent,
          manifest: {
            ...input.expected.agent.manifest,
            skills: input.expected.config_hash,
          },
        },
      },
      { ...input.expected, config_hash: input.expected.agent.version },
    ]
    for (const expected of changedIdentities) {
      expect(() => verifyScorerSettlement(checkpoint, { ...input, expected }, key)).toThrow(
        "verifier outcome identity does not exactly match trace case",
      )
    }
    const text = "2"
    const otherProducer = sealProducerOutput(
      producerOutputFixture({
        prepared_case_digest: input.prepared.content_digest,
        evalset_digest: input.prepared.evalset_digest,
        candidate_call_digest: input.prepared.candidate_call_digest,
        output_text: text,
        raw_stdout_bytes: 1,
        raw_stdout_sha256: `sha256:${createHash("sha256").update(text).digest("hex")}`,
      }),
      key,
    )
    expect(() =>
      verifyScorerSettlement(checkpoint, fixture({ producer: otherProducer }), key),
    ).toThrow("SCORER_SETTLEMENT_SOURCE_MISMATCH")

    const { content_digest: _contentDigest, authentication_tag: _tag, ...payload } = checkpoint
    const resigned = createCanonicalAuthenticatedRecord(
      "goppi:isolated-json-scorer-settlement:v1",
      "goppi:isolated-json-scorer-auth:v1\0",
      {
        ...payload,
        parsed_result: { classification: "verifier", status: "verifier_protocol_error" },
      },
      key,
    )
    expect(ScorerSettlementCheckpointSchema.safeParse(resigned).success).toBe(true)
    expect(() => verifyScorerSettlement(resigned, input, key)).toThrow(
      "SCORER_SETTLEMENT_SOURCE_MISMATCH",
    )
  })

  it("rejects a valid receipt whose request contains a different candidate answer", () => {
    const input = fixture()
    const requestObject = JSON.parse(input.scorer_request.stdin.content)
    const changedRequest = {
      ...input.scorer_request,
      stdin: {
        ...input.scorer_request.stdin,
        content: canonicalJson({
          ...requestObject,
          task: { ...requestObject.task, assistant_output: "2" },
        }),
      },
    }
    const validated = validateDockerProcessRequest(changedRequest)
    if (!validated.ok) throw new Error("fixture request must be valid")
    const { content_digest: _contentDigest, ...receiptPayload } = input.scorer_receipt
    const changedReceipt = sealDockerProcessReceipt({
      ...receiptPayload,
      request_digest: validated.requestDigest,
    })
    expect(() =>
      sealScorerSettlement(
        { ...input, scorer_request: changedRequest, scorer_receipt: changedReceipt },
        key,
      ),
    ).toThrow("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  })

  it("rejects a self-consistent request and receipt for a substitute scorer program", () => {
    const input = fixture()
    const argv = ["-e", "process.stdout.write('forged')"]
    const expected = {
      ...input.expected,
      verifier_runtime_digest: calculateVerifierRuntimeDigest({
        verifierLogicDigest: input.expected.verifier.verifier_digest,
        imageRepoDigest: input.scorer_request.image_repo_digest,
        executable: input.scorer_request.executable,
        argv,
      }),
    }
    const originalRequest = JSON.parse(input.scorer_request.stdin.content)
    const request = {
      ...input.scorer_request,
      argv,
      stdin: {
        ...input.scorer_request.stdin,
        content: canonicalJson({
          ...originalRequest,
          expected: {
            ...originalRequest.expected,
            verifier_runtime_digest: expected.verifier_runtime_digest,
          },
        }),
      },
    }
    const validated = validateDockerProcessRequest(request)
    if (!validated.ok) throw new Error("fixture request must be valid")
    const responseText = scorerResponse(expected, { kind: "binary", value: true })
    const { content_digest: _contentDigest, ...receiptPayload } = input.scorer_receipt
    const receipt = sealDockerProcessReceipt({
      ...receiptPayload,
      request_digest: validated.requestDigest,
      stdout_digest: capturedStream(responseText).digest("stdout"),
    })
    expect(() =>
      sealScorerSettlement(
        {
          ...input,
          expected,
          scorer_request: request,
          scorer_receipt: receipt,
          response: capturedStream(responseText),
        },
        key,
      ),
    ).toThrow("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  })

  it("rejects a self-consistent changed expected JSON against the approved predecessor", () => {
    const input = fixture()
    const program = createCompareVerifierProgram({ kind: "json", expected: '{"value":2}' })
    const verifierDigest = calculateVerifierLogicDigest({
      verifier_id: program.verifierId,
      outcome: program.outcome,
      protocol: program.protocol,
      verifier_body: program.body,
    })
    const expected = {
      ...input.expected,
      verifier: { ...input.expected.verifier, verifier_digest: verifierDigest },
      verifier_runtime_digest: calculateVerifierRuntimeDigest({
        verifierLogicDigest: verifierDigest,
        imageRepoDigest: input.scorer_request.image_repo_digest,
        executable: program.executable,
        argv: program.argv,
      }),
    }
    const originalRequest = JSON.parse(input.scorer_request.stdin.content)
    const request = {
      ...input.scorer_request,
      stdin: {
        ...input.scorer_request.stdin,
        content: canonicalJson({
          ...originalRequest,
          expected: {
            ...originalRequest.expected,
            verifier: expected.verifier,
            verifier_runtime_digest: expected.verifier_runtime_digest,
          },
          material: { ...originalRequest.material, verifierBody: program.body },
        }),
      },
    }
    const validated = validateDockerProcessRequest(request)
    if (!validated.ok) throw new Error("fixture request must be valid")
    const responseText = scorerResponse(expected, { kind: "binary", value: true })
    expect(parseDockerVerifierResponseV2(responseText, expected)).toMatchObject({
      classification: "success",
      verdict: "pass",
    })
    const { content_digest: _contentDigest, ...receiptPayload } = input.scorer_receipt
    const receipt = sealDockerProcessReceipt({
      ...receiptPayload,
      request_digest: validated.requestDigest,
      stdout_digest: capturedStream(responseText).digest("stdout"),
    })
    expect(() =>
      sealScorerSettlement(
        {
          ...input,
          expected,
          scorer_request: request,
          scorer_receipt: receipt,
          response: capturedStream(responseText),
        },
        key,
      ),
    ).toThrow("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  })

  it("refuses malformed key, response and authenticated record", () => {
    const input = fixture()
    const checkpoint = sealScorerSettlement(input, key)
    const { content_digest: _receiptDigest, ...receiptPayload } = input.scorer_receipt
    const impossibleReceipt = sealDockerProcessReceipt({
      ...receiptPayload,
      container_id: null,
    })
    expect(() =>
      sealScorerSettlement({ ...input, scorer_receipt: impossibleReceipt }, key),
    ).toThrow("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
    const impossibleOom = sealDockerProcessReceipt({ ...receiptPayload, oom_killed: true })
    expect(() => sealScorerSettlement({ ...input, scorer_receipt: impossibleOom }, key)).toThrow(
      "SCORER_SETTLEMENT_CONTEXT_MISMATCH",
    )
    // A response that is not UTF-8 has no text to settle, though the receipt names its bytes.
    expect(() =>
      sealScorerSettlement(fixture({ response: capturedStream(Uint8Array.of(0xff)) }), key),
    ).toThrow("SCORER_RESPONSE_INVALID")
    expect(() =>
      sealScorerSettlement(fixture({ response_text: "x".repeat(65_537) }), key),
    ).toThrow()
    expect(() => sealScorerSettlement({ ...input, response: capturedStream("{}") }, key)).toThrow(
      "SCORER_SETTLEMENT_RESPONSE_MISMATCH",
    )
    expect(() =>
      verifyScorerSettlement({ ...checkpoint, authentication_tag: DIGEST_A }, input, key),
    ).toThrow("SCORER_SETTLEMENT_AUTHENTICATION_FAILED")
    const otherKey = new Uint8Array(32).fill(8)
    const otherPrepared = sealPreparedCase(
      preparedCaseFixture({
        evalset_digest: input.prepared.evalset_digest,
        candidate_call_digest: input.prepared.candidate_call_digest,
        verifier_digest: input.prepared.verifier_digest,
      }),
      otherKey,
    )
    const otherContext = {
      ...input,
      prepared: otherPrepared,
      prepared_case_set: [otherPrepared],
      producer: sealProducerOutput(
        producerOutputFixture({
          prepared_case_digest: input.prepared.content_digest,
          evalset_digest: input.prepared.evalset_digest,
          candidate_call_digest: input.prepared.candidate_call_digest,
        }),
        otherKey,
      ),
    }
    expect(() => verifyScorerSettlement(checkpoint, otherContext, otherKey)).toThrow(
      "SCORER_SETTLEMENT_AUTHENTICATION_FAILED",
    )
    expect(() =>
      verifyScorerSettlement({ ...checkpoint, scorer_receipt_digest: DIGEST_A }, input, key),
    ).toThrow()
  })
})
