import {
  ARMS,
  type Arm,
  type Cost,
  type CostScoreRecords,
  type CostScoreRun,
  ENDPOINT_STATES,
  type ScorePoint,
  type UseProvenance,
} from "./cost-score-records.js"

/** What this summary does not establish. It describes recorded runs and decides nothing. */
const LIMITATIONS = [
  "records_operator_supplied_not_authenticated",
  "scores_read_from_records_not_graded",
  "no_interval_or_test_computed",
  "cases_not_combined",
  "no_approval_authority",
] as const

export const LEFT_OUT_REASONS = ["no_cost", "not_finished", "no_score"] as const
export const PAIR_REASONS = ["no_partner", "not_finished", "no_score"] as const
const USED_MORE = ["baseline", "candidate", "equal", "not_comparable"] as const

/**
 * How the run with the higher score at its end compares with the other run on cost, or on time. The
 * scores at the lower of the two values show if the lead was there already. A run that used less can
 * also be behind there, when the score of the other run fell after that.
 */
export const HIGHER_SCORE_USES = [
  "more_and_not_higher_at_limit",
  "less_and_not_higher_at_limit",
  "more_and_higher_at_limit",
  "more_and_no_score_at_limit",
  "same_or_less",
  "not_comparable",
] as const

/**
 * Whether the run with the higher score at its end also has the higher score within both limits
 * together. It can be behind there when neither limit alone shows it. "Used more" has no meaning for
 * a cost and a time at once, so these codes do not say it.
 */
export const HIGHER_SCORE_AT_LIMITS = [
  "higher_at_limits",
  "not_higher_at_limits",
  "no_score_at_limits",
  "not_comparable",
] as const

export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number] | "not_accepted"
export type PairReason = (typeof PAIR_REASONS)[number]
export type LimitReason = "no_cost" | "different_currency" | "no_time" | "different_clock_scope"
export type UsedMore = (typeof USED_MORE)[number]
export type HigherScoreUse = (typeof HIGHER_SCORE_USES)[number]
export type HigherScoreAtLimits = (typeof HIGHER_SCORE_AT_LIMITS)[number]

export type RunRef = Readonly<{ arm: Arm; repeat_index: number }>
type ReportedBy = Readonly<{ provenance: UseProvenance }>
/** A run on a frontier. A finished run can be there without an accepted result. */
export type FrontierRun = RunRef & ReportedBy & Pick<CostScoreRun, "acceptance">

/**
 * Where a run is in the cost frontier of its case and currency. `same_as` and `covered_by` name one
 * run, also when there are more, so the summary does not grow with the square of the runs.
 */
export type FrontierPlace =
  | Readonly<{ state: "on_frontier"; same_as: RunRef | null }>
  | Readonly<{ state: "not_on_frontier"; covered_by: RunRef }>
  | Readonly<{ state: "left_out"; reason: LeftOutReason }>

type NotCompared<Reason extends string> = Readonly<{
  state: "not_compared"
  reason: Reason
  arms: readonly Arm[]
}>

/** The lower of the two values that a pair reported. It is the limit for both runs. */
type Limits = Readonly<{
  cost_limit: (Cost & ReportedBy) | null
  time_limit: (Readonly<{ elapsed_ms: number }> & ReportedBy) | null
}>
type Compared = Limits &
  Readonly<{ state: "compared"; score_difference: number } & Record<Arm, ScorePoint>>
/**
 * The two scores of a pair within the same limits. The difference is candidate minus baseline.
 * `no_recorded_score` means that the records do not show the score of a run at the limits.
 */
export type Reading =
  | Compared
  | (Limits & Readonly<{ state: "no_recorded_score" } & Record<Arm, ScorePoint | null>>)
  | NotCompared<LimitReason>

export type PairComparison =
  | Readonly<{
      state: "compared"
      end: Compared
      same_cost: Reading
      same_time: Reading
      same_cost_and_time: Reading
      used_more: Readonly<{ cost: UsedMore; time: UsedMore }>
      higher_score: Readonly<{
        arm: Arm
        cost: HigherScoreUse
        time: HigherScoreUse
        cost_and_time: HigherScoreAtLimits
      }> | null
      not_accepted: readonly Arm[]
    }>
  | NotCompared<PairReason>

type FrontierStep<Use> = Use & Readonly<{ score: number; runs: readonly FrontierRun[] }>

