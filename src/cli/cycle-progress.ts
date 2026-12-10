/**
 * `goppi cycle` can run for hours and, until now, printed nothing while it did. This turns the
 * local Docker port's `onProgress` events (`../application/live-execution/cancellation.js`) into
 * one line each, so an operator watching a terminal sees what stage is running and, during a
 * connectivity outage, that the run is waiting rather than stuck.
 *
 * Direct `goppi cycle` shows lines only when standard error is a terminal — `../cli.ts`
 * builds the local command port before it parses `--json` / `--human`, so that caller gates
 * progress by the stream. Standard output is never touched: every line goes wherever `write`
 * points, which `../cli.ts` sets to standard error. `goppi try` also reuses these stage lines:
 * its human mode writes them to standard error even without a terminal, while JSON mode writes
 * them only when standard error is a terminal. Standard output remains one result receipt.
 *
 * Arm and case-level events do not exist on `LocalExecutionProgressEvent` yet, so they have
 * nothing to show here; adding them is later work, not a silent gap in this one.
 *
 * A closed terminal or broken pipe on the standard-error side is not this module's problem to
 * solve alone: `write` is whatever the caller passes, and `../cli.ts` pairs it with
 * `createStderrAvailability` below so a stream failure there is observed once and never crashes
 * the cycle that is still running.
 */

import type { LocalExecutionProgressEvent } from "../application/live-execution/cancellation.js"
import type { DevelopmentStage } from "../contracts/stage.js"
import { printable } from "./try-output.js"

/** More than one `waiting` line a minute is noise; a flapping link would otherwise fill the
 * screen with the same fact. `connected` and `budget_exhausted` are the two outcomes that ever
 * only happen once per wait, so they always print, and each also ends the throttle window: the
 * next `waiting` is a new outage and must not inherit a suppression window from the one that
 * just ended. */
const WAITING_THROTTLE_MS = 60_000

/** Turns one progress event into at most one line, written per `input.write`. */
export type CycleProgressReporter = (event: LocalExecutionProgressEvent) => void

export function createCycleProgressReporter(
  input: Readonly<{
    write: (text: string) => void
    enabled: boolean
    /**
     * Injected so the throttle is tested without a sleep. A monotonic clock in milliseconds
     * (`performance.now()`), never wall-clock time: wall-clock time can jump backward (an NTP
     * correction, a DST fold), which would otherwise leave the throttle silently open, or leave
     * a fresh outage suppressed, for as long as the jump was.
     */
    now: () => number
  }>,
): CycleProgressReporter {
  let lastWaitingAtMs: number | undefined
  return (event) => {
    if (!input.enabled) return
    switch (event.phase) {
      case "preparing":
        input.write("goppi cycle: preparing\n")
        return
      case "stage_started":
      case "stage_completed":
        input.write(`${stageLine(event)}\n`)
        return
      case "transport_wait": {
        if (event.outcome === "waiting") {
          const nowMs = input.now()
          const elapsedMs = lastWaitingAtMs === undefined ? undefined : nowMs - lastWaitingAtMs
          // A negative elapsed value means the clock moved backward since the last line, which a
          // true monotonic clock never does; treat it as "outside the window" rather than risk
          // suppressing every `waiting` line until real time catches back up.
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

function stageLine(
  event: Extract<LocalExecutionProgressEvent, { phase: "stage_started" | "stage_completed" }>,
): string {
  const verb = event.phase === "stage_started" ? "started" : "completed"
  return `goppi cycle: ${stageLabel(event.stage)} ${verb} (run ${printable(event.run_id)})`
}

function stageLabel(stage: DevelopmentStage): string {
  switch (stage) {
    case "same_batch":
      return "same-batch stage"
    case "held_in":
      return "held-in stage"
    case "held_out":
      return "held-out stage"
  }
}

function transportWaitLine(
  event: Extract<LocalExecutionProgressEvent, { phase: "transport_wait" }>,
): string {
  const context = `${stageLabel(event.stage)}, run ${printable(event.run_id)}, attempt ${printable(event.attempt_id)}, ${event.waited_seconds}s / ${event.budget_seconds}s, ${probeCount(event.probes)}`
  switch (event.outcome) {
    case "waiting":
      return `goppi cycle: waiting for connectivity (${context})`
    case "connected":
      return `goppi cycle: connectivity restored (${context})`
    case "budget_exhausted":
      return `goppi cycle: connectivity wait exhausted (${context})`
  }
}

function probeCount(probes: number): string {
  return `${probes} ${probes === 1 ? "probe" : "probes"}`
}

/**
 * A closed terminal or a broken pipe on the other end of standard error fails a later
 * `stream.write()` asynchronously, delivered as an `error` event rather than a thrown exception —
 * and Node treats an unhandled `error` event on a stream as fatal, crashing the whole process over
 * what standard error carries here as best-effort progress. Attaching this once, for the life of
 * the process, turns that into "this stream is now known broken": the returned getter flips to
 * `false` and stays there, so a `write` built around it (`../cli.ts`) can stop trying to write to
 * a destination that has already failed, instead of triggering the same failure repeatedly.
 *
 * There is no way to scope this to only the writes this module makes: Node's `error` event belongs
 * to the stream itself, not to any one call to `write()` (confirmed against `process.stderr`
 * directly — passing a `write()` callback does not stop the event from firing). Attaching and
 * later removing a listener only around a `cycle` command's own execution was considered and
 * rejected: a cycle's last progress write can still be in flight, its failure delivered after the
 * command's own promise has already settled and the listener removed, reopening the exact crash
 * window this exists to close. A permanent listener has no such gap, and it is safe for every
 * other command too — see the module doc.
 */
export function createStderrAvailability(
  stream: Readonly<{ on: (event: "error", listener: (error: unknown) => void) => unknown }>,
): () => boolean {
  let available = true
  stream.on("error", () => {
    available = false
  })
  return () => available
}
