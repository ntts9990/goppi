import {
  type ComparisonRecord,
  type Refusal,
  readComparisonPlan,
  readComparisonRecord,
  refusal,
} from "./comparison-question-record.js"
import {
  type Change,
  type ComparisonStageCounts,
  countedStage,
  countsOf,
  type Evaluated,
  exchanged,
  LARGEST_CASE_TABLE,
  plannedChange,
  type Reading,
  type Stage,
  type StageName,
  stageOf,
  type Units,
} from "./comparison-question-stage.js"
import { pairedCaseTable } from "./paired-case-decision.js"
import { decidePairedDifference } from "./paired-decision.js"

// The rule text is COMPARISON_QUESTION_V1.md in ntts9990/eosa. Its tables are data here, in the same
// order. The two calculation rules are in paired-case-decision.ts and paired-decision.ts.
const COMPARISON_RULE = "goppi_eosa.comparison_question.v1"

// "Exceeds and declines". The planned units choose the rule.
type Calculation = Readonly<{
  exceeds: (units: Units, change: Change, threshold: string) => boolean
  declines: (units: Units, change: Change, threshold: string) => boolean
}>

function calculation(error: string): Calculation {
  // A table depends on the plan only. So the readings of one record use the same table.
  const tables = new Map<string, readonly number[]>()
  const requiredImproved = (cases: number, threshold: string) => {
    const key = `${cases} ${threshold}`
    const known = tables.get(key)
    if (known !== undefined) return known
    // The stage changes only the digest, and nothing here uses the digest.
    const { table } = pairedCaseTable({
      stage: "held_out",
      cases,
      threshold,
      error_per_direction: error,
    })
    tables.set(key, table.required_improved)
    return table.required_improved
  }
  const exceeds: Calculation["exceeds"] = ({ rule, sizes }, change, threshold) => {
    if (rule === "cases") {
      const required = requiredImproved(sizes.length, threshold)[change.worsened]
      return required !== undefined && change.improved >= required
    }
    const { state } = decidePairedDifference({
      units: sizes.map((cases, unit) => {
        const net = change.by_unit[unit] ?? 0
        return { cases, lowest: net, highest: net }
      }),
      // Line 1 of the result tables reads the declaration, before each line that calculates.
      independence_declared: true,
      threshold: Number(threshold),
      error_per_direction: Number(error),
    })
    return state === "at_or_above"
  }
  return {
    exceeds,
    declines: (units, change, threshold) => exceeds(units, exchanged(change), threshold),
  }
}

// The result tables read only the facts of a test.
type Test = Readonly<{
  record: ComparisonRecord
  calculation: Calculation
  /** `held_in` and `held_out`. A test of one stage has the same stage two times. */
  first: Stage
  last: Stage
}>

function evaluatedStages({ first, last }: Test): readonly Evaluated[] {
  return (first === last ? [first] : [first, last]).filter((stage) => stage.state === "evaluated")
}

/** The tables read outcomes only from evaluated stages. So each other stage gives false. */
function exceeds(test: Test, stage: Stage, reading: Reading, threshold: string): boolean {
  return (
    stage.state === "evaluated" &&
    test.calculation.exceeds(stage.units, stage.changes[reading], threshold)
  )
}

function declines(test: Test, stage: Stage, reading: Reading): boolean {
  return (
    stage.state === "evaluated" &&
    test.calculation.declines(
      stage.units,
      stage.changes[reading],
      test.record.improvement_threshold,
    )
  )
}

// The conditions that the two result tables share, for one stage.
type StageCondition = (test: Test, stage: Stage) => boolean
const isConfirmedDecline: StageCondition = (test, stage) => declines(test, stage, "blanks_for")
const isRefusedBlank: StageCondition = ({ record }, stage) =>
  record.missing_outcomes === "refuse" && stage.state === "evaluated" && stage.cases_with_blank > 0