export type CostScoreCase = Readonly<{
  case_id: string
  runs: readonly (CostScoreRun &
    Readonly<{ frontier: FrontierPlace; accepted_frontier: FrontierPlace }>)[]
  cost_frontiers: readonly Readonly<{
    currency: string
    steps: readonly FrontierStep<Readonly<{ cost: Cost }>>[]
  }>[]
  time_frontiers: readonly Readonly<{
    clock_scope: string
    steps: readonly FrontierStep<Readonly<{ elapsed_ms: number }>>[]
  }>[]
  pairs: readonly (Readonly<{ repeat_index: number }> & PairComparison)[]
}>

export type CostScoreSummary = ReturnType<typeof summarizeCostScore>

/**
 * Describes scores against cost and time. It compares scores only inside one case, costs only in
 * one currency and times only on one clock. It adds, converts, averages and estimates nothing.
 */
export function summarizeCostScore(records: CostScoreRecords) {
  const cases = [...Map.groupBy(records.runs, (run) => run.case_id)].map(([case_id, runs]) =>
    summarizeCase(case_id, runs),
  )
  const runs = cases.flatMap((item) => item.runs)
  return {
    score: records.score,
    arms: { baseline: countArm(runs, "baseline"), candidate: countArm(runs, "candidate") },
    pairs: countPairs(cases.flatMap((item) => item.pairs)),
    cases,
    limitations: LIMITATIONS,
  }
}

function summarizeCase(case_id: string, runs: readonly CostScoreRun[]): CostScoreCase {
  const finished = runs.filter((run) => run.completion === "reached")
  const frontiers = costFrontiers(finished)
  const accepted = costFrontiers(finished.filter((run) => run.acceptance === "reached"))
  return {
    case_id,
    runs: runs.map((run) => ({
      ...run,
      frontier: placeRun(run, frontiers),
      accepted_frontier: placeRun(run, accepted, { acceptedOnly: true }),
    })),
    cost_frontiers: frontiers.map(({ currency, steps }) => ({
      currency,
      steps: steps.map((step) => ({
        score: step[0].score,
        cost: step[0].cost,
        runs: step.map(({ run }) => frontierRun(run)),
      })),
    })),
    time_frontiers: timeFrontiers(finished),
    pairs: [...Map.groupBy(runs, (run) => run.repeat_index)].map(([repeat_index, slot]) => ({
      repeat_index,
      ...comparePair(
        slot.find((run) => run.arm === "baseline"),
        slot.find((run) => run.arm === "candidate"),
      ),
    })),
  }
}

type Step<Point> = readonly [Point, ...Point[]]

/**
 * The points that no other point beats, by rising use. One point beats another when its score is
 * at least as high for at most the same use, and one of the two is better. Points that are equal
 * on both stay together in one step.
 */
function frontierSteps<Point extends Readonly<{ use: number; score: number }>>(
  points: readonly Point[],
): readonly Step<Point>[] {
  const steps: [Point, ...Point[]][] = []
  for (const point of points.toSorted((a, b) => a.use - b.use || b.score - a.score)) {
    const last = steps.at(-1)
    if (last === undefined || point.score > last[0].score) steps.push([point])
    else if (point.score === last[0].score && point.use === last[0].use) last.push(point)
  }
  return steps
}

type CostPoint = Readonly<{ run: CostScoreRun; cost: Cost; use: number; score: number }>
type CostFrontier = Readonly<{ currency: string; steps: readonly Step<CostPoint>[] }>

/** One frontier for each currency, from the end of each run that has a cost and a score. */
function costFrontiers(runs: readonly CostScoreRun[]): readonly CostFrontier[] {
  const points = runs.flatMap((run) =>
    run.cost === null || run.score === null
      ? []
      : [{ run, cost: run.cost, use: run.cost.amount, score: run.score }],
  )
  return groupSorted(points, ({ cost }) => cost.currency).map(([currency, group]) => ({
    currency,
    steps: frontierSteps(group),
  }))
}

