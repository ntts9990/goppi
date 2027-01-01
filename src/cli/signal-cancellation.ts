import type { LocalCommandPort } from "../application/local-command.js"

type TerminalSignal = "SIGINT" | "SIGTERM" | "SIGHUP"
type TaskTerminalSignal = "SIGINT" | "SIGTERM"
export type SignalSource = Readonly<{
  on: (signal: TerminalSignal, listener: () => void) => unknown
  off: (signal: TerminalSignal, listener: () => void) => unknown
}>
export type TaskSignalSource = Readonly<{
  on: (signal: TaskTerminalSignal, listener: () => void) => unknown
  off: (signal: TaskTerminalSignal, listener: () => void) => unknown
}>

/** The CLI runs one command; active local execution owns graceful signal handling. */
export function withLocalExecutionSignalHandlers(
  execute: LocalCommandPort,
  controller: AbortController,
  source: SignalSource = process,
): LocalCommandPort {
  return async (request) => {
    // `paired-grade` can have submitted code in containers, and `gate` can run an installed eosa
    // child in its own process group: a signal (including SIGHUP on terminal close) must abort the
    // controller so owned children are terminated rather than left behind.
    if (
      request.command !== "cycle" &&
      request.command !== "gate" &&
      !(
        (request.command === "assessment" &&
          (request.args[0] === "execute" || request.args[0] === "paired-grade")) ||
        (request.command === "baseline" && request.args[0] === "execute")
      )
    )
      return execute(request)
    const interrupt = () => controller.abort("SIGINT")
    const terminate = () => controller.abort("SIGTERM")
    const hangup = () => controller.abort("SIGHUP")
    try {
      source.on("SIGINT", interrupt)
      source.on("SIGTERM", terminate)
      source.on("SIGHUP", hangup)
      return await execute(request)
    } finally {
      source.off("SIGINT", interrupt)
      source.off("SIGTERM", terminate)
      source.off("SIGHUP", hangup)
    }
  }
}

/**
 * For a CLI composite that runs several commands (`goppi try`): from the moment it is called
 * until `stop`, a SIGINT, SIGTERM or SIGHUP no longer terminates the process. The first one aborts
 * `signal` with the signal's name as its reason and calls `onSignal`; the composite finishes the
 * step it is in and stops before the next, so no step is cut off halfway through a write.
 */
export function holdTerminalSignals(
  onSignal: (signal: TerminalSignal) => void,
  source: SignalSource = process,
): Readonly<{ signal: AbortSignal; stop: () => void }> {
  const controller = new AbortController()
  const receive = (signal: TerminalSignal) => {
    if (controller.signal.aborted) return
    controller.abort(signal)
    onSignal(signal)
  }
  const interrupt = () => receive("SIGINT")
  const terminate = () => receive("SIGTERM")
  const hangup = () => receive("SIGHUP")
  source.on("SIGINT", interrupt)
  source.on("SIGTERM", terminate)
  source.on("SIGHUP", hangup)
  return {
    signal: controller.signal,
    stop: () => {
      source.off("SIGINT", interrupt)
      source.off("SIGTERM", terminate)
      source.off("SIGHUP", hangup)
    },
  }
}

/**
 * The task commands that run or stop Docker work, as typed after `goppi task`, each with the notice
 * it prints at the first SIGINT or SIGTERM. They alone hold the signals while they run, and the CLI
 * entry ignores the signals that arrive after one's result is out and exits at once, as it does for
 * `goppi try`. Neither Ctrl-\ (SIGQUIT) nor kill -9 (SIGKILL) is held.
 */
const TASK_SIGNAL_NOTICES = {
  policy:
    "Stopping the policy preparation: Goppi removes the capability check's workspace volume and holder, then stops without sealing a policy. Further Ctrl-C has no effect until cleanup ends; forcing an exit with Ctrl-\\ (SIGQUIT) or kill -9 may leave Docker resources named goppi-capability-* to remove yourself.",
  run: "Stopping the live attempt: before the grant is claimed Goppi stops without consuming it; after the claim the grant stays consumed, and Goppi stops the candidate, gateway and relay, records the attempt and removes its Docker resources. A provider exchange already forwarded stays contact_unknown_after_forward and is never retried. Further Ctrl-C has no effect until that ends; forcing an exit with Ctrl-\\ (SIGQUIT) or kill -9 leaves the attempt for goppi task recover on this host.",
  evaluate:
    "Stopping the evaluation: Goppi stops the test container and records the run, or leaves it for the next goppi task evaluate to recover when Docker cannot confirm its end. A run that already started is never rerun; its verdict is then unknown. Further Ctrl-C has no effect until cleanup ends; forcing an exit with Ctrl-\\ (SIGQUIT) or kill -9 leaves the run for the next goppi task evaluate to recover.",
  recover:
    "Finishing the recovery: Goppi completes stopping and recording the attempt it recovers before it exits, and never restarts Pi or the gateway. Further Ctrl-C has no effect until it ends; forcing an exit with Ctrl-\\ (SIGQUIT) or kill -9 leaves the attempt for the next goppi task recover.",
  "test calibrate":
    "Stopping the calibration: Goppi stops the running control container and records that control's run; no further control starts. Further Ctrl-C has no effect until cleanup ends; forcing an exit with Ctrl-\\ (SIGQUIT) or kill -9 leaves the run for the next goppi task test calibrate to recover.",
} as const

/** Whether `goppi task <argv>` holds SIGINT and SIGTERM while it runs (`TASK_SIGNAL_NOTICES`). */
export function taskCommandHoldsTerminalSignals(argv: readonly string[]): boolean {
  return Object.keys(TASK_SIGNAL_NOTICES).some((command) =>
    command.split(" ").every((word, index) => argv[index] === word),
  )
}

/**
 * The task CLI's one signal owner for the commands in `TASK_SIGNAL_NOTICES`: from before the
 * command's first read until its result is out, a SIGINT or SIGTERM no longer ends the process.
 * The first prints the command's notice and aborts the signal the command hands its run, so the
 * executor's own end stops and records a started run; later ones change nothing. A forced exit is
 * not caught and leaves the run for the next call to recover.
 */
export async function runHoldingTerminalSignals<T extends 0 | 3>(
  command: keyof typeof TASK_SIGNAL_NOTICES,
  stderr: (text: string) => void,
  run: (signal: AbortSignal) => Promise<T>,
  source: TaskSignalSource = process,
): Promise<T | 130 | 143> {
  const controller = new AbortController()
  const receive = (signal: TaskTerminalSignal) => {
    if (controller.signal.aborted) return
    controller.abort(signal)
    stderr(`${TASK_SIGNAL_NOTICES[command]}\n`)
  }
  const interrupt = () => receive("SIGINT")
  const terminate = () => receive("SIGTERM")
  source.on("SIGINT", interrupt)
  source.on("SIGTERM", terminate)
  try {
    const code = await run(controller.signal)
    if (controller.signal.reason === "SIGINT") return 130
    if (controller.signal.reason === "SIGTERM") return 143
    return code
  } finally {
    source.off("SIGINT", interrupt)
    source.off("SIGTERM", terminate)
  }
}

/** Shell interruption status is separate from the rendered application result's 0/2/3/4. */
export function localCliExitCode<T extends 0 | 2 | 3 | 4>(
  signal: AbortSignal,
  fallback: T,
): T | 129 | 130 | 143 {
  if (signal.reason === "SIGHUP") return 129
  if (signal.reason === "SIGINT") return 130
  if (signal.reason === "SIGTERM") return 143
  return fallback
}
