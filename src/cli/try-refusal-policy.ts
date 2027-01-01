import { DockerPreflightRefusal } from "./docker-preflight.js"
import { localCliExitCode } from "./signal-cancellation.js"
import { type CommandRecord, SyntheticExampleError } from "./synthetic-example.js"
import { assertClaimHolds, type TryDirectoryClaim, TryScenarioConflict } from "./try-directory.js"
import type { TryOptions } from "./try-options.js"
import {
  measuredNothingAdvice,
  nextAlias,
  type TryRefusalExitCode,
  tryCommand,
} from "./try-output.js"
import {
  interruptedRefusal,
  type Refusal,
  stepRefusal,
  TryRefusal,
  toRefusal,
  unclaimedNote,
} from "./try-refusal.js"

export type TryRefusalPolicyState = Readonly<{
  claimed: boolean
  claim: TryDirectoryClaim | undefined
  created: string | undefined
  changes: readonly string[]
  commands: readonly CommandRecord[]
}>

export async function refusalFor(
  cause: unknown,
  options: TryOptions,
  signal: AbortSignal,
  state: TryRefusalPolicyState,
): Promise<Refusal | undefined> {
  if (cause instanceof TryScenarioConflict) return scenarioConflict(cause.held, options, state)
  const interrupted =
    cause instanceof TryInterrupted
      ? cause.signal
      : cause instanceof DockerPreflightRefusal
        ? receivedSignal(signal)
        : undefined
  if (interrupted !== undefined) {
    return interruptedRefusal(interrupted, state.commands, state.claimed)
  }
  if (state.claim !== undefined) {
    const changed = await assertClaimHolds(state.claim).then(
      () => undefined,
      (failure: unknown) => failure,
    )
    if (changed instanceof TryRefusal || isNotDirectory(changed)) {
      return changedDuringStep(state.claim.root, cause)
    }
  }
  if (cause instanceof SyntheticExampleError && cause.invocation?.argv[0] === "cycle") {
    const refusal = stepRefusal(cause.invocation)
    // The run is complete, so a signal cut off no attempt of it, and a new run is no advice for it.
    if (refusal.failure_code === "LOCAL_RUN_VIEW_UNREADABLE") return refusal
    if (receivedSignal(signal) !== undefined)
      return stepRefusal(cause.invocation, interruptedCycleAdvice(options))
    if (refusal.failure_code === "RUN_MEASURED_NOTHING")
      return { ...refusal, remediation: measuredNothingAdvice(options, cause.invocation.payload) }
  }
  return toRefusal(cause, state)
}

export function refusalExitCode(signal: AbortSignal): TryRefusalExitCode {
  const code = localCliExitCode(signal, 3)
  return code === 129 || code === 130 || code === 143 ? code : 3
}

export function stopIfSignalled(signal: AbortSignal): void {
  const received = receivedSignal(signal)
  if (received !== undefined) throw new TryInterrupted(received)
}

function isNotDirectory(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOTDIR"
}

function changedDuringStep(root: string, cause: unknown): Refusal {
  const failed = cause instanceof SyntheticExampleError ? cause.invocation : undefined
  const step = failed === undefined ? "a step" : `\`goppi ${failed.argv.join(" ")}\``
  return {
    failure_code: "TRY_DIRECTORY_CHANGED",
    remediation: `The directory goppi try claimed is no longer at ${root}: it was moved away or replaced by a symbolic link or another directory while ${step} was running, and that step may have written into what now sits at that path before it stopped. Check what is at ${root} now; goppi try does not repair it. Pass --dir <path> naming a new or empty directory that nothing else is changing.`,
    ...(failed === undefined
      ? {}
      : { failed_command: { argv: failed.argv, exit_code: failed.exitCode } }),
  }
}

function interruptedCycleAdvice(options: TryOptions): string {
  const fresh = tryCommand({ ...options, alias: nextAlias(options.alias) })
  return `For a clean result, start a fresh run under a new alias: ${fresh}. Running the same goppi try again resumes the stored run under ${options.alias} instead, and the attempts the interruption cut off stay missing in it, so it will not be a clean completed run.`
}

function scenarioConflict(
  held: TryOptions["scenario"],
  options: TryOptions,
  state: TryRefusalPolicyState,
): Refusal {
  return {
    failure_code: "SCENARIO_CONFLICT",
    remediation: `This directory already holds the "${held}" scenario, and goppi try does not put a second scenario in one directory. To replay it: ${tryCommand({ ...options, scenario: held })}. To run "${options.scenario}" instead, give it a new or empty directory of its own: ${tryCommand(options, "<new-directory>")}. ${unclaimedNote(state, true)}`,
  }
}

class TryInterrupted extends Error {
  readonly signal: "SIGINT" | "SIGTERM" | "SIGHUP"

  constructor(signal: "SIGINT" | "SIGTERM" | "SIGHUP") {
    super(signal)
    this.name = "TryInterrupted"
    this.signal = signal
  }
}

function receivedSignal(signal: AbortSignal): "SIGINT" | "SIGTERM" | "SIGHUP" | undefined {
  return signal.reason === "SIGINT" || signal.reason === "SIGTERM" || signal.reason === "SIGHUP"
    ? signal.reason
    : undefined
}