/** A run without a cost counts as `no_cost`, whatever else it lacks, so that count is complete. */
function placeRun(
  run: CostScoreRun,
  frontiers: readonly CostFrontier[],
  { acceptedOnly = false } = {},
): FrontierPlace {
  const { cost, score } = run
  if (cost === null) return { state: "left_out", reason: "no_cost" }
  if (run.completion !== "reached") return { state: "left_out", reason: "not_finished" }
  if (acceptedOnly && run.acceptance !== "reached")
    return { state: "left_out", reason: "not_accepted" }
  if (score === null) return { state: "left_out", reason: "no_score" }
  const step = frontiers
    .find(({ currency }) => currency === cost.currency)
    ?.steps.find(([first]) => first.score >= score)
  if (step === undefined) throw new TypeError("a run with a cost and a score has no frontier step")
  const [first] = step
  if (first.score !== score || first.use !== cost.amount)
    return { state: "not_on_frontier", covered_by: runRef(first.run) }
  const equal = step.find((point) => point.run !== run)
  return { state: "on_frontier", same_as: equal === undefined ? null : runRef(equal.run) }
}

/** The best recorded score by time, on each clock, for a case that has intermediate scores. */
function timeFrontiers(finished: readonly CostScoreRun[]): CostScoreCase["time_frontiers"] {
  if (finished.every((run) => run.checkpoints.length === 0)) return []
  const points = finished.flatMap((run) =>
    recordedPoints(run).flatMap(({ elapsed_ms, score }) =>
      elapsed_ms === null ? [] : [{ run, use: elapsed_ms, score }],
    ),
  )
  return groupSorted(points, ({ run }) => run.clock_scope).map(([clock_scope, group]) => ({
    clock_scope,
    steps: frontierSteps(group).map((step) => ({
      score: step[0].score,
      elapsed_ms: step[0].use,
      // A checkpoint at the end of a run is in the same step as that end.
      runs: [...new Set(step.map(({ run }) => run))].map(frontierRun),
    })),
  }))
}

function endPoint({ score, cost, elapsed_ms, provenance }: CostScoreRun): ScorePoint | null {
  return score === null ? null : { score, cost, elapsed_ms, provenance }
}

/** All recorded scores of a finished run in time order. The end of the run is the last one. */
function recordedPoints(run: CostScoreRun): readonly ScorePoint[] {
  const end = endPoint(run)
  return end === null ? run.checkpoints : [...run.checkpoints, end]
}

type RunPair = Readonly<Record<Arm, CostScoreRun>>

function comparePair(
  baseline: CostScoreRun | undefined,
  candidate: CostScoreRun | undefined,
): PairComparison {
  if (baseline === undefined || candidate === undefined)
    return notCompared("no_partner", [baseline === undefined ? "baseline" : "candidate"])
  const pair = { baseline, candidate }
  const unfinished = ARMS.filter((arm) => pair[arm].completion !== "reached")
  if (unfinished.length > 0) return notCompared("not_finished", unfinished)
  const end = readPoints(
    { cost_limit: null, time_limit: null },
    endPoint(baseline),
    endPoint(candidate),
  )
  if (end.state !== "compared")
    return notCompared(
      "no_score",
      ARMS.filter((arm) => pair[arm].score === null),
    )

  const cost = sharedCost(pair)
  const time = sharedTime(pair)
  const cost_limit = cost.state === "shared" ? cost.limit : null
  const time_limit = time.state === "shared" ? time.limit : null
  const same_cost =
    cost.state === "shared" ? readWithin(pair, { cost_limit, time_limit: null }) : cost
  const same_time =
    time.state === "shared" ? readWithin(pair, { cost_limit: null, time_limit }) : time
  const same_cost_and_time =
    cost.state !== "shared"
      ? cost
      : time.state !== "shared"
        ? time
        : readWithin(pair, { cost_limit, time_limit })
  const used_more = {
    cost: cost.state === "shared" ? cost.used_more : "not_comparable",
    time: time.state === "shared" ? time.used_more : "not_comparable",
  } as const
  const arm = end.score_difference > 0 ? "candidate" : "baseline"
  return {
    state: "compared",
    end,
    same_cost,
    same_time,
    same_cost_and_time,
    used_more,
    higher_score:
      end.score_difference === 0
        ? null
        : {
            arm,
            cost: higherScoreUse(arm, used_more.cost, same_cost),
            time: higherScoreUse(arm, used_more.time, same_time),
            cost_and_time: higherScoreAtLimits(arm, same_cost_and_time),
          },
    not_accepted: ARMS.filter((arm) => pair[arm].acceptance !== "reached"),
  }
}

function notCompared<const Reason extends string>(
  reason: Reason,
  arms: readonly Arm[],
): NotCompared<Reason> {
  return { state: "not_compared", reason, arms }
}

