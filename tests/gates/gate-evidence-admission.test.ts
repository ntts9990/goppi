import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  calculatePublicCaseSetDigest,
  createQuickCheckSample,
} from "../../src/evalset/quick-check-sample.js"
import {
  assertGateEvidence,
  GateEvidenceAdmissionError,
  issueGateEvidenceTag,
} from "../../src/gates/gate-evidence-admission.js"
import {
  createQuickCheckResult,
  parseQuickCheckResult,
  QuickCheckResultError,
} from "../../src/gates/quick-check-result.js"

const key = new Uint8Array(32).fill(7)
const cases = ["a", "b", "c"].map((case_id) => ({
  case_id,
  content_digest: calculateLengthPrefixedSha256([case_id]),
  visibility: "public" as const,
}))
const sample = createQuickCheckSample({
  cases,
  registeredPublicSetDigest: calculatePublicCaseSetDigest(cases),
  roster: ["agent-0"],
  agentId: "agent-0",
})
const outcomes = sample.case_ids.map((case_id) => ({ case_id, outcome: "pass" as const }))
const quickCheck = createQuickCheckResult({ sample, outcomes })
/** Computes the digest again, as anyone can without a key, so only the shape can refuse a record. */
const reseal = (changed: Readonly<Record<string, unknown>>) => ({
  ...changed,
  content_digest: calculateLengthPrefixedSha256([
    "goppi:quick-check-result:v1",
    canonicalJson(changed),
  ]),
})
/** Stands in for the gate's own record, whose schema this module does not know. */
const gateEvidence = { schema: "synthetic.gate_evidence", observed: { pass: 3, fail: 0 } }

function code(run: () => unknown): string {
  try {
    run()
  } catch (cause) {
    if (cause instanceof GateEvidenceAdmissionError || cause instanceof QuickCheckResultError)
      return cause.code
    throw cause
  }
  return "accepted"
}

describe("quick check result", () => {
  it("says in the record that it is not approval evidence", () => {
    expect(quickCheck).toMatchObject({
      schema: "goppi.quick_check_result.v1",
      approval_evidence: false,
      agent_id: "agent-0",
    })
    expect(parseQuickCheckResult(JSON.parse(JSON.stringify(quickCheck)))).toEqual(quickCheck)
  })

  it("shows the roster of its sample, so results with different rosters differ", () => {
    expect(quickCheck).toMatchObject({
      agent_roster_digest: sample.agent_roster_digest,
      agent_count: 1,
      agent_slot: 0,
    })
    // An agent alone in its roster checks every case, with a second name beside it or not.
    const other = createQuickCheckSample({
      cases,
      registeredPublicSetDigest: calculatePublicCaseSetDigest(cases),
      roster: ["agent-0", "chosen"],
      agentId: "agent-0",
      sampleSize: cases.length,
    })
    const result = createQuickCheckResult({
      sample: other,
      outcomes: other.case_ids.map((case_id) => ({ case_id, outcome: "pass" as const })),
    })
    expect(result.agent_id).toBe(quickCheck.agent_id)
    expect(result.public_set_digest).toBe(quickCheck.public_set_digest)
    expect(result.agent_roster_digest).not.toBe(quickCheck.agent_roster_digest)
    expect(result.agent_count).toBe(2)
  })

  it("keeps the slot that the sample gave each agent", () => {
    const roster = ["agent-0", "agent-1", "agent-2"]
    const slots = roster.map((agentId) => {
      const own = createQuickCheckSample({
        cases,
        registeredPublicSetDigest: calculatePublicCaseSetDigest(cases),
        roster,
        agentId,
      })
      const result = createQuickCheckResult({
        sample: own,
        outcomes: own.case_ids.map((case_id) => ({ case_id, outcome: "unknown" as const })),
      })
      expect(parseQuickCheckResult(result)).toEqual(result)
      expect(result.agent_slot).toBe(own.agent_slot)
      return result.agent_slot
    })
    expect(slots.sort()).toEqual([0, 1, 2])
  })

  it("needs exactly one outcome for each sampled case", () => {
    for (const wrong of [
      outcomes.slice(1),
      [...outcomes, { case_id: "sealed", outcome: "pass" as const }],
      [...outcomes.slice(1), outcomes[1] ?? { case_id: "x", outcome: "pass" as const }],
    ])
      expect(code(() => createQuickCheckResult({ sample, outcomes: wrong }))).toBe(
        "OUTCOMES_DO_NOT_MATCH_SAMPLE",
      )
  })

  it("does not parse with its marker removed, altered or its content changed", () => {
    const { approval_evidence: _, ...unmarked } = quickCheck
    for (const altered of [
      unmarked,
      { ...quickCheck, approval_evidence: true },
      { ...quickCheck, agent_id: "agent-1" },
      { ...quickCheck, agent_roster_digest: quickCheck.public_set_digest },
      { ...quickCheck, agent_count: 2 },
      { ...quickCheck, extra: 1 },
    ])
      expect(code(() => parseQuickCheckResult(altered))).toBe("RESULT_INVALID")
  })

  it("does not parse with another marker, even with its digest computed again", () => {
    const { content_digest: digest, ...payload } = quickCheck
    // The digest needs no key: the same steps give the genuine record its own digest.
    expect(reseal(payload).content_digest).toBe(digest)
    for (const marker of [true, null, "false", 0])
      expect(
        code(() => parseQuickCheckResult(reseal({ ...payload, approval_evidence: marker }))),
      ).toBe("RESULT_INVALID")
  })

  it("refuses a roster or slot that no sample has, even with its digest computed again", () => {
    const { content_digest: _digest, ...payload } = quickCheck
    const pair = { ...payload, agent_count: 2, agent_slot: 1 }
    expect(code(() => parseQuickCheckResult(reseal(pair)))).toBe("accepted")
    const { agent_count: _count, ...withoutCount } = pair
    const { agent_slot: _slot, ...withoutSlot } = pair
    const { agent_roster_digest: _roster, ...withoutRoster } = pair
    for (const invalid of [
      { ...pair, agent_count: 0 },
      { ...pair, agent_count: 0, agent_slot: 0 },
      { ...pair, agent_count: 1.5 },
      { ...pair, agent_count: 1.5, agent_slot: 0 },
      withoutCount,
      { ...pair, agent_slot: -1 },
      { ...pair, agent_slot: 1.5 },
      { ...pair, agent_slot: 2 },
      withoutSlot,
      { ...pair, agent_roster_digest: "not a digest" },
      withoutRoster,
    ])
      expect(code(() => parseQuickCheckResult(reseal(invalid)))).toBe("RESULT_INVALID")
    // The same rule holds when a result is made from a sample that was written by hand.
    for (const changed of [{ agent_slot: 1 }, { agent_slot: -1 }, { agent_count: 0 }])
      expect(
        code(() => createQuickCheckResult({ sample: { ...sample, ...changed }, outcomes })),
      ).toBe("RESULT_INVALID")
  })
})

