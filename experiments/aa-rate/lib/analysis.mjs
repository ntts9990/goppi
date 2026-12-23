/**
 * Makes the analysis report of one study from its three files. The judgement of a bundle comes
 * from the measurement code of goppi (`product-rule.mjs`). This file counts.
 */
import { readFileSync } from "node:fs"

import { micros } from "./amount.mjs"
import { assignmentErrors } from "./assignment.mjs"
import { canonicalJson, documentDigest } from "./canonical.mjs"
import {
  analysisSourceErrors,
  analysisSources,
  documentValueErrors,
  hasFrozenAnalysis,
  hasFrozenRule,
  MEASUREMENT_EVIDENCE,
  preregistrationErrors,
  ruleSourceErrors,
  ruleSources,
} from "./preregistration.mjs"
import { productRule } from "./product-rule.mjs"
import {
  campaignTime,
  clockMismatches,
  resultErrors,
  shownTime,
  TIMER_TOLERANCE_MS,
} from "./result.mjs"
import { binomialUpperTail, clopperPearson, signTest } from "./statistics.mjs"
import { exchangeProbability, signalCells, signalProbability } from "./theory.mjs"

export const ANALYSIS_SCHEMA = JSON.parse(
  readFileSync(new URL("../schemas/analysis.v1.schema.json", import.meta.url), "utf8"),
)

/**
 * The states of a session that give its task no outcome, in the order of the report.
 * `session_time_cap`: the session reached the time limit of one session and has no outcome, or
 * it did not start because a session before it in its arm run reached that limit.
 * `arm_run_ended`: the session did not start because its arm run ended early for a different
 * cause. `not_started`: the session did not start because the campaign stopped.
 */
const NO_OUTCOME_STATES = [
  "session_time_cap",
  "arm_run_ended",
  "infra",
  "unknown",
  "started_not_finished",
  "not_started",
  "configuration_mismatch",
]
const SESSION_LIMITS = [
  "session_output_cap",
  "session_time_cap",
  "session_turn_cap",
  "session_cost_cap",
]

/**
 * Returns `{ errors }` when a file is not valid or the files do not belong together, and
 * `{ report }` in the other case. A measurement is judged with the frozen judgement code and
 * analysed with the frozen analysis code. With `releaseRule`, the analysis also uses code that
 * is not the frozen code, and the report tells that: this is the calculation with the rule of a
 * release.
 */
export async function analyze({ preregistration, assignment, result, releaseRule = false }) {
  const errors = inputErrors(preregistration, assignment, result, releaseRule)
  // The theoretical value belongs to the frozen rule, so the rule of a release is not compared.
  const otherRule =
    releaseRule && preregistration.purpose === "main" && !hasFrozenRule(preregistration)
  if (errors.length === 0 && !otherRule)
    errors.push(
      ...(await theoryErrors(preregistration)).map((error) => `preregistration: ${error}`),
    )
  if (errors.length > 0) return { errors }
  const runs = result.runs.map((run) => ({
    started: Date.parse(run.started_at),
    ended: Date.parse(run.ended_at),
    goppi: run.goppi,
  }))
  // The goppi build of the run in which the session started.
  const goppiOf = (session) => {
    const started = Date.parse(session.started_at)
    return runs.find((run) => run.started <= started && started <= run.ended)?.goppi
  }
  const { sources: code, document } = analysisSources()
  const study = {
    preregistration,
    assignment,
    sessions: new Map(result.sessions.map((session) => [session.session_id, session])),
    states: new Map(
      result.sessions.map((session) => [
        session.session_id,
        sessionState(session, preregistration.configuration, goppiOf),
      ]),
    ),
    frozenAnalysis: hasFrozenAnalysis(preregistration),
    // The session of each bundle, arm and task. A name has no space.
    planned: new Map(
      assignment.sessions.map((entry) => [
        `${entry.bundle_id} ${entry.arm} ${entry.task_id}`,
        entry.session_id,
      ]),
    ),
    measurement: MEASUREMENT_EVIDENCE.includes(result.evidence),
  }
  const all = assignment.sessions.map((planned) => study.states.get(planned.session_id))
  return {
    report: {
      schema: "goppi.aa_rate_analysis.v1",
      study_id: assignment.study_id,
      purpose: assignment.purpose,
      evidence: result.evidence,
      measurement: study.measurement,
      preregistration_digest: documentDigest(preregistration),
      assignment_digest: documentDigest(assignment),
      result_digest: documentDigest(result),
      analysis: {
        code: study.frozenAnalysis ? "frozen" : "checkout",
        sources: { path: code.path, files: code.files, sha256: code.sha256 },
        document,
      },
      campaign: {
        stop_reason: result.stop.reason,
        totals: result.totals,
        clock_duration_ms: campaignTime(result.runs).clock,
        clock_mismatch: clockMismatches(result),
        sessions_without_time: result.sessions.filter(
          (session) => session.status !== "not_started" && shownTime(session) === undefined,
        ).length,
      },
      sessions: {
        planned: all.length,
        passed: all.filter((state) => state === "passed").length,
        failed: all.filter((state) => state === "failed").length,
        without_outcome: countStates(all),
      },
      ...(assignment.purpose === "pilot" ? pilotReport(study) : await mainReport(study)),
    },
  }
}

