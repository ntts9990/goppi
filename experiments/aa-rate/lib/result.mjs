import { readFileSync } from "node:fs"
import { micros } from "./amount.mjs"
import { documentDigest } from "./canonical.mjs"
import { schemaErrors } from "./json-schema-subset.mjs"

export const RESULT_SCHEMA = JSON.parse(
  readFileSync(new URL("../schemas/result.v1.schema.json", import.meta.url), "utf8"),
)

const ZERO_SOURCES = new Set(["cli_reported", "provider_reported", "no_charge"])
/** What the runner writes for a session to which goppi gave no classification. */
const RUNNER_RULE = {
  session_output_cap: "completed",
  session_turn_cap: "completed",
  session_cost_cap: "completed",
  session_time_cap: "unknown",
  error: "infra",
  finished: "unknown",
}
/** The reasons of a session that did not start because its arm run ended early. */
const ARM_RUN_REASONS = new Set(["session_time_cap", "arm_run_ended"])
/** The stop reasons that tell that the worst case of the next bundle did not fit in a limit. */
const CAP_REASONS = new Set(["session_cap", "turn_cap", "time_cap", "cost_cap"])
/** How much a `duration_ms` can be less or more than the time between its two clock times. */
export const TIMER_TOLERANCE_MS = Object.freeze({ less: 1_000, more: 5_000 })
/** The stop reasons of a run after which a later run of the runner can continue the campaign. */
const CONTINUED_REASONS = new Set(["paused", "preparation_failed", "runner_error"])
/**
 * goppi takes the two times of a session from the system clock, and `duration_ms` from a timer
 * that a change of the system clock does not move. A clock change in a session makes the two
 * disagree. The check accepts this for at most one session in this number of sessions.
 */
const SESSIONS_FOR_ONE_CLOCK_MISMATCH = 100

/**
 * Returns one message for each fault in a result file. `assignment` is the valid assignment
 * table that the result names. No message means a valid result.
 */
export function resultErrors(result, assignment) {
  const errors = schemaErrors(RESULT_SCHEMA, result)
  if (errors.length > 0) return errors
  if (result.study_id !== assignment.study_id)
    errors.push("$.study_id: must be the study_id of the assignment table")
  if (result.assignment_digest !== documentDigest(assignment))
    errors.push("$.assignment_digest: must be the digest of the assignment table")
  sessionSetErrors(result.sessions, assignment.sessions, errors)
  errors.push(...limitErrors(result.limits, "$.limits"))
  if (errors.length > 0) return errors
  const context = {
    evidence: result.evidence,
    currency: result.limits.campaign.cost.currency,
    limits: result.limits.session,
    runs: runErrors(result, errors),
  }
  for (const session of result.sessions) sessionErrors(session, context, errors)
  const mismatched = result.sessions.filter(clockMismatch)
  if (mismatched.length * SESSIONS_FOR_ONE_CLOCK_MISMATCH > result.sessions.length)
    for (const session of mismatched)
      errors.push(
        `session ${session.session_id}: duration_ms must be from 1 second less to 5 seconds more than the time from started_at to ended_at, because more than 1% of the sessions are different in this way`,
      )
  runTimeErrors(result, context.runs, errors)
  const found = new Map(result.sessions.map((session) => [session.session_id, session]))
  // The sessions in the order in which the runner does them.
  const ordered = assignment.sessions
    .toSorted((left, right) => left.sequence - right.sequence)
    .map((planned) => ({
      planned,
      session: found.get(planned.session_id),
      armRun: `${planned.bundle_id} ${planned.arm}`,
    }))
  orderErrors(ordered, errors)
  armRunErrors(ordered, context.runs, errors)
  stopErrors(result, assignment, errors)
  totalErrors(result, errors)
  return errors
}

/** The three amounts of the limits must have one currency, so that the runner can add them. */
export function limitErrors(limits, path) {
  const { currency } = limits.campaign.cost
  return ["cost", "worst_case_cost"]
    .filter((key) => limits.session[key].currency !== currency)
    .map((key) => `${path}.session.${key}.currency: must be ${currency}, as in the campaign limit`)
}