type Shared<Value> =
  | Readonly<{
      state: "shared"
      limit: Value & ReportedBy
      used_more: Exclude<UsedMore, "not_comparable">
    }>
  | NotCompared<LimitReason>

function sharedCost(pair: RunPair): Shared<Cost> {
  const [baseline, candidate] = [pair.baseline.cost, pair.candidate.cost]
  if (baseline === null || candidate === null)
    return notCompared(
      "no_cost",
      ARMS.filter((arm) => pair[arm].cost === null),
    )
  if (baseline.currency !== candidate.currency) return notCompared("different_currency", ARMS)
  return shareLower(pair, { baseline, candidate }, (cost) => cost.amount)
}

function sharedTime(pair: RunPair): Shared<Readonly<{ elapsed_ms: number }>> {
  const [baseline, candidate] = [pair.baseline.elapsed_ms, pair.candidate.elapsed_ms]
  if (baseline === null || candidate === null)
    return notCompared(
      "no_time",
      ARMS.filter((arm) => pair[arm].elapsed_ms === null),
    )
  if (pair.baseline.clock_scope !== pair.candidate.clock_scope)
    return notCompared("different_clock_scope", ARMS)
  return shareLower(
    pair,
    { baseline: { elapsed_ms: baseline }, candidate: { elapsed_ms: candidate } },
    (time) => time.elapsed_ms,
  )
}

function shareLower<Value extends object>(
  pair: RunPair,
  values: Readonly<Record<Arm, Value>>,
  amountOf: (value: Value) => number,
): Shared<Value> {
  const [baseline, candidate] = [amountOf(values.baseline), amountOf(values.candidate)]
  const used_more =
    baseline === candidate ? "equal" : baseline > candidate ? "baseline" : "candidate"
  // On equal values the limit keeps the label that claims less, which is the submitter's.
  const isCandidateLower =
    used_more === "equal"
      ? pair.candidate.provenance === "operator_declared_unverified"
      : used_more === "baseline"
  const lower = isCandidateLower ? "candidate" : "baseline"
  return {
    state: "shared",
    limit: { ...values[lower], provenance: pair[lower].provenance },
    used_more,
  }
}

function readWithin(pair: RunPair, limits: Limits) {
  return readPoints(limits, lastWithin(pair.baseline, limits), lastWithin(pair.candidate, limits))
}

function readPoints(
  limits: Limits,
  baseline: ScorePoint | null,
  candidate: ScorePoint | null,
): Exclude<Reading, NotCompared<LimitReason>> {
  if (baseline === null || candidate === null)
    return { state: "no_recorded_score", ...limits, baseline, candidate }
  const score_difference = decimalDifference(candidate.score, baseline.score)
  return { state: "compared", ...limits, baseline, candidate, score_difference }
}

/**
 * The last recorded score within the limits, or null when the records do not show which one it is.
 * It is not the best one: to take the best would use the score to choose the moment.
 */
function lastWithin(run: CostScoreRun, { cost_limit, time_limit }: Limits): ScorePoint | null {
  const points = recordedPoints(run)
  const inTime = points.filter(
    ({ elapsed_ms }) =>
      time_limit === null || (elapsed_ms !== null && elapsed_ms <= time_limit.elapsed_ms),
  )
  if (cost_limit === null) return inTime.at(-1) ?? null
  // The cost never becomes lower, so a score without a cost is in here when a later score is.
  const inCost = points.slice(
    0,
    points.findLastIndex(({ cost }) => cost !== null && cost.amount <= cost_limit.amount) + 1,
  )
  const next = inTime[inCost.length]
  if (next === undefined) return inTime.at(-1) ?? null
  // A next score without a cost can also be within the limit, so an older score is no answer.
  return next.cost === null ? null : (inCost.at(-1) ?? null)
}

/** Whether the run of this arm has the higher score in a reading. Null when that is not known. */
function isHigherIn(reading: Reading, arm: Arm): boolean | null {
  if (reading.state !== "compared") return null
  return reading[arm].score > reading[arm === "candidate" ? "baseline" : "candidate"].score
}