function inputErrors(preregistration, assignment, result, releaseRule) {
  const table = assignmentErrors(assignment)
  if (table.length > 0) return table.map((error) => `assignment: ${error}`)
  const values = preregistrationErrors(preregistration, assignment)
  if (values.length === 0 && !releaseRule)
    values.push(...ruleSourceErrors(preregistration), ...analysisSourceErrors(preregistration))
  // The numbers of the document are a part of the frozen analysis code, so this check needs
  // that code. With other code, the report tells that and sets no default budget.
  if (values.length === 0 && hasFrozenAnalysis(preregistration))
    values.push(...documentValueErrors(preregistration, assignment))
  if (values.length > 0) return values.map((error) => `preregistration: ${error}`)
  const file = resultErrors(result, assignment)
  if (file.length > 0) return file.map((error) => `result: ${error}`)
  const errors = []
  if (result.preregistration_digest !== documentDigest(preregistration))
    errors.push("result: $.preregistration_digest: must be the digest of the frozen values")
  if (result.evidence !== preregistration.execution.evidence)
    errors.push("result: $.evidence: must be the evidence of the frozen values")
  if (result.pins_digest !== preregistration.pins_digest)
    errors.push("result: $.pins_digest: must be the pins_digest of the frozen values")
  if (canonicalJson(result.limits) !== canonicalJson(preregistration.limits))
    errors.push("result: $.limits: must be a copy of the limits of the frozen values")
  if (result.stop.reason === "paused")
    errors.push("result: $.stop.reason: the campaign is paused; the analysis reads no part result")
  return errors
}

/**
 * The largest signal probability of the frozen rule is a value of the rule, not a free value:
 * each task at a pass rate of 50%. A frozen value that is different would change the test
 * against the theory, so the analysis refuses it.
 */
export async function theoryErrors(preregistration) {
  if (preregistration.purpose !== "main") return []
  const { judgement, theory } = preregistration
  const cells = signalCells(await productRule(judgement), judgement.minimum_pairs)
  const maximum = rateText(signalProbability(cells, Array(judgement.minimum_pairs).fill(0.5)))
  return rateText(Number(theory.maximum_signal_probability)) === maximum
    ? []
    : [
        `$.theory.maximum_signal_probability: must be ${maximum}, the largest signal probability of the frozen rule for ${judgement.minimum_pairs} pairs`,
      ]
}

/**
 * The values of a main measurement are frozen after the pilot. This check makes sure that they
 * follow the pilot: its files are valid, and the tasks, the bundle count and the configuration
 * are the ones that the frozen rules of the pilot give. `pilot` holds the three pilot files.
 * The check reads the pilot with the code of the checkout, because the main values freeze that
 * code. A change of the code after the pilot shows as two different digests in the two files.
 */
