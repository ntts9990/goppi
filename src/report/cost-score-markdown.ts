import {
  type CostScoreCase,
  type CostScoreSummary,
  type FrontierPlace,
  type FrontierRun,
  HIGHER_SCORE_USES,
  type HigherScoreAtLimits,
  type HigherScoreUse,
  LEFT_OUT_REASONS,
  type LeftOutReason,
  type LimitReason,
  PAIR_REASONS,
  type PairComparison,
  type PairReason,
  type Reading,
  type RunRef,
  type UsedMore,
} from "../measurement/cost-score.js"
import {
  ARMS,
  type Arm,
  type Cost,
  type ScorePoint,
  USE_PROVENANCES,
  type Use,
  type UseProvenance,
} from "../measurement/cost-score-records.js"

type CaseRun = CostScoreCase["runs"][number]
type PlottedRun = CaseRun & Readonly<{ cost: Cost; score: number }>
type ComparedPair = Extract<PairComparison, { state: "compared" }>

const CHART_WIDTH = 48
const NAMES_MAX = 3
const NOT_ACCEPTED = "not recorded as accepted"

/** The human view of one cost and score summary. It adds no value that the summary does not have. */
export function renderCostScoreMarkdown(
  summary: CostScoreSummary,
  records: Readonly<{ file_sha256: string }>,
): string {
  const runs = summary.cases.flatMap((item) => item.runs)
  return `${[
    "# Goppi cost and score report",
    "",
    "The user supplied the records file. Goppi did not check who made it or if its values are correct.",
    "This report describes the recorded runs. It makes no decision, and it computes no interval or test.",
    "",
    `- Records file: \`${records.file_sha256}\``,
    `- Score: \`${summary.score.name}\`. A higher score is better. The scores come from the records file. This report did not grade the runs.`,
    `- Runs: ${summary.arms.baseline.runs} baseline and ${summary.arms.candidate.runs} candidate, in ${plural(summary.cases.length, "case")}`,
    ...USE_PROVENANCES.filter((label) => runs.some((run) => run.provenance === label)).map(
      (label) => `- \`${label}\`: ${PROVENANCE_TEXT[label]}`,
    ),
    "",
    ...leadSection(summary),
    "",
    ...runCountSection(summary, runs),
    ...summary.cases.flatMap((item) => ["", ...caseSection(item)]),
    "",
    ...HOW_TO_READ,
  ].join("\n")}\n`
}

const PROVENANCE_TEXT: Readonly<Record<UseProvenance, string>> = {
  operator_declared_unverified:
    "the submitter declared this value, and nobody verified it. It is not a basis for a verdict.",
  runner_reported_estimate:
    "according to the records file, the runner reported this value. It is an estimate, not a provider bill.",
}

const PAIR_REASON_TEXT: Readonly<Record<PairReason, string>> = {
  no_partner: "one run of the pair is not in the records",
  not_finished: "a run did not finish",
  no_score: "a run has no score",
}

const HIGHER_SCORE_ROWS: Readonly<Record<HigherScoreUse, string>> = {
  more_and_not_higher_at_limit: "Used more. At the same limit its score was not higher",
  less_and_not_higher_at_limit: "Used less, but at the same limit its score was not higher",
  more_and_higher_at_limit: "Used more. At the same limit its score was also higher",
  more_and_no_score_at_limit: "Used more. Its score at the same limit is not known",
  same_or_less: "Did not use more",
  not_comparable: "Cannot be compared",
}

function leadSection(summary: CostScoreSummary): readonly string[] {
  const { pairs } = summary
  const equal = pairs.equal_score
  const total = PAIR_REASONS.reduce((sum, key) => sum + pairs.not_compared[key], pairs.compared)
  return [
    "## Is the higher score still there at the same cost and time?",
    "",
    `A pair is the baseline run and the candidate run of the same case and repeat. This report compared ${pairs.compared} of ${plural(total, "pair")}.`,
    ...PAIR_REASONS.filter((reason) => pairs.not_compared[reason] > 0).map(
      (reason) =>
        `- Not compared: ${pairs.not_compared[reason]}, because ${PAIR_REASON_TEXT[reason]}.`,
    ),
    ...(pairs.compared_with_run_not_accepted === 0
      ? []
      : [
          `- In ${pairs.compared_with_run_not_accepted} of the compared pairs, a run is ${NOT_ACCEPTED}.`,
        ]),
    ...(equal.pairs === 0
      ? []
      : [
          `- Equal scores at the end: ${equal.pairs}. The candidate cost more in ${equal.cost.candidate}, and the baseline cost more in ${equal.cost.baseline}. The costs are equal in ${equal.cost.equal} and cannot be compared in ${equal.cost.not_comparable}.`,
        ]),
    "",
    "The limit at the same cost is the lower of the two costs of a pair. The limit at the same time is the shorter of the two times. At the same cost and time together, both limits apply. The score of a run at a limit is its last recorded score within that limit, not its best one. Look at the recorded cost and time, because they can be far below the limit.",
    "",
    ...answer(summary),
  ]
}

/** The answer to the question of the section. What the records do not show comes first. */
function answer({ pairs, cases }: CostScoreSummary): readonly string[] {
  const { baseline, candidate } = pairs.higher_score
  const count = baseline.pairs + candidate.pairs
  if (count === 0)
    return [
      pairs.compared === 0
        ? "The answer is not known, because this report compared no pair. Next action: record a finished run with a score for each arm of the same case and repeat."
        : "In each compared pair, the two scores at the end are equal, so no run has the higher score there.",
    ]
  const counted = (use: "cost" | "time", codes: readonly HigherScoreUse[]) =>
    codes.reduce((sum, code) => sum + baseline[use][code] + candidate[use][code], 0)
  const inPairs = (...codes: readonly HigherScoreUse[]) =>
    `${counted("cost", codes)} of ${plural(count, "pair")} at the same cost, and ${counted("time", codes)} of ${count} at the same time.`
  const together = (...codes: readonly HigherScoreAtLimits[]) =>
    codes.reduce(
      (sum, code) => sum + baseline.cost_and_time[code] + candidate.cost_and_time[code],
      0,
    )
  const lost = lostLeads(cases)
  const action = nextAction((code) => counted("cost", [code]) + counted("time", [code]) > 0)
  // The report gives one next action. Both limits together can be the only place without a score.
  const togetherAction =
    action === "" && together("no_score_at_limits") > 0 ? RECORD_SCORES_ACTION : ""
  return [
    `In ${plural(count, "compared pair")}, one run has the higher score at the end: the candidate in ${candidate.pairs} and the baseline in ${baseline.pairs}. Its score at the limits:`,
    "",
    `- Not known: ${inPairs("more_and_no_score_at_limit", "not_comparable")}${action}`,
    `- Not higher: ${inPairs("more_and_not_higher_at_limit", "less_and_not_higher_at_limit")}`,
    `- Also higher, or the run did not use more: ${inPairs("more_and_higher_at_limit", "same_or_less")}`,
    `- At the same cost and time together: not known in ${together("no_score_at_limits", "not_comparable")} of ${plural(count, "pair")}, not higher in ${together("not_higher_at_limits")}, and also higher in ${together("higher_at_limits")}.${togetherAction}`,
    "",
    "If the score of the other run at a limit is not known, a run that did not use more counts in the third line, not in the first.",
    "",
    "Each number in the next table is a number of pairs, not a cost or a time. The first row has all pairs. Below it, each pair is in one row for the cost and in one row for the time.",
    "",
    "| The run with the higher score at the end | Candidate: cost | Candidate: time | Baseline: cost | Baseline: time |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| All pairs with a higher score | ${candidate.pairs} | ${candidate.pairs} | ${baseline.pairs} | ${baseline.pairs} |`,
    ...HIGHER_SCORE_USES.map(
      (use) =>
        `| ${HIGHER_SCORE_ROWS[use]} | ${candidate.cost[use]} | ${candidate.time[use]} | ${baseline.cost[use]} | ${baseline.time[use]} |`,
    ),
    ...(lost.length === 0 ? [] : ["", ...lostTable(lost)]),
  ]
}