const isDeclineWithBlanks: StageCondition = (test, stage) => declines(test, stage, "blanks_against")
const isDeclineWithStops: StageCondition = (test, stage) => declines(test, stage, "strict")

type ScreenClaim = Readonly<{
  claim: "target_improvement" | "data_completeness"
  stage: "held_in"
  passed: boolean
}>

/** The claims in `screen_requires`, each with its own condition only. */
function screenClaims(test: Test, held_in: Evaluated): readonly ScreenClaim[] {
  const { record } = test
  const { locked } = record
  if (locked.question === "non_regression") return []
  const isPassed = {
    target_improvement: () =>
      hasMinimumPairs(test) &&
      exceeds(test, held_in, "blanks_against", record.improvement_threshold),
    // The two sides are integers, so a share that is equal to the rate is not above it.
    data_completeness: () =>
      held_in.cases_with_blank * 1_000_000 <=
      Math.round(Number(locked.maximum_case_drop_rate) * 1_000_000) * held_in.cases.length,
  }
  return locked.screen_requires.map((claim) => ({
    claim,
    stage: "held_in",
    passed: isPassed[claim](),
  }))
}

/** Two stages have a screen. It passes if each of its claims passes. */
function isScreenPassed(test: Test): boolean {
  const { record, first } = test
  if (first === test.last) return true
  if (!record.is_independent || first.state !== "evaluated" || !first.other_claims_passed)
    return false
  if (record.locked.question === "non_regression")
    return ![isConfirmedDecline, isRefusedBlank, isDeclineWithBlanks, isDeclineWithStops].some(
      (prevents) => prevents(test, first),
    )
  return screenClaims(test, first).every(({ passed }) => passed)
}

/** Condition 2 of `better`. A complete pair has no blank. */
function hasMinimumPairs({ record: { locked }, first }: Test): boolean {
  return (
    locked.question === "improvement" &&
    first.state === "evaluated" &&
    first.cases.length - first.cases_with_blank >= locked.minimum_pairs
  )
}

/** `met(X)` of the question `improvement`: the threshold and the three stage conditions. */
function isMet(test: Test, reading: Reading): boolean {
  const { first, last, record } = test
  if (last.state !== "evaluated") return false
  const { improved, worsened } = last.changes[reading]
  return (
    improved > worsened &&
    hasMinimumPairs(test) &&
    isScreenPassed(test) &&
    exceeds(test, first, reading, record.improvement_threshold)
  )
}

/** The threshold `-m`. Zero has no minus sign. */
function negativeMargin({ locked }: ComparisonRecord): string {
  if (locked.question !== "non_regression" || locked.margin === "0") return "0"
  return `-${locked.margin}`
}

type Result = "better" | "not_worse" | "worse" | "unchanged" | "inconclusive" | "not_available"
type Reason =
  | "independence_not_declared"
  | "decline_confirmed"
  | "stage_not_evaluated"
  | "missing_outcome_refused"
  | "decline_with_blanks_counted"
  | "decline_with_stopped_baseline_as_pass"
  | "held_in_screen_not_passed"
  | "margin_met"
  | "margin_not_met"
  | "improvement_met"
  | "stopped_baseline_without_mixed_order"
  | "minimum_pairs_not_met"
  | "last_stage_not_positive"
  | "improvement_not_met"
/** The stage that meets the condition of a line, or nothing if the line does not apply. */
type Find = (test: Test) => Stage | undefined
type Line = readonly [Find, Result, Reason]

const inEach =
  (condition: StageCondition): Find =>
  (test) =>
    evaluatedStages(test).find((stage) => condition(test, stage))
const inFirst =
  (condition: (test: Test) => boolean): Find =>
  (test) =>
    condition(test) ? test.first : undefined
const inLast =
  (condition: (test: Test) => boolean): Find =>
  (test) =>
    condition(test) ? test.last : undefined

