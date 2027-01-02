import type { ComparisonRecordInput } from "../../src/measurement/comparison-question-record.js"

/** A baseline outcome, a candidate outcome, and the number of cases with this pair. */
export type Row = readonly [string, string, number]
type Slot = Readonly<{
  case: string
  arm: "baseline" | "candidate"
  repeat: number
  outcome: string
  run: string | null
}>
type PlannedCase = Readonly<{ case: string; group?: string }>
export type Work = Readonly<{ cases: readonly PlannedCase[]; outcomes: readonly Slot[] }>

/** One group for each list of rows. Without a group name, each case is a unit of its own. */
export function work(rows: readonly Row[], prefix = "", group?: string): Work {
  const pairs = rows.flatMap(([baseline, candidate, count]) =>
    Array.from({ length: count }, () => ({ baseline, candidate })),
  )
  const name = (index: number) => `${prefix}case-${index}`
  return {
    cases: pairs.map((_, index) => ({
      case: name(index),
      ...(group === undefined ? {} : { group }),
    })),
    outcomes: pairs.flatMap((pair, index) =>
      (["baseline", "candidate"] as const).flatMap((arm) =>
        pair[arm] === "no_record"
          ? []
          : [
              {
                case: name(index),
                arm,
                repeat: 0,
                outcome: pair[arm],
                run: `${name(index)}-${arm}`,
              },
            ],
      ),
    ),
  }
}

export function groupedWork(groups: readonly (readonly Row[])[]): Work {
  const parts = groups.map((rows, index) => work(rows, `group-${index}-`, `group-${index}`))
  return {
    cases: parts.flatMap(({ cases }) => cases),
    outcomes: parts.flatMap(({ outcomes }) => outcomes),
  }
}

const plan = {
  one_means: "pass",
  error_per_direction: "0.05",
  improvement_threshold: "0.05",
  missing_outcomes: "count_against_candidate",
  third_arm: false,
  has_groups: false,
  independence_declared: true,
  mixed_order_kept: true,
}
const nonRegression = { ...plan, question: "non_regression", margin: "0.2" }
const improvement = { ...plan, question: "improvement", minimum_pairs: 1 }

/** A stage of goppi: rows or groups if it was evaluated, and its planned cases if it was not. */
export type StageInput =
  | Readonly<{ done: readonly Row[] | Work; mark?: boolean; claims?: boolean }>
  | Readonly<{ state: "closed" | "not_run"; planned: number }>

/** The two stages of a plan have different cases. */
function inHeldIn({ cases, outcomes }: Work): Work {
  const renamed = <Named extends Readonly<{ case: string }>>(entry: Named) => ({
    ...entry,
    case: `held-in-${entry.case}`,
  })
  return { cases: cases.map(renamed), outcomes: outcomes.map(renamed) }
}

function stage(input: StageInput, name: "held_in" | "held_out"): object {
  const named = (done: Work) => (name === "held_in" ? inHeldIn(done) : done)
  if ("state" in input)
    return { state: input.state, cases: named(work([["pass", "pass", input.planned]])).cases }
  const mark = name === "held_in" ? { screen_passed: input.mark ?? true } : {}
  const done = named("cases" in input.done ? input.done : work(input.done))
  return { state: "evaluated", ...done, other_claims_passed: input.claims ?? true, ...mark }
}

type Change = Readonly<Record<string, unknown>>

export const one = {
  nonRegression: (done: readonly Row[] | Work, change: Change = {}) =>
    ({
      ...nonRegression,
      source: "external",
      ...("cases" in done ? done : work(done)),
      ...change,
    }) as ComparisonRecordInput,
  improvement: (done: readonly Row[] | Work, change: Change = {}) =>
    ({
      ...improvement,
      source: "external",
      ...("cases" in done ? done : work(done)),
      ...change,
    }) as ComparisonRecordInput,
}

export const two = {
  nonRegression: (heldIn: StageInput, heldOut: StageInput, change: Change = {}) =>
    ({
      ...nonRegression,
      source: "goppi",
      screen_requires: [],
      stages: { held_in: stage(heldIn, "held_in"), held_out: stage(heldOut, "held_out") },
      ...change,
    }) as ComparisonRecordInput,
  improvement: (heldIn: StageInput, heldOut: StageInput, change: Change = {}) =>
    ({
      ...improvement,
      source: "goppi",
      screen_requires: [],
      stages: { held_in: stage(heldIn, "held_in"), held_out: stage(heldOut, "held_out") },
      ...change,
    }) as ComparisonRecordInput,
}

type Claims = Readonly<{ held_in?: unknown; held_out?: unknown }>
/** The plan of a record: without the facts of the run and the outcomes, and with the required claims. */
export function planOf(record: unknown, claims: Claims = { held_in: [], held_out: [] }): Change {
  const {
    mixed_order_kept: _order,
    outcomes: _outcomes,
    screen_requires: _claims,
    stages,
    ...plan
  } = record as Change
  if (stages === undefined) return plan
  const planned = Object.entries(stages as Record<string, { cases?: unknown }>).map(
    ([name, { cases }]) => [name, { cases, required_claims: Reflect.get(claims, name) }],
  )
  return { ...plan, stages: Object.fromEntries(planned) }
}
