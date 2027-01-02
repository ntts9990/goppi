import { describe, expect, it } from "vitest"

import {
  classifyStage,
  STAGED_JOURNAL_MAX_EVENTS,
  STAGED_REVIEW_SEQUENCE,
  type StageRules,
  type StageSequenceRow,
  stagedStageEventSpan,
  stagedStageGateSequence,
  stageEffectRead,
  stageStatistics,
  unreachableEffect,
} from "../../../src/application/offline-assessment/external-run/staged-rules.js"
import { sealGateClaimPolicy } from "../../../src/evidence/gate-claim-policy.js"

const STAGES = ["same_batch", "held_in", "held_out"] as const
const READS = ["pass", "warn", "fail", "not_measured"] as const
const CLAIMS = ["external_conditions", "external_controls", "external_paired_effect"] as const

/** Each resample takes the next cases in order, so an interval is easy to read. */
function rules(count: number, change: Partial<StageRules["statistics_policy"]> = {}): StageRules {
  return {
    stage: "same_batch",
    split: "explore",
    case_ids: Array.from({ length: count }, (_, index) => `case-${String(index).padStart(2, "0")}`),
    repeats: 1,
    verifier_profile: "goppi_exact_match_v1",
    invariant_expected: null,
    invariant_mismatch: "exclude",
    minimum_meaningful_improvement: 0.1,
    statistics_policy: {
      schema: "goppi_eosa.paired_binary_common_policy.v1",
      method: "paired_case_mean_percentile_sign_flip.v1",
      alpha: 0.05,
      case_order: "utf8_bytewise_ascending",
      independent_units: true,
      sign_flip_invariance: true,
      fixed_sample: true,
      pre_outcome_uniform_sampling: true,
      bootstrap_replicates: 64,
      bootstrap_indices: Array.from({ length: 64 }, (_, row) =>
        Array.from({ length: count }, (_, column) => (row + column) % count),
      ),
      max_work: 100_000,
      ...change,
    },
  }
}
/** The read when the first `improved` cases go from fail to pass and the others do not change. */
function read(plan: StageRules, improved: number) {
  const statistics = stageStatistics(plan, (caseId) => ({
    baseline: { status: "observed", value: 0 },
    candidate: { status: "observed", value: plan.case_ids.indexOf(caseId) < improved ? 1 : 0 },
  }))
  return { read: stageEffectRead(plan, statistics), statistics }
}

describe("the effect rule of an external stage", () => {
  it("accepts a p-value equal to alpha, and calls a smaller alpha unreachable", () => {
    const equal = rules(6, { alpha: 0.03125 })
    expect(read(equal, 6)).toMatchObject({
      read: "pass",
      statistics: { test: { p_value: 0.03125 } },
    })
    expect(unreachableEffect(equal)).toBeNull()
    expect(read(equal, 0).read).toBe("fail")

    const below = rules(6, { alpha: 0.031249999999999997 })
    expect(unreachableEffect(below)).toMatchObject({ planned_cases: 6, smallest_p_value: 0.03125 })
    expect(read(below, 6).read).toBe("not_measured")
  })

  it("needs an effect of at least the declared improvement", () => {
    // Six of eight cases: the effect is 0.75, and the p-value is 2 / 2^6.
    const plan = { ...rules(8), minimum_meaningful_improvement: 0.75 }
    expect(read(plan, 6)).toMatchObject({
      read: "pass",
      statistics: { effect: 0.75, test: { p_value: 0.03125 } },
    })
    expect(read({ ...plan, minimum_meaningful_improvement: 0.7500001 }, 6).read).toBe("fail")
  })

  it("needs an interval above zero", () => {
    // Four of 64 resamples take only the case that did not change, so the lower bound is zero.
    const bootstrap_indices = Array.from({ length: 64 }, (_, row) =>
      Array.from({ length: 8 }, (_, column) => (row < 4 ? 7 : column)),
    )
    const { read: zero, statistics } = read(rules(8, { bootstrap_indices }), 6)
    expect(statistics).toMatchObject({ effect: 0.75, interval: { low: 0 } })
    expect(statistics.test?.p_value).toBeLessThanOrEqual(0.05)
    expect(zero).toBe("fail")
    expect(read(rules(8), 6).read).toBe("pass")
  })

  it("gives no unreachable plan for an operator verifier, a missing assumption or one case", () => {
    expect(unreachableEffect(rules(5))).not.toBeNull()
    for (const plan of [
      { ...rules(5), verifier_profile: "operator_json_stdio_v1" as const },
      rules(5, { fixed_sample: false }),
      rules(1),
    ]) {
      expect(unreachableEffect(plan)).toBeNull()
      expect(read(plan, plan.case_ids.length).read).toBe("not_measured")
    }
  })
})

