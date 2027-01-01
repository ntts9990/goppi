import { guidedCliError } from "../application/command-presentation.js"
/**
 * `goppi try`: the shipped synthetic example, end to end, in one command.
 *
 * It is a CLI composite, not an application command. It runs the same commands the step-by-step
 * quickstart types — `init`, `init example`, `evalset draft|approve`, `propose import`,
 * `config plan seal`, `cycle`, `report` — through `runCli`, in a directory it owns, with a
 * command service that refuses every credential and a bounded host environment
 * (`./synthetic-example.ts`). There is deliberately no Pi slash command or MCP tool for it: MCP is
 * read-only by default, and a Pi host should not spawn a cycle from a demo command.
 *
 * Nothing is written until the arguments and the backend prerequisites have been accepted, and then
 * only into a directory the claim (`./try-directory.ts`) accepts from what is on disk at that
 * moment. A second run in the same directory replays the stored run under the same alias.
 *
 * From the start, SIGINT and SIGTERM no longer end the process on the spot. The cycle cancels
 * through the CLI's own signal path; any other step runs to its end, and the run stops before the
 * next one, still printing its one result and exiting 130 or 143.
 */

import { join, resolve } from "node:path"
import { nativeNodeRefusal } from "../application/assembly/try.js"
import { ApplicationError } from "../application/errors.js"
import { LOCAL_EXAMPLE_IMAGE } from "../application/live-execution/example.js"
import type { ApplicationCommandService } from "../application/orchestration/command-service.js"
import { tryUsage } from "../commands/help.js"
import { isSupportedNativePlatform } from "../runtime/native-platform.js"
import { isSupportedNodeVersion, SUPPORTED_NODE_TEXT } from "../runtime/node-version.js"
import { createCycleProgressReporter } from "./cycle-progress.js"
import { type DockerImageInspector, preflightDockerImages } from "./docker-preflight.js"
import { createProgressPrinter, type ProgressPrinter } from "./progress.js"
import { holdTerminalSignals, type SignalSource } from "./signal-cancellation.js"
import {
  type CommandRecord,
  createSyntheticExampleCommandService,
  type SyntheticExampleServiceOptions,
  syntheticExampleEnvironment,
} from "./synthetic-example.js"
import {
  assertClaimHolds,
  claimTryDirectory,
  type TryClaimHooks,
  type TryDirectoryClaim,
  type TryDirectoryWrites,
} from "./try-directory.js"
import { refuseCrashLeftovers } from "./try-leftovers.js"
import { TRY_LOCK, type TryLockRelease } from "./try-lock.js"
import { parseTryArguments, type TryOptions } from "./try-options.js"
import {
  renderTryRefusal,
  renderTrySuccess,
  type TryInvocation,
  type TryOutcome,
  type TryRefusalExitCode,
} from "./try-output.js"
import { type Refusal, TryRefusal } from "./try-refusal.js"
import { refusalExitCode, refusalFor, stopIfSignalled } from "./try-refusal-policy.js"
import { runExample, tryStepCount } from "./try-step-driver.js"

export type TryContext = Readonly<{
  cwd: string
  /** The host environment; only bounded environment names are passed on to the run. */
  env: Readonly<Record<string, string | undefined>>
  stdout: (text: string) => void
  stderr: (text: string) => void
  /** When standard error is a terminal, JSON mode shows its step lines there. */
  stderrIsTTY?: boolean
  signalSource?: SignalSource
  /** Exact runtime, loaded CLI entry and packaged documentation used for human follow-up. */
  invocation?: TryInvocation
}>

export type TryDependencies = Readonly<{
  createService: (options: SyntheticExampleServiceOptions) => ApplicationCommandService
  /** Omitted, the seal's own image inspection is used. */
  inspectDocker?: DockerImageInspector
  /** For tests that change the directory while it is being claimed. */
  claimHooks?: TryClaimHooks
  /** @internal Test seam to isolate eosa trust checks from host `/tmp/.git`. */
  eosaAccountHome?: string
}>

const DEFAULT_DEPENDENCIES: TryDependencies = {
  createService: createSyntheticExampleCommandService,
}

export async function runTry(
  argv: readonly string[],
  context: TryContext,
  dependencies: TryDependencies = DEFAULT_DEPENDENCIES,
): Promise<0 | TryRefusalExitCode> {
  if (argv.includes("--help")) {
    context.stdout(tryUsage())
    return 0
  }
  let options: TryOptions
  try {
    options = parseTryArguments(argv)
  } catch (cause) {
    if (!(cause instanceof ApplicationError)) throw cause
    // A usage error is reported the way `runCli` reports every other command's: its code on
    // standard error, nothing on standard output, exit 3.
    context.stderr(`${guidedCliError({ error: { code: cause.code } })}\n`)
    return 3
  }

  const notices = noticePrinter(options, context)
  const held = holdTerminalSignals(
    (signal) => notices.line(`goppi try: ${signal} received; stopping after the current step.`),
    context.signalSource,
  )
  const state: TryRunState = {
    claimed: false,
    claim: undefined,
    created: undefined,
    changes: [],
    commands: [],
    releaseLock: undefined,
  }
  let result:
    | Readonly<{ outcome: TryOutcome }>
    | Readonly<{ refusal: Refusal; exitCode: TryRefusalExitCode }>
  try {
    result = {
      outcome: await claimAndRun(options, context, dependencies, held.signal, notices, state),
    }
  } catch (cause) {
    const refusal = await refusalFor(cause, options, held.signal, state)
    if (refusal === undefined) {
      held.stop()
      await state.releaseLock?.()
      throw cause
    }
    result = { refusal, exitCode: refusalExitCode(held.signal) }
  }
  // The lock goes before the result is printed, so a caller that starts the next goppi try on
  // seeing it does not find this one's lock, and a lock that could not be removed is named in the
  // result. The signals stay held until the result is out; the CLI entry point keeps ignoring
  // them from there until the process exits (`src/cli.ts`).
  const lockLeft = await releaseLock(state)
  if ("outcome" in result) {
    const invocation = context.invocation
    const followup =
      invocation === undefined || state.claim === undefined
        ? undefined
        : { ...invocation, directory: state.claim.root }
    context.stdout(renderTrySuccess(options, state.commands, result.outcome, lockLeft, followup))
  } else {
    const { refusal, exitCode } = result
    context.stdout(
      renderTryRefusal(
        options,
        state.commands,
        lockLeft === undefined
          ? refusal
          : { ...refusal, remediation: `${refusal.remediation} ${lockLeft}` },
        exitCode,
      ),
    )
  }
  held.stop()
  return "outcome" in result ? 0 : result.exitCode
}

