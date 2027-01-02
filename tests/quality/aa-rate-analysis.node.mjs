import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

import { amountText, micros } from "../../experiments/aa-rate/lib/amount.mjs"
import {
  ANALYSIS_SCHEMA,
  analyze,
  pilotLinkErrors,
  theoryErrors,
} from "../../experiments/aa-rate/lib/analysis.mjs"
import { buildAssignment } from "../../experiments/aa-rate/lib/assignment.mjs"
import { documentDigest } from "../../experiments/aa-rate/lib/canonical.mjs"
import { schemaErrors } from "../../experiments/aa-rate/lib/json-schema-subset.mjs"
import {
  analysisSources,
  documentValueErrors,
  hasFrozenRule,
  preregistrationErrors,
  ruleSources,
} from "../../experiments/aa-rate/lib/preregistration.mjs"
import { productRule } from "../../experiments/aa-rate/lib/product-rule.mjs"
import { resultErrors } from "../../experiments/aa-rate/lib/result.mjs"
import {
  binomialUpperTail,
  clopperPearson,
  signTest,
} from "../../experiments/aa-rate/lib/statistics.mjs"
import {
  discordance,
  exchangeProbability,
  signalCells,
  signalProbability,
} from "../../experiments/aa-rate/lib/theory.mjs"

/**
 * The analysis of the A/A rate study. These tests read synthetic files only: no session runs,
 * and no model or provider is called. The judgement of a bundle comes from the measurement code
 * of goppi, and the tests compare it with `tangoScoreInterval` of the same checkout.
 */
const study = fileURLToPath(new URL("../../experiments/aa-rate/", import.meta.url))
const example = (name) => JSON.parse(readFileSync(join(study, "examples", name), "utf8"))
const JUDGEMENT = {
  alpha: "0.05",
  minimum_meaningful_improvement: "0.05",
  non_inferiority_margin: "0.1",
  minimum_pairs: 12,
}
const judge = await productRule(JUDGEMENT)
// `productRule` registered the TypeScript loader, so this import reads the product source.
const { tangoScoreInterval } = await import(
  new URL("../../src/measurement/fixed-horizon.ts", import.meta.url).href
)
const cells = signalCells(judge, 12)
const TASKS = Array.from({ length: 12 }, (_, index) => `task-${String(index + 1).padStart(2, "0")}`)
const percent = (value, places) => `${(value * 100).toFixed(places)}%`
/** A document of the study with one space at each line end. */
const documentText = (file) => readFileSync(join(study, file), "utf8").replace(/\s+/g, " ")

/** The pairs of a 12-task bundle with `failPass` pairs for the candidate and `passFail` against. */
function pairs(failPass, passFail, count = 12) {
  return Array.from({ length: count }, (_, index) => ({
    task_id: TASKS[index] ?? `task-${index + 1}`,
    baseline:
      index >= failPass && index < failPass + passFail
        ? true
        : index % 2 === 0 && index >= failPass + passFail,
    candidate: index < failPass ? true : index % 2 === 0 && index >= failPass + passFail,
  }))
}

// ---- synthetic studies

const time = (ms) => new Date(ms).toISOString().replace(".000Z", "Z")
const template = example("result.json").sessions.find(
  (entry) => entry.status === "finished" && entry.classified_by === "goppi",
)

const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`

/** The record of a session that started and has no recorded end. */
const unfinished = ({
  session_id,
  preparations,
  started_at,
  cost,
  cli,
  model,
  sampling,
  harness_digest,
}) => ({
  session_id,
  status: "started_not_finished",
  preparations,
  started_at,
  cost,
  cli,
  model,
  sampling,
  harness_digest,
})

/**
 * A valid result file for `assignment`. `stateOf(planned)` gives the state of each session:
 * `passed`, `failed`, `infra`, `unknown`, `time_cap` (no classification of goppi),
 * `time_cap_graded` (goppi gave an outcome), `output_cap`, `other_model`, `unfinished`,
 * `after_time_cap` and `after_error` (the arm run ended before the session) or `not_started`
 * (the campaign stopped). A number in `durationOf` sets the session time. A session at the time
 * limit has the time of that limit. Each arm run has its own goppi file. Each session has the
 * configuration of the values.
 */
function resultOf(assignment, preregistration, stateOf, durationOf = () => 2_000) {
  const start = Date.parse("2026-01-01T00:00:00Z")
  let clock = start
  const { goppi_file: _file, outcome: _outcome, ...unclassified } = template
  const { configuration } = preregistration
  const sessions = assignment.sessions.map((planned) => {
    const state = stateOf(planned)
    const skipped = {
      not_started: { reason: "operator_stop" },
      after_time_cap: { reason: "session_time_cap" },
      after_error: { reason: "arm_run_ended", detail: "The baseline run ended early." },
    }[state]
    if (skipped !== undefined)
      return { session_id: planned.session_id, status: "not_started", ...skipped }
    const duration = state.startsWith("time_cap")
      ? preregistration.limits.session.duration_ms + 150
      : durationOf(planned)
    const started = clock
    clock += duration + 100
    const base = {
      ...unclassified,
      cli: configuration.agent_cli,
      model: configuration.model,
      sampling: configuration.sampling,
      harness_digest: configuration.harness.digest,
      session_id: planned.session_id,
      started_at: time(started),
      ended_at: time(started + duration),
      duration_ms: duration,
      turns: 1,
      internal_requests: 1,
    }
    const armRun = `${planned.bundle_id}-${planned.arm}`
    const byGoppi = { ...base, goppi_file: { name: `${armRun}.json`, sha256: digest(armRun) } }
    switch (state) {
      case "passed":
      case "failed":
        return { ...byGoppi, outcome: state }
      case "output_cap":
        return { ...byGoppi, outcome: "failed", end_reason: "session_output_cap" }
      case "other_model":
        return { ...byGoppi, outcome: "passed", model: "another-model" }
      case "time_cap":
        return {
          ...base,
          end_state: "unknown",
          end_reason: "session_time_cap",
          classified_by: "runner",
        }
      case "time_cap_graded":
        return { ...byGoppi, outcome: "failed", end_reason: "session_time_cap" }
      case "infra":
        return { ...base, end_state: "infra", end_reason: "error", classified_by: "runner" }
      case "unknown":
        return { ...base, end_state: "unknown", classified_by: "runner" }
      case "unfinished":
        return unfinished(base)
      default:
        throw new Error(`no synthetic session for the state ${state}`)
    }
  })
  const started = sessions.filter((entry) => entry.status !== "not_started")
  const stopped = sessions.some((entry) => entry.reason === "operator_stop")
  const reason = stopped ? "operator_stop" : "completed"
  return {
    schema: "goppi.aa_rate_result.v1",
    study_id: assignment.study_id,
    preregistration_digest: documentDigest(preregistration),
    assignment_digest: documentDigest(assignment),
    pins_digest: preregistration.pins_digest,
    evidence: preregistration.execution.evidence,
    runner: { name: "synthetic test", version: "0" },
    limits: preregistration.limits,
    totals: {
      sessions: started.length,
      turns: started.reduce((sum, entry) => sum + (entry.turns ?? 0), 0),
      duration_ms: clock - start,
      cost: {
        amount: amountText(started.reduce((sum, entry) => sum + micros(entry.cost.amount), 0n)),
        currency: "USD",
      },
    },
    stop: { reason },
    runs: [
      {
        goppi: preregistration.configuration.goppi,
        started_at: time(start),
        ended_at: time(clock),
        duration_ms: clock - start,
        stop_reason: reason,
      },
    ],
    sessions,
  }
}

/** The faults that goppi can give only to the last session of a baseline run that goes on. */
const LAST_SESSION_FAULTS = ["time_cap", "time_cap_graded", "unfinished"]

/**
 * A main study with 12 tasks. `plan[n]` describes bundle n+1: `failPass` and `passFail` set the
 * pairs that differ, and `fault` puts one session of arm `a` into that state: the first
 * session, or the last session for a fault of `LAST_SESSION_FAULTS`. The faults `time_cap_run`
 * and `infra_run` end the arm run. With `time_cap_run`, session 5 reaches the time limit and
 * goppi grades it as failed: the four sessions before it get no outcome, and the later sessions
 * do not start. With `infra_run`, the first session fails and the later sessions do not start.
 * A bundle with the fault `not_started` must be after each bundle that started. With `sessions`
 * false, the study has no result file, as at the freeze of the values. `duration` is the time of
 * each session.
 */
function mainStudy(
  plan,
  { measurement = false, tasks = TASKS, change = () => {}, sessions = true, duration = 2_000 } = {},
) {
  const assignment = buildAssignment({
    studyId: "aa-rate-test",
    purpose: "main",
    tasks,
    bundleCount: plan.length,
    seed: "test-seed",
  })
  const values = example("preregistration.json")
  const preregistration = {
    ...values,
    study_id: assignment.study_id,
    assignment_digest: documentDigest(assignment),
    tasks: tasks.map((id) => ({ ...values.tasks[0], id })),
    limits: {
      campaign: {
        sessions: assignment.sessions.length,
        turns: assignment.sessions.length,
        duration_ms: 172_800_000,
        bundle_reserve_ms: 3_200_000,
        cost: { amount: "1000.00", currency: "USD" },
      },
      session: { ...values.limits.session, turns: 1, duration_ms: 120_000 },
    },
    judgement: { ...JUDGEMENT, sources: values.judgement.sources },
    theory: {
      maximum_signal_probability: "0.035485",
      planning_signal_probability: "0.032449",
      excess_test_level: "0.05",
    },
    gate_budget: {
      per_call_charge: "0.06",
      loop_budgets: ["0.10", "0.20", "0.30"],
      minimum_calls: 2,
      maximum_calls: 10,
    },
  }
  if (measurement) {
    asMeasurement(preregistration)
    const { list: _list, ...sources } = ruleSources()
    preregistration.judgement.sources = sources
    preregistration.pilot = {
      preregistration_digest: documentDigest(example("pilot-preregistration.json")),
      result_digest: documentDigest(example("pilot-result.json")),
      cycle_record_sha256: `sha256:${"2".repeat(64)}`,
    }
  }
  change(preregistration)
  if (!sessions) return { assignment, preregistration }
  const stateOf = (planned) => {
    const number = Number(planned.bundle_id.slice(1))
    const { failPass = 0, passFail = 0, fault } = plan[number - 1]
    const index = tasks.indexOf(planned.task_id)
    if (fault === "not_started") return "not_started"
    if (planned.arm === "a") {
      if (fault === "time_cap_run")
        return index < 4 ? "unknown" : index === 4 ? "time_cap_graded" : "after_time_cap"
      if (fault === "infra_run") return index === 0 ? "infra" : "after_error"
      if (LAST_SESSION_FAULTS.includes(fault) ? index === tasks.length - 1 : index === 0)
        if (fault !== undefined) return fault
    }
    const pair = pairs(failPass, passFail)[index]
    return (planned.arm === "a" ? pair.baseline : pair.candidate) ? "passed" : "failed"
  }
  const result = resultOf(assignment, preregistration, stateOf, () => duration)
  return { assignment, preregistration, result }
}

/** The analysis code and the document of this checkout, as the frozen values hold them. */
function frozenAnalysis() {
  const { sources, document } = analysisSources()
  const { list: _list, ...code } = sources
  return { sources: code, document }
}

/** The sampling settings of the pre-registration document, and one value of the server. */
const SAMPLING = Object.entries({
  max_tokens: "512",
  temperature: "1",
  top_p: "1",
  presence_penalty: "0",
  frequency_penalty: "0",
  reasoning_effort: "none",
  seed: "not_set",
  server_top_k: "20",
  server_context_length: "32768",
}).map(([name, value]) => ({ name, value }))

/**
 * Makes `values` the values of a measurement that is frozen with the code of this checkout. The
 * configuration is the configuration of the pre-registration document.
 */
function asMeasurement(values) {
  values.execution = {
    evidence: "local_model",
    approval: { status: "approved", reference: "synthetic test" },
  }
  values.analysis = frozenAnalysis()
  values.configuration = {
    ...values.configuration,
    goppi: { version: "0.0.6", revision: "094ed76671572b7fe4731565d7b9a37ba8a3fc37" },
    agent_cli: { ...values.configuration.agent_cli, version: "1.8.0" },
    sampling: SAMPLING,
  }
}

/** The sessions of a result in the order of the table. `bundle` selects the sessions of one bundle. */
function recorded({ result, assignment }, bundle) {
  const found = new Map(result.sessions.map((entry) => [entry.session_id, entry]))
  return assignment.sessions
    .filter((planned) => bundle === undefined || planned.bundle_id === bundle)
    .toSorted((left, right) => left.sequence - right.sequence)
    .map((planned) => found.get(planned.session_id))
}

/** The faults that the validator finds in the result of `plan` after `change`, as one text. */
function faults(plan, change = () => {}) {
  const files = mainStudy(plan)
  // The result must not share the limits with the values, so that a test can change one of them.
  files.result.limits = structuredClone(files.result.limits)
  change(files.result, (bundle) => recorded(files, bundle))
  return resultErrors(files.result, files.assignment).join("\n")
}

/** Sets the total time as the time limit counts it: the clock from the first run to the last. */
function countTime(result) {
  const { runs, totals } = result
  totals.duration_ms = Math.max(
    Date.parse(runs.at(-1).ended_at) - Date.parse(runs[0].started_at),
    runs.reduce((sum, run) => sum + run.duration_ms, 0),
  )
}

/** Moves a finished session in time. Its length does not change. */
function moveSession(entry, shift) {
  entry.started_at = time(Date.parse(entry.started_at) + shift)
  entry.ended_at = time(Date.parse(entry.ended_at) + shift)
}

/**
 * Moves each clock time of a study after one point by `step` ms. The point is in the session
 * `entry`, or between that session and the next one. No timer moves.
 */
function moveClock(files, entry, step, { between = false } = {}) {
  const sessions = recorded(files)
  if (!between) entry.ended_at = time(Date.parse(entry.ended_at) + step)
  for (const later of sessions.slice(sessions.indexOf(entry) + 1)) moveSession(later, step)
  const [run] = files.result.runs
  run.ended_at = time(Date.parse(run.ended_at) + step)
  countTime(files.result)
}

/**
 * Divides the one run of a synthetic result into two runs: the runner stopped with `reason`
 * after `last`, and it started again with `next`.
 */
function divideRun(result, last, next, reason) {
  const [run] = result.runs
  const stopped = Date.parse(last.ended_at)
  const again = Date.parse(next.started_at)
  result.runs = [
    {
      ...run,
      ended_at: time(stopped),
      duration_ms: stopped - Date.parse(run.started_at),
      stop_reason: reason,
    },
    { ...run, started_at: time(again), duration_ms: Date.parse(run.ended_at) - again },
  ]
  countTime(result)
}

async function reportOf(files) {
  const { errors, report } = await analyze(files)
  assert.equal(errors, undefined)
  assert.deepEqual(schemaErrors(ANALYSIS_SCHEMA, report), [])
  return report
}

// ---- the judgement of goppi

test("the judgement of a bundle is the interval and the pass rule of goppi", () => {
  for (let failPass = 0; failPass <= 12; failPass += 1)
    for (let passFail = 0; failPass + passFail <= 12; passFail += 1) {
      const bundle = pairs(failPass, passFail)
      const judged = judge(bundle)
      const passPass = bundle.filter((pair) => pair.baseline && pair.candidate).length
      assert.deepEqual(judged.transitions, {
        fail_fail: 12 - failPass - passFail - passPass,
        fail_pass: failPass,
        pass_fail: passFail,
        pass_pass: passPass,
      })
      const interval = tangoScoreInterval(judged.transitions, 0.1)
      assert.equal(judged.evidence.low, interval.low)
      assert.equal(judged.evidence.high, interval.high)
      assert.equal(judged.read, interval.low > 0.05 ? "pass" : "fail")
      assert.equal(cells.has(`${failPass},${passFail}`), judged.read === "pass")
    }
})

test("goppi judges no bundle that has fewer pairs than the frozen pair count", () => {
  assert.equal(judge(pairs(4, 0, 11)).read, "not_measured")
})

/** The tables that the comparison with `goppi cycle` checks: each side of each boundary. */
const BOUNDARY_TABLES = [
  [0, 0, "-0.18398119474747487", "fail"],
  [3, 0, "0.02002350656565638", "fail"],
  [4, 0, "0.08802507367003348", "pass"],
  [5, 1, "-0.002724697619864232", "fail"],
  [6, 1, "0.06033862069673561", "pass"],
  [7, 2, "0.005676231159428094", "fail"],
  [8, 2, "0.06944254382223411", "pass"],
  [9, 3, "0.025323936393504762", "fail"],
  [12, 0, "0.6320376105050503", "pass"],
  [0, 4, "-0.5685083866566503", "fail"],
]

test("the boundary tables of the pre-registration document have the values of goppi", () => {
  const document = readFileSync(join(study, "PREREGISTRATION.md"), "utf8")
  for (const [failPass, passFail, low, read] of BOUNDARY_TABLES) {
    const judged = judge(pairs(failPass, passFail))
    assert.equal(String(judged.evidence.low), low)
    assert.equal(judged.read, read)
    assert.ok(
      document.includes(`| ${failPass} | ${passFail} | ${low} | \`${read}\` |`),
      `the document has no row for ${failPass} and ${passFail}`,
    )
  }
  // The signal cells of 12 pairs, as the document gives them.
  const smallest = (passFail) =>
    Math.min(...[...Array(13).keys()].filter((failPass) => cells.has(`${failPass},${passFail}`)))
  assert.deepEqual([0, 1, 2].map(smallest), [4, 6, 8])
  assert.equal(
    [...cells].some((cell) => Number(cell.split(",")[1]) > 2),
    false,
  )
})