export async function pilotLinkErrors(values, table, pilot) {
  const { errors, report } = await analyze({ ...pilot, releaseRule: true })
  if (errors !== undefined) return errors.map((error) => `pilot ${error}`)
  if (report.purpose !== "pilot") return ["pilot assignment: $.purpose: must be pilot"]
  const frozen = pilot.preregistration
  // The rules of the pilot are the rules of the document, also when the pilot values name
  // analysis code that is not the code of this checkout.
  const found = documentValueErrors(frozen, pilot.assignment).map(
    (error) => `pilot preregistration: ${error}`,
  )
  for (const [key, digest] of [
    ["preregistration_digest", report.preregistration_digest],
    ["result_digest", report.result_digest],
  ])
    if (values.pilot?.[key] !== digest)
      found.push(`$.pilot.${key}: must be ${digest}, the digest of the pilot file`)
  const { task_selection: selection, main_size: size } = report
  if (selection.status !== "selected")
    found.push(`$.tasks: the pilot selects no task list (${selection.status})`)
  else if (canonicalJson(table.tasks) !== canonicalJson(selection.tasks))
    found.push(
      `$.tasks: must be the tasks that the pilot selects, in this order: ${selection.tasks.join(", ")}`,
    )
  if (size.status !== "set")
    found.push(`assignment: $.bundle_count: the pilot sets no bundle count (${size.reason})`)
  else if (table.bundle_count !== size.bundle_count)
    found.push(
      `assignment: $.bundle_count: must be ${size.bundle_count}, the count that the size rule of the pilot gives`,
    )
  for (const key of ["configuration", "pins_digest"])
    if (canonicalJson(values[key]) !== canonicalJson(frozen[key]))
      found.push(`$.${key}: must be the ${key} of the pilot values`)
  if (values.execution.evidence !== frozen.execution.evidence)
    found.push("$.execution.evidence: must be the evidence of the pilot values")
  if (canonicalJson(values.limits.session) !== canonicalJson(frozen.limits.session))
    found.push("$.limits.session: must be the session limits of the pilot values")
  if (values.limits.campaign.duration_ms !== frozen.main_size.duration_ms)
    found.push("$.limits.campaign.duration_ms: must be main_size.duration_ms of the pilot values")
  const entries = new Map(frozen.tasks.map((task) => [task.id, canonicalJson(task)]))
  for (const [index, task] of values.tasks.entries())
    if (canonicalJson(task) !== entries.get(task.id))
      found.push(`$.tasks[${index}]: must be the entry of ${task.id} in the pilot values`)
  return found
}

/** True when the session ran the frozen goppi build, agent CLI, model, settings and harness. */
function conforms(session, configuration, goppi) {
  const settings = (list) =>
    canonicalJson(Object.fromEntries(list.map(({ name, value }) => [name, value])))
  return (
    canonicalJson(goppi) === canonicalJson(configuration.goppi) &&
    canonicalJson(session.cli) === canonicalJson(configuration.agent_cli) &&
    session.model === configuration.model &&
    settings(session.sampling) === settings(configuration.sampling) &&
    session.harness_digest === configuration.harness.digest
  )
}

/**
 * `passed`, `failed` or the state that gives the task no outcome. An outcome is the outcome that
 * the result file holds: the analysis changes no classification.
 */
function sessionState(session, configuration, goppiOf) {
  if (session.status === "not_started")
    return ["session_time_cap", "arm_run_ended"].includes(session.reason)
      ? session.reason
      : "not_started"
  if (session.status !== "finished") return session.status
  if (session.end_state === "completed")
    return conforms(session, configuration, goppiOf(session))
      ? session.outcome
      : "configuration_mismatch"
  return session.end_reason === "session_time_cap" ? "session_time_cap" : session.end_state
}

function hasOutcome(state) {
  return state === "passed" || state === "failed"
}

function countStates(states) {
  const counts = Object.fromEntries(NO_OUTCOME_STATES.map((state) => [state, 0]))
  for (const state of states) if (!hasOutcome(state)) counts[state] += 1
  return counts
}

