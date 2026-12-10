import { describe, expect, it } from "vitest"

import {
  calculateReplayEnvelopeDigest,
  consumeRecordedReplayResult,
  createRecordedReplayEnvelope,
  createReplayAuthority,
  runRecordedReplay,
} from "../../src/runner/recorded-replay.js"
import { capture, piJsonStream, piTraceContext } from "../adapters/fixtures.js"

describe("runRecordedReplay", () => {
  const authority = createReplayAuthority()

  it("keeps redacted logs stable while binding receipts to exact event order", () => {
    // Given
    const firstEvents = [...piJsonStream()]
    firstEvents.splice(2, 0, capture({ type: "queue_update", secret: "first-secret" }, "102"))
    const secondEvents = [...piJsonStream()]
    secondEvents.splice(8, 0, capture({ type: "queue_update", secret: "second-secret" }, "108"))

    // When
    const first = runRecordedReplay({
      context: piTraceContext,
      authority,
      recording: createRecordedReplayEnvelope(authority, piTraceContext, firstEvents),
    })
    const second = runRecordedReplay({
      context: piTraceContext,
      authority,
      recording: createRecordedReplayEnvelope(authority, piTraceContext, secondEvents),
    })

    // Then
    expect(second).toMatchObject({
      classification: "success",
      log: first.classification === "success" ? first.log : undefined,
    })
    if (first.classification !== "success" || second.classification !== "success") return
    expect(second.receipt.captureDigest).not.toBe(first.receipt.captureDigest)
    expect(JSON.stringify(first)).not.toContain("secret")
  })

  it("classifies a truncated lifecycle as a malformed Pi stream", () => {
    // Given
    const captures = piJsonStream().slice(0, -1)

    // When
    const result = runRecordedReplay({
      context: piTraceContext,
      authority,
      recording: createRecordedReplayEnvelope(authority, piTraceContext, captures),
    })

    // Then
    expect(result).toMatchObject({ classification: "verifier", status: "malformed_agent_stream" })
    expect(result).not.toHaveProperty("trace")
  })

  it("rejects a duplicate terminal event before a trace is emitted", () => {
    // Given
    const captures = [...piJsonStream(), capture({ type: "agent_settled" }, "111")]

    // When
    const result = runRecordedReplay({
      context: piTraceContext,
      authority,
      recording: createRecordedReplayEnvelope(authority, piTraceContext, captures),
    })

    // Then
    expect(result).toMatchObject({ classification: "verifier", status: "malformed_agent_stream" })
    expect(result).not.toHaveProperty("trace")
  })

  it("rejects a valid capture replayed under a different run context", () => {
    // Given
    const recording = createRecordedReplayEnvelope(authority, piTraceContext, piJsonStream())
    const foreignContext = { ...piTraceContext, run_id: "run-pi-foreign" }

    // When
    const result = runRecordedReplay({ authority, context: foreignContext, recording })

    // Then
    expect(result).toEqual({
      classification: "verifier",
      status: "replay_binding_failure",
    })
  })

  it("binds replay digests to ordered events and reports freshness as unverified", () => {
    // Given
    const captures = [...piJsonStream()]
    const recording = createRecordedReplayEnvelope(authority, piTraceContext, captures)
    const reordered = [...captures]
    const first = reordered[1]
    const second = reordered[2]
    if (first === undefined || second === undefined) throw new Error("fixture requires events")
    reordered[1] = second
    reordered[2] = first

    // When
    const valid = runRecordedReplay({ authority, context: piTraceContext, recording })
    const tampered = runRecordedReplay({
      context: piTraceContext,
      authority,
      recording: { ...recording, captures: reordered },
    })

    // Then
    expect(valid).toMatchObject({
      classification: "success",
      receipt: { freshness: "recorded_replay_unverified" },
    })
    expect(tampered).toEqual({
      classification: "verifier",
      status: "replay_binding_failure",
    })
  })

  it("returns its trusted result once while rejecting copies, foreign contexts, and reuse", () => {
    // Given
    const first = replayForProvenanceTest()
    const second = replayForProvenanceTest()
    const third = replayForProvenanceTest()
    const fourth = replayForProvenanceTest()
    const fifth = replayForProvenanceTest()
    const foreignAuthority = createReplayAuthority()
    const shallowCopy = { ...second }
    if (third.classification !== "success") throw new Error("fixture replay must succeed")
    Object.assign(third.receipt, { contentDigest: "sha256:mutated" })

    // When
    const directResult = consumeRecordedReplayResult(first, piTraceContext, authority)
    const shallowCopyResult = consumeRecordedReplayResult(shallowCopy, piTraceContext, authority)
    const mutationResult = consumeRecordedReplayResult(third, piTraceContext, authority)
    const foreignContextResult = consumeRecordedReplayResult(
      fourth,
      {
        ...piTraceContext,
        run_id: "run-pi-foreign",
      },
      authority,
    )
    const firstReuseResult = consumeRecordedReplayResult(first, piTraceContext, authority)
    const foreignAuthorityResult = consumeRecordedReplayResult(
      fifth,
      piTraceContext,
      foreignAuthority,
    )

    // Then
    expect(directResult).toMatchObject({ classification: "success" })
    expect(shallowCopyResult).toBeUndefined()
    expect(mutationResult).toMatchObject({
      receipt: { contentDigest: expect.not.stringContaining("mutated") },
    })
    expect(foreignContextResult).toBeUndefined()
    expect(firstReuseResult).toBeUndefined()
    expect(foreignAuthorityResult).toBeUndefined()

    function replayForProvenanceTest() {
      return runRecordedReplay({
        authority,
        context: piTraceContext,
        recording: createRecordedReplayEnvelope(authority, piTraceContext, piJsonStream()),
      })
    }
  })

  it("rejects tampering even when an attacker recomputes the public content digest", () => {
    // Given
    const captures = [...piJsonStream()]
    const recording = createRecordedReplayEnvelope(authority, piTraceContext, captures)
    const modified = [...captures, capture({ type: "queue_update" }, "110")]
    const recomputedDigest = calculateReplayEnvelopeDigest(piTraceContext, modified)

    // When
    const result = runRecordedReplay({
      authority,
      context: piTraceContext,
      recording: { ...recording, captures: modified, capture_digest: recomputedDigest },
    })

    // Then
    expect(result).toEqual({ classification: "verifier", status: "replay_binding_failure" })
  })

  it("rejects a recording attested by a different in-memory authority", () => {
    // Given
    const foreignAuthority = createReplayAuthority()
    const recording = createRecordedReplayEnvelope(foreignAuthority, piTraceContext, piJsonStream())

    // When
    const result = runRecordedReplay({ authority, context: piTraceContext, recording })

    // Then
    expect(result).toEqual({ classification: "verifier", status: "replay_binding_failure" })
  })
})