// ---- theory

test("the theoretical signal probabilities of the document come from the rule of goppi", async () => {
  const document = readFileSync(join(study, "PREREGISTRATION.md"), "utf8")
  const equalTasks = (table, count, passRate) =>
    signalProbability(table, Array(count).fill(discordance(passRate)))
  for (const count of [8, 11, 12]) {
    const table =
      count === 12
        ? cells
        : signalCells(await productRule({ ...JUDGEMENT, minimum_pairs: count }), count)
    const row = [0.5, 0.4, 0.3, 0.2].map((rate) => percent(equalTasks(table, count, rate), 4))
    assert.ok(document.includes(`| ${count} | ${row.join(" | ")} |`), `no row for ${count} pairs`)
  }
  assert.equal(percent(equalTasks(cells, 12, 0.5), 4), "3.5485%")
  assert.equal(percent(equalTasks(cells, 12, 0.3), 4), "3.2449%")
  assert.equal(percent(equalTasks(cells, 12, 0.7), 4), "3.2449%")
  assert.equal(percent(equalTasks(cells, 12, 0.2), 4), "2.4896%")
  // The probability is linear in the value of each task, so its largest value is at a corner.
  const corners = [...Array(13).keys()].map((half) =>
    signalProbability(cells, [...Array(half).fill(0.5), ...Array(12 - half).fill(0)]),
  )
  assert.equal(Math.max(...corners), corners[12])
  // Tasks from the wider range decrease the smallest value.
  for (const wide of [1, 2, 4]) {
    const low = signalProbability(cells, [
      ...Array(wide).fill(discordance(0.2)),
      ...Array(12 - wide).fill(discordance(0.3)),
    ])
    assert.ok(
      document.includes(`| ${wide} | ${percent(low, 4)} |`),
      `no row for ${wide} wide tasks`,
    )
  }
})

test("the document gives the detection probabilities of each bundle count", () => {
  const document = readFileSync(join(study, "PREREGISTRATION.md"), "utf8")
  const maximum = 0.035485
  for (const [bundles, sessions] of [
    [150, "3,600"],
    [91, "2,184"],
  ]) {
    let critical = 0
    while (binomialUpperTail(bundles, critical, maximum) > 0.05) critical += 1
    const row = [
      bundles,
      sessions,
      critical,
      percent(binomialUpperTail(bundles, critical, maximum), 1),
      percent(binomialUpperTail(bundles, critical, 2 * maximum), 1),
      percent(binomialUpperTail(bundles, critical, 3 * maximum), 1),
      percent(1 - (1 - 0.032449) ** bundles, 1),
    ]
    assert.ok(document.includes(`| ${row.join(" | ")} |`), `no row for ${bundles} bundles`)
  }
  // A late session loses its bundle unless it is the last session of its run: 22 sessions of a
  // bundle. One session in about 430 at the time limit makes 5% of the bundles not available.
  assert.equal(Math.round(1 / (1 - 0.95 ** (1 / 22))), 429)
  assert.ok(document.includes("`1 - (1 - 1/429)^22` is 0.05"))
})

test("the exact binomial values agree with closed forms", () => {
  assert.ok(Math.abs(binomialUpperTail(10, 1, 0.1) - (1 - 0.9 ** 10)) < 1e-12)
  assert.equal(binomialUpperTail(10, 0, 0.3), 1)
  assert.equal(binomialUpperTail(10, 11, 0.3), 0)
  const none = clopperPearson(0, 150, 0.95)
  assert.equal(none.low, 0)
  assert.ok(Math.abs(none.high - (1 - 0.025 ** (1 / 150))) < 1e-9)
  const all = clopperPearson(20, 20, 0.95)
  assert.equal(all.high, 1)
  assert.ok(Math.abs(all.low - 0.025 ** (1 / 20)) < 1e-9)
  assert.equal(signTest(5, 0).pValue, 0.0625)
  assert.equal(signTest(3, 3).pValue, 1)
  assert.equal(signTest(7, 2).pValue, 0.1796875)
  // 4 pairs that differ give a signal only when all go to the candidate: 1 way of 16.
  assert.equal(exchangeProbability(cells, 4), 1 / 16)
  assert.equal(exchangeProbability(cells, 7), 8 / 128)
  assert.equal(exchangeProbability(cells, 3), 0)
})

// ---- main measurement

const MIXED_PLAN = [
  { failPass: 4 }, // better
  { passFail: 4 }, // worse
  { failPass: 3 }, // unchanged
  { failPass: 6, passFail: 1 }, // better
  { failPass: 5, passFail: 1 }, // unchanged
  { fault: "infra" },
  { fault: "unknown" },
  { fault: "time_cap" },
  { fault: "other_model" },
  { fault: "unfinished" },
  { fault: "time_cap_run" },
  { fault: "infra_run" },
  ...Array(27).fill({}),
  { fault: "not_started" },
]

test("the report counts the signals of goppi and counts each missing state apart", async () => {
  const files = mainStudy(MIXED_PLAN)
  const report = await reportOf(files)
  assert.equal(report.measurement, false)
  assert.deepEqual(
    report.bundles.slice(0, 5).map((bundle) => bundle.comparison.comparison_result),
    ["better", "worse", "unchanged", "better", "unchanged"],
  )
  const first = report.bundles[0].comparison
  assert.equal(first.computed_by, "analysis")
  assert.deepEqual(first.improvement, {
    target_improvement: "pass",
    estimate: "0.3333333333333333",
    interval: { level: "0.9", low: "0.08802507367003348", high: "0.5685083866566503" },
    transitions: { pass_pass: 4, pass_fail: 0, fail_pass: 4, fail_fail: 4 },
  })
  assert.equal(first.worsening.target_improvement, "fail")
  assert.deepEqual(first.worsening.transitions, {
    pass_pass: 4,
    pass_fail: 4,
    fail_pass: 0,
    fail_fail: 4,
  })
  assert.equal(report.bundles[1].comparison.worsening.target_improvement, "pass")
  assert.deepEqual(report.bundles[5].comparison, {
    computed_by: "analysis",
    comparison_result: "not_available",
  })
  // Bundle 8 and bundle 11 have a session at the time limit. In bundle 11, session 5 of the arm
  // run was late and goppi ended the run: 4 sessions before it have no outcome and 7 sessions
  // did not start. That one cause puts bundle 11 into two counts, `session_time_cap` and
  // `unknown`, so the counts add up to more than the 8 bundles. In bundle 12, an error ended
  // the arm run.
  assert.deepEqual(report.bundle_counts, {
    planned: 40,
    judged: 32,
    not_available: 8,
    not_available_with: {
      session_time_cap: 2,
      arm_run_ended: 1,
      infra: 2,
      unknown: 2,
      started_not_finished: 1,
      not_started: 1,
      configuration_mismatch: 1,
    },
  })
  assert.deepEqual(report.sessions.without_outcome, {
    session_time_cap: 8,
    arm_run_ended: 11,
    infra: 2,
    unknown: 5,
    started_not_finished: 1,
    not_started: 24,
    configuration_mismatch: 1,
  })
  assert.equal(report.sessions.passed + report.sessions.failed, 40 * 24 - 52)
  assert.deepEqual(report.bundles[10].sessions_without_outcome, {
    session_time_cap: 7,
    arm_run_ended: 0,
    infra: 0,
    unknown: 4,
    started_not_finished: 0,
    not_started: 0,
    configuration_mismatch: 0,
  })
  // The late session has the outcome that goppi gave, so its pair is complete.
  assert.deepEqual(report.bundles[10].pairs, { planned: 12, complete: 1 })
  assert.equal(report.campaign.stop_reason, "operator_stop")
  const interval = clopperPearson(2, 32, 0.95)
  assert.deepEqual(report.false_improvement, {
    signals: 2,
    judged_bundles: 32,
    rate_if_not_available_are_signals: (10 / 40).toFixed(6),
    rate_if_not_available_are_not_signals: (2 / 40).toFixed(6),
    rate: (2 / 32).toFixed(6),
    interval: {
      method: "clopper_pearson",
      confidence: "0.95",
      low: interval.low.toFixed(6),
      high: interval.high.toFixed(6),
    },
    excess_test: {
      maximum_signal_probability: "0.035485",
      level: "0.05",
      critical_signals: 4,
      p_value: binomialUpperTail(32, 2, 0.035485).toFixed(6),
      excess: false,
    },
    // With the 8 bundles that are not judged as signals: 10 signals in the 40 planned bundles.
    excess_test_if_not_available_are_signals: {
      signals: 10,
      bundles: 40,
      critical_signals: 5,
      p_value: binomialUpperTail(40, 10, 0.035485).toFixed(6),
      excess: true,
    },
  })
  assert.equal(report.false_worsening.signals, 1)
  assert.equal(report.false_worsening.rate, (1 / 32).toFixed(6))
  assert.deepEqual(report.estimate_sign, { above_zero: 4, zero: 27, below_zero: 1 })
  // Bundles with 4, 4, 3, 7 and 6 pairs that differ: 1/16 + 1/16 + 0 + 8/128 + 1/64.
  assert.deepEqual(report.label_exchange, {
    expected_signals: "0.203125",
    expected_rate: (0.203125 / 32).toFixed(6),
  })
  // 8 of 40 bundles are not available: more than the frozen share of 0.05.
  assert.deepEqual(report.conclusion, {
    status: "no_conclusion",
    not_available_share: "0.200000",
    maximum_not_available_share: "0.05",
  })
  assert.deepEqual(report.gate_budget, {
    status: "not_set",
    reason: "not_a_measurement",
    per_call_charge: "0.06",
  })
  // The signal goes to the arm that goppi read as better: `b` for better and `a` for worse.
  const firstArm = (number) => files.assignment.bundles[number - 1].first_arm
  const forFirst = [firstArm(1) === "b", firstArm(4) === "b", firstArm(2) === "a"].filter(Boolean)
  assert.equal(report.order.signals_for_first_arm, forFirst.length)
  assert.equal(report.order.signals_for_second_arm, 3 - forFirst.length)
  assert.equal(
    report.order.by_first_arm[0].judged_bundles + report.order.by_first_arm[1].judged_bundles,
    32,
  )
})