function sessionSetErrors(entries, planned, errors) {
  const expected = new Set(planned.map((entry) => entry.session_id))
  const found = new Set()
  for (const { session_id: identifier } of entries) {
    if (!expected.has(identifier))
      errors.push(`session_id ${identifier}: is not in the assignment table`)
    else if (found.has(identifier))
      errors.push(`session_id ${identifier}: is in the result two times`)
    found.add(identifier)
  }
  for (const identifier of expected)
    if (!found.has(identifier)) errors.push(`session_id ${identifier}: is not in the result`)
}

/** Returns the time window of each run. The runs are in time order and do not overlap. */
function runErrors(result, errors) {
  const windows = []
  for (const [index, run] of result.runs.entries()) {
    const at = `$.runs[${index}]`
    const started = utcTime(run.started_at)
    const ended = utcTime(run.ended_at)
    if (started === undefined) errors.push(`${at}.started_at: must be a real time`)
    if (ended === undefined) errors.push(`${at}.ended_at: must be a real time`)
    if (started === undefined || ended === undefined) continue
    if (ended < started) errors.push(`${at}.ended_at: must not be before started_at`)
    if (windows.length > 0 && started < windows.at(-1).ended)
      errors.push(`${at}.started_at: must not be before the end of the run before it`)
    windows.push({ started, ended, index, duration: run.duration_ms })
    const last = index === result.runs.length - 1
    // A paused campaign that does not continue ends with the reason `operator_stop`.
    const endedPaused = run.stop_reason === "paused" && result.stop.reason === "operator_stop"
    if (last && run.stop_reason !== result.stop.reason && !endedPaused)
      errors.push(`${at}.stop_reason: the last run must have the reason of $.stop`)
    if (!last && !CONTINUED_REASONS.has(run.stop_reason))
      errors.push(
        `${at}.stop_reason: a run before the last run can have only the reason paused, preparation_failed or runner_error`,
      )
  }
  return windows
}

function runOf(runs, started) {
  return runs.find((window) => window.started <= started && started <= window.ended)
}

function sessionErrors(session, { evidence, currency, limits, runs }, errors) {
  const at = `session ${session.session_id}`
  preparationErrors(session, at, errors)
  if (session.status === "not_started") return
  const started = utcTime(session.started_at)
  const run = runOf(runs, started)
  if (started === undefined) errors.push(`${at}: started_at must be a real time`)
  else if (run === undefined) errors.push(`${at}: started_at must be in the time of a run`)
  const names = session.sampling.map((setting) => setting.name)
  if (new Set(names).size !== names.length)
    errors.push(`${at}: sampling must not name a setting two times`)
  if (Number.isInteger(session.turns) && session.turns > limits.turns)
    errors.push(`${at}: turns must not be more than the turn limit of one session`)
  costErrors(session, evidence, currency, at, errors)
  if (session.status !== "finished") return
  // The longest time that the record gives the session: its timer or its two clock times.
  let lasted = Number.isInteger(session.duration_ms) ? session.duration_ms : 0
  if (session.ended_at !== "unknown") {
    const ended = utcTime(session.ended_at)
    if (ended === undefined) errors.push(`${at}: ended_at must be a real time`)
    else if (ended < started) errors.push(`${at}: ended_at must not be before started_at`)
    else if (run !== undefined && ended > run.ended)
      errors.push(`${at}: ended_at must be in the run in which the session started`)
    if (ended !== undefined && started !== undefined) lasted = Math.max(lasted, ended - started)
  }
  // A time limit that the session time does not show could hide a session with an outcome.
  // The timer must show the limit: a clock time does not, because the system clock can change.
  if (
    session.end_reason === "session_time_cap" &&
    !(Number.isInteger(session.duration_ms) && session.duration_ms >= limits.duration_ms)
  )
    errors.push(
      `${at}: the end_reason is session_time_cap, but duration_ms is not a time of at least the time limit of one session`,
    )
  // The opposite fault: a session that lasted longer than the limit, written as a normal end.
  if (
    session.end_state === "completed" &&
    session.end_reason !== "session_time_cap" &&
    lasted > limits.duration_ms + TIMER_TOLERANCE_MS.more
  )
    errors.push(
      `${at}: a session with an outcome that lasted more than 5 seconds longer than the time limit of one session must have the end_reason session_time_cap`,
    )
  classificationErrors(session, at, errors)
}

