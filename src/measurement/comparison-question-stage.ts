import {
  type Arm,
  classOf,
  NO_RECORD,
  type SlotClass,
  type StopReason,
} from "./comparison-question-outcome.js"
import type { RecordedStage } from "./comparison-question-record.js"

// The rule text is COMPARISON_QUESTION_V1.md in ntts9990/eosa. This file has its section "Readings".
// It changes the recorded outcomes of a stage to counts, and it decides nothing.
export const LARGEST_CASE_TABLE = 200

// "Readings". A judged slot has its own value in each reading.
type Cell = "pass" | "fail" | "fail_or_pass_if_candidate_is_blank"
export type Reading =
  | "blanks_for"
  | "blanks_against"
  | "strict"
  | "strict_without_blanks"
  | "recorded_without_blanks"
const READINGS: Readonly<
  Record<Reading, Readonly<Record<"stopped_baseline" | "blank_candidate" | "blank_baseline", Cell>>>
> = {
  blanks_for: { stopped_baseline: "fail", blank_candidate: "pass", blank_baseline: "fail" },
  blanks_against: { stopped_baseline: "fail", blank_candidate: "fail", blank_baseline: "pass" },
  strict: { stopped_baseline: "pass", blank_candidate: "fail", blank_baseline: "pass" },
  strict_without_blanks: {
    stopped_baseline: "pass",
    blank_candidate: "pass",
    blank_baseline: "fail_or_pass_if_candidate_is_blank",
  },
  recorded_without_blanks: {
    stopped_baseline: "fail_or_pass_if_candidate_is_blank",
    blank_candidate: "pass",
    blank_baseline: "fail_or_pass_if_candidate_is_blank",
  },
}

type CountedCase = Readonly<{ unit: number; baseline: SlotClass; candidate: SlotClass }>
export type Change = Readonly<{
  improved: number
  worsened: number
  /** Improved minus worsened cases of each planned unit. */
  by_unit: readonly number[]
}>

function readChange(reading: Reading, units: Units, cases: readonly CountedCase[]): Change {
  const cells = READINGS[reading]
  let improved = 0
  let worsened = 0
  const byUnit = units.sizes.map(() => 0)
  for (const { unit, baseline, candidate } of cases) {
    const isBlank = candidate === "blank"
    const passes = (cell: Cell) => cell === "pass" || (cell !== "fail" && isBlank)
    const before =
      baseline === "stopped"
        ? passes(cells.stopped_baseline)
        : baseline === "blank"
          ? passes(cells.blank_baseline)
          : baseline === "pass"
    const after = isBlank ? passes(cells.blank_candidate) : candidate === "pass"
    if (before === after) continue
    if (after) improved += 1
    else worsened += 1
    byUnit[unit] = (byUnit[unit] ?? 0) + (after ? 1 : -1)
  }
  return { improved, worsened, by_unit: byUnit }
}

// The planned units choose the calculation rule.
export type Units = Readonly<{ rule: "cases" | "groups"; sizes: readonly number[] }>
export type StageName = "held_in" | "held_out"
type NotEvaluated = Readonly<{
  state: "closed" | "not_run"
  name: StageName | null
  units: Units
}>
export type Evaluated = Readonly<{
  state: "evaluated"
  name: StageName | null
  units: Units
  cases: readonly CountedCase[]
  changes: Readonly<Record<Reading, Change>>
  cases_with_blank: number
  other_claims_passed: boolean
  recorded: RecordedStage
}>
export type Stage = Evaluated | NotEvaluated
// From a recorded stage to its facts.
function unitsOf({ cases }: RecordedStage): Units & Readonly<{ indexes: readonly number[] }> {
  // A case without a group is a unit of its own.
  const units = new Map<string, number>()
  const sizes: number[] = []
  const indexes = cases.map((planned) => {
    const key = planned.group === undefined ? `case ${planned.case}` : `group ${planned.group}`
    const unit = units.get(key) ?? sizes.length
    units.set(key, unit)
    sizes[unit] = (sizes[unit] ?? 0) + 1
    return unit
  })
  const areSingleCases = sizes.length === cases.length
  const rule = areSingleCases && cases.length <= LARGEST_CASE_TABLE ? "cases" : "groups"
  return { rule, sizes, indexes }
}

type Uncounted = Pick<Evaluated, "state" | "name" | "units" | "other_claims_passed" | "recorded">