const RECORD_SCORES_ACTION =
  " Next action: record scores during the runs, each with its cost and its time (`checkpoints`)."

/** One next action when an answer is not known. A missing score comes before a missing use. */
function nextAction(has: (code: HigherScoreUse) => boolean): string {
  if (has("more_and_no_score_at_limit")) return RECORD_SCORES_ACTION
  return has("not_comparable")
    ? " Next action: give the two runs of a pair costs in one currency and times on one clock."
    : ""
}

type LostLead = Readonly<{
  case_id: string
  pair: ComparedPair & Readonly<{ repeat_index: number }>
  limits: readonly LabelledReading[]
}>

const NOT_HIGHER: readonly (HigherScoreUse | HigherScoreAtLimits)[] = [
  "more_and_not_higher_at_limit",
  "less_and_not_higher_at_limit",
  "not_higher_at_limits",
]

/**
 * Each pair with a limit where its higher score is not there. The codes of the pair select the
 * limits, so the rows, the numbers of the answer and the machine-readable data cannot disagree.
 */
function lostLeads(cases: CostScoreSummary["cases"]): readonly LostLead[] {
  return cases.flatMap(({ case_id, pairs }) =>
    pairs.flatMap((pair) => {
      if (pair.state === "not_compared" || pair.higher_score === null) return []
      const { higher_score } = pair
      const readings = limitReadings(pair)
      const limits = (["cost", "time", "cost_and_time"] as const)
        .filter((use) => NOT_HIGHER.includes(higher_score[use]))
        .map((use) => readings[use])
      return limits.length === 0 ? [] : [{ case_id, pair, limits }]
    }),
  )
}

