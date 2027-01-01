import { describe, expect, it } from "vitest"

import {
  calculateAgentRosterDigest,
  calculatePublicCaseSetDigest,
  createQuickCheckSample,
  type QuickCheckCase,
  QuickCheckSampleError,
} from "../../src/evalset/quick-check-sample.js"

const digest = (index: number) => `sha256:${index.toString(16).padStart(64, "0")}`
const publicCases = (count: number): readonly QuickCheckCase[] =>
  Array.from({ length: count }, (_, index) => ({
    case_id: `case-${index}`,
    content_digest: digest(index),
    visibility: "public" as const,
  }))
const agents = (count: number) => Array.from({ length: count }, (_, index) => `agent-${index}`)

function sample(
  cases: readonly QuickCheckCase[],
  roster: readonly string[],
  agentId: string,
  sampleSize?: number,
) {
  return createQuickCheckSample({
    cases,
    registeredPublicSetDigest: calculatePublicCaseSetDigest(cases),
    roster,
    agentId,
    ...(sampleSize === undefined ? {} : { sampleSize }),
  })
}

function refusal(run: () => unknown): QuickCheckSampleError {
  try {
    run()
  } catch (cause) {
    if (cause instanceof QuickCheckSampleError) return cause
    throw cause
  }
  throw new Error("expected a refusal")
}

