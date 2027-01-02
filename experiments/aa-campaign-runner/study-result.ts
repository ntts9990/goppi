import { settledStop } from "./campaign.js"
import { type CampaignPlan, formatAmount, type PlannedSession } from "./campaign-plan.js"
import type { CampaignState, ShiftState, Stop, UnitState } from "./journal.js"
import { usageOf } from "./limits.js"
import { type Charge, type EndedSession, taskOutcome, type UnitReport } from "./provider.js"
import type { Study } from "./study.js"

const DETAIL_LIMIT = 500
const LABEL_LIMIT = 200

/**
 * Writes what the runner recorded in the result format of the study. It judges nothing. `runner` is
 * the program that writes the file. The file names the versions that ran the sessions.
 */
export function studyResult(
  study: Study,
  state: CampaignState,
  runner: Readonly<{ name: string; version: string }>,
): unknown {
  const { plan, values } = study
  const stop = stopOf(plan, state)
  const usage = usageOf(plan, state.units)
  const runs = runsOf(state, stop)
  const versions = [...new Set(state.shifts.map(({ start }) => start.programs.runner))].join(", ")
  return {
    schema: "goppi.aa_rate_result.v1",
    study_id: study.id,
    preregistration_digest: study.preregistrationDigest,
    assignment_digest: study.assignmentDigest,
    pins_digest: values.pins_digest,
    evidence: values.execution.evidence,
    runner: { ...runner, version: versions.slice(0, LABEL_LIMIT) || runner.version },
    limits: values.limits,
    totals: {
      sessions: usage.sessions,
      turns: usage.turns,
      duration_ms: state.usedMs,
      cost: { amount: formatAmount(usage.costMicros), currency: plan.currency },
    },
    stop,
    runs,
    sessions: state.units.flatMap((unit) =>
      unit.unit.sessions.map((session, index) => sessionEntry(study, unit, session, index, stop)),
    ),
  }
}

/**
 * Why the campaign started nothing more, in the words of the format. While a later start can go on,
 * this is always `paused`: the analysis refuses such a file, so nobody can end the campaign at a
 * result that looks good.
 */
export function stopOf(plan: CampaignPlan, state: CampaignState): Stop {
  const stop = settledStop(plan, state)
  if (stop === undefined) return pausedAfter(state.shifts.at(-1))
  // A goppi run that ended early does not stop a study. A run that never started does.
  if (stop.reason !== "operator_stop" && plan.needsEveryUnit !== true) {
    if (state.units.every(({ start }) => start !== undefined))
      return withDetail("completed", stop.detail)
    if (stop.reason === "completed")
      return withDetail("preparation_failed", "a goppi run could not be prepared two times")
  }
  return withDetail(stop.reason, stop.detail)
}

function pausedAfter(shift: ShiftState | undefined): Stop {
  const { reason, detail } = endOf(shift)
  return withDetail("paused", reason === "paused" ? detail : `${reason}: ${detail ?? "no detail"}`)
}

function endOf(shift: ShiftState | undefined): Stop {
  const end = shift?.end
  return end === undefined
    ? withDetail("runner_error", "the runner left no record of its end")
    : withDetail(end.reason, end.detail)
}

function withDetail(reason: Stop["reason"], detail: string | undefined): Stop {
  return detail ? { reason, detail: detail.slice(0, DETAIL_LIMIT) } : { reason }
}

/** Each start of the runner, with its times and the reason of its end. */
export function runsOf({ times, shifts }: CampaignState, stop: Stop) {
  // The run before the end of the campaign was only paused. It could still continue.
  const last = stop.reason === "operator_stop" ? pausedAfter(shifts.at(-1)) : stop
  return times.map(({ startedAt, endedAt, timerMs }, index) => {
    const { reason, detail } = index === times.length - 1 ? last : endOf(shifts[index])
    return {
      goppi: shifts[index]?.start.programs.goppi,
      started_at: startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      duration_ms: timerMs,
      stop_reason: reason,
      ...(detail === undefined ? {} : { detail }),
    }
  })
}