/** The pass counts and the session limits of one task in the planned sessions `planned`. */
function taskCounts({ sessions, states }, planned) {
  const all = planned.map((entry) => states.get(entry.session_id))
  const reasons = planned.map((entry) => sessions.get(entry.session_id).end_reason)
  return {
    sessions: planned.length,
    outcomes: all.filter(hasOutcome).length,
    passed: all.filter((state) => state === "passed").length,
    limit_reached: Object.fromEntries(
      SESSION_LIMITS.map((limit) => [limit, reasons.filter((reason) => reason === limit).length]),
    ),
  }
}

function rateText(value) {
  return value.toFixed(6)
}

/** A number of goppi as decimal text that gives the same number back. */
function numberText(value) {
  const text = String(Object.is(value, -0) ? 0 : value)
  return text.includes("e") ? value.toFixed(30).replace(/\.?0+$/, "") : text
}

// ---- main measurement

async function mainReport(study) {
  const { assignment, preregistration } = study
  const { judgement, counting, theory } = preregistration
  const judge = await productRule(judgement)
  const { path, files, sha256 } = ruleSources()
  const frozenRule = hasFrozenRule(preregistration)
  const judged = assignment.bundles.map((bundle) => judgeBundle(study, bundle, judge))
  const complete = judged.filter((bundle) => bundle.result !== "not_available")
  const count = (value) => complete.filter((bundle) => bundle.result === value).length
  const planned = judged.length
  const notAvailable = planned - complete.length
  const tooMany =
    BigInt(notAvailable) * 1_000_000n >
    micros(counting.maximum_not_available_share) * BigInt(planned)
  const rate = (signals) => rateBlock(signals, complete.length, planned, counting, theory)
  const improvement = rate(count("better"))
  const cells = signalCells(judge, assignment.tasks.length)
  const expected = complete.reduce(
    (sum, bundle) => sum + exchangeProbability(cells, bundle.discordant),
    0,
  )
  return {
    judgement: { rule: frozenRule ? "frozen" : "checkout", sources: { path, files, sha256 } },
    tasks: assignment.tasks.map((task) => ({
      task_id: task,
      ...Object.fromEntries(
        assignment.arms.map((arm) => [
          arm,
          taskCounts(
            study,
            assignment.sessions.filter((entry) => entry.task_id === task && entry.arm === arm),
          ),
        ]),
      ),
    })),
    bundles: judged.map((bundle) => bundle.record),
    bundle_counts: {
      planned,
      judged: complete.length,
      not_available: notAvailable,
      // A bundle with two causes counts in each of them.
      not_available_with: Object.fromEntries(
        NO_OUTCOME_STATES.map((state) => [
          state,
          judged.filter((bundle) => bundle.record.sessions_without_outcome[state] > 0).length,
        ]),
      ),
    },
    conclusion: {
      status: tooMany ? "no_conclusion" : "available",
      not_available_share: rateText(notAvailable / planned),
      maximum_not_available_share: counting.maximum_not_available_share,
    },
    false_improvement: improvement,
    false_worsening: rate(count("worse")),
    order: orderBlock(complete),
    estimate_sign: {
      above_zero: complete.filter((bundle) => bundle.estimate > 0).length,
      zero: complete.filter((bundle) => bundle.estimate === 0).length,
      below_zero: complete.filter((bundle) => bundle.estimate < 0).length,
    },
    ...(complete.length > 0
      ? {
          label_exchange: {
            expected_signals: rateText(expected),
            expected_rate: rateText(expected / complete.length),
          },
        }
      : {}),
    gate_budget: gateBudget(study, { tooMany, frozenRule }, improvement),
  }
}

/**
 * Judges one bundle. A bundle is judged only when each pair has two outcomes. goppi judges the
 * two directions: the candidate role is arm `b` for an improvement and arm `a` for a worsening.
 */
