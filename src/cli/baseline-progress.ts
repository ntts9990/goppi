/**
 * `goppi baseline execute` runs one session per explore case and then grades finished answers.
 * This turns `BaselineProgressEvent` values into plain newline-terminated lines on standard error
 * so an operator watching an interactive terminal in `--human` mode sees which case is running or
 * being graded instead of waiting in silence.
 *
 * Output gating is enforced on two sides: `../cli.ts` sets `enabled` only when standard error is a
 * TTY, and `../application/live-execution/command.ts` forwards `onBaselineProgress` only when
 * `request.format === "human"`. `--json`, omitted format (default JSON), and redirected streams
 * emit zero progress bytes and keep standard output byte-for-byte unchanged.
 */

import type { BaselineProgressEvent } from "../application/live-execution/command.js"
import { printable } from "./try-output.js"

/** At most one `waiting` line per minute per connectivity outage; terminal outcomes reset it. */
const WAITING_THROTTLE_MS = 60_000

/** Turns one baseline progress event into at most one line, written per `input.write`. */
export type BaselineProgressReporter = (event: BaselineProgressEvent) => void

export function createBaselineProgressReporter(
  input: Readonly<{
    write: (text: string) => void
    enabled: boolean
    /** Monotonic clock in milliseconds (`performance.now()`), injected so throttle tests need no sleep. */
    now: () => number
  }>,
): BaselineProgressReporter {
  let lastWaitingAtMs: number | undefined
  return (event) => {
    if (!input.enabled) return
    switch (event.phase) {
      case "case_running":
        input.write(
          `goppi baseline: [${event.index}/${event.total}] running ${printable(event.case_id)}\n`,
        )
        return
      case "grading_started":
        input.write(`${gradingStartedLine(event)}\n`)
        return
      case "case_grading":
        input.write(
          `goppi baseline: [${event.index}/${event.total}] grading ${printable(event.case_id)}\n`,
        )
        return
      case "transport_wait": {
        if (event.outcome === "waiting") {
          const nowMs = input.now()
          const elapsedMs = lastWaitingAtMs === undefined ? undefined : nowMs - lastWaitingAtMs
          if (elapsedMs !== undefined && elapsedMs >= 0 && elapsedMs < WAITING_THROTTLE_MS) {
            return
          }
          lastWaitingAtMs = nowMs
        } else {
          lastWaitingAtMs = undefined
        }
        input.write(`${transportWaitLine(event)}\n`)
        return
      }
    }
  }
}

function gradingStartedLine(
  event: Extract<BaselineProgressEvent, { phase: "grading_started" }>,
): string {
  const finished = `${event.finished_cases} finished ${caseWord(event.finished_cases)}`
  if (event.stop_cause !== undefined) {
    const cause = printable(event.stop_cause)
    return event.finished_cases > 0
      ? `goppi baseline: stopped early (${cause}); grading ${finished}`
      : `goppi baseline: stopped early (${cause}); no finished cases to grade`
  }
  return `goppi baseline: grading ${finished}`
}

function transportWaitLine(
  event: Extract<BaselineProgressEvent, { phase: "transport_wait" }>,
): string {
  const context = `alias ${printable(event.alias)}, run ${printable(event.run_id)}, attempt ${printable(event.attempt_id)}, ${event.waited_seconds}s / ${event.budget_seconds}s, ${probeCount(event.probes)}`
  switch (event.outcome) {
    case "waiting":
      return `goppi baseline: waiting for connectivity (${context})`
    case "connected":
      return `goppi baseline: connectivity restored (${context})`
    case "budget_exhausted":
      return `goppi baseline: connectivity wait exhausted (${context})`
  }
}

function caseWord(count: number): string {
  return count === 1 ? "case" : "cases"
}

function probeCount(probes: number): string {
  return `${probes} ${probes === 1 ? "probe" : "probes"}`
}