function lostTable(lost: readonly LostLead[]): readonly string[] {
  return [
    "The pairs with a limit where the score is not higher. The rows show the end of each pair, and each of these limits:",
    "",
    `| Case | Repeat ${READING_HEADER}`,
    `| --- | ---: ${READING_ALIGNMENT}`,
    ...lost.flatMap(({ case_id, pair, limits }) =>
      [endRow(pair), ...limits.map(readingRow)].map(
        (row) => `| \`${case_id}\` | ${pair.repeat_index} ${row}`,
      ),
    ),
  ]
}

/** One name for each way a run can end, from Eosa's completion state and acceptance state. */
const RUN_ENDS = [
  ["reached", "reached", "finished, accepted"],
  ["reached", "failed_before_endpoint", "finished, not accepted"],
  ["reached", "censored", "finished, not accepted when last observed"],
  ["reached", "missing", "finished, acceptance not recorded"],
  ["censored", "censored", "not finished when last observed"],
  ["failed_before_endpoint", "failed_before_endpoint", "failed before it finished"],
  ["missing", "missing", "not recorded"],
] as const

function endText(run: CaseRun): string {
  const end = RUN_ENDS.find(
    ([completion, acceptance]) => completion === run.completion && acceptance === run.acceptance,
  )
  if (end === undefined) throw new TypeError("a run has no name for its end")
  return end[2]
}

const LEFT_OUT_TEXT: Readonly<Record<LeftOutReason, string>> = {
  no_cost: "no cost",
  not_finished: "not finished",
  not_accepted: NOT_ACCEPTED,
  no_score: "no score",
}

function runCountSection({ arms }: CostScoreSummary, runs: readonly CaseRun[]): readonly string[] {
  const ended = (arm: Arm, text: string) =>
    runs.filter((run) => run.arm === arm && endText(run) === text).length
  const leftOut = runs.filter((run) => run.frontier.state === "left_out").length
  return [
    "## Runs by end, and runs left out",
    "",
    "The cost frontier holds the finished runs of a case that no other finished run beats. One run beats another when it has at least the same score for a lower cost, or a higher score for the same cost.",
    "",
    `The cost frontier leaves out ${leftOut} of ${plural(runs.length, "run")}. Each of these runs counts once, under the first reason in this table that applies to it. \`no cost\` does not mean that the run was free. It means that the records do not have its cost.`,
    "",
    "| Runs | Baseline | Candidate |",
    "| --- | ---: | ---: |",
    `| All | ${arms.baseline.runs} | ${arms.candidate.runs} |`,
    ...RUN_ENDS.map(
      ([, , text]) => `| End: ${text} | ${ended("baseline", text)} | ${ended("candidate", text)} |`,
    ),
    ...LEFT_OUT_REASONS.map(
      (reason) =>
        `| Left out of the cost frontier: ${LEFT_OUT_TEXT[reason]} | ${arms.baseline.left_out_of_frontier[reason]} | ${arms.candidate.left_out_of_frontier[reason]} |`,
    ),
  ]
}