/** The time between the two clock times of a session or of a run, when the two are known. */
function clockTime({ started_at, ended_at }) {
  const started = utcTime(started_at ?? "")
  const ended = utcTime(ended_at ?? "")
  return started === undefined || ended === undefined || ended < started
    ? undefined
    : ended - started
}

/** True when the timer of a session or of a run does not agree with its two clock times. */
function clockMismatch(entry) {
  const clock = clockTime(entry)
  if (clock === undefined || !Number.isInteger(entry.duration_ms)) return false
  const difference = entry.duration_ms - clock
  return difference < -TIMER_TOLERANCE_MS.less || difference > TIMER_TOLERANCE_MS.more
}

/** The sessions and the runs of a result whose timer does not agree with their clock times. */
export function clockMismatches(result) {
  return {
    sessions: result.sessions.filter(clockMismatch).length,
    runs: result.runs.filter(clockMismatch).length,
  }
}

/**
 * The longest time that the record shows for a session, for a sum or for a comparison with a
 * limit: the larger of the timer and the time between the two clock times. When the timer gave
 * no value, the clock times give it. Undefined when the record has neither. The report counts
 * these sessions, because no limit of one session and no sum can see their time.
 */
export function shownTime(session) {
  const clock = clockTime(session)
  return Number.isInteger(session.duration_ms) ? Math.max(session.duration_ms, clock ?? 0) : clock
}

/**
 * The time that a campaign used of its time limit. `clock` is the time by the system clock from
 * the start of the first run to the end of the last run, so the time that the runner waited and
 * the time between two runs count. `timers` is the sum of the timers of the runs. The limit
 * counts the larger value (`counted`), so a system clock that went back does not hide the time
 * of the runs.
 */
export function campaignTime(runs) {
  const clock = clockTime({ started_at: runs[0].started_at, ended_at: runs.at(-1).ended_at })
  const timers = runs.reduce((sum, run) => sum + run.duration_ms, 0)
  return { clock, timers, counted: Math.max(clock ?? 0, timers) }
}

/** The timer of a run holds the times of its sessions. */
function runTimeErrors(result, runs, errors) {
  const sums = new Map()
  for (const session of result.sessions) {
    const time = shownTime(session)
    if (time === undefined) continue
    const run = runOf(runs, utcTime(session.started_at))
    if (run !== undefined) sums.set(run.index, (sums.get(run.index) ?? 0) + time)
  }
  for (const run of runs)
    if (run.duration < (sums.get(run.index) ?? 0))
      errors.push(
        `$.runs[${run.index}].duration_ms: must not be less than ${sums.get(run.index)}, the sum of the times of its sessions`,
      )
}

/**
 * The runner does the sessions in the order of `sequence`, one at a time, and it does no session
 * again. So the start times follow that order, and no session starts after a session that did
 * not start because the campaign stopped. These rules refuse a second run of a bundle that is
 * out of order. They cannot find a bundle that ran again in its place. An arm run whose
 * preparation failed is an exception: the next arm run can start.
 */
function orderErrors(ordered, errors) {
  let previous
  let stopped
  for (const { planned, session, armRun } of ordered) {
    const at = `session ${planned.session_id}`
    if (session.status === "not_started") {
      if (!ARM_RUN_REASONS.has(session.reason) && session.reason !== "preparation_failed")
        stopped ??= planned.session_id
      continue
    }
    if (stopped !== undefined)
      errors.push(
        `${at}: must not start after session ${stopped}, which did not start because the campaign stopped`,
      )
    const started = utcTime(session.started_at)
    if (started === undefined) continue
    if (previous !== undefined) {
      // The runner stopped in an arm run and has no report of goppi: its sessions have one time.
      const oneTime =
        previous.armRun === armRun &&
        previous.status === "started_not_finished" &&
        session.status === "started_not_finished"
      if (oneTime ? started < previous.started : started <= previous.started)
        errors.push(
          `${at}: started_at must be after started_at of session ${previous.id}, which is before it in the order of the table`,
        )
      else if (previous.ended !== undefined && started < previous.ended)
        errors.push(`${at}: started_at must not be before ended_at of session ${previous.id}`)
    }
    const ended = session.status === "finished" ? utcTime(session.ended_at) : undefined
    previous = { id: planned.session_id, armRun, status: session.status, started, ended }
  }
}