test("a bundle is judged when each session has an outcome, as the result file holds it", async () => {
  // Bundle 1: the last session of arm `a` is at the time limit and has no classification of
  // goppi. Bundle 2: a cut answer of the first session that goppi graded. Bundle 3: the last
  // session of arm `a` is at the time limit and has the outcome that goppi gave.
  const files = mainStudy([
    { fault: "time_cap" },
    { fault: "output_cap" },
    { fault: "time_cap_graded" },
  ])
  const report = await reportOf(files)
  assert.equal(report.campaign.stop_reason, "completed")
  assert.deepEqual(
    report.bundles.map((bundle) => bundle.comparison.comparison_result),
    ["not_available", "unchanged", "unchanged"],
  )
  assert.equal(report.bundles[0].sessions_without_outcome.session_time_cap, 1)
  // The cut answer of task 1 is the outcome `failed` of arm `a`.
  assert.deepEqual(report.bundles[1].comparison.improvement.transitions, {
    pass_pass: 5,
    pass_fail: 0,
    fail_pass: 1,
    fail_fail: 6,
  })
  // The late session of task 12 is the outcome `failed`, so the bundle has its 12 pairs.
  assert.deepEqual(report.bundles[2].pairs, { planned: 12, complete: 12 })
  assert.deepEqual(report.bundles[2].comparison.improvement.transitions, {
    pass_pass: 6,
    pass_fail: 0,
    fail_pass: 0,
    fail_fail: 6,
  })
  const limits = (reached) => ({
    session_output_cap: 0,
    session_time_cap: 0,
    session_turn_cap: 0,
    session_cost_cap: 0,
    ...reached,
  })
  assert.deepEqual(report.tasks[0].a, {
    sessions: 3,
    outcomes: 3,
    passed: 2,
    limit_reached: limits({ session_output_cap: 1 }),
  })
  assert.deepEqual(report.tasks[0].b, {
    sessions: 3,
    outcomes: 3,
    passed: 3,
    limit_reached: limits(),
  })
  assert.deepEqual(report.tasks[11].a, {
    sessions: 3,
    outcomes: 2,
    passed: 0,
    limit_reached: limits({ session_time_cap: 2 }),
  })
})

test("more not-available bundles than the frozen share give no conclusion", async () => {
  const plan = (missing) => [
    ...Array(150 - missing).fill({}),
    ...Array(missing).fill({ fault: "not_started" }),
  ]
  // 7 of 150 is 4.67%, and 8 of 150 is 5.33%.
  const within = await reportOf(mainStudy(plan(7), { measurement: true }))
  assert.equal(within.conclusion.status, "available")
  assert.equal(within.false_improvement.excess_test.critical_signals, 10)
  // With the 7 bundles as signals, the count is below the 10 signals that reject.
  assert.deepEqual(within.false_improvement.excess_test_if_not_available_are_signals, {
    signals: 7,
    bundles: 150,
    critical_signals: 10,
    p_value: binomialUpperTail(150, 7, 0.035485).toFixed(6),
    excess: false,
  })
  assert.deepEqual(within.gate_budget, {
    status: "set",
    per_call_charge: "0.06",
    loop_budget: "0.20",
    gate_calls: 3,
  })
  const above = await reportOf(mainStudy(plan(8), { measurement: true }))
  assert.equal(above.conclusion.status, "no_conclusion")
  assert.deepEqual(above.gate_budget, {
    status: "not_set",
    reason: "no_conclusion",
    per_call_charge: "0.06",
  })
})

test("a rate above the theoretical maximum sets no default budget of the gate", async () => {
  const plan = (signals) => [
    ...Array(signals).fill({ failPass: 4 }),
    ...Array(91 - signals).fill({}),
  ]
  // With 91 bundles, 7 signals or more are in excess of the maximum of 3.5485%.
  const below = await reportOf(mainStudy(plan(6), { measurement: true }))
  assert.equal(below.false_improvement.excess_test.critical_signals, 7)
  assert.equal(below.false_improvement.excess_test.excess, false)
  assert.equal(below.gate_budget.status, "set")
  const above = await reportOf(mainStudy(plan(7), { measurement: true }))
  assert.equal(above.false_improvement.excess_test.excess, true)
  assert.deepEqual(above.gate_budget, {
    status: "not_set",
    reason: "rate_above_theory",
    per_call_charge: "0.06",
  })
  // A budget list that holds too few calls sets no default.
  const small = await reportOf(
    mainStudy(plan(0), {
      measurement: true,
      change(values) {
        values.gate_budget.loop_budgets = ["0.05", "0.10"]
      },
    }),
  )
  assert.deepEqual(small.gate_budget, {
    status: "not_set",
    reason: "no_budget_holds_the_minimum_calls",
    per_call_charge: "0.06",
  })
  // The frozen maximum of calls limits the calls of a large budget.
  const large = await reportOf(
    mainStudy(plan(0), {
      measurement: true,
      change(values) {
        values.gate_budget.loop_budgets = ["0.90"]
      },
    }),
  )
  assert.equal(large.gate_budget.gate_calls, 10)
})

test("bundles that leave the count cannot change the decision about the budget", async () => {
  const plan = (signals, lost) => [
    ...Array(lost).fill({ failPass: 4, fault: "infra" }),
    ...Array(signals).fill({ failPass: 4 }),
    ...Array(150 - signals - lost).fill({}),
  ]
  // 15 signals in 150 bundles are above the theoretical maximum: 10 signals reject.
  const all = await reportOf(mainStudy(plan(15, 0), { measurement: true }))
  assert.equal(all.false_improvement.signals, 15)
  assert.equal(all.false_improvement.excess_test.excess, true)
  assert.equal(all.gate_budget.reason, "rate_above_theory")
  // Attempt: 7 of the 15 bundles get one short session with the time limit as its end reason.
  // The check refuses the record, because the session did not last as long as the limit.
  const hidden = mainStudy(plan(15, 0), { measurement: true })
  for (const number of [1, 2, 3, 4, 5, 6, 7]) {
    const [entry] = recorded(hidden, hidden.assignment.bundles[number - 1].bundle_id)
    delete entry.outcome
    delete entry.goppi_file
    Object.assign(entry, {
      end_state: "unknown",
      end_reason: "session_time_cap",
      classified_by: "runner",
    })
  }
  const { errors } = await analyze(hidden)
  assert.equal(
    errors.filter((error) =>
      /^result: session \S+: the end_reason is session_time_cap, but duration_ms is not a time of at least the time limit of one session$/.test(
        error,
      ),
    ).length,
    7,
  )
  // A record that the check cannot refuse: the same 7 bundles lose one session to an error.
  // 7 of 150 is less than 5%, and the 8 signals in 143 judged bundles are not above the theory.
  // The 15 bundles as signals are above the theory, so the study sets no default budget.
  const lost = await reportOf(mainStudy(plan(8, 7), { measurement: true }))
  assert.equal(lost.conclusion.status, "available")
  assert.deepEqual(
    [lost.false_improvement.signals, lost.false_improvement.judged_bundles],
    [8, 143],
  )
  assert.equal(lost.false_improvement.excess_test.excess, false)
  assert.deepEqual(lost.false_improvement.excess_test_if_not_available_are_signals, {
    signals: 15,
    bundles: 150,
    critical_signals: 10,
    p_value: binomialUpperTail(150, 15, 0.035485).toFixed(6),
    excess: true,
  })
  assert.deepEqual(lost.gate_budget, {
    status: "not_set",
    reason: "rate_above_theory_if_not_available_are_signals",
    per_call_charge: "0.06",
  })
})

test("the analysis refuses files that do not belong together", async () => {
  const refusal = async (change) => {
    const files = mainStudy([{}, {}])
    change(files)
    return ((await analyze(files)).errors ?? []).join("\n")
  }
  assert.match(
    await refusal((files) => {
      files.preregistration.theory.excess_test_level = "0.01"
    }),
    /result: \$\.preregistration_digest: must be the digest of the frozen values/,
  )
  assert.match(
    await refusal((files) => {
      files.result.evidence = "local_model"
    }),
    /result: \$\.evidence: must be the evidence of the frozen values/,
  )
  assert.match(
    await refusal((files) => {
      files.result.pins_digest = `sha256:${"1".repeat(64)}`
    }),
    /result: \$\.pins_digest: must be the pins_digest of the frozen values/,
  )
  assert.match(
    await refusal((files) => {
      files.result.limits = structuredClone(files.result.limits)
      files.result.limits.campaign.turns += 1
    }),
    /result: \$\.limits: must be a copy of the limits of the frozen values/,
  )
  // A paused campaign continues in a later run, so the analysis reads nothing of it.
  const paused = mainStudy([{}, { fault: "not_started" }])
  for (const entry of paused.result.sessions)
    if (entry.reason !== undefined) entry.reason = "paused"
  paused.result.stop.reason = "paused"
  paused.result.runs[0].stop_reason = "paused"
  assert.deepEqual((await analyze(paused)).errors, [
    "result: $.stop.reason: the campaign is paused; the analysis reads no part result",
  ])
  assert.match(
    await refusal((files) => {
      files.assignment.bundles[0].first_arm = "c"
    }),
    /^assignment: /,
  )
  assert.match(
    await refusal((files) => {
      files.result.sessions.pop()
    }),
    /^result: /,
  )
})

test("a measurement is judged with the frozen code, or the report tells the difference", async () => {
  const plan = [{ failPass: 4 }, ...Array(90).fill({})]
  const frozen = mainStudy(plan, { measurement: true })
  const report = await reportOf(frozen)
  const { list: _list, ...sources } = ruleSources()
  assert.deepEqual(report.judgement, { rule: "frozen", sources })
  assert.deepEqual(report.analysis, { code: "frozen", ...frozenAnalysis() })
  assert.equal(report.gate_budget.status, "set")
  // The judgement source files of this checkout are not the frozen files.
  const other = mainStudy(plan, {
    measurement: true,
    change(values) {
      values.judgement.sources.sha256 = `sha256:${"0".repeat(64)}`
    },
  })
  assert.deepEqual((await analyze(other)).errors, [
    `preregistration: $.judgement.sources: src/measurement in this checkout has ${sources.files} files and the digest ${sources.sha256}, not the frozen values`,
  ])
  // For a release, the analysis judges the stored result with the code of the checkout. The
  // report names that code, and it sets no default budget.
  const recalculated = await reportOf({ ...other, releaseRule: true })
  assert.deepEqual(recalculated.judgement, { rule: "checkout", sources })
  assert.equal(recalculated.false_improvement.signals, 1)
  assert.deepEqual(recalculated.gate_budget, {
    status: "not_set",
    reason: "not_the_frozen_rule",
    per_call_charge: "0.06",
  })
  // The same applies to the analysis code and to the pre-registration document. A change of
  // the analysis code after the freeze gives a different digest.
  const analysis = frozenAnalysis()
  for (const [part, message] of [
    [
      "sources",
      `preregistration: $.analysis.sources: the analysis code in this checkout has ${analysis.sources.files} files and the digest ${analysis.sources.sha256}, not the frozen values`,
    ],
    [
      "document",
      `preregistration: $.analysis.document: ${analysis.document.path} in this checkout has the SHA-256 ${analysis.document.sha256}, not the frozen value`,
    ],
  ]) {
    const changed = mainStudy(plan, {
      measurement: true,
      change(values) {
        values.analysis[part].sha256 = `sha256:${"0".repeat(64)}`
      },
    })
    assert.deepEqual((await analyze(changed)).errors, [message])
    const told = await reportOf({ ...changed, releaseRule: true })
    assert.equal(told.analysis.code, "checkout")
    assert.deepEqual(told.analysis.sources, analysis.sources)
    assert.deepEqual(told.gate_budget, {
      status: "not_set",
      reason: "not_the_frozen_analysis",
      per_call_charge: "0.06",
    })
  }
})