function caseSection(item: CostScoreCase): readonly string[] {
  return [
    `## Case \`${item.case_id}\``,
    "",
    ...costFrontierSection(item),
    "",
    "### Runs",
    "",
    "| Run | End | Score | Cost | Time and agents | Cost frontier | Cost frontier of accepted runs |",
    "| --- | --- | ---: | --- | --- | --- | --- |",
    ...item.runs.map(
      (run) =>
        `| ${runName(run)} | ${endText(run)} | ${run.score ?? "no score"} | ${costText(run)} | ${timeAndAgentsText(run)} | ${placeText(run, "frontier", item.runs)} | ${placeText(run, "accepted_frontier", item.runs)} |`,
    ),
    ...timeFrontierSection(item),
    "",
    "### Baseline and candidate at the same cost and time",
    ...item.pairs.flatMap((pair) => [
      "",
      ...(pair.state === "compared"
        ? pairSection(pair)
        : [
            `Repeat ${pair.repeat_index}: not compared, because ${PAIR_REASON_TEXT[pair.reason]} (${pair.arms.join(" and ")}).`,
          ]),
    ]),
  ]
}

function costFrontierSection(item: CostScoreCase): readonly string[] {
  if (item.cost_frontiers.length === 0)
    return ["No cost frontier: no finished run in this case has both a cost and a score."]
  return item.cost_frontiers.flatMap(({ currency }, index) => {
    const runs = item.runs.filter(
      (run): run is PlottedRun =>
        run.frontier.state !== "left_out" && run.cost?.currency === currency,
    )
    const [only] = runs
    return [
      ...(index === 0 ? [] : [""]),
      `### Score and cost in ${currency}`,
      "",
      ...(only !== undefined && runs.length === 1
        ? [
            `Only ${runText(only)} has a score and a cost in ${currency}: ${only.score} for ${costText(only)}. There is no other run to compare it with.`,
          ]
        : costChart(runs)),
    ]
  })
}

/**
 * A chart in plain text, because the report is read in terminals and in Markdown viewers. Each
 * row is one recorded score, so no score is rounded; only the place of a mark is.
 */
function costChart(runs: readonly PlottedRun[]): readonly string[] {
  const most = runs.reduce((a, b) => (b.cost.amount > a.cost.amount ? b : a))
  const column = (amount: number) =>
    most.cost.amount === 0 ? 0 : Math.round((amount / most.cost.amount) * (CHART_WIDTH - 1))
  const rows = [...Map.groupBy(runs, (run) => run.score)].toSorted(([a], [b]) => b - a)
  const margin = Math.max("score".length, ...rows.map(([score]) => String(score).length))
  let nextStep = CHART_WIDTH
  const lines = rows.map(([score, level]) => {
    const cells = Array.from({ length: CHART_WIDTH }, () => " ")
    const byCost = level.toSorted((a, b) => a.cost.amount - b.cost.amount)
    for (const run of byCost) cells[column(run.cost.amount)] = "o"
    const [cheapest] = byCost
    if (cheapest?.frontier.state === "on_frontier") {
      const start = column(cheapest.cost.amount)
      for (let at = start + 1; at < nextStep; at += 1) if (cells[at] === " ") cells[at] = "-"
      cells[start] = "*"
      nextStep = start
    }
    return `${String(score).padStart(margin)} |${cells.join("")}| ${chartNames(byCost)}`
  })
  const indent = " ".repeat(margin)
  return [
    "```text",
    "score".padStart(margin),
    ...lines,
    `${indent} +${"-".repeat(CHART_WIDTH)}+`,
    `${indent}  0${" ".repeat(CHART_WIDTH - 2)}${amountText(most.cost)} (${most.provenance})`,
    "* on the cost frontier   o not on it   - highest final score for at most that cost",
    ...(runs.some((run) => run.acceptance !== "reached") ? [`! ${NOT_ACCEPTED}`] : []),
    "```",
  ]
}