/** The time in milliseconds, or undefined for a text such as 30 February that names no real time. */
function utcTime(text) {
  const time = Date.parse(text)
  if (Number.isNaN(time)) return undefined
  const [whole, fraction = ""] = text.slice(0, -1).split(".")
  return new Date(time).toISOString() === `${whole}.${fraction.padEnd(3, "0")}Z` ? time : undefined
}

/** `first_preparation_failure` is there when, and only when, a preparation failed. */
function preparationErrors(session, at, errors) {
  const noStart = session.status === "not_started" && session.reason === "preparation_failed"
  if (noStart && session.preparations === undefined)
    errors.push(`${at}: must have preparations when the reason is preparation_failed`)
  const failed = session.preparations === 2 || noStart
  if (failed && session.first_preparation_failure === undefined)
    errors.push(`${at}: must have first_preparation_failure, because a preparation failed`)
  if (!failed && session.first_preparation_failure !== undefined)
    errors.push(`${at}: must not have first_preparation_failure, because no preparation failed`)
}

/**
 * An amount that is not known must not look like a free session. The source tells the two apart:
 * only a report of the CLI or the provider, or a session with no charge, can give zero. A
 * provider that charges cannot be written as `no_charge` when the session made a request.
 */
function costErrors(session, evidence, currency, at, errors) {
  const { amount, source } = session.cost
  if (amount === "unknown") {
    if (source !== "none") errors.push(`${at}: cost.source must be none when the amount is unknown`)
    return
  }
  if (source === "none") {
    errors.push(`${at}: cost.amount must be unknown when there is no source, not ${amount}`)
    return
  }
  if (session.cost.currency !== currency)
    errors.push(`${at}: cost.currency must be ${currency}, the currency of the cost limit`)
  const zero = micros(amount) === 0n
  if (zero && !ZERO_SOURCES.has(source))
    errors.push(`${at}: a zero cost.amount needs a report as its source, not ${source}`)
  if (!zero && source === "no_charge")
    errors.push(`${at}: cost.amount must be zero when the source is no_charge`)
  if (source === "no_charge" && evidence === "paid_provider" && session.internal_requests !== 0)
    errors.push(`${at}: a paid_provider session is no_charge only when internal_requests is 0`)
}

/** A copy of the goppi classification names its file. Without one, the runner rule applies. */
function classificationErrors(session, at, errors) {
  const completed = session.end_state === "completed"
  if (completed && session.outcome === undefined)
    errors.push(`${at}: must have outcome when end_state is completed`)
  if (!completed && session.outcome !== undefined)
    errors.push(`${at}: must not have outcome when end_state is ${session.end_state}`)
  // goppi grades a session at the time limit as failed.
  if (session.end_reason === "session_time_cap" && session.outcome === "passed")
    errors.push(`${at}: outcome must not be passed for a session that reached the time limit`)
  if (session.classified_by === "goppi") {
    if (session.goppi_file === undefined)
      errors.push(`${at}: must have goppi_file when goppi classified the session`)
    return
  }
  if (session.goppi_file !== undefined)
    errors.push(`${at}: must not have goppi_file when the runner classified the session`)
  const required = RUNNER_RULE[session.end_reason]
  if (session.end_state !== required)
    errors.push(
      `${at}: end_state must be ${required} when the runner classifies the end_reason ${session.end_reason}`,
    )
  else if (completed && session.outcome === "passed")
    errors.push(`${at}: outcome must be failed for a session that reached a session limit`)
}

/**
 * An arm run is one baseline run of goppi: the sessions of one arm of one bundle, in the order
 * of `sequence`. When the run ends early, its later sessions do not start, and the campaign
 * continues with the next arm run. These rules keep that reason from hiding a skipped session,
 * and they keep the record of one arm run from a second use.
 */