function judgeBundle({ assignment, states, planned }, bundle, judge) {
  const stateOf = (arm, task) => states.get(planned.get(`${bundle.bundle_id} ${arm} ${task}`))
  const pairs = assignment.tasks.map((task) => ({
    task_id: task,
    a: stateOf("a", task),
    b: stateOf("b", task),
  }))
  const complete = pairs.filter((pair) => hasOutcome(pair.a) && hasOutcome(pair.b))
  const record = {
    bundle_id: bundle.bundle_id,
    first_arm: bundle.first_arm,
    pairs: { planned: pairs.length, complete: complete.length },
    sessions_without_outcome: countStates(pairs.flatMap((pair) => [pair.a, pair.b])),
  }
  if (complete.length < pairs.length)
    return {
      result: "not_available",
      record: {
        ...record,
        comparison: { computed_by: "analysis", comparison_result: "not_available" },
      },
    }
  const direction = (baseline, candidate) =>
    judge(
      pairs.map((pair) => ({
        task_id: pair.task_id,
        baseline: pair[baseline] === "passed",
        candidate: pair[candidate] === "passed",
      })),
    )
  const improvement = direction("a", "b")
  const worsening = direction("b", "a")
  for (const judged of [improvement, worsening])
    if (!["pass", "fail"].includes(judged.read) || judged.evidence.kind !== "interval")
      throw new Error(`goppi gave no reading for the complete bundle ${bundle.bundle_id}`)
  if (improvement.read === "pass" && worsening.read === "pass")
    throw new Error(`goppi read an improvement in two directions for ${bundle.bundle_id}`)
  const result =
    improvement.read === "pass" ? "better" : worsening.read === "pass" ? "worse" : "unchanged"
  return {
    result,
    first_arm: bundle.first_arm,
    estimate: improvement.evidence.estimate,
    discordant: improvement.transitions.fail_pass + improvement.transitions.pass_fail,
    record: {
      ...record,
      comparison: {
        computed_by: "analysis",
        comparison_result: result,
        improvement: directionRecord(improvement),
        worsening: directionRecord(worsening),
      },
    },
  }
}

function directionRecord({ read, evidence, transitions }) {
  return {
    target_improvement: read,
    estimate: numberText(evidence.estimate),
    interval: {
      level: numberText(evidence.level),
      low: numberText(evidence.low),
      high: numberText(evidence.high),
    },
    transitions: {
      pass_pass: transitions.pass_pass,
      pass_fail: transitions.pass_fail,
      fail_pass: transitions.fail_pass,
      fail_fail: transitions.fail_fail,
    },
  }
}

/** The rate of one kind of signal in the judged bundles, with its interval and its test. */
function rateBlock(signals, judged, planned, counting, theory) {
  const notAvailable = planned - judged
  const block = {
    signals,
    judged_bundles: judged,
    rate_if_not_available_are_signals: rateText((signals + notAvailable) / planned),
    rate_if_not_available_are_not_signals: rateText(signals / planned),
  }
  if (judged === 0) return block
  const confidence = Number(counting.interval.confidence)
  const interval = clopperPearson(signals, judged, confidence)
  const maximum = Number(theory.maximum_signal_probability)
  const level = Number(theory.excess_test_level)
  let critical = 0
  while (binomialUpperTail(judged, critical, maximum) > level) critical += 1
  const tail = binomialUpperTail(judged, signals, maximum)
  // The same test with each bundle that is not judged as a signal, over the planned bundles.
  let worstCritical = 0
  while (binomialUpperTail(planned, worstCritical, maximum) > level) worstCritical += 1
  const worstTail = binomialUpperTail(planned, signals + notAvailable, maximum)
  return {
    ...block,
    rate: rateText(signals / judged),
    interval: {
      method: counting.interval.method,
      confidence: counting.interval.confidence,
      low: rateText(interval.low),
      high: rateText(interval.high),
    },
    excess_test: {
      maximum_signal_probability: theory.maximum_signal_probability,
      level: theory.excess_test_level,
      critical_signals: critical,
      p_value: rateText(tail),
      excess: tail <= level,
    },
    excess_test_if_not_available_are_signals: {
      signals: signals + notAvailable,
      bundles: planned,
      critical_signals: worstCritical,
      p_value: rateText(worstTail),
      excess: worstTail <= level,
    },
  }
}