test("the values of a measurement have the numbers of the pre-registration document", async () => {
  const plan = Array(91).fill({})
  const refusal = async (change, measurement = true) =>
    (await analyze(mainStudy(plan, { measurement, change }))).errors
  const fixed = (path, value) =>
    `preregistration: $.${path}: must be ${value}, the value of the pre-registration document`
  assert.deepEqual(
    await refusal((values) => {
      values.counting.maximum_not_available_share = "0.5"
    }),
    [fixed("counting.maximum_not_available_share", '"0.05"')],
  )
  assert.deepEqual(
    await refusal((values) => {
      values.judgement.minimum_meaningful_improvement = "0.09"
    }),
    [fixed("judgement.minimum_meaningful_improvement", '"0.05"')],
  )
  assert.deepEqual(
    await refusal((values) => {
      values.limits.session.duration_ms = 10_000
      values.limits.campaign.bundle_reserve_ms = 100_000_000
    }),
    [
      fixed("limits.campaign.bundle_reserve_ms", "3200000"),
      fixed("limits.session.duration_ms", "120000"),
    ],
  )
  assert.deepEqual(
    await refusal((values) => {
      values.limits.campaign.duration_ms = 3_600_000_000
    }),
    [
      "preregistration: $.limits.campaign.duration_ms: must not be more than 172800000, the approved limit",
    ],
  )
  // The configuration of the document: the goppi revision, the agent CLI and the sampling.
  const configured = (change, measurement) =>
    refusal((values) => {
      values.configuration = structuredClone(values.configuration)
      change(values.configuration)
    }, measurement)
  const setting = (name, value) => (configuration) => {
    configuration.sampling = configuration.sampling.filter((entry) => entry.name !== name)
    if (value !== undefined) configuration.sampling.push({ name, value })
  }
  const sampling = (text) => [`preregistration: $.configuration.sampling: the setting ${text}`]
  const ofDocument = "the value of the pre-registration document"
  assert.deepEqual(
    await configured((configuration) => {
      configuration.goppi.revision = "1".repeat(40)
      configuration.agent_cli.version = "1.9.0"
    }),
    [
      fixed("configuration.goppi.revision", '"094ed76671572b7fe4731565d7b9a37ba8a3fc37"'),
      fixed("configuration.agent_cli.version", '"1.8.0"'),
    ],
  )
  assert.deepEqual(
    await configured(setting("temperature", "0.7")),
    sampling(`temperature must be 1, ${ofDocument}`),
  )
  assert.deepEqual(
    await configured(setting("max_tokens")),
    sampling(`max_tokens must be 512, ${ofDocument}`),
  )
  assert.deepEqual(
    await configured(setting("seed", "7")),
    sampling(`seed must be not_set, ${ofDocument}`),
  )
  assert.deepEqual(
    await configured(setting("top_k", "40")),
    sampling("top_k is not a setting of the pre-registration document"),
  )
  // Two decimal texts of one number are one value.
  assert.equal(await configured(setting("temperature", "1.0")), undefined)
  assert.deepEqual(
    await configured((configuration) => {
      delete configuration.harness.request_extension
    }),
    [
      "preregistration: $.configuration.harness.request_extension: a measurement names the harness file that puts the sampling values into the request",
    ],
  )
  // The pilot of the document has 40 tasks.
  const short = pilotStudy([], { measurement: true }).preregistration
  assert.deepEqual(documentValueErrors(short), [])
  short.tasks = short.tasks.slice(1)
  assert.deepEqual(documentValueErrors(short), [
    "$.tasks: must hold 40 tasks, the number of the pre-registration document",
  ])
  // A study that is not a measurement tests the tools, so it can have other numbers.
  assert.equal(
    await refusal((values) => {
      values.counting.maximum_not_available_share = "0.5"
    }, false),
    undefined,
  )
  assert.equal(await configured(setting("temperature", "0.7"), false), undefined)
  // The largest signal probability is a value of the rule: 0.5 turns the test against the
  // theory off.
  const half = mainStudy(plan, {
    measurement: true,
    change(values) {
      values.theory.maximum_signal_probability = "0.5"
    },
  })
  const theory =
    "$.theory.maximum_signal_probability: must be 0.035485, the largest signal probability of the frozen rule for 12 pairs"
  assert.deepEqual(await theoryErrors(half.preregistration), [theory])
  assert.deepEqual((await analyze(half)).errors, [`preregistration: ${theory}`])
  // The document gives the same numbers. A line end in the document counts as one space.
  const document = readFileSync(join(study, "PREREGISTRATION.md"), "utf8").replace(/\s+/g, " ")
  for (const text of [
    "one-sided `alpha` 0.05, which gives a 90% interval, minimum meaningful improvement 0.05 and 12 pairs",
    "The turn limit of a session is 1",
    "512 output tokens and 120 seconds",
    "The limits of the pilot table are 400 sessions and 6 hours",
    "The reserve of the pilot is 5,290 seconds",
    "The approved limit is 3,600 sessions or 48 hours",
    "The reserve is 3,200 seconds",
    "If more than 5% of the planned bundles are `not_available`",
    "(Clopper and Pearson 1934) at the confidence 0.95",
    "3.5485%, at the level 0.05",
  ])
    assert.ok(document.includes(text), `the document does not have: ${text}`)
})

// ---- records that the checks refuse

test("the start times follow the order of the table, and no bundle runs a second time", () => {
  assert.equal(faults([{}, {}]), "")
  const order = (later, earlier) =>
    new RegExp(
      `session ${later}\\+\\S+: started_at must be after started_at of session ${earlier}\\+\\S+, which is before it in the order of the table`,
    )
  // The two arm runs of bundle 1 ran in the opposite order of the table.
  assert.match(
    faults([{}, {}], (_result, sessions) => {
      const bundle = sessions("b0001")
      for (const [index, first] of bundle.slice(0, 12).entries()) {
        const second = bundle[index + 12]
        const { started_at, ended_at } = first
        Object.assign(first, { started_at: second.started_at, ended_at: second.ended_at })
        Object.assign(second, { started_at, ended_at })
      }
    }),
    order("b0001", "b0001"),
  )
  // Each time is in the opposite order.
  assert.match(
    faults([{}, {}], (_result, sessions) => {
      const times = sessions()
        .map(({ started_at, ended_at }) => ({ started_at, ended_at }))
        .reverse()
      for (const [index, entry] of sessions().entries()) Object.assign(entry, times[index])
    }),
    order("b0001", "b0001"),
  )
  // Each session has the same time.
  assert.match(
    faults([{}, {}], (_result, sessions) => {
      const [{ started_at, ended_at }] = sessions()
      for (const entry of sessions()) Object.assign(entry, { started_at, ended_at })
    }),
    order("b0001", "b0001"),
  )
  // Bundle 1 ran a second time after the last bundle, and the record holds that second run.
  assert.match(
    faults([{}, {}], (result, sessions) => {
      const [run] = result.runs
      const length = run.duration_ms
      for (const entry of sessions("b0001")) moveSession(entry, length)
      run.ended_at = time(Date.parse(run.ended_at) + length)
      run.duration_ms = 2 * length
      result.totals.duration_ms = 2 * length
    }),
    order("b0002", "b0001"),
  )
  // The campaign stopped before bundle 2, but bundle 3 ran.
  assert.match(
    faults([{}, { fault: "not_started" }, {}]),
    /session b0003\+\S+: must not start after session b0002\+\S+, which did not start because the campaign stopped/,
  )
  // The first session of an arm run has no recorded end, but the arm run continued.
  assert.match(
    faults([{}, {}], (result, sessions) => {
      const [first] = sessions("b0001")
      result.sessions[result.sessions.indexOf(first)] = unfinished(first)
    }),
    /session b0001\+\S+: must not have an end after session b0001\+\S+ of its arm run, which has no recorded end/,
  )
  // The runner stopped between two arm runs and started again: a valid record.
  assert.equal(
    faults([{}, {}], (result, sessions) => {
      divideRun(result, sessions()[11], sessions()[12], "paused")
    }),
    "",
  )
  // One arm run is in two runs of the runner. The runner does not continue a baseline run.
  assert.match(
    faults([{}, {}], (result, sessions) => {
      divideRun(result, sessions()[5], sessions()[6], "paused")
    }),
    /session b0001\+\S+: must be in the run of the sessions of its arm run before it/,
  )
})

test("a record of the runner after a stop inside an arm run is valid", () => {
  // The runner stopped in the second arm run of bundle 1 and could not read the record of
  // goppi: each session of that arm run started, has no end and has the same start time.
  const lost = (result, sessions) => {
    const run = sessions("b0001").slice(12)
    for (const entry of run)
      result.sessions[result.sessions.indexOf(entry)] = {
        ...unfinished(entry),
        started_at: run[0].started_at,
      }
  }
  assert.equal(faults([{}, {}], lost), "")
  // The same start time in sessions that finished is not that record.
  assert.match(
    faults([{}, {}], (_result, sessions) => {
      const [first, second] = sessions("b0001")
      Object.assign(second, { started_at: first.started_at, ended_at: first.ended_at })
    }),
    /started_at must be after started_at of session/,
  )
  // The preparation of the second arm run of bundle 1 failed two times. The runner stopped,
  // and the next start continued with the next arm run.
  const failed = (reason) => (result, sessions) => {
    const all = sessions()
    for (const entry of all.slice(12, 24))
      result.sessions[result.sessions.indexOf(entry)] = {
        session_id: entry.session_id,
        status: "not_started",
        reason,
        preparations: 2,
        first_preparation_failure: "image_pull_failed",
      }
    divideRun(result, all[11], all[24], reason)
    const started = result.sessions.filter((entry) => entry.status !== "not_started")
    Object.assign(result.totals, {
      sessions: started.length,
      turns: started.length,
      cost: {
        amount: amountText(started.reduce((sum, entry) => sum + micros(entry.cost.amount), 0n)),
        currency: "USD",
      },
    })
  }
  assert.equal(faults([{}, {}], failed("preparation_failed")), "")
  // A different reason keeps the rule: no session starts after the campaign stopped.
  assert.match(
    faults([{}, {}], failed("runner_error")),
    /session b0002\+\S+: must not start after session b0001\+\S+, which did not start because the campaign stopped/,
  )
})

test("a result above a limit is refused, and a limit as the stop reason needs the totals", () => {
  const hours = 3_600_000
  // The campaign ran for 60 hours, and the limit is 48 hours.
  const long = (duration) => (result) => {
    const [run] = result.runs
    run.ended_at = time(Date.parse(run.started_at) + 60 * hours)
    run.duration_ms = duration
    result.totals.duration_ms = duration
  }
  assert.match(
    faults([{}, {}], long(60 * hours)),
    /\$\.totals\.duration_ms: must not be more than limits\.campaign\.duration_ms/,
  )
  // The same campaign with one second as its time: the 48 sessions lasted 96 seconds.
  assert.match(
    faults([{}, {}], long(1_000)),
    /\$\.runs\[0\]\.duration_ms: must not be less than 96000, the sum of the times of its sessions/,
  )
  assert.match(
    faults([{}, {}], (result) => {
      result.limits.campaign.sessions = 47
    }),
    /\$\.totals\.sessions: must not be more than limits\.campaign\.sessions/,
  )
  assert.match(
    faults([{}, {}], (result) => {
      result.sessions[0].turns = 5
    }),
    /turns must not be more than the turn limit of one session/,
  )
  // The time of a session agrees with its two clock times: from 1 second less to 5 seconds more.
  // One session of these 72 with a larger difference is more than 1% of the sessions.
  const timer = (difference) =>
    faults([{}, {}, {}], (_result, sessions) => {
      sessions()[0].duration_ms += difference
    })
  const tolerance =
    /duration_ms must be from 1 second less to 5 seconds more than the time from started_at to ended_at/
  assert.equal(timer(-1_000), "")
  assert.equal(timer(5_000), "")
  assert.match(timer(-1_001), tolerance)
  assert.match(timer(5_001), tolerance)

  // A limit as the stop reason: the campaign stopped before bundle 3.
  const stopped = (reason, change = () => {}) =>
    faults([{}, {}, { fault: "not_started" }], (result) => {
      result.stop.reason = reason
      result.runs[0].stop_reason = reason
      for (const entry of result.sessions) if (entry.status === "not_started") entry.reason = reason
      change(result)
    })
  const remainder = (reason, what) =>
    new RegExp(
      `\\$\\.stop\\.reason: is ${reason}, but the remainder of that limit is not less than ${what}`,
    )
  // 48 sessions ran and the limit is 72: one more bundle of 24 sessions fits.
  assert.match(stopped("session_cap"), remainder("session_cap", "the sessions of one bundle"))
  assert.equal(
    stopped("session_cap", (result) => {
      result.limits.campaign.sessions = 71
    }),
    "",
  )
  // The time limit: the runner stops when less than the reserve of one bundle remains.
  const reserve = "limits\\.campaign\\.bundle_reserve_ms"
  assert.match(stopped("time_cap"), remainder("time_cap", reserve))
  const remaining = (time) => (result) => {
    result.limits.campaign.duration_ms = result.totals.duration_ms + time
  }
  assert.equal(stopped("time_cap", remaining(3_199_999)), "")
  assert.match(stopped("time_cap", remaining(3_200_000)), remainder("time_cap", reserve))
  assert.match(stopped("turn_cap"), remainder("turn_cap", "the turn limit of one bundle"))
  assert.match(stopped("cost_cap"), remainder("cost_cap", "the worst-case cost of one bundle"))
  // A session cannot name a limit that is not the stop reason of the campaign.
  assert.match(
    stopped("time_cap", (result) => {
      remaining(1_000)(result)
      for (const entry of result.sessions)
        if (entry.status === "not_started") entry.reason = "session_cap"
    }),
    /session b0003\+\S+: the reason is session_cap, but \$\.stop\.reason is time_cap/,
  )
})

