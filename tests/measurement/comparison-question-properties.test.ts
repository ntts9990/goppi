import { describe, expect, it } from "vitest"

import { answerComparisonQuestion } from "../../src/measurement/comparison-question.js"
import { groupedWork, one, type Row, two, type Work, work } from "./comparison-question-fixtures.js"

const BLANK = "abstained"
const PAIRS = ["pass", "fail", "agent_timeout", BLANK].flatMap((baseline) =>
  ["pass", "fail", BLANK].map((candidate) => [baseline, candidate] as const),
)
const GOOD = ["better", "not_worse"]

/** The number of cases for each pair of PAIRS. */
type Counts = readonly number[]

function everyCount(cases: number, kinds = PAIRS.length): Counts[] {
  if (kinds === 1) return [[cases]]
  return Array.from({ length: cases + 1 }, (_, first) => first).flatMap((first) =>
    everyCount(cases - first, kinds - 1).map((rest) => [first, ...rest]),
  )
}

function rowsOf(counts: Counts): Row[] {
  return PAIRS.flatMap(([baseline, candidate], index): Row[] => {
    const count = counts[index] ?? 0
    return count === 0 ? [] : [[baseline, candidate, count]]
  })
}

/** The counts with one blank in the place of one recorded outcome. */
function withOneMoreBlank(counts: Counts): Counts[] {
  return PAIRS.flatMap(([baseline, candidate], from) => {
    if (counts[from] === 0) return []
    const targets = [
      ...(baseline === BLANK ? [] : [[BLANK, candidate]]),
      ...(candidate === BLANK ? [] : [[baseline, BLANK]]),
    ]
    return targets.map(([left, right]) => {
      const to = PAIRS.findIndex((pair) => pair[0] === left && pair[1] === right)
      return counts.map((count, index) => count - Number(index === from) + Number(index === to))
    })
  })
}

function resultOf(record: unknown): string {
  const answer = answerComparisonQuestion(record)
  return answer.kind === "refused" ? answer.code : answer.result
}

/** The same numbers in each run (mulberry32). */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below)
  }
}
const pick = <Value>(random: (below: number) => number, values: readonly Value[]): Value =>
  values[random(values.length)] as Value

/** One pair is usual in most stages, so that each result occurs. */
function randomRows(random: (below: number) => number, cases: number): Counts {
  const usual = pick(random, [0, 0, 3, 6, random(PAIRS.length)])
  const counts = PAIRS.map(() => 0)
  const changed = random(cases + 1)
  for (let index = 0; index < cases; index += 1) {
    const pair = index < changed ? random(PAIRS.length) : usual
    counts[pair] = (counts[pair] ?? 0) + 1
  }
  return counts
}

/** Most groups have one usual pair, so that groups also give each result. */
function randomGroups(random: (below: number) => number): Counts[] {
  const usual = random(PAIRS.length)
  const share = random(4)
  return Array.from({ length: 15 + random(15) }, () => {
    const cases = 1 + random(3)
    return random(10) < share
      ? randomRows(random, cases)
      : PAIRS.map((_, pair) => (pair === usual ? cases : 0))
  })
}

describe("a blank in the place of an outcome", () => {
  const settings = [
    { name: "improvement", make: one.improvement, change: { improvement_threshold: "0" } },
    {
      name: "improvement without the mixed order",
      make: one.improvement,
      change: { improvement_threshold: "0", mixed_order_kept: false, minimum_pairs: 3 },
    },
    {
      name: "improvement that refuses a blank",
      make: one.improvement,
      change: { improvement_threshold: "0", missing_outcomes: "refuse" },
    },
    {
      name: "non_regression",
      make: one.nonRegression,
      change: { improvement_threshold: "0" },
    },
    {
      name: "non_regression with a margin of 0",
      make: one.nonRegression,
      change: { improvement_threshold: "0", margin: "0" },
    },
  ] as const

  it.each(settings)("is never better for each result of 5 cases: $name", ({ make, change }) => {
    const all = everyCount(5)
    expect(all).toHaveLength(4368)
    const results = new Map(
      all.map((counts) => [counts.join(), resultOf(make(rowsOf(counts), change))]),
    )
    const broken: string[] = []
    for (const counts of all) {
      const recorded = results.get(counts.join()) ?? ""
      for (const other of withOneMoreBlank(counts)) {
        const withBlank = results.get(other.join()) ?? ""
        if (GOOD.includes(withBlank) && withBlank !== recorded) broken.push(`${counts} ${other}`)
        // A confirmed decline is true for each value of the blank.
        if (withBlank === "worse" && recorded !== "worse") broken.push(`${counts} ${other}`)
      }
    }
    expect(broken).toEqual([])
    expect(new Set(results.values()).size).toBeGreaterThan(2)
  })

  it("is never better in each of two stages", () => {
    const random = randomNumbers(1)
    const seen = new Set<string>()
    const broken: unknown[] = []
    for (let index = 0; index < 4000; index += 1) {
      const make = pick(random, [two.improvement, two.nonRegression])
      const change = {
        missing_outcomes: pick(random, ["count_against_candidate", "refuse"]),
        mixed_order_kept: pick(random, [true, false, null]),
      }
      const stages = [randomRows(random, 6 + random(20)), randomRows(random, 6 + random(20))]
      const changed = random(2)
      const others = withOneMoreBlank(stages[changed] ?? [])
      const after = stages.map((counts, stage) =>
        stage === changed ? pick(random, others) : counts,
      )
      const [before, blank] = [stages, after].map(([heldIn = [], heldOut = []]) =>
        // The mark is the calculated one: the wrong one gives a refusal.
        [true, false]
          .map((mark) =>
            resultOf(make({ done: rowsOf(heldIn), mark }, { done: rowsOf(heldOut) }, change)),
          )
          .find((result) => result !== "SCREEN_DOES_NOT_AGREE"),
      )
      seen.add(String(before))
      const isGood = GOOD.includes(String(blank)) && before !== blank
      if (isGood || (blank === "worse" && before !== "worse")) broken.push([stages, after])
    }
    expect(broken).toEqual([])
    expect([...seen].sort()).toEqual([
      "better",
      "inconclusive",
      "not_available",
      "not_worse",
      "unchanged",
      "worse",
    ])
  })

  it("is never better in groups", () => {
    const random = randomNumbers(4)
    const seen = new Set<string>()
    const broken: unknown[] = []
    for (let index = 0; index < 1500; index += 1) {
      const make = pick(random, [one.improvement, one.nonRegression])
      const change = {
        has_groups: true,
        improvement_threshold: "0",
        missing_outcomes: pick(random, ["count_against_candidate", "refuse"]),
        mixed_order_kept: pick(random, [true, false]),
      }
      const groups = randomGroups(random)
      const changed = random(groups.length)
      const others = withOneMoreBlank(groups[changed] ?? [])
      if (others.length === 0) continue
      const after = groups.map((counts, group) =>
        group === changed ? pick(random, others) : counts,
      )
      const [before, blank] = [groups, after].map((counts) =>
        resultOf(make(groupedWork(counts.map(rowsOf)), change)),
      )
      seen.add(String(before))
      const isGood = GOOD.includes(String(blank)) && before !== blank
      if (isGood || (blank === "worse" && before !== "worse")) broken.push([groups, after])
    }
    expect(broken).toEqual([])
    for (const result of ["better", "not_worse", "worse"]) expect(seen).toContain(result)
  })
})