/** A closed stage comes before a stage that did not run. */
const closedOrFirstNotRun: Find = ({ first, last }) =>
  [first, last].find(({ state }) => state === "closed") ??
  (first.state === "not_run" ? first : undefined)
const lastNotRunAfterScreen = inLast(
  (test) => test.last.state === "not_run" && isScreenPassed(test),
)
const exceedsThreshold = (test: Test) =>
  exceeds(test, test.first, "blanks_against", test.record.improvement_threshold)

// "Question `non_regression`". Use the first line that applies. The main stage is the last one.
const NON_REGRESSION: readonly Line[] = [
  [inLast(({ record }) => !record.is_independent), "not_available", "independence_not_declared"],
  [inEach(isConfirmedDecline), "worse", "decline_confirmed"],
  [closedOrFirstNotRun, "not_available", "stage_not_evaluated"],
  [inEach(isRefusedBlank), "not_available", "missing_outcome_refused"],
  [inEach(isDeclineWithBlanks), "inconclusive", "decline_with_blanks_counted"],
  [inEach(isDeclineWithStops), "inconclusive", "decline_with_stopped_baseline_as_pass"],
  [inFirst((test) => !isScreenPassed(test)), "not_available", "held_in_screen_not_passed"],
  [inLast(({ last }) => last.state === "not_run"), "not_available", "stage_not_evaluated"],
  [
    inLast((test) => exceeds(test, test.last, "strict", negativeMargin(test.record))),
    "not_worse",
    "margin_met",
  ],
  [inLast(() => true), "inconclusive", "margin_not_met"],
]

// "Question `improvement`". The main stage is the first one.
const IMPROVEMENT: readonly Line[] = [
  [inFirst(({ record }) => !record.is_independent), "not_available", "independence_not_declared"],
  [inEach(isConfirmedDecline), "worse", "decline_confirmed"],
  [
    (test) => closedOrFirstNotRun(test) ?? lastNotRunAfterScreen(test),
    "not_available",
    "stage_not_evaluated",
  ],
  [inEach(isRefusedBlank), "not_available", "missing_outcome_refused"],
  [inFirst((test) => isMet(test, "strict")), "better", "improvement_met"],
  [
    inFirst((test) => isMet(test, "blanks_against") && test.record.is_mixed_order_kept),
    "better",
    "improvement_met",
  ],
  [
    (test) => {
      if (!isMet(test, "blanks_against")) return undefined
      return exceeds(test, test.first, "strict", test.record.improvement_threshold)
        ? test.last
        : test.first
    },
    "not_available",
    "stopped_baseline_without_mixed_order",
  ],
  [inEach(isDeclineWithBlanks), "unchanged", "decline_with_blanks_counted"],
  [inEach(isDeclineWithStops), "unchanged", "decline_with_stopped_baseline_as_pass"],
  [
    inFirst((test) => exceedsThreshold(test) && !hasMinimumPairs(test)),
    "unchanged",
    "minimum_pairs_not_met",
  ],
  [
    inFirst((test) => exceedsThreshold(test) && !isScreenPassed(test)),
    "unchanged",
    "held_in_screen_not_passed",
  ],
  [inLast(exceedsThreshold), "unchanged", "last_stage_not_positive"],
  [inFirst(() => true), "unchanged", "improvement_not_met"],
]

type Decided = Readonly<{ result: Result; reason: Reason; stage: Stage }>

function decide(test: Test): Decided {
  const lines = test.record.locked.question === "improvement" ? IMPROVEMENT : NON_REGRESSION
  for (const [find, result, reason] of lines) {
    const stage = find(test)
    if (stage !== undefined) return { result, reason, stage }
  }
  throw new Error("The last line of a result table applies to each test")
}