function higherScoreUse(higher: Arm, usedMore: UsedMore, atLimit: Reading): HigherScoreUse {
  if (atLimit.state === "not_compared") return "not_comparable"
  const isStillHigher = isHigherIn(atLimit, higher)
  if (usedMore !== higher)
    return isStillHigher === false ? "less_and_not_higher_at_limit" : "same_or_less"
  if (isStillHigher === null) return "more_and_no_score_at_limit"
  return isStillHigher ? "more_and_higher_at_limit" : "more_and_not_higher_at_limit"
}

function higherScoreAtLimits(higher: Arm, atLimits: Reading): HigherScoreAtLimits {
  if (atLimits.state === "not_compared") return "not_comparable"
  const isStillHigher = isHigherIn(atLimits, higher)
  if (isStillHigher === null) return "no_score_at_limits"
  return isStillHigher ? "higher_at_limits" : "not_higher_at_limits"
}

/** `left - right` in decimal arithmetic on the shortest spelling of both, so 0.9 - 0.7 is 0.2. */
function decimalDifference(left: number, right: number): number {
  const a = decimalParts(left)
  const b = decimalParts(right)
  const exponent = Math.min(a.exponent, b.exponent)
  const units =
    a.units * 10n ** BigInt(a.exponent - exponent) - b.units * 10n ** BigInt(b.exponent - exponent)
  return Number(`${units}e${exponent}`)
}

function decimalParts(value: number): Readonly<{ units: bigint; exponent: number }> {
  const [digits = "", power = "0"] = value.toExponential().split("e")
  const [whole = "", fraction = ""] = digits.split(".")
  return { units: BigInt(`${whole}${fraction}`), exponent: Number(power) - fraction.length }
}

function runRef(run: RunRef): RunRef {
  return { arm: run.arm, repeat_index: run.repeat_index }
}

function frontierRun(run: CostScoreRun): FrontierRun {
  return { ...runRef(run), provenance: run.provenance, acceptance: run.acceptance }
}

function groupSorted<Item>(items: readonly Item[], keyOf: (item: Item) => string) {
  return [...Map.groupBy(items, keyOf)].toSorted(([left], [right]) => (left < right ? -1 : 1))
}

/** Counts states as Eosa does: every run once for completion and once for acceptance. */
function countArm(runs: CostScoreCase["runs"], arm: Arm) {
  const own = runs.filter((run) => run.arm === arm)
  return {
    runs: own.length,
    completion: tally(
      ENDPOINT_STATES,
      own.map((run) => run.completion),
    ),
    acceptance: tally(
      ENDPOINT_STATES,
      own.map((run) => run.acceptance),
    ),
    left_out_of_frontier: tally(
      LEFT_OUT_REASONS,
      own.flatMap(({ frontier }) => (frontier.state === "left_out" ? [frontier.reason] : [])),
    ),
  }
}

function countPairs(pairs: CostScoreCase["pairs"]) {
  const compared = pairs.filter((pair) => pair.state === "compared")
  const higher = (arm: Arm) => {
    const own = compared.flatMap(({ higher_score }) =>
      higher_score?.arm === arm ? [higher_score] : [],
    )
    return {
      ...countUses(HIGHER_SCORE_USES, own),
      cost_and_time: tally(
        HIGHER_SCORE_AT_LIMITS,
        own.map((use) => use.cost_and_time),
      ),
    }
  }
  return {
    compared: compared.length,
    compared_with_run_not_accepted: compared.filter((pair) => pair.not_accepted.length > 0).length,
    not_compared: tally(
      PAIR_REASONS,
      pairs.flatMap((pair) => (pair.state === "not_compared" ? [pair.reason] : [])),
    ),
    higher_score: { baseline: higher("baseline"), candidate: higher("candidate") },
    equal_score: countUses(
      USED_MORE,
      compared.flatMap((pair) => (pair.higher_score === null ? [pair.used_more] : [])),
    ),
  }
}

function countUses<const Key extends string>(
  keys: readonly Key[],
  uses: readonly Readonly<{ cost: Key; time: Key }>[],
) {
  return {
    pairs: uses.length,
    cost: tally(
      keys,
      uses.map((use) => use.cost),
    ),
    time: tally(
      keys,
      uses.map((use) => use.time),
    ),
  }
}

function tally<const Key extends string>(
  keys: readonly Key[],
  values: readonly string[],
): Readonly<Record<Key, number>> {
  return Object.fromEntries(
    keys.map((key) => [key, values.filter((value) => value === key).length]),
  ) as Record<Key, number>
}