function chartNames(runs: readonly PlottedRun[]): string {
  const names = runs.map((run) => `${runName(run)}${run.acceptance === "reached" ? "" : "!"}`)
  return `${shortList(names)} (${labels(runs).join(", ")})`
}

function placeText(
  run: CaseRun,
  key: "frontier" | "accepted_frontier",
  runs: readonly CaseRun[],
): string {
  const place: FrontierPlace = run[key]
  if (place.state === "left_out") return `left out: ${LEFT_OUT_TEXT[place.reason]}`
  if (place.state === "not_on_frontier") {
    const { arm, repeat_index } = place.covered_by
    const cover = runs.find((other) => other.arm === arm && other.repeat_index === repeat_index)
    if (cover === undefined) throw new TypeError("a frontier run is not in its case")
    return `not on it: ${runName(cover)} has ${cover.score} for ${costText(cover)}`
  }
  const isOnlyRun = !runs.some(
    (other) =>
      other !== run &&
      other[key].state !== "left_out" &&
      other.cost?.currency === run.cost?.currency,
  )
  if (isOnlyRun) return "no other run to compare"
  return place.same_as === null
    ? "on it"
    : `on it, with the same cost and score as ${runName(place.same_as)}`
}

function timeFrontierSection({ runs, time_frontiers }: CostScoreCase): readonly string[] {
  if (time_frontiers.length === 0) return []
  const untimed = runs.filter(
    (run) => run.completion === "reached" && run.score !== null && run.elapsed_ms === null,
  )
  const unfinished = runs.filter(
    (run) => run.completion !== "reached" && (run.score !== null || run.checkpoints.length > 0),
  )
  return [
    ...time_frontiers.flatMap(({ clock_scope, steps }) => [
      "",
      `### Best recorded score by time, clock \`${clock_scope}\``,
      "",
      "| Time | Score | Run |",
      "| --- | ---: | --- |",
      ...steps.map(
        (step) =>
          `| ${reported([duration(step.elapsed_ms)], ...labels(step.runs))} | ${step.score} | ${shortList(step.runs.map(runText))} |`,
      ),
    ]),
    ...(untimed.length === 0
      ? []
      : [
          "",
          `Final scores that are in no time table, because the run has no time: ${shortList(untimed.map(runName))}.`,
        ]),
    ...(unfinished.length === 0
      ? []
      : [
          "",
          `Scores that are in no time table, because the run did not finish: ${shortList(unfinished.map(runName))}.`,
        ]),
  ]
}

const READING_HEADER =
  "| Compared at | Baseline score | Baseline recorded at | Candidate score | Candidate recorded at | Candidate minus baseline |"
const READING_ALIGNMENT = "| --- | ---: | --- | ---: | --- | ---: |"

type LabelledReading = readonly [label: string, reading: Reading]

function limitReadings({ same_cost, same_time, same_cost_and_time }: ComparedPair) {
  return {
    cost: ["The same cost", same_cost],
    time: ["The same time", same_time],
    cost_and_time: ["The same cost and time", same_cost_and_time],
  } as const satisfies Readonly<Record<string, LabelledReading>>
}

function pairSection(pair: ComparedPair & Readonly<{ repeat_index: number }>): readonly string[] {
  const { cost, time, cost_and_time } = limitReadings(pair)
  return [
    `Repeat ${pair.repeat_index}: ${pairText(pair)}`,
    "",
    READING_HEADER,
    READING_ALIGNMENT,
    endRow(pair),
    ...[cost, time, cost_and_time].map(readingRow),
  ]
}