describe("the gate rule of an external stage", () => {
  // Every set of reads and claim effects, so no input can give `confirmed`.
  const sets = <T>(values: readonly T[]) =>
    values.flatMap((a) => values.flatMap((b) => values.map((c) => [a, b, c] as const)))
  const effects = sets(["disqualifying", "validity"] as const)

  it.each(STAGES)("follows the signals of %s and never confirms", (stage) => {
    let count = 0
    for (const effect of effects) {
      const policy = sealGateClaimPolicy({
        schema: "goppi.gate_claim_policy.v1",
        required_claims: Object.fromEntries(
          STAGES.map((name) => [
            name,
            CLAIMS.map((claim_id, index) => ({ claim_id, effect: effect[index] })),
          ]),
        ),
      })
      for (const reads of sets(READS)) {
        const result = classifyStage(policy, stage, {
          signals: CLAIMS.map((claim_id, index) => ({
            kind: "reliability" as const,
            claim_id,
            read: reads[index] ?? "fail",
            method: "test.v1",
            score: 0,
          })),
          hard_failures: [],
        })
        const rejected = reads.some(
          (item, index) => item === "fail" && effect[index] === "disqualifying",
        )
        const allPass = reads.every((item) => item === "pass")
        const passed = stage === "held_out" ? "indeterminate" : "screened"
        const label = JSON.stringify([effect, reads])
        expect(result.classification, label).toBe(
          rejected ? "rejected" : allPass ? passed : "indeterminate",
        )
        expect(result.reason_codes.includes("external_origin_unverified"), label).toBe(
          allPass && stage === "held_out",
        )
        expect(result.reason_codes, label).not.toContain("stage_confirmed")
        count += 1
      }
    }
    expect(count).toBe(8 * 64)
  })
})

