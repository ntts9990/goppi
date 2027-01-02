import type { CampaignPlan } from "./campaign-plan.js"
import type { CampaignState } from "./journal.js"
import { usageOf } from "./limits.js"
import type { EndedSession } from "./provider.js"
import { runsOf, stopOf } from "./study-result.js"

/**
 * When the runner worked, why it stopped, and what the sessions looked like at the gate. It shows no
 * outcome, because someone can ask for it before the campaign ends, and because it is the only
 * report of a study whose clock changed.
 */
export function summarize(plan: CampaignPlan, state: CampaignState) {
  const sessions = state.units.flatMap(({ unit, result }) =>
    (result?.report.sessions ?? []).flatMap((session, index) =>
      session.state === "ended" ? [{ taskId: unit.sessions[index]?.taskId ?? "", session }] : [],
    ),
  )
  const requests = sessions.flatMap(({ session }) => session.model_request ?? [])
  const longest = (values: readonly (number | null)[]) =>
    Math.max(0, ...values.map((value) => value ?? 0))
  const taskIds = [...new Set(sessions.map(({ taskId }) => taskId))]
  const loads = state.shifts.flatMap(({ modelLoads }) => modelLoads)
  const untouched = state.shifts.length === 0 && state.end === undefined
  const stop = untouched ? null : stopOf(plan, state)
  return {
    stop,
    runs: stop === null ? [] : runsOf(state, stop),
    /** With every session of a goppi run that started and has no report. */
    sessions_started: usageOf(plan, state.units).sessions,
    sessions: sessions.length,
    /** From the first start to the last end, by the system clock. */
    duration_ms: state.usedMs,
    model_loads: loads.length,
    model_load_ms: loads.reduce(
      (sum, load) => sum + Date.parse(load.ended_at) - Date.parse(load.started_at),
      0,
    ),
    longest_session_ms: longest(
      sessions.map(({ session }) =>
        session.duration_ms === "unknown" ? null : session.duration_ms,
      ),
    ),
    without_timer: sessions.filter(({ session }) => session.duration_ms === "unknown").length,
    longest_first_byte_ms: longest(requests.map((request) => request.first_byte_ms)),
    without_request: sessions.length - requests.length,
    with_reasoning: requests.filter((request) => request.reasoning).length,
    with_empty_answer: requests.filter((request) => request.answer_characters === 0).length,
    finish_reasons: count(requests.map((request) => request.finish_reason ?? "none")),
    end_reasons: count(sessions.map(({ session }) => session.end_reason)),
    tool_use_outside_the_work_folder: "not applicable, tools are off",
    tasks: taskIds.map((taskId) =>
      taskSummary(
        taskId,
        sessions.filter((entry) => entry.taskId === taskId).map(({ session }) => session),
      ),
    ),
  }
}

function taskSummary(taskId: string, sessions: readonly EndedSession[]) {
  const requests = sessions.flatMap((session) => session.model_request ?? [])
  return {
    task_id: taskId,
    sessions: sessions.length,
    /** The token limit cut these answers, so it can decide the pass rate instead of the task. */
    reached_output_limit: requests.filter((request) => request.finish_reason === "length").length,
    different_answers: new Set(requests.map((request) => request.answer_sha256)).size,
  }
}

function count(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return counts
}