function armRunErrors(ordered, runs, errors) {
  const files = new Map()
  for (const [armRun, entries] of Map.groupBy(ordered, (entry) => entry.armRun)) {
    let notStarted = false
    let timeLimit
    let noEnd
    let run
    let record
    for (const { planned, session } of entries) {
      const at = `session ${planned.session_id}`
      if (session.status === "not_started") {
        notStarted = true
        if (session.reason === "session_time_cap" && timeLimit === undefined)
          errors.push(
            `${at}: the reason is session_time_cap, but no session before it in its arm run has that end_reason`,
          )
        if (session.reason === "arm_run_ended" && session.detail === undefined)
          errors.push(`${at}: must have detail when the reason is arm_run_ended`)
        continue
      }
      if (notStarted)
        errors.push(`${at}: must not start after a session of its arm run that did not start`)
      // goppi ends a baseline run when a session before the last session reaches the time limit.
      if (timeLimit !== undefined)
        errors.push(
          `${at}: must not start after session ${timeLimit} of its arm run, which reached the time limit of one session`,
        )
      if (noEnd !== undefined && session.status === "finished")
        errors.push(
          `${at}: must not have an end after session ${noEnd} of its arm run, which has no recorded end`,
        )
      const window = runOf(runs, utcTime(session.started_at))
      if (run !== undefined && window !== undefined && window.index !== run)
        errors.push(`${at}: must be in the run of the sessions of its arm run before it`)
      run ??= window?.index
      if (session.end_reason === "session_time_cap") timeLimit ??= planned.session_id
      if (session.status === "started_not_finished") noEnd ??= planned.session_id
      const file = session.goppi_file
      if (file === undefined) continue
      // One baseline run writes one record. Two files would mix the sessions of two runs.
      record ??= file
      if (file.name !== record.name || file.sha256 !== record.sha256)
        errors.push(`${at}: goppi_file must be the file ${record.name} of its arm run`)
      // A copy of the record of one arm run cannot be the record of a second arm run.
      else if (files.has(file.sha256) && files.get(file.sha256) !== armRun)
        errors.push(
          `${at}: goppi_file has the digest of a file of the arm run ${files.get(file.sha256)}`,
        )
      else files.set(file.sha256, armRun)
    }
  }
}

function stopErrors(result, assignment, errors) {
  const { reason } = result.stop
  const { sessions, limits, totals } = result
  const notStarted = sessions.filter((session) => session.status === "not_started")
  // A session that did not start because its arm run ended early does not stop the campaign.
  // After a failed preparation, the runner can continue with the next arm run.
  const campaign = notStarted.filter((session) => !ARM_RUN_REASONS.has(session.reason))
  const stopped = campaign.some((session) => session.reason !== "preparation_failed")
  if (stopped && reason === "completed")
    errors.push(
      "$.stop.reason: must not be completed when a session did not start because the campaign stopped",
    )
  if (!stopped && campaign.length === 0 && reason !== "completed")
    errors.push(
      "$.stop.reason: must be completed when each session started or its arm run ended early",
    )
  if (!stopped && campaign.length > 0 && !["completed", "preparation_failed"].includes(reason))
    errors.push(
      "$.stop.reason: must be completed or preparation_failed when no session did not start for a different campaign reason",
    )
  for (const session of notStarted)
    if (CAP_REASONS.has(session.reason) && session.reason !== reason)
      errors.push(
        `session ${session.session_id}: the reason is ${session.reason}, but $.stop.reason is ${reason}`,
      )
  capErrors(reason, { limits, totals, assignment }, errors)
  const { worst_case: worstCase, worst_case_cost: worstCost } = limits.session
  if (worstCase === "not_verified" && notStarted.length < sessions.length)
    errors.push("$.sessions: no session can start when limits.session.worst_case is not_verified")
  if (reason === "worst_case_unverified" && worstCase === "verified")
    errors.push(
      "$.stop.reason: is worst_case_unverified, but limits.session.worst_case is verified",
    )
  const above = sessions.some(
    ({ cost }) =>
      cost !== undefined &&
      cost.amount !== "unknown" &&
      micros(cost.amount) > micros(worstCost.amount),
  )
  if (reason === "amount_above_worst_case" && !above)
    errors.push(
      "$.stop.reason: is amount_above_worst_case, but no session cost more than worst_case_cost",
    )
  if (
    reason === "preparation_failed" &&
    !notStarted.some((session) => session.reason === "preparation_failed")
  )
    errors.push("$.stop.reason: is preparation_failed, but no session has that reason")
}