function sessionEntry(
  study: Study,
  unit: UnitState,
  session: PlannedSession,
  index: number,
  stop: Stop,
) {
  const [firstFailure] = unit.failedPreparations
  const failure = firstFailure && { first_preparation_failure: failureCode(firstFailure.reason) }
  const { start, result } = unit
  if (start === undefined)
    return firstFailure !== undefined && unit.failedPreparations.length > 1
      ? notStarted(session, "preparation_failed", { preparations: 2, ...failure })
      : notStarted(session, stop.reason)
  const preparations = { preparations: unit.failedPreparations.length + 1, ...failure }
  const { agent_cli: cli, model, sampling } = study.values.configuration
  if (result === undefined)
    return {
      session_id: session.id,
      status: "started_not_finished",
      ...preparations,
      started_at: start.started_at,
      turns: "unknown",
      internal_requests: "unknown",
      cost: cost({ source: "unknown" }, study),
      cli,
      model,
      sampling,
      harness_digest: start.harness_digest,
      detail: "the goppi run started, and the runner has no report of it",
    }
  const { report } = result
  const reported = report.sessions[index]
  if (reported?.state !== "ended")
    return { session_id: session.id, status: "not_started", ...report.early_end }
  return {
    session_id: session.id,
    status: "finished",
    ...classification(reported, report),
    end_reason: reported.end_reason,
    ...preparations,
    started_at: reported.started_at,
    ended_at: reported.ended_at,
    duration_ms: reported.duration_ms,
    turns: reported.turns,
    internal_requests: reported.internal_requests,
    cost: cost(reported.charge, study),
    cli,
    ...conditionOf(reported, study),
    harness_digest: start.harness_digest,
  }
}

/**
 * The model and the settings that the session really had. A session that broke one of these rules
 * can be graded all the same, and then only this difference keeps its outcome out of the study.
 */
function conditionOf({ model_request, turns }: EndedSession, { values }: Study) {
  const { model, sampling } = values.configuration
  return {
    model: turns === 0 ? "no model got a request" : model,
    sampling: sampling.map((setting) =>
      setting.name === "reasoning_effort" && model_request?.reasoning
        ? { ...setting, value: "not kept, the answer has reasoning text" }
        : setting,
    ),
  }
}

function notStarted(session: PlannedSession, reason: Stop["reason"], more: object = {}) {
  return { session_id: session.id, status: "not_started", reason, ...more }
}

/** Goppi's classification as it is, or the rule of the study when goppi gave none. */
function classification(session: EndedSession, { early_end, goppi_file }: UnitReport) {
  const outcome = taskOutcome(session)
  const by =
    session.goppi === null ? { classified_by: "runner" } : { classified_by: "goppi", goppi_file }
  if (outcome !== undefined) return { end_state: "completed", outcome, ...by }
  const causes = [session.goppi?.reason, early_end?.detail].filter((cause) => cause !== undefined)
  return {
    end_state: session.end_reason === "error" ? "infra" : "unknown",
    ...by,
    ...(causes.length === 0 ? {} : { detail: causes.join("; ").slice(0, DETAIL_LIMIT) }),
  }
}

function cost(charge: Charge, { plan }: Study) {
  if (charge.source === "no_charge")
    return { amount: "0", currency: plan.currency, source: "no_charge" }
  if (charge.source === "unknown") return { amount: "unknown", currency: "unknown", source: "none" }
  return { amount: charge.amount, currency: charge.currency, source: charge.source }
}

/** The runner's errors start with a name in capital letters. */
function failureCode(reason: string): string {
  const name = /^[A-Z][A-Z0-9_]{0,63}(?=:|$)/.exec(reason)?.[0]
  return name?.toLowerCase() ?? "unnamed_error"
}