test("a session at the time limit lasted as long as the limit, and it ends its arm run", () => {
  // goppi grades the last session of a run at the time limit. A late session before the last
  // session ends the run.
  assert.equal(faults([{ fault: "time_cap_graded" }, {}]), "")
  assert.equal(faults([{ fault: "time_cap_run" }, {}]), "")
  const lasted = (duration) =>
    faults([{ fault: "time_cap_graded" }, {}], (result) => {
      const late = result.sessions.find((entry) => entry.end_reason === "session_time_cap")
      late.duration_ms = duration
      late.ended_at = time(Date.parse(late.started_at) + duration)
    })
  const evidence =
    /the end_reason is session_time_cap, but duration_ms is not a time of at least the time limit of one session/
  assert.equal(lasted(120_000), "")
  assert.match(lasted(119_999), evidence)
  // A session of 2 seconds with the time limit as its end reason, and its arm run continued.
  const hidden = faults([{}, {}], (_result, sessions) => {
    const [entry] = sessions("b0001")
    delete entry.outcome
    delete entry.goppi_file
    Object.assign(entry, {
      end_state: "unknown",
      end_reason: "session_time_cap",
      classified_by: "runner",
    })
  })
  assert.match(hidden, evidence)
  assert.match(
    hidden,
    /session b0001\+\S+: must not start after session b0001\+\S+ of its arm run, which reached the time limit of one session/,
  )
  // The opposite record: the last session of the table lasted longer than the limit, and its
  // record gives a normal end. The timer can give 5 seconds more than the limit.
  const long = (duration, change = () => {}) =>
    faults([{}, {}], (result, sessions) => {
      const last = sessions().at(-1)
      const more = duration - last.duration_ms
      last.duration_ms = duration
      last.ended_at = time(Date.parse(last.started_at) + duration)
      const [run] = result.runs
      run.ended_at = time(Date.parse(run.ended_at) + more)
      run.duration_ms += more
      result.totals.duration_ms += more
      change(last)
    })
  const atLimit = (outcome) => (entry) =>
    Object.assign(entry, { end_reason: "session_time_cap", outcome })
  assert.equal(long(125_000), "")
  assert.match(
    long(125_001),
    /^session b0002\+\S+: a session with an outcome that lasted more than 5 seconds longer than the time limit of one session must have the end_reason session_time_cap$/,
  )
  assert.equal(long(125_001, atLimit("failed")), "")
  // goppi grades a session at the time limit as failed, so the record cannot give a pass.
  assert.match(
    long(125_001, atLimit("passed")),
    /^session b0002\+\S+: outcome must not be passed for a session that reached the time limit$/,
  )
})

test("a timer that does not agree with the clock times is counted, and the larger time applies", async () => {
  // goppi takes the two times of a session from the system clock and duration_ms from a timer.
  // When the system clock changes in a session, the two values disagree. The check accepts
  // that for at most 1% of the sessions of the table: here one session of 120.
  const five = Array(5).fill({})
  const timers = (...differences) =>
    faults(five, (_result, sessions) => {
      for (const [index, difference] of differences.entries())
        sessions()[index].duration_ms += difference
    })
  assert.equal(timers(5_001), "")
  assert.equal(timers(-1_001), "")
  // Two sessions of 120 are more than 1%.
  const refused = timers(5_001, -1_001).split("\n")
  assert.equal(refused.length, 2)
  for (const message of refused)
    assert.match(
      message,
      /^session b0001\+\S+: duration_ms must be from 1 second less to 5 seconds more than the time from started_at to ended_at, because more than 1% of the sessions are different in this way$/,
    )
  // The report counts the sessions and the runs whose two values disagree. The timer of a run
  // can give more than its two clock times, and it can give less.
  const adjusted = mainStudy(five)
  recorded(adjusted)[0].duration_ms += 5_001
  adjusted.result.runs[0].duration_ms += 60_000
  adjusted.result.totals.duration_ms += 60_000
  const report = await reportOf(adjusted)
  assert.deepEqual(report.campaign.clock_mismatch, { sessions: 1, runs: 1 })
  assert.equal(report.bundle_counts.judged, 5)
  const slower = mainStudy(five)
  slower.result.runs[0].ended_at = time(Date.parse(slower.result.runs[0].ended_at) + 60_000)
  countTime(slower.result)
  assert.deepEqual((await reportOf(slower)).campaign.clock_mismatch, { sessions: 0, runs: 1 })
  assert.deepEqual((await reportOf(mainStudy(five))).campaign.clock_mismatch, {
    sessions: 0,
    runs: 0,
  })

  // A sum and a comparison with a limit use the larger of the two times, so a session whose
  // values disagree cannot hide a time above a limit. `late(seconds)` gives the last session
  // clock times that are `seconds` apart. Its timer stays at 2 seconds.
  const late = (seconds, runTime) =>
    faults(five, (result, sessions) => {
      const last = sessions().at(-1)
      const more = seconds * 1_000 - last.duration_ms
      last.ended_at = time(Date.parse(last.started_at) + seconds * 1_000)
      const [run] = result.runs
      run.ended_at = time(Date.parse(run.ended_at) + more)
      if (runTime) run.duration_ms += more
      countTime(result)
    })
  // 130 seconds are above the time limit of one session and its 5 seconds.
  assert.match(
    late(130, true),
    /^session b0005\+\S+: a session with an outcome that lasted more than 5 seconds longer than the time limit of one session must have the end_reason session_time_cap$/,
  )
  // 32 seconds are not above that limit, but the time of the run must hold them: 119 sessions
  // of 2 seconds and one session of 32 seconds.
  assert.equal(late(32, true), "")
  assert.equal(
    late(32, false),
    "$.runs[0].duration_ms: must not be less than 270000, the sum of the times of its sessions",
  )
  // The mean session time of a pilot uses the larger time too: a timer of 14 seconds with
  // clock times that are 20 seconds apart counts as 20 seconds.
  const pilot = pilotStudy(Array(12).fill(5))
  const first = pilot.assignment.sessions.find((planned) => planned.task_id === name(1))
  pilot.result.sessions.find((entry) => entry.session_id === first.session_id).duration_ms = 14_000
  const pilotReport = await reportOf(pilot)
  assert.equal(pilotReport.main_size.mean_session_duration_ms, 20_000)
  assert.deepEqual(pilotReport.campaign.clock_mismatch, { sessions: 1, runs: 0 })
})

test("a session with no timer value does not hide its clock time from a limit", async () => {
  // One pilot session of a selected task lasted 100 seconds by the clock. The size rule reads
  // that time with a timer value and with none.
  for (const timer of [100_000, "unknown"]) {
    const pilot = pilotStudy(Array(12).fill(5))
    const planned = pilot.assignment.sessions.find((session) => session.task_id === name(1))
    const slow = pilot.result.sessions.find((entry) => entry.session_id === planned.session_id)
    moveClock(pilot, slow, 80_000)
    pilot.result.runs[0].duration_ms += 80_000
    slow.duration_ms = timer
    assert.deepEqual((await reportOf(pilot)).main_size, {
      status: "not_set",
      reason: "session_time_above_review_limit",
      mean_session_duration_ms: Math.ceil((100_000 + 119 * 20_000) / 120),
      longest_session_duration_ms: 100_000,
      sessions_with_assumed_duration: 0,
    })
  }
  // The 3,600 sessions of 150 bundles lasted 20 hours by the clock, and the time of the run is
  // 10 hours. Session times with no timer value do not hide that.
  const twenty = (record) => {
    const files = mainStudy(Array(150).fill({}), { duration: 20_000 })
    files.result.runs[0].duration_ms = 36_000_000
    for (const entry of files.result.sessions) Object.assign(entry, record)
    return files
  }
  for (const record of [{}, { duration_ms: "unknown" }, { ended_at: "unknown" }])
    assert.deepEqual((await analyze(twenty(record))).errors, [
      "result: $.runs[0].duration_ms: must not be less than 72000000, the sum of the times of its sessions",
    ])
  // A session with neither a timer value nor an end time shows no time, so no sum can see it.
  // The report counts these sessions, and the documents tell the limit.
  const noTime = { ended_at: "unknown", duration_ms: "unknown" }
  assert.equal((await reportOf(twenty(noTime))).campaign.sessions_without_time, 3_600)
  const few = mainStudy([{ fault: "unfinished" }, {}, { fault: "not_started" }])
  const [first, second, third] = recorded(few, "b0002")
  Object.assign(first, noTime)
  second.duration_ms = "unknown"
  third.ended_at = "unknown"
  // The session with no recorded end and the first session of bundle 2.
  assert.equal((await reportOf(few)).campaign.sessions_without_time, 2)
  assert.ok(
    documentText("PREREGISTRATION.md").includes(
      "A session with neither a timer value nor an end time shows no time. No limit of one session and no sum can see its time.",
    ),
  )
  assert.ok(
    documentText("README.md").includes(
      "A session with neither `duration_ms` nor `ended_at` shows no time, so no limit of one session and no sum can see it.",
    ),
  )
})

test("a sleep or a clock that goes back refuses the whole result, as the documents tell", async () => {
  const documents = ["PREREGISTRATION.md", "README.md"].map(documentText)
  const [preregistration] = documents
  for (const document of documents) {
    assert.ok(
      document.includes(
        "**If the computer sleeps one time, or the system clock goes back one time, while the campaign runs, the study refuses the whole result and ends with no conclusion.**",
      ),
    )
    // No sentence keeps the result of each session whose two values do not agree.
    assert.doesNotMatch(
      document,
      /do not agree keeps its outcome|and the session keeps its outcome/,
    )
  }
  // 120 sessions of 20 seconds, and 10 minutes of goppi after them. The clock moves in session
  // 11, or between session 11 and the next one. A sleep moves the clock and stops each timer.
  const minutes = 60_000
  const recordOf = (step, options) => {
    const files = mainStudy(Array(5).fill({}), { duration: 20_000 })
    const [run] = files.result.runs
    run.ended_at = time(Date.parse(run.ended_at) + 10 * minutes)
    run.duration_ms += 10 * minutes
    moveClock(files, recorded(files)[10], step, options)
    return files
  }
  // Each record that the document names is a record that the check refuses.
  for (const [record, sentence, message] of [
    [
      recordOf(10 * minutes),
      "A sleep of 10 minutes in a session gives this record.",
      /^result: session b0001\+\S+: a session with an outcome that lasted more than 5 seconds longer than the time limit of one session must have the end_reason session_time_cap$/,
    ],
    [
      recordOf(-30_000),
      "A clock that goes back 30 seconds in a session of 20 seconds gives this record.",
      /^result: session b0001\+\S+: ended_at must not be before started_at$/,
    ],
    [
      recordOf(-5_000, { between: true }),
      "A clock that goes back 5 seconds between two sessions with less than 5 seconds between them gives this record.",
      /^result: session b0001\+\S+: started_at must not be before ended_at of session b0001\+\S+$/,
    ],
  ]) {
    assert.ok(preregistration.includes(sentence), `the document does not have: ${sentence}`)
    const { errors } = await analyze(record)
    assert.ok(
      errors?.some((error) => message.test(error)),
      `not refused: ${sentence}`,
    )
  }
  // The document also names what the check accepts. The report counts each of these records, and
  // the review finds the cause. A clock that goes forward by 60 seconds is no reason to refuse.
  assert.ok(
    preregistration.includes(
      "The check accepts the other cases: for example a shorter sleep, a sleep in a session with no outcome, a sleep between two sessions or a smaller step back of the clock.",
    ),
  )
  assert.ok(preregistration.includes("A clock that goes forward, for example by 60 seconds,"))
  const noOutcome = recordOf(10 * minutes)
  const lost = recorded(noOutcome)[10]
  delete lost.outcome
  delete lost.goppi_file
  Object.assign(lost, { end_state: "infra", end_reason: "error", classified_by: "runner" })
  for (const [record, sessions] of [
    [recordOf(60_000), 1],
    [noOutcome, 1],
    [recordOf(10 * minutes, { between: true }), 0],
    [recordOf(-10_000), 1],
  ])
    assert.deepEqual((await reportOf(record)).campaign.clock_mismatch, { sessions, runs: 1 })
})