describe("the event sequence rule of an external stage", () => {
  const row = (
    reservation_count: number,
    attachment_sequence: number | null,
    grade_sequence: number | null,
  ): StageSequenceRow => ({ reservation_count, attachment_sequence, grade_sequence })

  /**
   * Independent constructive EDF placement + contiguous journal replay oracle (1..N <= 2000,
   * strictly 7 event kinds: review, reserve, attach, grade, close, evidence, gate).
   */
  function constructiveJournalOracle(stages: readonly (readonly StageSequenceRow[])[]) {
    type Event =
      | { kind: "review" }
      | { kind: "reserve" | "attach" | "grade"; stage: number; rowIndex: number }
      | { kind: "close" | "evidence" | "gate"; stage: number }
    const journal = new Map<number, Event>([[1, { kind: "review" }]])
    let boundary = 1
    for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
      const rows = stages[stageIndex] ?? []
      let totalReserves = 0
      let attachedCount = 0
      for (const item of rows) {
        if (!Number.isSafeInteger(item.reservation_count) || item.reservation_count < 0) return null
        totalReserves += item.reservation_count
        if (item.attachment_sequence === null && item.grade_sequence === null) continue
        if (
          item.attachment_sequence === null ||
          item.grade_sequence === null ||
          !Number.isSafeInteger(item.attachment_sequence) ||
          !Number.isSafeInteger(item.grade_sequence) ||
          item.reservation_count < 1 ||
          item.grade_sequence <= item.attachment_sequence
        )
          return null
        attachedCount += 1
      }
      const start = boundary + 1
      const end = boundary + totalReserves + attachedCount * 2
      if (!Number.isSafeInteger(end + 3) || end + 3 > STAGED_JOURNAL_MAX_EVENTS) return null
      for (const [rowIndex, item] of rows.entries()) {
        if (item.attachment_sequence === null || item.grade_sequence === null) continue
        if (
          item.attachment_sequence < start ||
          item.attachment_sequence > end ||
          item.grade_sequence < start ||
          item.grade_sequence > end ||
          journal.has(item.attachment_sequence) ||
          journal.has(item.grade_sequence)
        )
          return null
        journal.set(item.attachment_sequence, { kind: "attach", stage: stageIndex, rowIndex })
        journal.set(item.grade_sequence, { kind: "grade", stage: stageIndex, rowIndex })
      }
      const free: number[] = []
      for (let seq = start; seq <= end; seq += 1) {
        if (!journal.has(seq)) free.push(seq)
      }
      if (free.length !== totalReserves) return null
      const jobs: { deadline: number; rowIndex: number }[] = []
      for (const [rowIndex, item] of rows.entries()) {
        const deadline = item.attachment_sequence ?? end + 1
        for (let count = 0; count < item.reservation_count; count += 1) {
          jobs.push({ deadline, rowIndex })
        }
      }
      jobs.sort((a, b) => a.deadline - b.deadline)
      for (const [index, job] of jobs.entries()) {
        const pos = free[index]
        if (pos === undefined || pos >= job.deadline) return null
        journal.set(pos, { kind: "reserve", stage: stageIndex, rowIndex: job.rowIndex })
      }
      journal.set(end + 1, { kind: "close", stage: stageIndex })
      journal.set(end + 2, { kind: "evidence", stage: stageIndex })
      journal.set(end + 3, { kind: "gate", stage: stageIndex })
      boundary = end + 3
    }
    // Replay the constructed journal 1..boundary under staged.ts rules.
    const reserves = new Map<string, number>()
    const attached = new Set<string>()
    const graded = new Set<string>()
    const closed = new Set<number>()
    const evidence = new Set<number>()
    const gated = new Set<number>()
    for (let seq = 1; seq <= boundary; seq += 1) {
      const event = journal.get(seq)
      if (event === undefined) return null
      if (seq === 1) {
        if (event.kind !== "review") return null
        continue
      }
      if (event.kind === "review") return null
      if (event.stage > 0 && !gated.has(event.stage - 1)) return null
      if (event.kind === "reserve" || event.kind === "attach" || event.kind === "grade") {
        if (closed.has(event.stage)) return null
        const key = `${event.stage}:${event.rowIndex}`
        if (event.kind === "reserve") {
          if (attached.has(key)) return null
          reserves.set(key, (reserves.get(key) ?? 0) + 1)
        } else if (event.kind === "attach") {
          if (attached.has(key) || (reserves.get(key) ?? 0) < 1) return null
          attached.add(key)
        } else {
          if (!attached.has(key) || graded.has(key)) return null
          graded.add(key)
        }
      } else if (event.kind === "close") {
        if (closed.has(event.stage)) return null
        closed.add(event.stage)
      } else if (event.kind === "evidence") {
        if (!closed.has(event.stage) || evidence.has(event.stage)) return null
        evidence.add(event.stage)
      } else {
        if (!evidence.has(event.stage) || gated.has(event.stage)) return null
        gated.add(event.stage)
      }
    }
    return boundary
  }

  it("requires room for review and every reservation before the first attachment", () => {
    expect(stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, [row(1, 1, 2)])).toBeNull()
    expect(stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, [row(1, 2, 3)])).toBeNull()
    expect(stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, [row(1, 3, 4)])).toBe(7)
    expect(stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, [row(2, 3, 4)])).toBeNull()
    expect(stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, [row(2, 4, 5)])).toBe(8)
  })

  it("requires close, evidence, gate, and reservation slots between stages", () => {
    const firstStage = Array.from({ length: 6 }, (_, i) => row(1, 3 + i * 2, 14 + i))
    const firstGate = stagedStageGateSequence(STAGED_REVIEW_SEQUENCE, firstStage)
    expect(firstGate).toBe(22)
    for (const firstAttach of [20, 21, 22, 23]) {
      expect(
        stagedStageGateSequence(firstGate ?? 0, [row(1, firstAttach, firstAttach + 1)]),
      ).toBeNull()
    }
    expect(stagedStageGateSequence(firstGate ?? 0, [row(1, 24, 25)])).toBe(28)
    expect(stagedStageGateSequence(firstGate ?? 0, [row(2, 24, 25)])).toBeNull()
    expect(stagedStageGateSequence(firstGate ?? 0, [row(2, 25, 26)])).toBe(29)
  })

  it("handles valid interleaving and rejects packed reservations or phantom gaps", () => {
    // Reserve-all then attach-all: review=1, res=2,3, att=4,5, grd=6,7, close=8, ev=9, gate=10.
    expect(stagedStageGateSequence(1, [row(1, 4, 6), row(1, 5, 7)])).toBe(10)
    // No slot for the second reservation when attachments are 3 and 4.
    expect(stagedStageGateSequence(1, [row(1, 3, 5), row(1, 4, 6)])).toBeNull()
    // Grade interleaved before next attachment: slot 1 needs a reserve between 4 and its attach.
    expect(stagedStageGateSequence(1, [row(1, 3, 4), row(1, 5, 6)])).toBeNull()
    expect(stagedStageGateSequence(1, [row(1, 3, 4), row(1, 6, 7)])).toBe(10)
    // Hall retry prefix violation: r1=1 (3,4), r2=2 (6,7) leaves only seq 2,5 free for 3 reserves.
    expect(stagedStageGateSequence(1, [row(1, 3, 4), row(2, 6, 7)])).toBeNull()
    expect(stagedStageGateSequence(1, [row(1, 3, 4), row(2, 7, 8)])).toBe(11)
    // Phantom gaps beyond stage capacity or above the journal limit are rejected.
    expect(stagedStageGateSequence(1, [row(1, 10, 20), row(1, 30, 40)])).toBeNull()
    expect(stagedStageGateSequence(1, [row(1, 3, 6), row(1, 5, 500)])).toBeNull()
    expect(stagedStageGateSequence(1, [row(1, 100_000, 100_001)])).toBeNull()
    expect(
      stagedStageGateSequence(1, [
        row(1, Number.MAX_SAFE_INTEGER - 20, Number.MAX_SAFE_INTEGER - 19),
      ]),
    ).toBeNull()
    // Duplicate or inverted sequences are rejected.
    expect(stagedStageGateSequence(1, [row(1, 3, 5), row(1, 5, 7)])).toBeNull()
    expect(stagedStageGateSequence(1, [row(1, 4, 4)])).toBeNull()
  })

  it("accounts for unattached, abandoned, journal-limit, and size-limit reservations", () => {
    expect(stagedStageGateSequence(1, [row(0, null, null), row(0, null, null)])).toBe(4)
    // One attached slot (r=1) + abandoned slot (r=2) occupies [2..6], gate=9.
    expect(stagedStageGateSequence(1, [row(1, 3, 4), row(2, null, null)])).toBe(9)
    expect(stagedStageGateSequence(1, [row(1, 5, 6), row(2, null, null)])).toBe(9)
    expect(stagedStageGateSequence(1, [row(1, 3, 6), row(2, null, null)])).toBe(9)
    expect(stagedStageGateSequence(1, [row(1, 6, 7), row(2, null, null)])).toBeNull()
    // Journal max-event boundary (STAGED_JOURNAL_MAX_EVENTS = 2000).
    expect(stagedStageEventSpan(STAGED_JOURNAL_MAX_EVENTS - 3, 0, 0)).toEqual({
      lastSlotSequence: STAGED_JOURNAL_MAX_EVENTS - 3,
      gateSequence: STAGED_JOURNAL_MAX_EVENTS,
    })
    expect(stagedStageEventSpan(STAGED_JOURNAL_MAX_EVENTS - 2, 0, 0)).toBeNull()
    // Size-limit 3-stage plan: 80 slots * 4 reserves per stage => 484 -> 967 -> 1450 <= 2000.
    const makeMaxStage = (boundary: number, shift = 0) =>
      Array.from({ length: 80 }, (_, i) =>
        row(4, boundary + 4 * 80 + i + 1 + shift, boundary + 5 * 80 + i + 1 + shift),
      )
    const gate0 = stagedStageGateSequence(1, makeMaxStage(1))
    expect(gate0).toBe(484)
    const gate1 = stagedStageGateSequence(gate0 ?? 0, makeMaxStage(484))
    expect(gate1).toBe(967)
    expect(stagedStageGateSequence(gate1 ?? 0, makeMaxStage(967))).toBe(1450)
    expect(stagedStageGateSequence(1, makeMaxStage(1, -1))).toBeNull()
    expect(stagedStageGateSequence(1, makeMaxStage(1, 1))).toBeNull()
  })

  it("matches an independent constructive EDF journal oracle across 2,000 randomized trials", () => {
    let seed = 0x541beef
    const rand = () => {
      seed |= 0
      seed = (seed + 0x6d2b79f5) | 0
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
    const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))

    let mismatches = 0
    for (let trial = 0; trial < 2000; trial += 1) {
      const numStages = randInt(1, 3)
      const stages: StageSequenceRow[][] = []
      let cursor = 1
      for (let stageIndex = 0; stageIndex < numStages; stageIndex += 1) {
        const count = randInt(1, 8)
        const mode = trial % 5
        const rows: StageSequenceRow[] = []
        if (mode === 0) {
          const meta = Array.from({ length: count }, () => ({
            reserves: randInt(1, 4),
            attached: stageIndex < numStages - 1 ? true : rand() < 0.85,
          }))
          const remRes = meta.map((item) => item.reserves)
          const attDone = meta.map(() => false)
          const grdDone = meta.map(() => false)
          const attSeq = meta.map(() => null as number | null)
          const grdSeq = meta.map(() => null as number | null)
          while (true) {
            const choices: { kind: "r" | "a" | "g"; index: number }[] = []
            for (let i = 0; i < count; i += 1) {
              if ((remRes[i] ?? 0) > 0) choices.push({ kind: "r", index: i })
              else if (meta[i]?.attached && !attDone[i]) choices.push({ kind: "a", index: i })
              else if (attDone[i] && !grdDone[i]) choices.push({ kind: "g", index: i })
            }
            if (choices.length === 0) break
            const pick = choices[randInt(0, choices.length - 1)]
            if (pick === undefined) break
            cursor += 1
            if (pick.kind === "r") remRes[pick.index] = (remRes[pick.index] ?? 0) - 1
            else if (pick.kind === "a") {
              attDone[pick.index] = true
              attSeq[pick.index] = cursor
            } else {
              grdDone[pick.index] = true
              grdSeq[pick.index] = cursor
            }
          }
          for (let i = 0; i < count; i += 1) {
            rows.push(row(meta[i]?.reserves ?? 1, attSeq[i] ?? null, grdSeq[i] ?? null))
          }
          cursor += 3
        } else {
          for (let i = 0; i < count; i += 1) {
            const reserves = mode === 3 && rand() < 0.35 ? 0 : randInt(1, 3)
            if (reserves === 0 || (mode === 3 && rand() < 0.35)) {
              rows.push(row(reserves, null, null))
            } else {
              const gap = mode === 2 ? randInt(1, 10) : mode === 1 ? randInt(0, 2) : randInt(0, 5)
              const attach = cursor + gap
              const grade = attach + randInt(1, 4)
              rows.push(row(reserves, attach, grade))
              cursor = Math.max(cursor, grade)
            }
          }
          cursor += mode === 1 ? randInt(0, 3) : randInt(3, 8)
        }
        stages.push(rows)
      }
      let actual: number | null = STAGED_REVIEW_SEQUENCE
      for (const stageRows of stages) {
        actual = stagedStageGateSequence(actual, stageRows)
        if (actual === null) break
      }
      const expected = constructiveJournalOracle(stages)
      if (actual !== expected) mismatches += 1
    }
    expect(mismatches).toBe(0)
  })
})