describe("the order of the cases", () => {
  it("has no effect on the answer", () => {
    const random = randomNumbers(2)
    const seen = new Set<string>()
    const shuffled = <Value>(values: readonly Value[]) =>
      values
        .map((value) => ({ value, order: random(2 ** 30) }))
        .sort((left, right) => left.order - right.order)
        .map(({ value }) => value)
    for (let index = 0; index < 300; index += 1) {
      const isGrouped = index % 2 === 0
      const done: Work = isGrouped
        ? groupedWork(randomGroups(random).map(rowsOf))
        : work(rowsOf(randomRows(random, 6 + random(30))))
      const make = pick(random, [one.improvement, one.nonRegression])
      const change = { has_groups: isGrouped, improvement_threshold: "0" }
      const other = { cases: shuffled(done.cases), outcomes: shuffled(done.outcomes) }
      const answer = answerComparisonQuestion(make(done, change))
      if (isGrouped) seen.add(resultOf(make(done, change)))
      expect(JSON.stringify(answerComparisonQuestion(make(other, change)))).toBe(
        JSON.stringify(answer),
      )
    }
    for (const result of ["better", "not_worse", "worse"]) expect(seen).toContain(result)
  })
})

describe("each input", () => {
  function frozen<Value>(value: Value): Value {
    if (typeof value === "object" && value !== null) Object.values(value).forEach(frozen)
    return Object.freeze(value)
  }

  /** Change one field at any depth: remove it, or give it a value of any type. */
  function damaged(random: (below: number) => number, value: unknown): unknown {
    const isObject = typeof value === "object" && value !== null
    if (!isObject || random(4) === 0)
      return pick(random, [undefined, null, true, 0, 1.5, -1, "", "0", "0.1", "1", "pass", [], {}])
    if (Array.isArray(value)) {
      if (value.length === 0) return [damaged(random, null)]
      const at = random(value.length)
      return value.map((entry, index) => (index === at ? damaged(random, entry) : entry))
    }
    const at = pick(random, [...Object.keys(value), "unknown"])
    return { ...value, [at]: damaged(random, Reflect.get(value, at)) }
  }

  it("gives one result or one refusal, and does not change", () => {
    const random = randomNumbers(3)
    const kinds = new Map<string, number>()
    for (let index = 0; index < 5000; index += 1) {
      const heldIn = { done: rowsOf(randomRows(random, 6)) }
      const heldOut = pick(random, [
        { done: rowsOf(randomRows(random, 6)) },
        { state: "not_run", planned: 6 } as const,
        { state: "closed", planned: 6 } as const,
      ])
      const record = pick(random, [
        two.improvement(heldIn, heldOut),
        two.nonRegression(heldIn, heldOut),
        one.improvement(heldIn.done),
        one.nonRegression(heldIn.done),
      ])
      const input = frozen(random(8) === 0 ? record : damaged(random, record))
      const answer = answerComparisonQuestion(input)
      const kind = answer.kind === "refused" ? answer.code : answer.result
      expect(kind).toMatch(/^[A-Z_]+$|^[a-z_]+$/)
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
    expect(kinds.size).toBeGreaterThan(12)
  })
})