test("the time limit counts the system clock, also the time that the runner waited", async () => {
  const hours = 3_600_000
  const files = (clock, timer, change = countTime) => {
    const made = mainStudy([{}, {}])
    const [run] = made.result.runs
    run.ended_at = time(Date.parse(run.started_at) + clock)
    run.duration_ms = timer
    change(made.result)
    return made
  }
  const refusal = async (...args) => (await analyze(files(...args))).errors
  const above = "result: $.totals.duration_ms: must not be more than limits.campaign.duration_ms"
  // A campaign of 60 hours by the clock is not a campaign of 47 hours. The limit is 48 hours.
  assert.deepEqual(
    await refusal(60 * hours, 47 * hours, (result) => {
      result.totals.duration_ms = 47 * hours
    }),
    [
      "result: $.totals.duration_ms: must be 216000000, the larger of the time from the start of the first run to the end of the last run (216000000) and the sum of duration_ms of the runs (169200000)",
    ],
  )
  assert.deepEqual(await refusal(60 * hours, 47 * hours), [above])
  // The timer counts when it gives more, for example after a clock that went back.
  assert.deepEqual(await refusal(47 * hours, 48 * hours + 1), [above])
  // The report gives the time by the clock and the time that the limit counts.
  const timesOf = ({ campaign }) => [campaign.clock_duration_ms, campaign.totals.duration_ms]
  const waited = await reportOf(files(48 * hours, 1 * hours))
  assert.deepEqual(timesOf(waited), [48 * hours, 48 * hours])
  const more = await reportOf(files(47 * hours, 48 * hours))
  assert.deepEqual(timesOf(more), [47 * hours, 48 * hours])

  // The time between two runs counts too: the campaign was paused after bundle 1.
  const paused = (pause) => (result, sessions) => {
    for (const entry of sessions("b0002")) moveSession(entry, pause)
    const [run] = result.runs
    run.ended_at = time(Date.parse(run.ended_at) + pause)
    divideRun(result, sessions("b0001").at(-1), sessions("b0002")[0], "paused")
  }
  assert.equal(faults([{}, {}], paused(47 * hours)), "")
  assert.equal(faults([{}, {}], paused(48 * hours)), above.replace("result: ", ""))

  // A stop at the time limit needs less than the reserve of 3,200 seconds by the clock. The
  // timer of this run gives 1 hour.
  const stopped = (remaining) =>
    faults([{}, {}, { fault: "not_started" }], (result) => {
      const [run] = result.runs
      run.ended_at = time(Date.parse(run.started_at) + 48 * hours - remaining)
      run.duration_ms = hours
      result.stop.reason = "time_cap"
      run.stop_reason = "time_cap"
      for (const entry of result.sessions)
        if (entry.status === "not_started") entry.reason = "time_cap"
      countTime(result)
    })
  assert.equal(stopped(3_199_999), "")
  assert.equal(
    stopped(3_200_000),
    "$.stop.reason: is time_cap, but the remainder of that limit is not less than limits.campaign.bundle_reserve_ms",
  )

  // The same rule applies to the 6 hours of the pilot table.
  const pilot = async (clock) => {
    const made = pilotStudy(Array(12).fill(5))
    const [run] = made.result.runs
    run.ended_at = time(Date.parse(run.started_at) + clock)
    countTime(made.result)
    return (await analyze(made)).errors
  }
  assert.equal(await pilot(6 * hours), undefined)
  assert.deepEqual(await pilot(6 * hours + 1), [above])

  // The documents tell the same rule.
  const document = documentText("PREREGISTRATION.md")
  for (const text of [
    "The time limit counts the system clock, from the start of the first run of the runner to the end of the last run. So the time that the runner waited for its turn or for memory counts, and the time between two runs also counts.",
    "The two time limits count the system clock in the same way as the time limit of section 6.",
    "The rule does not include the time that the runner waits: if a wait makes the campaign reach the time limit, the remaining bundles do not run, and the 5% rule of section 8 applies to them.",
  ])
    assert.ok(document.includes(text), `the document does not have: ${text}`)
  for (const text of [document, documentText("README.md")])
    assert.doesNotMatch(text, /does not count the time that the runner waited/)
})

test("a main measurement has 150 or 91 bundles, also when nobody ran the freeze command", async () => {
  for (const bundles of [1, 20, 143]) {
    const files = mainStudy(Array(bundles).fill({}), { measurement: true })
    const message = `$.assignment_digest: the assignment table has the bundle count ${bundles}, not 150 or 91, the counts of the pre-registration document`
    assert.deepEqual((await analyze(files)).errors, [`preregistration: ${message}`])
    // freeze.mjs makes the same check.
    assert.deepEqual(documentValueErrors(files.preregistration, files.assignment), [message])
  }
  for (const bundles of [150, 91]) {
    const report = await reportOf(mainStudy(Array(bundles).fill({}), { measurement: true }))
    assert.equal(report.gate_budget.status, "set")
  }
  // A study that is not a measurement tests the commands with a different number.
  assert.equal((await reportOf(mainStudy([{}]))).gate_budget.reason, "not_a_measurement")
  const document = documentText("PREREGISTRATION.md")
  assert.ok(document.includes("the bundle count of a main measurement: 150 or 91"))
  assert.ok(
    document.includes(
      "run the `freeze.mjs` command of step 7 of section 10 again with the three pilot files. It must print the digest that was pushed.",
    ),
  )
})

test("a bundle that ran again in its place passes the commands, and only the review can find it", async () => {
  // 15 of the 150 bundles have a signal, and 10 signals reject the theoretical maximum.
  const plan = (signals) =>
    Array.from({ length: 150 }, (_, index) => (index < signals ? { failPass: 4 } : {}))
  const honest = await reportOf(mainStudy(plan(15), { measurement: true }))
  assert.equal(honest.gate_budget.reason, "rate_above_theory")
  // The bundles 9 to 15 ran again immediately after their first run, with no signal. The result
  // holds the second run only.
  const files = mainStudy(plan(8), { measurement: true })
  const bundles = files.assignment.bundles.map(({ bundle_id }) => recorded(files, bundle_id))
  const length = Date.parse(bundles[1][0].started_at) - Date.parse(bundles[0][0].started_at)
  let shift = 0
  for (const [index, sessions] of bundles.entries()) {
    if (index >= 8 && index < 15) {
      shift += length
      for (const entry of sessions)
        entry.goppi_file.sha256 = digest(`the second run of ${entry.goppi_file.name}`)
    }
    for (const entry of sessions) moveSession(entry, shift)
  }
  const [run] = files.result.runs
  run.ended_at = time(Date.parse(run.ended_at) + shift)
  run.duration_ms += shift
  countTime(files.result)
  const report = await reportOf(files)
  assert.deepEqual([report.false_improvement.signals, report.bundle_counts.judged], [8, 150])
  assert.equal(report.gate_budget.status, "set")
  assert.deepEqual(report.campaign.clock_mismatch, { sessions: 0, runs: 0 })
  // What remains in the result: seven gaps in which one more arm run fits.
  const armRuns = bundles.flatMap((sessions) => [sessions.slice(0, 12), sessions.slice(12)])
  const gaps = armRuns
    .slice(1)
    .map(
      (next, index) => Date.parse(next[0].started_at) - Date.parse(armRuns[index].at(-1).ended_at),
    )
  assert.equal(gaps.filter((gap) => gap >= length / 2).length, 7)
  // The documents name the fault and the two review steps, and they do not say that the
  // commands refuse each second run.
  for (const text of [
    "A bundle or an arm run that ran again in its place: immediately after its first run, and with only the second run in the result.",
  ])
    for (const file of ["PREREGISTRATION.md", "README.md"])
      assert.ok(
        documentText(file).split("What the checks cannot find")[1].includes(text),
        `${file} does not have: ${text}`,
      )
  const document = documentText("PREREGISTRATION.md")
  for (const text of [
    "The pilot has 10 baseline runs. The main measurement has 300 with 150 bundles, or 182 with 91 bundles.",
    "Examine each gap between two arm runs that follow each other. When the time of one more arm run fits in the gap, find its cause",
  ])
    assert.ok(document.includes(text), `the document does not have: ${text}`)
  assert.ok(documentText("README.md").includes("a second run of a bundle that is out of order"))
})

test("the document tells that the digest of the judgement code does not hold each file that it reads", () => {
  const { list } = ruleSources()
  assert.ok(list.every(({ path }) => path.startsWith("src/measurement/")))
  const outside = list.flatMap(({ path }) => {
    const source = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
    return [...source.matchAll(/from "\.\.\/([^/"]+)\//g)].map(([, folder]) => folder)
  })
  assert.ok(outside.includes("contracts"))
  assert.ok(outside.includes("content-addressing"))
  assert.ok(
    documentText("PREREGISTRATION.md").includes(
      "The files of the folder also read files of other folders of goppi, such as `src/contracts` and `src/content-addressing`, and the digest does not hold those files",
    ),
  )
})

test("a session counts only with the frozen goppi build and harness, and with its own record", async () => {
  // A session that started must name its harness, and a run must name its goppi build.
  assert.match(
    faults([{}], (result) => {
      delete result.sessions[0].harness_digest
    }),
    /\$\.sessions\[0\]: must have harness_digest/,
  )
  assert.match(
    faults([{}], (result) => {
      delete result.runs[0].goppi
    }),
    /\$\.runs\[0\]: must have goppi/,
  )
  // The sessions of a run with a different goppi revision do not have the frozen configuration.
  const other = mainStudy([{ failPass: 4 }, {}])
  other.result.runs[0].goppi = { ...other.result.runs[0].goppi, revision: "1".repeat(40) }
  const report = await reportOf(other)
  assert.equal(report.sessions.without_outcome.configuration_mismatch, 48)
  assert.equal(report.bundle_counts.judged, 0)
  // The second arm run of bundle 1 has a copy of the goppi file of the first arm run.
  assert.match(
    faults([{ failPass: 4 }, {}], (_result, sessions) => {
      const bundle = sessions("b0001")
      for (const entry of bundle.slice(12)) entry.goppi_file = bundle[0].goppi_file
    }),
    /session b0001\+\S+: goppi_file has the digest of a file of the arm run b0001 [ab]/,
  )
})

test("the example files give a report that matches the report schema", async () => {
  const report = await reportOf({
    preregistration: example("preregistration.json"),
    assignment: example("assignment.json"),
    result: example("result.json"),
  })
  assert.deepEqual(
    report.bundles.map((bundle) => bundle.comparison.comparison_result),
    ["unchanged", "not_available", "not_available"],
  )
  // In bundle 2, session 2 of arm `b` reached the time limit: goppi graded it as failed, gave no
  // outcome to the session before it, and started none of the 4 sessions after it.
  assert.deepEqual(report.sessions.without_outcome, {
    session_time_cap: 4,
    arm_run_ended: 4,
    infra: 1,
    unknown: 2,
    started_not_finished: 1,
    not_started: 6,
    configuration_mismatch: 0,
  })
  assert.equal(report.conclusion.status, "no_conclusion")
  // The example values are not a measurement, so the report reads the code of the checkout.
  assert.equal(report.analysis.code, "checkout")
})

// ---- pilot

const name = (number) => `candidate-${String(number).padStart(2, "0")}`

/**
 * A pilot with 40 tasks and 10 bundles. `passes[n]` is the number of bundles, counted from
 * bundle 1, in which task n+1 passes. `stateOf(planned, number)` can give a session of bundle
 * `number` a different state. The time limit of the campaign is 6 hours, and one bundle needs
 * 5,290 seconds: 40 sessions at the session limit, two times 240 seconds for goppi, and 10 s.
 */
function pilotStudy(
  passes,
  { stateOf = () => undefined, duration = 20_000, measurement = false, change = () => {} } = {},
) {
  const tasks = Array.from({ length: 40 }, (_, index) => name(index + 1))
  const assignment = buildAssignment({
    studyId: "aa-rate-test-pilot",
    purpose: "pilot",
    tasks,
    bundleCount: 10,
    seed: "test-seed",
  })
  const values = example("pilot-preregistration.json")
  const preregistration = {
    ...values,
    study_id: assignment.study_id,
    assignment_digest: documentDigest(assignment),
    tasks: tasks.map((id) => ({ ...values.tasks[0], id })),
    limits: {
      campaign: {
        sessions: 400,
        turns: 400,
        duration_ms: 21_600_000,
        bundle_reserve_ms: 5_290_000,
        cost: { amount: "1000.00", currency: "USD" },
      },
      session: { ...values.limits.session, turns: 1, duration_ms: 120_000 },
    },
    task_selection: {
      bundles: 10,
      minimum_complete_bundles: 8,
      first_range: { minimum_pass_rate: "0.3", maximum_pass_rate: "0.7" },
      fallback_range: { minimum_pass_rate: "0.2", maximum_pass_rate: "0.8" },
      order: "nearest_to_half_then_list_order",
      tasks_needed: 12,
    },
    main_size: {
      sessions_per_bundle: 24,
      duration_ms: 172_800_000,
      run_overhead_ms: 75_000,
      review_session_duration_ms: 30_000,
      bundle_counts: [150, 91],
    },
  }
  if (measurement) asMeasurement(preregistration)
  change(preregistration)
  const result = resultOf(
    assignment,
    preregistration,
    (planned) => {
      const number = Number(planned.bundle_id.slice(1))
      const pass = number <= (passes[tasks.indexOf(planned.task_id)] ?? 0)
      return stateOf(planned, number) ?? (pass ? "passed" : "failed")
    },
    () => duration,
  )
  return { assignment, preregistration, result }
}