export function countedStage(stage: Uncounted, cases: readonly CountedCase[]): Evaluated {
  const change = (reading: Reading) => readChange(reading, stage.units, cases)
  return {
    ...stage,
    cases,
    changes: {
      blanks_for: change("blanks_for"),
      blanks_against: change("blanks_against"),
      strict: change("strict"),
      strict_without_blanks: change("strict_without_blanks"),
      recorded_without_blanks: change("recorded_without_blanks"),
    },
    cases_with_blank: cases.filter(
      ({ baseline, candidate }) => baseline === "blank" || candidate === "blank",
    ).length,
  }
}

/** The outcome of repeat 0 of each planned case, for one arm. */
function outcomesOf({ cases, outcomes = [] }: RecordedStage, arm: Arm): readonly string[] {
  const recorded = new Map(
    outcomes
      .filter((slot) => slot.arm === arm && slot.repeat === 0)
      .map((slot) => [slot.case, slot.outcome]),
  )
  return cases.map((planned) => recorded.get(planned.case) ?? NO_RECORD)
}

export function stageOf(recorded: RecordedStage, name: StageName | null): Stage {
  const { indexes, ...units } = unitsOf(recorded)
  if (recorded.state !== "evaluated") return { state: recorded.state, name, units }
  const baseline = outcomesOf(recorded, "baseline")
  const candidate = outcomesOf(recorded, "candidate")
  return countedStage(
    {
      state: "evaluated",
      name,
      units,
      other_claims_passed: recorded.other_claims_passed,
      recorded,
    },
    indexes.map((unit, index) => ({
      unit,
      baseline: classOf(baseline[index] ?? NO_RECORD, "baseline"),
      candidate: classOf(candidate[index] ?? NO_RECORD, "candidate"),
    })),
  )
}

export function exchanged({ improved, worsened, by_unit }: Change): Change {
  return { improved: worsened, worsened: improved, by_unit: by_unit.map((net) => 0 - net) }
}

/** The change if no case changes, or if each case gets worse. */
export function plannedChange({ sizes }: Units, isEachWorse: boolean): Change {
  const lost = sizes.map((size) => (isEachWorse ? size : 0))
  return {
    improved: 0,
    worsened: lost.reduce((sum, size) => sum + size, 0),
    by_unit: lost.map((size) => 0 - size),
  }
}

type SlotCounts = Readonly<{
  failed: number
  stopped: Readonly<Record<StopReason, number>>
  /** The number for each reason, in the order of the names. */
  blanks: Readonly<Record<string, number>>
}>

/** The numbers of one evaluated stage. */
export type ComparisonStageCounts = Readonly<{
  stage: StageName | null
  planned_cases: number
  /** The calculation rule: for single cases, or for groups. */
  rule: Units["rule"]
  units: number
  readings: Readonly<Record<Reading, Readonly<{ improved: number; worsened: number }>>>
  slots: Readonly<Record<Arm, SlotCounts>>
  /** Recorded outcomes of repeats after repeat 0. They have no effect. */
  other_repeat_outcomes: number
}>

function slotCounts(stage: RecordedStage, arm: Arm): SlotCounts {
  const numbers = new Map<string, number>()
  for (const outcome of outcomesOf(stage, arm))
    numbers.set(outcome, (numbers.get(outcome) ?? 0) + 1)
  const number = (outcome: string) => numbers.get(outcome) ?? 0
  return {
    failed: number("fail"),
    stopped: {
      agent_timeout: number("agent_timeout"),
      agent_budget: number("agent_budget"),
      agent_build: number("agent_build"),
      agent_answer: number("agent_answer"),
    },
    blanks: Object.fromEntries(
      [...numbers]
        .filter(([outcome]) => classOf(outcome, arm) === "blank")
        .sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
  }
}

export function countsOf({
  name,
  units,
  cases,
  changes,
  recorded,
}: Evaluated): ComparisonStageCounts {
  const shown = ({ improved, worsened }: Change) => ({ improved, worsened })
  return {
    stage: name,
    planned_cases: cases.length,
    rule: units.rule,
    units: units.sizes.length,
    readings: {
      blanks_for: shown(changes.blanks_for),
      blanks_against: shown(changes.blanks_against),
      strict: shown(changes.strict),
      strict_without_blanks: shown(changes.strict_without_blanks),
      recorded_without_blanks: shown(changes.recorded_without_blanks),
    },
    slots: {
      baseline: slotCounts(recorded, "baseline"),
      candidate: slotCounts(recorded, "candidate"),
    },
    other_repeat_outcomes: (recorded.outcomes ?? []).filter(({ repeat }) => repeat > 0).length,
  }
}