// "Notices", in the order of a record. `harm_not_reachable` is only for a policy of eosa.
type Notice =
  | "depends_on_stopped_baseline"
  | "blocked_by_stopped_baseline"
  | "blocked_by_blanks"
  | "blocked_by_stopped_baseline_and_blanks"
  | "weak_baseline"
  | "failure_without_reason"
  | "order_not_kept"

/** `clear(X)`: the reading alone gives `not_worse`. */
function isClear(test: Test, reading: Reading): boolean {
  const { first, last } = test
  return (
    (first === last || (first.state === "evaluated" && first.other_claims_passed)) &&
    !evaluatedStages(test).some((stage) => declines(test, stage, reading)) &&
    exceeds(test, last, reading, negativeMargin(test.record))
  )
}

function noticesOf(test: Test, { result }: Decided): readonly Notice[] {
  const isBlocked = result === "inconclusive"
  const byStops = isBlocked && isClear(test, "blanks_against")
  const byBlanks = isBlocked && isClear(test, "strict_without_blanks")
  const conditions: readonly (readonly [Notice, boolean])[] = [
    ["depends_on_stopped_baseline", result === "better" && !isMet(test, "strict")],
    ["blocked_by_stopped_baseline", byStops],
    ["blocked_by_blanks", byBlanks],
    [
      "blocked_by_stopped_baseline_and_blanks",
      isBlocked && !byStops && !byBlanks && isClear(test, "recorded_without_blanks"),
    ],
    [
      "weak_baseline",
      result === "not_worse" && decide(withFailedCandidate(test)).result === "not_worse",
    ],
    [
      "failure_without_reason",
      test.record.source !== "goppi" && evaluatedStages(test).some(hasPlainFailure),
    ],
    ["order_not_kept", !test.record.is_mixed_order_kept],
  ]
  return conditions.filter(([, applies]) => applies).map(([notice]) => notice)
}

/** The same test, but each candidate outcome of the last stage is `fail`. */
function withFailedCandidate(test: Test): Test {
  const { first, last } = test
  if (last.state !== "evaluated") return test
  const failed = countedStage(
    last,
    last.cases.map((entry) => ({ ...entry, candidate: "fail" })),
  )
  return { ...test, first: first === last ? failed : first, last: failed }
}

function hasPlainFailure({ recorded }: Evaluated): boolean {
  return (recorded.outcomes ?? []).some(({ repeat, outcome }) => repeat === 0 && outcome === "fail")
}

function testOf(record: ComparisonRecord): Test {
  const [first, second] = record.stages
  const firstStage = stageOf(first, second === undefined ? null : "held_in")
  return {
    record,
    calculation: calculation(record.error_per_direction),
    first: firstStage,
    last: second === undefined ? firstStage : stageOf(second, "held_out"),
  }
}

function isDeclineReachable({ record, calculation: { declines: isDecline }, last }: Test): boolean {
  return isDecline(last.units, plannedChange(last.units, true), record.improvement_threshold)
}

export type ComparisonAnswer = Readonly<{
  kind: "answered"
  comparison_rule: typeof COMPARISON_RULE
  question: ComparisonRecord["locked"]["question"]
  result: Result
  reason: Reason
  /** The stage that decided the result. It is `null` for a test of one stage. */
  stage: StageName | null
  /** The calculated mark of `held_in`. It is `null` if `held_in` was not evaluated. */
  screen_passed: boolean | null
  /**
   * Each claim in `screen_requires`, with its stage. It is `null` if `held_in` was not evaluated or if
   * there is one stage. The screen can fail for a different reason, also if each claim here passed.
   */
  screen_claims: readonly ScreenClaim[] | null
  /**
   * The recorded value of each stage, or `null` for a stage that was not evaluated. It is false if the
   * stage has a recorded critical failure. It has an effect on the conclusion. A test of one stage has
   * no such values.
   */
  other_claims_passed: Readonly<Record<StageName, boolean | null>> | null
  notices: readonly Notice[]
  /** The numbers of the stage of the result. They are `null` if this stage was not evaluated. */
  counts: ComparisonStageCounts | null
  /** The numbers of the other stage, if it was evaluated. */
  other_stage_counts: ComparisonStageCounts | null
}>