test("the pilot selects the tasks nearest to one half, and then in the order of the list", async () => {
  // Tasks 1-5 pass 5 times, 6-9 pass 4 times, 10-11 pass 6 times, 12-13 pass 3 times, 14 passes 7.
  const passes = [5, 5, 5, 5, 5, 4, 4, 4, 4, 6, 6, 3, 3, 7, 2, 8, 10, 0, 1, 9]
  const report = await reportOf(pilotStudy(passes))
  assert.deepEqual(report.task_selection, {
    status: "selected",
    complete_bundles: 10,
    minimum_complete_bundles: 8,
    tasks_needed: 12,
    in_first_range: 14,
    in_fallback_range: 2,
    tasks: Array.from({ length: 12 }, (_, index) => name(index + 1)),
  })
  assert.deepEqual(
    report.tasks
      .slice(11, 17)
      .map((task) => [task.passed_in_complete_bundles, task.range, task.selected]),
    [
      [3, "first", true],
      [3, "first", false],
      [7, "first", false],
      [2, "fallback", false],
      [8, "fallback", false],
      [10, "none", false],
    ],
  )
  assert.equal(
    report.bundles.every((bundle) => bundle.complete),
    true,
  )
  // 150 bundles: 300 runs of 75 s and 12 sessions of 20 s, and one run at the session limit.
  assert.deepEqual(report.main_size, {
    status: "set",
    bundle_count: 150,
    sessions: 3600,
    planned_duration_ms: 300 * (75_000 + 12 * 20_000) + 2 * (75_000 + 12 * 120_000),
    mean_session_duration_ms: 20_000,
    longest_session_duration_ms: 20_000,
    sessions_with_assumed_duration: 0,
  })
})

test("the wider range fills the tasks that the first range does not give", async () => {
  // 10 tasks in the first range, and tasks 11 (8 passes), 12 (9 passes) and 13 (2 passes).
  const enough = await reportOf(pilotStudy([...Array(10).fill(5), 8, 9, 2]))
  assert.equal(enough.task_selection.status, "selected")
  assert.deepEqual(enough.task_selection.tasks, [
    ...Array.from({ length: 10 }, (_, index) => name(index + 1)),
    name(11),
    name(13),
  ])
  const few = await reportOf(pilotStudy([...Array(10).fill(5), 8, 9]))
  assert.deepEqual(few.task_selection, {
    status: "too_few_tasks",
    complete_bundles: 10,
    minimum_complete_bundles: 8,
    tasks_needed: 12,
    in_first_range: 10,
    in_fallback_range: 1,
    tasks: [],
  })
  assert.equal(
    few.tasks.some((task) => task.selected),
    false,
  )
  assert.deepEqual(few.main_size, { status: "not_set", reason: "no_task_selection" })
})

test("the rule reads the complete bundles only, and stops when too few are complete", async () => {
  // A baseline run that ended early: session 1 of bundle 10 is at the time limit, and goppi
  // started no more sessions of that run.
  const endedEarly = (numbers) => (planned, number) => {
    if (!numbers.includes(number)) return undefined
    return planned.task_id === name(1) ? "time_cap" : "after_time_cap"
  }
  // Task 13 passes in bundles 1-7, and task 14 passes in bundles 1-3.
  const passes = [...Array(12).fill(5), 7, 3]
  const nine = await reportOf(pilotStudy(passes, { stateOf: endedEarly([10]) }))
  assert.deepEqual(
    nine.bundles.map((bundle) => bundle.complete),
    [...Array(9).fill(true), false],
  )
  assert.equal(nine.bundles[9].sessions_without_outcome.session_time_cap, 40)
  assert.equal(nine.task_selection.complete_bundles, 9)
  // With n = 9: 7 passes are above 70% (70 > 63), and 3 passes are in the range (27 <= 30).
  assert.deepEqual(
    nine.tasks.slice(12, 14).map((task) => [task.passed_in_complete_bundles, task.range]),
    [
      [7, "fallback"],
      [3, "first"],
    ],
  )
  assert.equal(nine.task_selection.status, "selected")
  assert.equal(nine.tasks[0].limit_reached.session_time_cap, 1)
  assert.equal(nine.tasks[0].outcomes, 9)
  // A pass in a bundle that is not complete does not count.
  const lost = await reportOf(pilotStudy(Array(12).fill(10), { stateOf: endedEarly([10]) }))
  assert.equal(lost.tasks[1].passed, 9)
  assert.equal(lost.tasks[1].passed_in_complete_bundles, 9)
  // Three runs ended early: 7 complete bundles are fewer than the frozen 8.
  const seven = await reportOf(pilotStudy(passes, { stateOf: endedEarly([8, 9, 10]) }))
  assert.deepEqual(seven.task_selection, {
    status: "too_few_complete_bundles",
    complete_bundles: 7,
    minimum_complete_bundles: 8,
    tasks_needed: 12,
    in_first_range: 0,
    in_fallback_range: 0,
    tasks: [],
  })
  assert.deepEqual(seven.main_size, { status: "not_set", reason: "no_task_selection" })
})

test("the session time of the pilot sets the bundle count of the main measurement", async () => {
  const size = async (duration, change) =>
    (await reportOf(pilotStudy(Array(12).fill(5), { duration, change }))).main_size
  // These pilots have slow sessions, so they also get a time limit that holds 400 of them.
  const wide = (values) => {
    values.main_size.review_session_duration_ms = 120_000
    values.limits.campaign.duration_ms = 43_200_000
  }
  const document = readFileSync(join(study, "PREREGISTRATION.md"), "utf8")
  // The runner starts a bundle only when its two runs fit at the session time limit, so the
  // planned time holds two more runs at that limit. The limit of 48 hours then holds 150 bundles
  // up to a mean of 40.9 s, and 91 bundles up to 71.4 s.
  const reserve = 2 * (75_000 + 12 * 120_000)
  assert.equal(Math.floor(((172_800_000 - reserve) / 300 - 75_000) / 12), 40_908)
  assert.equal(Math.floor(((172_800_000 - reserve) / 182 - 75_000) / 12), 71_483)
  assert.ok(document.includes("150 bundles fit up to a mean session time of 40.9"))
  assert.ok(document.includes("seconds, and 91 bundles fit up to 71.4 seconds."))
  assert.deepEqual(await size(40_908, wide), {
    status: "set",
    bundle_count: 150,
    sessions: 3600,
    planned_duration_ms: 300 * (75_000 + 12 * 40_908) + reserve,
    mean_session_duration_ms: 40_908,
    longest_session_duration_ms: 40_908,
    sessions_with_assumed_duration: 0,
  })
  assert.deepEqual(await size(40_909, wide), {
    status: "set",
    bundle_count: 91,
    sessions: 2184,
    planned_duration_ms: 182 * (75_000 + 12 * 40_909) + reserve,
    mean_session_duration_ms: 40_909,
    longest_session_duration_ms: 40_909,
    sessions_with_assumed_duration: 0,
  })
  assert.equal((await size(71_483, wide)).bundle_count, 91)
  assert.deepEqual(await size(71_484, wide), {
    status: "not_set",
    reason: "time_limit_too_small",
    mean_session_duration_ms: 71_484,
    longest_session_duration_ms: 71_484,
    sessions_with_assumed_duration: 0,
  })
  // A session longer than the review time sets no count before a new decision.
  assert.deepEqual(await size(31_000), {
    status: "not_set",
    reason: "session_time_above_review_limit",
    mean_session_duration_ms: 31_000,
    longest_session_duration_ms: 31_000,
    sessions_with_assumed_duration: 0,
  })
  assert.equal((await size(30_000)).status, "set")
  // The runner stopped in a baseline run and observed no time of its 40 sessions. The rule
  // counts each of them as 125 seconds: the time limit and the 5 seconds of the timer. The 12
  // selected tasks then have 12 sessions at 125 s and 108 sessions at 20 s: a mean of 30.5 s.
  const stopped = async (bundles) => {
    const stateOf = (_planned, number) => (bundles.includes(number) ? "unfinished" : undefined)
    return (await reportOf(pilotStudy(Array(12).fill(5), { stateOf }))).main_size
  }
  assert.deepEqual(await stopped([10]), {
    status: "set",
    bundle_count: 150,
    sessions: 3600,
    planned_duration_ms: 300 * (75_000 + 12 * 30_500) + reserve,
    mean_session_duration_ms: 30_500,
    longest_session_duration_ms: 20_000,
    sessions_with_assumed_duration: 12,
  })
  // Two such runs give a mean of 41.0 s, which is above the 40.9 s that 150 bundles permit.
  assert.deepEqual(await stopped([9, 10]), {
    status: "set",
    bundle_count: 91,
    sessions: 2184,
    planned_duration_ms: 182 * (75_000 + 12 * 41_000) + reserve,
    mean_session_duration_ms: 41_000,
    longest_session_duration_ms: 20_000,
    sessions_with_assumed_duration: 24,
  })
  // A finished session with an outcome, no timer value and no end time counts in the same way.
  const noTime = { ended_at: "unknown", duration_ms: "unknown" }
  const one = pilotStudy(Array(12).fill(5))
  const first = one.assignment.sessions.find((planned) => planned.task_id === name(1))
  Object.assign(
    one.result.sessions.find((entry) => entry.session_id === first.session_id),
    noTime,
  )
  const counted = (await reportOf(one)).main_size
  assert.equal(counted.mean_session_duration_ms, Math.ceil((125_000 + 119 * 20_000) / 120))
  assert.equal(counted.sessions_with_assumed_duration, 1)
  // With no known time in the pilot, the rule sets no count.
  const none = pilotStudy(Array(12).fill(5))
  for (const entry of none.result.sessions) Object.assign(entry, noTime)
  assert.deepEqual((await reportOf(none)).main_size, {
    status: "not_set",
    reason: "session_time_unknown",
  })
})