/** The signals by the arm that ran first. The arm that goppi read as better got the signal. */
function orderBlock(complete) {
  const byFirstArm = ["a", "b"].map((arm) => {
    const bundles = complete.filter((bundle) => bundle.first_arm === arm)
    return {
      first_arm: arm,
      judged_bundles: bundles.length,
      better: bundles.filter((bundle) => bundle.result === "better").length,
      worse: bundles.filter((bundle) => bundle.result === "worse").length,
    }
  })
  // `better` is a signal for arm `b`, and `worse` is a signal for arm `a`.
  const first = byFirstArm[0].worse + byFirstArm[1].better
  const second = byFirstArm[0].better + byFirstArm[1].worse
  return {
    by_first_arm: byFirstArm,
    signals_for_first_arm: first,
    signals_for_second_arm: second,
    sign_test_p_value: rateText(signTest(first, second).pValue),
  }
}

/**
 * The default significance budget of the improvement gate. The charge of one gate call is the
 * frozen theoretical value. The study sets the default only when its rate gives no cause to
 * doubt that value, and when that is also true with each bundle that is not judged as a signal:
 * the bundles that are not judged cannot change the decision.
 */
function gateBudget(
  { preregistration, measurement, frozenAnalysis },
  { tooMany, frozenRule },
  improvement,
) {
  const {
    per_call_charge: charge,
    loop_budgets,
    minimum_calls,
    maximum_calls,
  } = preregistration.gate_budget
  const notSet = (reason) => ({ status: "not_set", reason, per_call_charge: charge })
  if (!measurement) return notSet("not_a_measurement")
  if (!frozenRule) return notSet("not_the_frozen_rule")
  if (!frozenAnalysis) return notSet("not_the_frozen_analysis")
  if (tooMany) return notSet("no_conclusion")
  if (improvement.excess_test.excess) return notSet("rate_above_theory")
  if (improvement.excess_test_if_not_available_are_signals.excess)
    return notSet("rate_above_theory_if_not_available_are_signals")
  for (const budget of loop_budgets) {
    const calls = Number(micros(budget) / micros(charge))
    if (calls >= minimum_calls)
      return {
        status: "set",
        per_call_charge: charge,
        loop_budget: budget,
        gate_calls: Math.min(calls, maximum_calls),
      }
  }
  return notSet("no_budget_holds_the_minimum_calls")
}

// ---- pilot

/**
 * Selects the tasks of the main measurement with the frozen rule. The rule reads only the
 * complete bundles, so each task has the same number of sessions `n`, and it compares whole
 * numbers only.
 */