describe("gate evidence admission", () => {
  it("accepts the exact record the evaluator tagged", () => {
    const tag = issueGateEvidenceTag(gateEvidence, key)
    expect(code(() => assertGateEvidence(gateEvidence, tag, key))).toBe("accepted")
    expect(code(() => assertGateEvidence(JSON.parse(JSON.stringify(gateEvidence)), tag, key))).toBe(
      "accepted",
    )
  })

  it("returns the record it checked, not the object it was given", () => {
    const tag = issueGateEvidenceTag(gateEvidence, key)
    expect(assertGateEvidence(gateEvidence, tag, key)).toEqual(gateEvidence)
    let reads = 0
    const shifting = {
      schema: gateEvidence.schema,
      get observed() {
        reads += 1
        return reads === 1 ? gateEvidence.observed : { pass: 999, fail: 0 }
      },
    }
    const checked = assertGateEvidence(shifting, tag, key)
    expect(shifting.observed).toEqual({ pass: 999, fail: 0 })
    expect(checked).toEqual(gateEvidence)
  })

  it("returns a record that nobody can change, at any depth", () => {
    const evidence = { ...gateEvidence, runs: [{ outcome: { pass: true } }] }
    const checked = assertGateEvidence(evidence, issueGateEvidenceTag(evidence, key), key)
    expect(() => Object.assign(checked as object, { schema: "changed" })).toThrow(TypeError)
    const { runs } = checked as typeof evidence
    expect(() => runs.push({ outcome: { pass: false } })).toThrow(TypeError)
    expect(() => Object.assign(runs[0]?.outcome ?? {}, { pass: false })).toThrow(TypeError)
    expect(checked).toEqual(evidence)
    expect(Object.isFrozen(evidence)).toBe(false)
  })

  it("refuses a quick check as evidence, whole or nested, even from the key holder", () => {
    const tag = issueGateEvidenceTag(gateEvidence, key)
    for (const value of [quickCheck, { ...gateEvidence, nested: [{ quickCheck }] }]) {
      expect(code(() => issueGateEvidenceTag(value, key))).toBe("QUICK_CHECK_NOT_EVIDENCE")
      expect(code(() => assertGateEvidence(value, tag, key))).toBe("QUICK_CHECK_NOT_EVIDENCE")
    }
  })

  it("refuses a quick check whose marker or schema was removed or altered", () => {
    const { approval_evidence: _marker, ...unmarked } = quickCheck
    const { schema: _schema, ...unnamed } = quickCheck
    const { approval_evidence: _both, ...stripped } = unnamed
    const borrowed = issueGateEvidenceTag(gateEvidence, key)
    for (const recognizable of [unmarked, unnamed, { ...quickCheck, approval_evidence: true }])
      expect(code(() => assertGateEvidence(recognizable, borrowed, key))).toBe(
        "QUICK_CHECK_NOT_EVIDENCE",
      )
    // Nothing is left to recognize, so what refuses these is the tag they cannot have.
    for (const disguised of [
      stripped,
      { ...stripped, schema: gateEvidence.schema },
      { ...stripped, schema: gateEvidence.schema, approval_evidence: true },
    ])
      for (const tag of [
        borrowed,
        undefined,
        null,
        "",
        quickCheck.content_digest,
        issueGateEvidenceTag(disguised, new Uint8Array(32).fill(8)),
      ])
        expect(code(() => assertGateEvidence(disguised, tag, key))).toBe("EVIDENCE_UNAUTHENTICATED")
  })

  it("refuses changed evidence, values with no canonical form and a key of the wrong size", () => {
    const tag = issueGateEvidenceTag(gateEvidence, key)
    expect(
      code(() => assertGateEvidence({ ...gateEvidence, observed: { pass: 4, fail: 0 } }, tag, key)),
    ).toBe("EVIDENCE_UNAUTHENTICATED")
    for (const value of [undefined, { at: new Date(0) }, { rate: Number.NaN }])
      expect(code(() => assertGateEvidence(value, tag, key))).toBe("EVIDENCE_INVALID")
    for (const wrongKey of [new Uint8Array(0), new Uint8Array(31)]) {
      expect(code(() => issueGateEvidenceTag(gateEvidence, wrongKey))).toBe("KEY_INVALID")
      expect(code(() => assertGateEvidence(gateEvidence, tag, wrongKey))).toBe("KEY_INVALID")
    }
  })
})