/** A refusal reaches the loop, so nothing it carries may name a case. */
function expectNoCaseIds(error: QuickCheckSampleError, cases: readonly unknown[]): void {
  const text = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`
  for (const value of cases) expect(text).not.toContain((value as QuickCheckCase).case_id)
}

describe("quick check sampling", () => {
  it("gives one id the same sample whatever the input order", () => {
    const cases = publicCases(17)
    const roster = agents(4)
    const first = sample(cases, roster, "agent-2")
    expect(sample(cases, roster, "agent-2")).toEqual(first)
    expect(sample([...cases].reverse(), [...roster].reverse(), "agent-2")).toEqual(first)
    expect(first.case_ids).toHaveLength(5)
    expect(Object.isFrozen(first) && Object.isFrozen(first.case_ids)).toBe(true)
  })

  it("keeps the v1 derivation, which agents on different versions must share", () => {
    // Computed outside this code from the documented rule; a new rule needs new domain names.
    const cases = publicCases(10)
    expect(calculatePublicCaseSetDigest(cases)).toBe(
      "sha256:70a92be5260418904f1ac1abc0213832a9189d5199d4df3c29bc031f93005ec9",
    )
    const roster = agents(4)
    for (const agentId of roster)
      expect(sample(cases, roster, agentId)).toMatchObject({
        agent_roster_digest:
          "sha256:684d6ee7c22b95b724bd9666aaa850a89f72c0f30ba6d4c99c5a3929a02e98c2",
        agent_count: 4,
      })
    expect(roster.map((agentId) => sample(cases, roster, agentId).agent_slot)).toEqual([1, 3, 0, 2])
    expect(
      Object.fromEntries(
        roster.map((agentId) => [agentId, sample(cases, roster, agentId).case_ids]),
      ),
    ).toEqual({
      "agent-0": ["case-8", "case-4", "case-3"],
      "agent-1": ["case-1", "case-9", "case-7"],
      "agent-2": ["case-6", "case-5", "case-8"],
      "agent-3": ["case-0", "case-2", "case-1"],
    })
  })

  it("records which roster it used, so another roster shows", () => {
    const cases = publicCases(12)
    const roster = agents(4)
    const { agent_roster_digest: digestOf, agent_count: count } = sample(cases, roster, "agent-0")
    expect(count).toBe(4)
    // The same members are the same roster: for every agent, public set, size and listing order.
    for (const agentId of roster)
      expect(sample(cases, roster, agentId).agent_roster_digest).toBe(digestOf)
    expect(sample(publicCases(5), roster, "agent-0", 5).agent_roster_digest).toBe(digestOf)
    const listedOtherwise = ["agent-2", "agent-0", "agent-3", "agent-1"]
    expect(sample(cases, listedOtherwise, "agent-0")).toEqual(sample(cases, roster, "agent-0"))
    // Another member, one more, one fewer, or the same characters split another way.
    for (const other of [
      ["agent-0", "agent-1", "agent-2", "agent-9"],
      agents(5),
      agents(3),
      ["agent-0", "agent-1agent-2", "agent-3"],
    ]) {
      const changed = sample(cases, other, "agent-0")
      expect(changed.agent_roster_digest).not.toBe(digestOf)
      expect(changed.agent_count).toBe(other.length)
    }
    expect(refusal(() => sample(cases, [...roster, "agent-3"], "agent-0")).code).toBe(
      "INPUT_INVALID",
    )
  })

  it("gives whoever knows the roster the digest that its samples carry", () => {
    // Computed outside this code. A locale sort puts "B" last; the rule sorts by code unit.
    const roster = ["a", "B", "agent-0"]
    const known = calculateAgentRosterDigest(roster)
    expect(known).toBe("sha256:b77f2207897f853b39e013288b1fa56b17998201b2e01c83e51984dab685f5ff")
    expect(calculateAgentRosterDigest([...roster].reverse())).toBe(known)
    for (const agentId of roster)
      expect(sample(publicCases(5), roster, agentId).agent_roster_digest).toBe(known)
    for (const invalid of [[], ["a", "a"], ["a", " b"], [""]])
      expect(refusal(() => calculateAgentRosterDigest(invalid)).code).toBe("INPUT_INVALID")
  })

  it("orders the cases by the registered set, so new case content gives a new order", () => {
    const cases = publicCases(17)
    const changed = cases.map((value, index) => ({ ...value, content_digest: digest(index + 50) }))
    const before = sample(cases, ["agent-0"], "agent-0").case_ids
    const after = sample(changed, ["agent-0"], "agent-0").case_ids
    expect(after).not.toEqual(before)
    expect([...after].sort()).toEqual([...before].sort())
  })

  it("covers every public case with every roster at every sufficient size", () => {
    for (let caseCount = 1; caseCount <= 13; caseCount += 1) {
      const cases = publicCases(caseCount)
      const everyCase = cases.map(({ case_id }) => case_id).sort()
      for (let agentCount = 1; agentCount <= 16; agentCount += 1) {
        const roster = agents(agentCount)
        for (let size = Math.ceil(caseCount / agentCount); size <= caseCount; size += 1) {
          const samples = roster.map((agentId) => sample(cases, roster, agentId, size).case_ids)
          for (const caseIds of samples) {
            expect(caseIds).toHaveLength(size)
            expect(new Set(caseIds).size).toBe(size)
          }
          expect([...new Set(samples.flat())].sort()).toEqual(everyCase)
        }
      }
    }
  })

  it("leaves a gap when a roster member does not run, so coverage needs the whole roster", () => {
    const cases = publicCases(12)
    const roster = agents(4)
    const covered = new Set(
      roster.slice(1).flatMap((agentId) => sample(cases, roster, agentId).case_ids),
    )
    expect(covered.size).toBe(9)
  })

  it("refuses a sample size with which the roster cannot cover the public cases", () => {
    const cases = publicCases(10)
    expect(refusal(() => sample(cases, agents(3), "agent-0", 3)).code).toBe("SAMPLE_SIZE_INVALID")
    for (const size of [0, -1, 1.5, Number.NaN, 11])
      expect(refusal(() => sample(cases, agents(3), "agent-0", size)).code).toBe(
        "SAMPLE_SIZE_INVALID",
      )
    expect(sample(cases, agents(3), "agent-0", 4).case_ids).toHaveLength(4)
  })

  it("refuses an id outside the declared roster and an ambiguous roster", () => {
    const cases = publicCases(4)
    expect(refusal(() => sample(cases, agents(2), "agent-9")).code).toBe("AGENT_NOT_IN_ROSTER")
    for (const roster of [[], ["agent-0", "agent-0"], ["agent-0", " agent-1"], ["agent-0", ""]])
      expect(refusal(() => sample(cases, roster, "agent-0")).code).toBe("INPUT_INVALID")
  })

  it("refuses the whole request when any case is sealed, without naming the case", () => {
    const sealed: QuickCheckCase = {
      case_id: "sealed-case-name",
      content_digest: digest(99),
      visibility: "sealed",
    }
    const cases = [...publicCases(3), sealed]
    const error = refusal(() =>
      createQuickCheckSample({
        cases,
        registeredPublicSetDigest: calculatePublicCaseSetDigest(publicCases(3)),
        roster: agents(2),
        agentId: "agent-0",
      }),
    )
    expect(error.code).toBe("SEALED_CASE_REFUSED")
    expectNoCaseIds(error, cases)
  })

  it("refuses a sealed case relabelled as public, and any other change to the registered set", () => {
    const registered = publicCases(3)
    const relabelled = { ...registered[0], case_id: "sealed-1", content_digest: digest(99) }
    const changes: readonly (readonly unknown[])[] = [
      [...registered, { ...relabelled, visibility: "public" }],
      registered.slice(1),
      [{ ...registered[0], content_digest: digest(99) }, ...registered.slice(1)],
    ]
    for (const cases of changes) {
      const error = refusal(() =>
        createQuickCheckSample({
          cases: cases as readonly QuickCheckCase[],
          registeredPublicSetDigest: calculatePublicCaseSetDigest(registered),
          roster: agents(2),
          agentId: "agent-0",
        }),
      )
      expect(error.code).toBe("PUBLIC_SET_MISMATCH")
      expectNoCaseIds(error, cases)
    }
  })

  it("refuses case ids that are not well formed, which would share one hash", () => {
    const [first] = publicCases(1)
    const replacement = { ...(first as QuickCheckCase), case_id: "\ufffd" }
    const registeredPublicSetDigest = calculatePublicCaseSetDigest([replacement])
    for (const case_id of ["\ud800", "\udc00", "a\ud800b"]) {
      const cases = [{ ...replacement, case_id }]
      expect(refusal(() => calculatePublicCaseSetDigest(cases)).code).toBe("INPUT_INVALID")
      expect(
        refusal(() =>
          createQuickCheckSample({
            cases,
            registeredPublicSetDigest,
            roster: ["agent-0"],
            agentId: "agent-0",
          }),
        ).code,
      ).toBe("INPUT_INVALID")
    }
    expect(sample([replacement], ["agent-0"], "agent-0").case_ids).toEqual(["\ufffd"])
  })

  it("refuses a case with no visibility, an unknown one, a duplicate id or an empty set", () => {
    const [first] = publicCases(1)
    const { visibility: _, ...unlabelled } = first as QuickCheckCase
    for (const cases of [
      [unlabelled],
      [{ ...first, visibility: "private" }],
      [first, first],
      [first, { ...first, content_digest: digest(5) }],
      [],
    ])
      expect(
        refusal(() =>
          createQuickCheckSample({
            cases: cases as readonly QuickCheckCase[],
            registeredPublicSetDigest: digest(0),
            roster: ["agent-0"],
            agentId: "agent-0",
          }),
        ).code,
      ).toBe("INPUT_INVALID")
  })
})