const HIGHER_SCORE_COST: Readonly<Record<HigherScoreUse, string>> = {
  more_and_not_higher_at_limit: "It cost more. At the same cost its score was not higher.",
  less_and_not_higher_at_limit: "It cost less. At the same cost its score was not higher.",
  more_and_higher_at_limit: "It cost more. At the same cost its score was also higher.",
  more_and_no_score_at_limit:
    "It cost more. The records do not show its score at the same cost, so it is not known if its score was higher there.",
  same_or_less: "It did not cost more.",
  not_comparable: "The costs cannot be compared.",
}
const HIGHER_SCORE_TIME: Readonly<Record<HigherScoreUse, string>> = {
  more_and_not_higher_at_limit: "It took more time. At the same time its score was not higher.",
  less_and_not_higher_at_limit: "It took less time. At the same time its score was not higher.",
  more_and_higher_at_limit: "It took more time. At the same time its score was also higher.",
  more_and_no_score_at_limit:
    "It took more time. The records do not show its score at the same time, so it is not known if its score was higher there.",
  same_or_less: "It did not take more time.",
  not_comparable: "The times cannot be compared.",
}
const HIGHER_SCORE_COST_AND_TIME: Readonly<Record<HigherScoreAtLimits, string>> = {
  higher_at_limits: "At the same cost and time together, its score was also higher.",
  not_higher_at_limits: "At the same cost and time together, its score was not higher.",
  no_score_at_limits: "The records do not show both scores at the same cost and time together.",
  not_comparable: "The runs cannot be compared at the same cost and time together.",
}
const EQUAL_SCORE_COST: Readonly<Record<UsedMore, string>> = {
  baseline: "The baseline cost more.",
  candidate: "The candidate cost more.",
  equal: "The costs are equal.",
  not_comparable: "The costs cannot be compared.",
}
const EQUAL_SCORE_TIME: Readonly<Record<UsedMore, string>> = {
  baseline: "The baseline took more time.",
  candidate: "The candidate took more time.",
  equal: "The times are equal.",
  not_comparable: "The times cannot be compared.",
}

function pairText({ higher_score, used_more, not_accepted }: ComparedPair): string {
  const result =
    higher_score === null
      ? `both runs have the same score at the end. ${EQUAL_SCORE_COST[used_more.cost]} ${EQUAL_SCORE_TIME[used_more.time]}`
      : `the ${higher_score.arm} has the higher score at the end. ${HIGHER_SCORE_COST[higher_score.cost]} ${HIGHER_SCORE_TIME[higher_score.time]} ${HIGHER_SCORE_COST_AND_TIME[higher_score.cost_and_time]}`
  return not_accepted.length === 0
    ? result
    : `${result} Not recorded as accepted: ${not_accepted.join(" and ")}.`
}

const LIMIT_REASON_TEXT: Readonly<Record<LimitReason, (arms: readonly Arm[]) => string>> = {
  no_cost: (arms) => `no cost for the ${arms.join(" and the ")}`,
  no_time: (arms) => `no time for the ${arms.join(" and the ")}`,
  different_currency: () => "the currencies are different",
  different_clock_scope: () => "the clocks are different",
}

/** The only row with the final result of each run, so it says which result was not accepted. */
function endRow({ end, not_accepted }: ComparedPair): string {
  const cells = ARMS.map((arm) =>
    pointCells(end[arm], not_accepted.includes(arm) ? `, ${NOT_ACCEPTED}` : ""),
  )
  return `| The end of each run | ${cells.join(" | ")} | ${differenceText(end)} |`
}

function readingRow([label, reading]: LabelledReading): string {
  if (reading.state === "not_compared")
    return `| ${label} | - | - | - | - | not compared: ${LIMIT_REASON_TEXT[reading.reason](reading.arms)} |`
  const { cost_limit, time_limit } = reading
  const limits = [
    ...(cost_limit === null ? [] : [reported([amountText(cost_limit)], cost_limit.provenance)]),
    ...(time_limit === null
      ? []
      : [reported([duration(time_limit.elapsed_ms)], time_limit.provenance)]),
  ]
  const cells = ARMS.map((arm) => pointCells(reading[arm]))
  return `| ${label}: at most ${limits.join(" and ")} | ${cells.join(" | ")} | ${differenceText(reading)} |`
}

function pointCells(point: ScorePoint | null, note = ""): string {
  return point === null ? "not known | -" : `${point.score}${note} | ${recordedAtText(point)}`
}

function differenceText(reading: Reading): string {
  if (reading.state === "not_compared") return "not compared"
  if (reading.state === "no_recorded_score") return "not known"
  return reading.score_difference > 0
    ? `+${reading.score_difference}`
    : String(reading.score_difference)
}

const MISSING_TEXT: Readonly<Record<UseProvenance, string>> = {
  operator_declared_unverified: "not declared",
  runner_reported_estimate: "unknown",
}