/**
 * Removes the run's lock, and says so when it could not: its directory was moved away from the
 * claimed path, or the removal failed. That lock would make the next goppi try there refuse.
 */
async function releaseLock(state: TryRunState): Promise<string | undefined> {
  if (state.releaseLock === undefined || state.claim === undefined) return undefined
  if (await state.releaseLock()) return undefined
  return `goppi try could not remove its lock ${join(state.claim.root, TRY_LOCK)}: the directory it ran in is no longer at that path, or removing the lock failed. Remove ${TRY_LOCK} from that directory, wherever it now is, before running goppi try in it again.`
}

/** What a run has done so far, which decides its refusal and what it releases when it stops. */
type TryRunState = TryDirectoryWrites & {
  claimed: boolean
  claim: TryDirectoryClaim | undefined
  /** Every command run so far, in order, so a refusal can list them too. */
  readonly commands: CommandRecord[]
  releaseLock: TryLockRelease | undefined
}

/**
 * Backend prerequisites first, so the claim follows its checks and decides from what is on
 * disk then. Once claimed, the directory is locked, checked for a crashed writer's leftovers, and
 * checked again before every step.
 */
async function claimAndRun(
  options: TryOptions,
  context: TryContext,
  dependencies: TryDependencies,
  signal: AbortSignal,
  notices: ProgressPrinter,
  state: TryRunState,
): Promise<TryOutcome> {
  if (options.backend === "native" && !isSupportedNativePlatform(process.platform))
    throw new TryRefusal({
      failure_code: "NATIVE_PLATFORM_UNSUPPORTED",
      remediation:
        "Use macOS or Linux for native execution. Native Windows is unsupported; WSL2 compatibility is unverified.",
    })
  if (!isSupportedNodeVersion(process.versions.node))
    throw new TryRefusal({
      failure_code: "NODE_VERSION_UNSUPPORTED",
      remediation: `Use ${SUPPORTED_NODE_TEXT}.`,
    })
  if (options.backend === "native") {
    const refusal = await nativeNodeRefusal(process.execPath)
    if (refusal !== undefined) throw new TryRefusal(refusal)
  }
  const dockerExecutable = context.env["GOPPI_DOCKER_EXECUTABLE"]
  if (options.backend === "docker") {
    await preflightDockerImages(
      [LOCAL_EXAMPLE_IMAGE],
      dockerExecutable,
      dependencies.inspectDocker,
      signal,
    )
  }
  stopIfSignalled(signal)
  const claim = await claimTryDirectory(
    resolve(context.cwd, options.directory),
    options.scenario,
    state,
    dependencies.claimHooks,
  )
  state.claimed = true
  state.claim = claim
  state.releaseLock = claim.releaseLock
  if (claim.resumed) await refuseCrashLeftovers(claim.root)
  const atStepBoundary = async () => {
    stopIfSignalled(signal)
    await assertClaimHolds(claim)
  }
  await atStepBoundary()
  const service = dependencies.createService({
    backend: options.backend,
    onProgress: createCycleProgressReporter({
      write: context.stderr,
      enabled: tryProgressEnabled(options, context),
      now: () => performance.now(),
    }),
    onEosaWait: ({ text }) => notices.line(`goppi try: ${text.en}`),
    ...(dependencies.eosaAccountHome === undefined
      ? {}
      : { eosaAccountHome: dependencies.eosaAccountHome }),
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    cancellation: {
      controller: new AbortController(),
      ...(context.signalSource === undefined ? {} : { source: context.signalSource }),
    },
  })
  const outcome = await runExample(options, {
    projectRoot: claim.root,
    service,
    environment: syntheticExampleEnvironment(context.env),
    progress: notices,
    commands: state.commands,
    atStepBoundary,
  })
  await atStepBoundary()
  return outcome
}

/**
 * Lines a person watching sees on standard error: always in human mode, in JSON mode only when
 * standard error is a terminal, and nowhere otherwise. Standard output stays one result receipt.
 */
function noticePrinter(options: TryOptions, context: TryContext): ProgressPrinter {
  return createProgressPrinter({
    total: tryStepCount(options.scenario),
    enabled: tryProgressEnabled(options, context),
    write: context.stderr,
  })
}

function tryProgressEnabled(options: TryOptions, context: TryContext): boolean {
  return options.format === "human" || context.stderrIsTTY === true
}