/**
 * The runner stops at a limit only when the worst case of the next bundle does not fit in what
 * remains. So a limit as the stop reason needs totals that are that near to the limit.
 */
function capErrors(reason, { limits, totals, assignment }, errors) {
  if (!CAP_REASONS.has(reason)) return
  const bundle = assignment.sessions.length / assignment.bundle_count
  const { campaign, session } = limits
  const remainder = {
    session_cap: () => [campaign.sessions - totals.sessions, bundle, "the sessions of one bundle"],
    time_cap: () => [
      campaign.duration_ms - totals.duration_ms,
      campaign.bundle_reserve_ms,
      "limits.campaign.bundle_reserve_ms",
    ],
    turn_cap: () =>
      totals.turns === "unknown"
        ? undefined
        : [campaign.turns - totals.turns, bundle * session.turns, "the turn limit of one bundle"],
    cost_cap: () =>
      totals.cost.amount === "unknown"
        ? undefined
        : [
            micros(campaign.cost.amount) - micros(totals.cost.amount),
            BigInt(bundle) * micros(session.worst_case_cost.amount),
            "the worst-case cost of one bundle",
          ],
  }[reason]()
  if (remainder !== undefined && remainder[0] >= remainder[1])
    errors.push(
      `$.stop.reason: is ${reason}, but the remainder of that limit is not less than ${remainder[2]}`,
    )
}

/**
 * The total time is the time that the time limit counts (`campaignTime`). Each other total is the
 * sum of what the file holds. An unknown part makes the sum a lower limit.
 */
function totalErrors(result, errors) {
  const { totals } = result
  const started = result.sessions.filter((session) => session.status !== "not_started")
  if (totals.sessions !== started.length)
    errors.push(`$.totals.sessions: must be ${started.length}, the number of sessions that started`)
  const { clock, timers, counted } = campaignTime(result.runs)
  if (clock !== undefined && totals.duration_ms !== counted)
    errors.push(
      `$.totals.duration_ms: must be ${counted}, the larger of the time from the start of the first run to the end of the last run (${clock}) and the sum of duration_ms of the runs (${timers})`,
    )
  const { campaign } = result.limits
  for (const key of ["sessions", "duration_ms", "turns"])
    if (Number.isInteger(totals[key]) && totals[key] > campaign[key])
      errors.push(`$.totals.${key}: must not be more than limits.campaign.${key}`)
  if (totals.cost.amount !== "unknown" && micros(totals.cost.amount) > micros(campaign.cost.amount))
    errors.push("$.totals.cost.amount: must not be more than limits.campaign.cost")
  const turns = started.map((session) => session.turns ?? "unknown")
  sumErrors(
    "$.totals.turns",
    totals.turns,
    turns.reduce((sum, value) => (value === "unknown" ? sum : sum + value), 0),
    !turns.includes("unknown"),
    errors,
  )
  if (totals.cost.currency !== result.limits.campaign.cost.currency)
    errors.push("$.totals.cost.currency: must be the currency of the cost limit")
  const amounts = started.map((session) => session.cost.amount)
  sumErrors(
    "$.totals.cost.amount",
    totals.cost.amount === "unknown" ? "unknown" : micros(totals.cost.amount),
    amounts.reduce((sum, value) => (value === "unknown" ? sum : sum + micros(value)), 0n),
    !amounts.includes("unknown"),
    errors,
  )
}

function sumErrors(path, total, known, complete, errors) {
  if (complete && total !== known)
    errors.push(`${path}: must be the sum of the sessions, because each session has a value`)
  if (!complete && total !== "unknown" && total < known)
    errors.push(`${path}: must be unknown, or not less than the sum of the known values`)
}