function claimsPassed(stage: Stage): boolean | null {
  return stage.state === "evaluated" ? stage.other_claims_passed : null
}

/** Take a record that was read, and make the last two checks of the refusal table that need a calculation. */
function reachableTest(record: ComparisonRecord | Refusal): Test | Refusal {
  if ("kind" in record) return record
  const test = testOf(record)
  if (record.locked.question === "non_regression" && !isDeclineReachable(test))
    return refusal("DECLINE_NOT_REACHABLE")
  return test
}

function checkedTest(record: ComparisonRecord | Refusal): Test | Refusal {
  const test = reachableTest(record)
  if ("kind" in test) return test
  const [held_in] = test.record.stages
  return "screen_passed" in held_in && held_in.screen_passed !== isScreenPassed(test)
    ? refusal("SCREEN_DOES_NOT_AGREE")
    : test
}

/** At held_in there is no recorded screen yet. Only the producer can compute the initial mark. */
export function comparisonScreen(value: unknown): boolean {
  const test = reachableTest(readComparisonRecord(value))
  if ("kind" in test) throw new TypeError(test.code)
  if (test.first === test.last || test.first.state !== "evaluated" || test.last.state !== "not_run")
    throw new TypeError("SCREEN_STAGE_INVALID")
  return isScreenPassed(test)
}

/**
 * Answer the question that was locked before the start of a test with two versions, or refuse the
 * record. `inconclusive` and `not_available` do not say that the two versions are the same.
 *
 * This is one part of the rule. A command must not use it before all parts are there: the records and
 * policies of the new version, their refusals, and the text below the conclusion.
 */
export function answerComparisonQuestion(value: unknown): ComparisonAnswer | Refusal {
  const test = checkedTest(readComparisonRecord(value))
  if ("kind" in test) return test
  const decided = decide(test)
  const { result, reason, stage } = decided
  const evaluated = evaluatedStages(test)
  const other = evaluated.find((candidate) => candidate !== stage)
  const hasTwoStages = test.first !== test.last
  const heldIn = hasTwoStages && test.first.state === "evaluated" ? test.first : null
  return {
    kind: "answered",
    comparison_rule: COMPARISON_RULE,
    question: test.record.locked.question,
    result,
    reason,
    stage: stage.name,
    screen_passed: heldIn === null ? null : isScreenPassed(test),
    screen_claims: heldIn === null ? null : screenClaims(test, heldIn),
    other_claims_passed: hasTwoStages
      ? { held_in: claimsPassed(test.first), held_out: claimsPassed(test.last) }
      : null,
    notices: noticesOf(test, decided),
    counts: stage.state === "evaluated" ? countsOf(stage) : null,
    other_stage_counts: other === undefined ? null : countsOf(other),
  }
}

/**
 * The notices at the lock. Give the fields of the plan only: a plan has no `mixed_order_kept`, no
 * `outcomes`, and no `state` of a stage. The same refusals apply. Each stage has the list
 * `required_claims`, also if it is empty. The lock makes `screen_requires` from the list of `held_in`, so
 * the plan must not have this field.
 */
export function comparisonPlanNotices(
  value: unknown,
): Readonly<{ kind: "planned"; notices: readonly "not_worse_not_reachable"[] }> | Refusal {
  const test = checkedTest(readComparisonPlan(value))
  if ("kind" in test) return test
  const { record, last } = test
  const isReachable =
    record.locked.question === "improvement" ||
    test.calculation.exceeds(last.units, plannedChange(last.units, false), negativeMargin(record))
  return { kind: "planned", notices: isReachable ? [] : ["not_worse_not_reachable"] }
}