function pilotReport(study) {
  const { assignment, preregistration, sessions, states } = study
  const { task_selection: rule, main_size: size } = preregistration
  const bundles = assignment.bundles.map((bundle) => {
    const all = assignment.sessions
      .filter((entry) => entry.bundle_id === bundle.bundle_id)
      .map((entry) => states.get(entry.session_id))
    return {
      bundle_id: bundle.bundle_id,
      complete: all.every(hasOutcome),
      sessions_without_outcome: countStates(all),
    }
  })
  const complete = new Set(
    bundles.filter((bundle) => bundle.complete).map((bundle) => bundle.bundle_id),
  )
  const n = BigInt(complete.size)
  const enoughBundles = complete.size >= rule.minimum_complete_bundles
  const within = (range, k) =>
    micros(range.minimum_pass_rate) * n <= 1_000_000n * BigInt(k) &&
    1_000_000n * BigInt(k) <= micros(range.maximum_pass_rate) * n
  const tasks = assignment.tasks.map((task) => {
    const planned = assignment.sessions.filter((entry) => entry.task_id === task)
    const k = planned.filter(
      (entry) => complete.has(entry.bundle_id) && states.get(entry.session_id) === "passed",
    ).length
    const range = !enoughBundles
      ? "none"
      : within(rule.first_range, k)
        ? "first"
        : within(rule.fallback_range, k)
          ? "fallback"
          : "none"
    return {
      task_id: task,
      ...taskCounts(study, planned),
      passed_in_complete_bundles: k,
      range,
      selected: false,
    }
  })
  // Nearest to one half first. The sort keeps the order of the task list for equal values.
  const distance = (task) => Math.abs(2 * task.passed_in_complete_bundles - complete.size)
  const ordered = ["first", "fallback"].flatMap((range) =>
    tasks
      .filter((task) => task.range === range)
      .sort((left, right) => distance(left) - distance(right)),
  )
  const selected = ordered.slice(0, rule.tasks_needed)
  const enough = selected.length === rule.tasks_needed
  if (enough) for (const task of selected) task.selected = true
  const selection = {
    status: !enoughBundles ? "too_few_complete_bundles" : enough ? "selected" : "too_few_tasks",
    complete_bundles: complete.size,
    minimum_complete_bundles: rule.minimum_complete_bundles,
    tasks_needed: rule.tasks_needed,
    in_first_range: tasks.filter((task) => task.range === "first").length,
    in_fallback_range: tasks.filter((task) => task.range === "fallback").length,
    tasks: tasks.filter((task) => task.selected).map((task) => task.task_id),
  }
  // The mean reads the sessions of the selected tasks: each session with an outcome, and each
  // session that started and whose record shows no time, by its timer or by its clock times. A
  // time that is not known counts as the longest time that the check accepts for a session with
  // an outcome, so the mean can only be too long.
  const sessionLimit = preregistration.limits.session.duration_ms
  const durations = []
  let assumed = 0
  for (const entry of assignment.sessions) {
    if (!selection.tasks.includes(entry.task_id)) continue
    const session = sessions.get(entry.session_id)
    if (session.status === "not_started") continue
    const time = shownTime(session)
    if (time === undefined) {
      durations.push(sessionLimit + TIMER_TOLERANCE_MS.more)
      assumed += 1
    } else if (hasOutcome(states.get(entry.session_id))) durations.push(time)
  }
  // The known times of all sessions that started, with or without an outcome.
  const known = [...sessions.values()].map(shownTime).filter(Number.isInteger)
  return {
    bundles,
    tasks,
    task_selection: selection,
    main_size: mainSize(size, sessionLimit, {
      enough,
      selected: durations,
      assumed,
      longest: known.length === 0 ? undefined : Math.max(...known),
    }),
  }
}

/**
 * The bundle count of the main measurement. The planned time of a campaign is the time of its
 * runs with the mean session time of the selected tasks, and two more runs at the session time
 * limit, because the runner starts a bundle only when the worst case of its two runs fits.
 */
function mainSize(size, sessionLimit, { enough, selected, assumed, longest }) {
  const notSet = (reason, values = {}) => ({ status: "not_set", reason, ...values })
  if (!enough) return notSet("no_task_selection")
  // No session of the pilot has a known time.
  if (longest === undefined || selected.length === 0) return notSet("session_time_unknown")
  const mean = Math.ceil(selected.reduce((sum, value) => sum + value, 0) / selected.length)
  const times = {
    mean_session_duration_ms: mean,
    longest_session_duration_ms: longest,
    sessions_with_assumed_duration: assumed,
  }
  if (longest > size.review_session_duration_ms)
    return notSet("session_time_above_review_limit", times)
  const runSessions = size.sessions_per_bundle / 2
  const reserve = 2 * (size.run_overhead_ms + runSessions * sessionLimit)
  for (const count of size.bundle_counts) {
    const planned = count * 2 * (size.run_overhead_ms + runSessions * mean) + reserve
    if (planned <= size.duration_ms)
      return {
        status: "set",
        bundle_count: count,
        sessions: count * size.sessions_per_bundle,
        planned_duration_ms: planned,
        ...times,
      }
  }
  return notSet("time_limit_too_small", times)
}