test("the values of a main measurement follow the pilot that selected its tasks", async () => {
  const pilot = pilotStudy(Array(12).fill(5), { measurement: true })
  const selected = Array.from({ length: 12 }, (_, index) => name(index + 1))
  // The main values and their table. No session of the main measurement exists at the freeze.
  const main = ({ tasks = selected, bundles = 150, change = () => {}, of = pilot } = {}) => {
    const { preregistration, assignment } = mainStudy(Array(bundles).fill({}), {
      measurement: true,
      sessions: false,
      tasks,
      change(values) {
        values.tasks = tasks.map((id) => of.preregistration.tasks.find((task) => task.id === id))
        values.pilot = {
          preregistration_digest: documentDigest(of.preregistration),
          result_digest: documentDigest(of.result),
          cycle_record_sha256: `sha256:${"2".repeat(64)}`,
        }
        change(values)
      },
    })
    return [preregistration, assignment]
  }
  assert.deepEqual(await pilotLinkErrors(...main(), pilot), [])
  // A pilot that was frozen with different analysis code: the link is valid, and the freeze
  // command tells the difference.
  const earlier = pilotStudy(Array(12).fill(5), {
    measurement: true,
    change(values) {
      values.analysis.sources.sha256 = `sha256:${"0".repeat(64)}`
    },
  })
  assert.deepEqual(await pilotLinkErrors(...main({ of: earlier }), earlier), [])
  // Such pilot values cannot have a rule that is not the rule of the document: here a rule
  // that selects tasks from 5 complete bundles.
  const loose = pilotStudy(Array(12).fill(5), {
    measurement: true,
    change(values) {
      values.analysis.sources.sha256 = `sha256:${"0".repeat(64)}`
      values.task_selection.minimum_complete_bundles = 5
    },
  })
  assert.deepEqual(await pilotLinkErrors(...main({ of: loose }), loose), [
    "pilot preregistration: $.task_selection.minimum_complete_bundles: must be 8, the value of the pre-registration document",
  ])
  // Digests that are not the digests of the pilot files.
  assert.deepEqual(
    await pilotLinkErrors(
      ...main({
        change(values) {
          values.pilot.result_digest = `sha256:${"0".repeat(64)}`
        },
      }),
      pilot,
    ),
    [
      `$.pilot.result_digest: must be ${documentDigest(pilot.result)}, the digest of the pilot file`,
    ],
  )
  // Tasks that the pilot did not select: task 13 in the place of task 1.
  const others = Array.from({ length: 12 }, (_, index) => name(index + 2))
  assert.deepEqual(await pilotLinkErrors(...main({ tasks: others }), pilot), [
    `$.tasks: must be the tasks that the pilot selects, in this order: ${selected.join(", ")}`,
  ])
  // A bundle count that the size rule of the pilot does not give.
  assert.deepEqual(await pilotLinkErrors(...main({ bundles: 91 }), pilot), [
    "assignment: $.bundle_count: must be 150, the count that the size rule of the pilot gives",
  ])
  // A goppi revision that is not the revision of the pilot.
  assert.deepEqual(
    await pilotLinkErrors(
      ...main({
        change(values) {
          values.configuration = structuredClone(values.configuration)
          values.configuration.goppi.revision = "1".repeat(40)
        },
      }),
      pilot,
    ),
    ["$.configuration: must be the configuration of the pilot values"],
  )
  // A pilot result that is not valid gives no task list.
  const broken = structuredClone(pilot)
  broken.result.sessions.pop()
  assert.match((await pilotLinkErrors(...main(), broken)).join("\n"), /^pilot result: /)
  // A table with more sessions than the session limit cannot be frozen.
  const [values, table] = main({
    change(limited) {
      limited.limits.campaign.sessions = 100
    },
  })
  assert.deepEqual(preregistrationErrors(values, table), [
    "$.limits.campaign.sessions: the assignment table has 3600 sessions, more than this limit",
  ])

  // freeze.mjs makes the same checks. A main measurement needs the three pilot files.
  const directory = mkdtempSync(join(tmpdir(), "aa-rate-freeze-"))
  try {
    const write = (file, value) => {
      writeFileSync(join(directory, file), JSON.stringify(value))
      return join(directory, file)
    }
    const freeze = ([frozen, assignment], of = pilot) =>
      spawnSync(
        process.execPath,
        [
          join(study, "freeze.mjs"),
          write("main.json", frozen),
          "--assignment",
          write("main-assignment.json", assignment),
          ...(of
            ? [
                "--pilot-preregistration",
                write("pilot.json", of.preregistration),
                "--pilot-assignment",
                write("pilot-assignment.json", of.assignment),
                "--pilot-result",
                write("pilot-result.json", of.result),
              ]
            : []),
        ],
        { encoding: "utf8" },
      )
    const printed = (analysis) =>
      new RegExp(
        `^valid\\npreregistration_digest sha256:[0-9a-f]{64}\\nassignment_digest sha256:[0-9a-f]{64}\\npilot_analysis ${analysis}\\n$`,
      )
    const valid = freeze(main())
    assert.equal(valid.status, 0, valid.stdout + valid.stderr)
    assert.match(valid.stdout, printed("same"))
    const changed = freeze(main({ of: earlier }), earlier)
    assert.equal(changed.status, 0, changed.stdout + changed.stderr)
    assert.match(changed.stdout, printed("different"))
    const alone = freeze(main(), false)
    assert.equal(alone.status, 1)
    assert.match(
      alone.stdout,
      /\$\.pilot: the values of a main measurement are frozen with the three pilot files/,
    )
    const other = freeze(main({ tasks: others }))
    assert.equal(other.status, 1)
    assert.match(other.stdout, /\$\.tasks: must be the tasks that the pilot selects/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// ---- command

test("analyze.mjs prints the report, or reports files that are not valid or not readable", () => {
  const file = (name) => join(study, "examples", name)
  const run = (...args) =>
    spawnSync(process.execPath, [join(study, "analyze.mjs"), ...args], { encoding: "utf8" })
  const main = (result) => [
    "--preregistration",
    file("preregistration.json"),
    "--assignment",
    file("assignment.json"),
    "--result",
    result,
  ]
  const printed = run(...main(file("result.json")))
  assert.equal(printed.status, 0, printed.stderr)
  assert.deepEqual(schemaErrors(ANALYSIS_SCHEMA, JSON.parse(printed.stdout)), [])
  const pilot = run(
    "--preregistration",
    file("pilot-preregistration.json"),
    "--assignment",
    file("pilot-assignment.json"),
    "--result",
    file("pilot-result.json"),
  )
  assert.equal(pilot.status, 0, pilot.stderr)
  assert.equal(JSON.parse(pilot.stdout).task_selection.status, "selected")
  // select-tasks.mjs prints the selection of the same calculation.
  const select = (...args) =>
    spawnSync(process.execPath, [join(study, "select-tasks.mjs"), ...args], { encoding: "utf8" })
  const pilotFiles = (preregistration, result) => [
    "--preregistration",
    preregistration,
    "--assignment",
    file("pilot-assignment.json"),
    "--result",
    result,
  ]
  const selected = select(
    ...pilotFiles(file("pilot-preregistration.json"), file("pilot-result.json")),
  )
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout), JSON.parse(pilot.stdout).task_selection)
  assert.deepEqual(JSON.parse(selected.stdout).tasks, ["candidate-01", "candidate-03"])
  assert.equal(select(...main(file("result.json"))).status, 2)
  const directory = mkdtempSync(join(tmpdir(), "aa-rate-analysis-"))
  try {
    const result = example("result.json")
    result.evidence = "fake_provider"
    writeFileSync(join(directory, "result.json"), JSON.stringify(result))
    const refused = run(...main(join(directory, "result.json")))
    assert.equal(refused.status, 1)
    assert.match(refused.stdout, /not valid: 1 finding\nresult: \$\.evidence: must be the evidence/)
    assert.equal(run(...main(join(directory, "absent.json"))).status, 2)
    assert.equal(run("--result", file("result.json")).status, 2)
    // A rule that needs three tasks finds two in the example pilot: exit code 3.
    const values = example("pilot-preregistration.json")
    values.task_selection.tasks_needed = 3
    values.main_size.sessions_per_bundle = 6
    const pilotResult = example("pilot-result.json")
    pilotResult.preregistration_digest = documentDigest(values)
    writeFileSync(join(directory, "pilot-values.json"), JSON.stringify(values))
    writeFileSync(join(directory, "pilot-result.json"), JSON.stringify(pilotResult))
    const stopped = select(
      ...pilotFiles(join(directory, "pilot-values.json"), join(directory, "pilot-result.json")),
    )
    assert.equal(stopped.status, 3, stopped.stderr)
    assert.equal(JSON.parse(stopped.stdout).status, "too_few_tasks")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("stored compressed aa-rate-main result and report verify, reproduce 11/150, and fail on corrupted inputs", () => {
  const mainStudy = fileURLToPath(
    new URL("../../experiments/aa-campaign-runner/studies/main/", import.meta.url),
  )
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const resultGz = readFileSync(join(mainStudy, "result.json.gz"))
  const reportGz = readFileSync(join(mainStudy, "report.json.gz"))
  assert.equal(sha256(resultGz), "1334418e69b17be7b42f7c5ba75620cbd1762bc5c58cf2f73bce821051115762")
  assert.equal(sha256(reportGz), "4881a2d33dcc9e46beb841d3accf85ac7eaa7e8b35bcfea8cb08683bc0a9bfdc")
  const resultBytes = gunzipSync(resultGz)
  const reportBytes = gunzipSync(reportGz)

  assert.equal(
    sha256(resultBytes),
    "36e0e45ca6cd9d464d74d2a6387358333aa33d4d0e4227c688e0e0cb647cef78",
  )
  assert.equal(
    sha256(reportBytes),
    "dfcba7a741e7204e769f63da5c8bef102322ab98cfc3da23741d9a187cf36242",
  )

  const frozenReport = JSON.parse(reportBytes.toString("utf8"))
  assert.deepEqual(schemaErrors(ANALYSIS_SCHEMA, frozenReport), [])
  assert.equal(
    frozenReport.result_digest,
    "sha256:70a6d3f7d1c3c71bf690f9eb0ca8ba1ffe97ab4df9ad0de7aad11f668ab92305",
  )
  assert.equal(frozenReport.analysis.code, "frozen")
  assert.equal(frozenReport.judgement.rule, "frozen")
  assert.equal(frozenReport.bundle_counts.planned, 150)
  assert.equal(frozenReport.bundle_counts.judged, 150)
  assert.equal(frozenReport.bundle_counts.not_available, 0)
  assert.equal(frozenReport.false_improvement.signals, 11)
  assert.equal(frozenReport.false_improvement.rate, "0.073333")
  assert.equal(frozenReport.false_improvement.interval.low, "0.037175")
  assert.equal(frozenReport.false_improvement.interval.high, "0.127424")
  assert.equal(frozenReport.false_improvement.excess_test.p_value, "0.018527")
  assert.equal(frozenReport.false_improvement.excess_test.excess, true)
  assert.equal(frozenReport.false_worsening.signals, 4)
  assert.deepEqual(frozenReport.gate_budget, {
    status: "not_set",
    reason: "rate_above_theory",
    per_call_charge: "0.0587",
  })

  const directory = mkdtempSync(join(tmpdir(), "aa-rate-main-archive-"))
  try {
    const resultPath = join(directory, "result.json")
    writeFileSync(resultPath, resultBytes)
    const assignmentPath = join(mainStudy, "assignment.json")
    const preregistrationPath = join(mainStudy, "preregistration.json")

    const validated = spawnSync(
      process.execPath,
      [join(study, "validate.mjs"), "result", resultPath, "--assignment", assignmentPath],
      { encoding: "utf8" },
    )
    assert.equal(validated.status, 0, validated.stdout + validated.stderr)
    assert.equal(
      validated.stdout,
      "valid\nresult_digest sha256:70a6d3f7d1c3c71bf690f9eb0ca8ba1ffe97ab4df9ad0de7aad11f668ab92305\n",
    )

    const releaseRun = spawnSync(
      process.execPath,
      [
        join(study, "analyze.mjs"),
        "--preregistration",
        preregistrationPath,
        "--assignment",
        assignmentPath,
        "--result",
        resultPath,
        "--release-rule",
      ],
      { encoding: "utf8" },
    )
    assert.equal(releaseRun.status, 0, releaseRun.stdout + releaseRun.stderr)
    const releaseReport = JSON.parse(releaseRun.stdout)
    assert.deepEqual(schemaErrors(ANALYSIS_SCHEMA, releaseReport), [])
    assert.equal(releaseReport.analysis.code, "frozen")
    assert.equal(releaseReport.result_digest, frozenReport.result_digest)
    assert.deepEqual(releaseReport.false_improvement, frozenReport.false_improvement)
    assert.deepEqual(releaseReport.false_worsening, frozenReport.false_worsening)
    assert.deepEqual(releaseReport.bundles, frozenReport.bundles)

    const preregistration = JSON.parse(readFileSync(preregistrationPath, "utf8"))
    if (hasFrozenRule(preregistration)) {
      assert.deepEqual(releaseReport, frozenReport)
    } else {
      assert.equal(releaseReport.judgement.rule, "checkout")
      assert.deepEqual(releaseReport.gate_budget, {
        status: "not_set",
        reason: "not_the_frozen_rule",
        per_call_charge: "0.0587",
      })
      const { judgement: _fj, gate_budget: _fg, ...frozenRest } = frozenReport
      const { judgement: _rj, gate_budget: _rg, ...releaseRest } = releaseReport
      assert.deepEqual(releaseRest, frozenRest)

      const strictRun = spawnSync(
        process.execPath,
        [
          join(study, "analyze.mjs"),
          "--preregistration",
          preregistrationPath,
          "--assignment",
          assignmentPath,
          "--result",
          resultPath,
        ],
        { encoding: "utf8" },
      )
      assert.equal(strictRun.status, 1)
      assert.match(strictRun.stdout, /preregistration: \$\.judgement\.sources:/)
    }

    // Corrupted, truncated, empty, and tampered inputs fail cleanly without producing a report.
    const corruptedResult = Buffer.from(resultGz)
    corruptedResult[Math.floor(corruptedResult.length / 2)] ^= 0xff
    assert.throws(() => gunzipSync(corruptedResult))
    assert.throws(() => gunzipSync(resultGz.subarray(0, 64)))
    const corruptedReport = Buffer.from(reportGz)
    corruptedReport[Math.floor(corruptedReport.length / 2)] ^= 0xff
    assert.throws(() => gunzipSync(corruptedReport))
    assert.throws(() => gunzipSync(reportGz.subarray(0, 64)))
    assert.throws(() => gunzipSync(Buffer.from("not-gzip")))

    const emptyPath = join(directory, "empty.json")
    writeFileSync(emptyPath, "")
    assert.equal(
      spawnSync(
        process.execPath,
        [join(study, "validate.mjs"), "result", emptyPath, "--assignment", assignmentPath],
        { encoding: "utf8" },
      ).status,
      2,
    )
    assert.equal(
      spawnSync(
        process.execPath,
        [
          join(study, "analyze.mjs"),
          "--preregistration",
          preregistrationPath,
          "--assignment",
          assignmentPath,
          "--result",
          emptyPath,
          "--release-rule",
        ],
        { encoding: "utf8" },
      ).status,
      2,
    )

    const tampered = JSON.parse(resultBytes.toString("utf8"))
    tampered.preregistration_digest = `sha256:${"0".repeat(64)}`
    const tamperedPath = join(directory, "tampered.json")
    writeFileSync(tamperedPath, JSON.stringify(tampered))
    const tamperedRun = spawnSync(
      process.execPath,
      [
        join(study, "analyze.mjs"),
        "--preregistration",
        preregistrationPath,
        "--assignment",
        assignmentPath,
        "--result",
        tamperedPath,
        "--release-rule",
      ],
      { encoding: "utf8" },
    )
    assert.equal(tamperedRun.status, 1)
    assert.match(tamperedRun.stdout, /result: \$\.preregistration_digest:/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