/** Numbers of cases that are enough. `to` is `null` if each larger number is enough too. */
export type EnoughCases = Readonly<{ from: number; to: number | null }>

/**
 * The numbers of single cases for which the main stage can give the wanted result: `better` if every
 * case improves, or `not_worse` if no case changes. `enough` is `null` if the plan has such a number.
 * It is empty if no number up to `largest` is enough. This is not a notice of the rule, and it does not
 * say how probable the result is.
 */
export function comparisonCasesNeeded(
  value: unknown,
  largest: number,
): Readonly<{ stage: StageName; cases: number; enough: readonly EnoughCases[] | null }> {
  const test = checkedTest(readComparisonPlan(value))
  if ("kind" in test) throw new TypeError(test.code)
  const { record, calculation: rule, first, last } = test
  const { locked } = record
  const isEnough = (cases: number) => {
    const units: Units = {
      rule: cases <= LARGEST_CASE_TABLE ? "cases" : "groups",
      sizes: Array.from({ length: cases }, () => 1),
    }
    return locked.question === "improvement"
      ? cases >= locked.minimum_pairs &&
          rule.exceeds(units, exchanged(plannedChange(units, true)), record.improvement_threshold)
      : rule.exceeds(units, plannedChange(units, false), negativeMargin(record))
  }
  const [stage, planned] =
    locked.question === "improvement"
      ? (["held_in", first] as const)
      : (["held_out", last] as const)
  const cases = planned.units.sizes.length
  if (isEnough(cases)) return { stage, cases, enough: null }

  // Inside one calculation rule, a larger number stays enough. The rule for groups needs more cases, so
  // a number just above the largest table can fail although the table is enough.
  const smallest = (from: number, to: number) => {
    if (from > to || !isEnough(to)) return undefined
    let [low, high] = [from, to]
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (isEnough(middle)) high = middle
      else low = middle + 1
    }
    return low
  }
  const small = smallest(1, Math.min(LARGEST_CASE_TABLE, largest))
  const large = smallest(LARGEST_CASE_TABLE + 1, largest)
  const larger = large === undefined ? [] : [{ from: large, to: null }]
  if (small === undefined) return { stage, cases, enough: larger }
  const hasNoGap = largest <= LARGEST_CASE_TABLE || large === LARGEST_CASE_TABLE + 1
  return {
    stage,
    cases,
    enough: hasNoGap
      ? [{ from: small, to: null }]
      : [{ from: small, to: LARGEST_CASE_TABLE }, ...larger],
  }
}

export type ComparisonConclusion =
  | Readonly<{ conclusion: "needs_human_review"; reason: null }>
  /** Goppi did not run the test, so there is no conclusion. This is not a refusal of the rule text. */
  | Readonly<{ conclusion: "not_given"; reason: null }>
  | Readonly<{
      conclusion: "refused"
      reason: "check_failed" | "result_not_accepted" | "required_condition_not_met"
    }>

/**
 * The conclusion for a sealed result of goppi. Use `null` if there is no check of eosa. No conclusion
 * approves a change. The table is only for a test that goppi ran, and such a test has two stages. So a
 * test of one stage has no conclusion (maintainer decision, 2026-12-24).
 */
export function comparisonConclusion(
  answer: Pick<ComparisonAnswer, "question" | "result" | "other_claims_passed">,
  eosaCheck: "passed" | "failed" | null,
): ComparisonConclusion {
  const { question, result, other_claims_passed: claims } = answer
  if (claims === null) return { conclusion: "not_given", reason: null }
  if (eosaCheck !== "passed") return { conclusion: "refused", reason: "check_failed" }
  if (result !== (question === "improvement" ? "better" : "not_worse"))
    return { conclusion: "refused", reason: "result_not_accepted" }
  if (claims.held_in === false || claims.held_out === false)
    return { conclusion: "refused", reason: "required_condition_not_met" }
  return { conclusion: "needs_human_review", reason: null }
}
