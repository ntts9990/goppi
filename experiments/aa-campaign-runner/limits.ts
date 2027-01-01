import {
  type CampaignPlan,
  formatAmount,
  parseAmount,
  reservedTime,
  type Unit,
} from "./campaign-plan.js"
import type { CampaignState, ShiftTimes, Stop, UnitState } from "./journal.js"
import type { Charge, SessionReport, UnitReport } from "./provider.js"

export type Usage = Readonly<{ sessions: number; turns: number; costMicros: bigint }>
export type CapReason =
  | "worst_case_unverified"
  | "session_cap"
  | "turn_cap"
  | "time_cap"
  | "cost_cap"

const NO_USAGE: Usage = { sessions: 0, turns: 0, costMicros: 0n }

function add(left: Usage, right: Usage): Usage {
  return {
    sessions: left.sessions + right.sessions,
    turns: left.turns + right.turns,
    costMicros: left.costMicros + right.costMicros,
  }
}

/**
 * What the started units used. An unknown value counts as the most that a session can use, and so
 * does every session of a unit that started and has no result.
 */
export function usageOf(plan: CampaignPlan, units: readonly UnitState[]): Usage {
  return units
    .filter(({ start }) => start !== undefined)
    .map(({ unit, result }) =>
      result === undefined
        ? worstCase(plan, unit.sessions.length)
        : result.report.sessions
            .map((session) => sessionUsage(plan, session))
            .reduce(add, NO_USAGE),
    )
    .reduce(add, NO_USAGE)
}

function worstCase(plan: CampaignPlan, sessions: number): Usage {
  return {
    sessions,
    turns: sessions * plan.session.turns,
    costMicros: BigInt(sessions) * plan.session.costMicros,
  }
}

function sessionUsage(plan: CampaignPlan, session: SessionReport): Usage {
  if (session.state === "not_started") return NO_USAGE
  return {
    sessions: 1,
    turns: session.turns === "unknown" ? plan.session.turns : session.turns,
    costMicros: chargeMicros(plan, session.charge),
  }
}

function chargeMicros(plan: CampaignPlan, charge: Charge): bigint {
  if (charge.source === "no_charge") return 0n
  if (charge.source === "unknown") return plan.session.costMicros
  return parseAmount(charge.amount)
}

/**
 * The first cap that has no room for the worst case of the `next` units, or undefined when all of
 * them fit. A cap may be reached exactly. Nothing starts that could go above it.
 */
export function capReason(
  plan: CampaignPlan,
  units: readonly UnitState[],
  usedMs: number,
  next: readonly Unit[],
): CapReason | undefined {
  if (!plan.session.worstCaseVerified) return "worst_case_unverified"
  const sessions = next.reduce((sum, unit) => sum + unit.sessions.length, 0)
  const total = add(usageOf(plan, units), worstCase(plan, sessions))
  const time = next.reduce((sum, unit) => sum + reservedTime(plan, unit), usedMs)
  if (total.sessions > plan.caps.sessions) return "session_cap"
  if (total.turns > plan.caps.turns) return "turn_cap"
  if (time > plan.caps.durationMs) return "time_cap"
  if (total.costMicros > plan.caps.costMicros) return "cost_cap"
  return undefined
}

/**
 * How far the system clock may move against the timer of the runner. The analysis takes a larger
 * difference in a session as a wrong time.
 */
const CLOCK_TOLERANCE_MS = 1_000
const CLOCK_CHANGED = "CLOCK_CHANGED"

/**
 * Why the campaign is over for good when the clock and the timer of a shift differ, or undefined.
 * The analysis refuses the whole result when a session is too long by the clock, or starts before
 * the end of the one before it. So more sessions would be of no use.
 */
export function clockStop({ startedAt, endedAt, timerMs }: ShiftTimes): Stop | undefined {
  const changeMs = Math.round(endedAt.getTime() - startedAt.getTime() - timerMs)
  if (Math.abs(changeMs) <= CLOCK_TOLERANCE_MS) return undefined
  return clockChanged(
    `the system clock moved ${changeMs} ms against the timer of the runner, so the computer slept or something set the clock`,
  )
}

function clockChanged(what: string): Stop {
  return {
    reason: "runner_error",
    detail: `${CLOCK_CHANGED}: ${what}. This study cannot continue, and it gives no conclusion`,
  }
}

/**
 * The first sign in the records that the computer slept or that the clock changed while a runner was
 * active, or undefined. The study gives no conclusion then, also when no session shows the change.
 */
export function clockChange({ shifts, units, times }: CampaignState): Stop | undefined {
  for (const { result } of units)
    if (result !== undefined && timesGoBack(result.report)) return clockChanged(SESSIONS_GO_BACK)
  for (const [index, time] of times.entries()) {
    const changed = clockStop(time)
    if (changed !== undefined) return changed
    // The clock can have moved back again after the runner saw the change.
    const detail = shifts[index]?.end?.detail
    if (detail?.startsWith(CLOCK_CHANGED)) return { reason: "runner_error", detail }
  }
  return undefined
}
const SESSIONS_GO_BACK = "a session started before the end of another one"

/** Why nothing can start at the time `now`: the system clock went back since the last end. */
export function clockWentBack({ times }: CampaignState, now: Date): Stop | undefined {
  const last = times.at(-1)
  if (last === undefined || now >= last.endedAt) return undefined
  const detail = `the system clock has ${now.toISOString()}, and the runner was active until ${last.endedAt.toISOString()}`
  return { reason: "runner_error", detail }
}

/** True when a session starts before the end of the one before it. */
function timesGoBack({ sessions }: UnitReport): boolean {
  const times = sessions
    .flatMap((session) => (session.state === "ended" ? [session.started_at, session.ended_at] : []))
    .map((time) => Date.parse(time))
  return times.some((time, index) => time < (times[index - 1] ?? time))
}

/**
 * Why no unit may start after this report, or undefined. A broken safety rule and a session that
 * used more than its worst case both end the campaign, because every cap rests on the worst case.
 */
export function brokenRule(plan: CampaignPlan, report: UnitReport): Stop | undefined {
  if (report.violation !== null)
    return {
      reason: "runner_error",
      detail: `${report.violation.code}: ${report.violation.detail}`,
    }
  if (timesGoBack(report)) return clockChanged(SESSIONS_GO_BACK)
  for (const session of report.sessions) {
    if (session.state === "not_started") continue
    const { turns, costMicros } = plan.session
    const at = `session ${session.session_id}`
    if (session.turns !== "unknown" && session.turns > turns)
      return {
        reason: "runner_error",
        detail: `${at} used ${session.turns} turns, and the limit is ${turns}`,
      }
    if ("currency" in session.charge && session.charge.currency !== plan.currency)
      return {
        reason: "runner_error",
        detail: `${at} has an amount in ${session.charge.currency}, and the plan is in ${plan.currency}`,
      }
    if (chargeMicros(plan, session.charge) > costMicros)
      return {
        reason: "amount_above_worst_case",
        detail: `${at} cost more than ${formatAmount(costMicros)} ${plan.currency}`,
      }
  }
  return undefined
}