/** A missing value names who did not give it, so that it never reads as zero or as free. */
function missing(name: "cost" | "time", provenance: UseProvenance): string {
  return `no ${name} (${MISSING_TEXT[provenance]})`
}

/** Puts the label of who reported them directly after the values. */
function reported(values: readonly string[], ...provenances: readonly UseProvenance[]): string {
  return `${values.join(", ")} (${provenances.map((label) => `\`${label}\``).join(", ")})`
}

function costText({ cost, provenance }: Use): string {
  return cost === null ? missing("cost", provenance) : reported([amountText(cost)], provenance)
}

function timeText({ elapsed_ms, provenance }: Use): string {
  return elapsed_ms === null
    ? missing("time", provenance)
    : reported([duration(elapsed_ms)], provenance)
}

/** Says only that a value is not there. The table of runs says who did not give it. */
function recordedAtText({ cost, elapsed_ms, provenance }: Use): string {
  if (cost !== null && elapsed_ms !== null)
    return reported([amountText(cost), duration(elapsed_ms)], provenance)
  return [
    cost === null ? "no recorded cost" : reported([amountText(cost)], provenance),
    elapsed_ms === null ? "no recorded time" : reported([duration(elapsed_ms)], provenance),
  ].join(", ")
}

function timeAndAgentsText(run: CaseRun): string {
  const agents = [
    ...(run.agent_count === null ? [] : [plural(run.agent_count, "agent")]),
    ...(run.agent_hours === null ? [] : [`${run.agent_hours} agent-hours`]),
  ]
  if (agents.length === 0) return timeText(run)
  return run.elapsed_ms === null
    ? `${timeText(run)}, ${reported(agents, run.provenance)}`
    : reported([duration(run.elapsed_ms), ...agents], run.provenance)
}

function amountText({ amount, currency }: Cost): string {
  return `${amount} ${currency}`
}

function duration(ms: number): string {
  const parts = [
    [Math.floor(ms / 3_600_000), "h"],
    [Math.floor((ms % 3_600_000) / 60_000), "min"],
    [(ms % 60_000) / 1_000, "s"],
  ].flatMap(([value, unit]) => (value === 0 ? [] : [`${value} ${unit}`]))
  return parts.length === 0 ? "0 s" : parts.join(" ")
}

function runName(run: RunRef): string {
  return `${run.arm} ${run.repeat_index}`
}

/** The name of a run where the report does not show its end in the same row. */
function runText(run: FrontierRun): string {
  return run.acceptance === "reached" ? runName(run) : `${runName(run)} (${NOT_ACCEPTED})`
}

function labels(runs: readonly FrontierRun[]): readonly UseProvenance[] {
  return USE_PROVENANCES.filter((label) => runs.some((run) => run.provenance === label))
}

function shortList(names: readonly string[]): string {
  const shown = names.slice(0, NAMES_MAX).join(", ")
  return names.length <= NAMES_MAX ? shown : `${shown} and ${names.length - NAMES_MAX} more`
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

const HOW_TO_READ = [
  "## How to read this report",
  "",
  "- Not known: the records do not show the score of a run at a limit. The run has no recorded score within the limit, or its next score has no cost and can also be within the limit. The report does not estimate a score between two recorded points.",
  "- Cost frontier: it uses the final score of each run, which is the score at its end. It does not use the time. It always has the lowest cost of the runs that it does not leave out, also when the score there is low, and the highest score of these runs, also when the cost there is high.",
  "- Attempts: the cost frontier does not count them. An arm with more repeats has more chances, and the cost of a run that is left out is not in the chart.",
  "- Chart: each row is one recorded score, so the distance between rows has no scale. The place of a mark is approximate. The table of runs has the exact cost.",
  "- Best recorded score by time: the same rule with the time in place of the cost. It also uses the scores recorded during a finished run.",
  "- Missing values: `no cost` and `no time` do not mean zero. `not declared` means that the submission does not have the value. `unknown` means that the runner could not record it. A recorded zero is shown as 0.",
  "- Currency and clock: the report never adds, converts or compares costs in different currencies. It does not compare times from different clocks.",
  "- Agents: the same time is not the same work. A run with more agents can do more in the same time.",
  "- Cases: the report does not combine the scores of different cases. Repeats of one case are not independent cases.",
] as const
