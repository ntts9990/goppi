/**
 * What `goppi try` reports when it stops: a failure code, a remediation the operator can act on,
 * and, when a step refused, the command that did. Anything this module does not recognise is
 * rethrown, as `runCli` rethrows what it does not recognise.
 *
 * The remediation says what is on disk: "Nothing was written" only while that is true, and "run
 * the same goppi try again" only where running it again can get further.
 */

import { z } from "zod"

import {
  LOCAL_EXAMPLE_NODE_REMEDIATION,
  LocalExampleError,
} from "../application/live-execution/example.js"
import { ProjectError } from "../project/errors.js"
import { DockerPreflightRefusal } from "./docker-preflight.js"
import {
  type CommandInvocation,
  type CommandRecord,
  parseJsonObject,
  SyntheticExampleError,
} from "./synthetic-example.js"
import { TRY_DEFAULTS } from "./try-options.js"

export type Refusal = Readonly<{
  failure_code: string
  remediation: string
  failed_command?: Readonly<{ argv: readonly string[]; exit_code: number }>
}>

export class TryRefusal extends Error {
  readonly refusal: Refusal

  constructor(refusal: Refusal) {
    super(refusal.failure_code)
    this.name = "TryRefusal"
    this.refusal = refusal
  }
}

/** How far a run got before it stopped, which decides what the remediation may promise. */
export type TryProgress = Readonly<{
  /** The directory is `goppi try`'s own and the steps may have written into it. */
  claimed: boolean
  /** The outermost directory this run created, when it created one. */
  created: string | undefined
  /** What else the claim did on disk before it stopped, each naming a path. */
  changes: readonly string[]
}>

/** Only true once the directory is claimed. */
const STEP_REMEDIATION =
  "Inspect the named command's output, fix the cause, and run the same goppi try again; the directory is kept and recognised as goppi try's own."

/**
 * The stored project no longer reads back as it was written. goppi try never repairs a project,
 * so the same run would stop at the same place.
 */
const FRESH_START_REMEDIATION =
  "goppi try does not repair a project whose stored files do not read back as they were written, so running it again in this directory would stop the same way. Keep the directory if you want to inspect it, and start fresh with goppi try --dir <path> naming a new or empty directory."

const BUSY_REMEDIATION =
  "Another goppi command appears to be writing in this directory. Wait for it to finish, then run the same goppi try again."

/**
 * A command waits for its own writes until they finish, so a publication scan that runs out of
 * patience was waiting on another process's write, or on a disk too stalled for any write to
 * finish within the scan's stop.
 */
const PUBLICATION_WAIT_REMEDIATION =
  "goppi stopped waiting for a write in this directory that another process had not finished, or for a disk that had stopped making progress. Wait for any other goppi command here to finish, then run the same goppi try again."

/** `goppi cycle` replays the stored run, so its view is made again and cannot be read again. */
const UNREADABLE_VIEW_REMEDIATION =
  "Running the same goppi try again stops in the same way. The directory and the stored run are kept."

const FRESH_START_CODES = new Set([
  "ATOMIC_WRITE_INTERRUPTED",
  "BINDING_MISMATCH",
  "DECISION_CONFLICT",
  "DIGEST_INVALID",
  "IMMUTABLE_CONFLICT",
  "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID",
  "PATH_INVALID",
  "PATH_SYMLINK_REJECTED",
  "PROJECT_CONFIG_INVALID",
  "RECOVERY_INVALID",
  "RESERVATION_INVALID",
  "STORAGE_CORRUPT",
  "TERMINAL_CONFLICT",
  "WITNESS_INVALID",
  "WITNESS_REUSED",
])

const BUSY_CODES = new Set([
  "EXECUTION_BUSY",
  "LOCAL_AA_BUSY",
  "LOCAL_EVALUATION_ALREADY_RUNNING",
  "SLOT_ALREADY_CLAIMED",
])

/** An unsettled Docker create: goppi try's cycle replays its alias, which recovers it. */
const RECOVERY_REMEDIATION =
  "Wait for any goppi command still using this directory to finish, then run the same goppi try again; it resumes the same run alias, whose recovery starts nothing new."

const PATH_REMEDIATION =
  "goppi try refuses symbolic links and non-private or non-directory paths where it writes. Pass --dir <path> naming a plain new or empty directory; do not work around the path checks."

/**
 * Known refusals, and operating-system errors from goppi try's own file operations (an `EACCES`
 * from reading the directory, say), become a refusal.
 */
export function toRefusal(cause: unknown, progress: TryProgress): Refusal | undefined {
  const closing = progress.claimed ? STEP_REMEDIATION : unclaimedNote(progress)
  if (cause instanceof TryRefusal) {
    // A refusal raised after the claim already says what to do in the directory it now owns.
    const { refusal } = cause
    if (progress.claimed) return refusal
    const note = unclaimedNote(progress, refusal.failure_code === "TRY_DIRECTORY_BUSY")
    return { ...refusal, remediation: `${refusal.remediation} ${note}` }
  }
  if (cause instanceof DockerPreflightRefusal) {
    return { failure_code: cause.code, remediation: `${cause.remediation} ${closing}` }
  }
  if (cause instanceof SyntheticExampleError) {
    return cause.invocation === undefined
      ? { failure_code: cause.code, remediation: closing }
      : stepRefusal(cause.invocation)
  }
  if (cause instanceof LocalExampleError) return exampleRefusal(cause)
  if (cause instanceof ProjectError) {
    if (cause.code !== "PATH_INVALID" && cause.code !== "PATH_SYMLINK_REJECTED") {
      return { failure_code: cause.code, remediation: closing }
    }
    // Inside a claimed directory the path belongs to the project goppi try wrote, which it never
    // repairs.
    return {
      failure_code: cause.code,
      remediation: `${PATH_REMEDIATION} ${progress.claimed ? FRESH_START_REMEDIATION : closing}`,
    }
  }
  const system = systemError(cause)
  if (system !== undefined) {
    return {
      failure_code: system.code,
      remediation: `goppi try could not ${system.syscall} a path it needs. Check that directory's permissions, or pass --dir <path> naming one you can write. ${closing}`,
    }
  }
  return undefined
}

/**
 * A signal acted on at a step boundary, so no step was cut off. Before the claim that boundary is
 * the end of the Docker preflight, when nothing has been created yet.
 */
export function interruptedRefusal(
  signal: "SIGINT" | "SIGTERM" | "SIGHUP",
  commands: readonly CommandRecord[],
  claimed: boolean,
): Refusal {
  if (!claimed) {
    return {
      failure_code: "TRY_INTERRUPTED",
      remediation: `goppi try stopped on ${signal} before it claimed the directory. Nothing was written. Run the same goppi try again to start.`,
    }
  }
  const last = commands.at(-1)
  const after = last === undefined ? "" : ` after \`goppi ${last.argv.join(" ")}\` finished`
  return {
    failure_code: "TRY_INTERRUPTED",
    remediation: `goppi try stopped on ${signal}${after}, between steps, so no step was cut off. Run the same goppi try again to continue; the directory is kept and recognised as goppi try's own, and what the finished steps wrote is kept.`,
  }
}

/**
 * A command that exited non-zero, reported with its own failure code and remediation when it
 * printed them: from its result's `data` for a view command, from the bare body for an output
 * command, or from the CLI's `{"error":{"code":…}}` on standard error for a usage refusal.
 */
export function stepRefusal(invocation: CommandInvocation, next?: string): Refusal {
  const body = invocation.payload
  const nested = body["data"]
  const data = typeof nested === "object" && nested !== null ? (nested as typeof body) : body
  const remediation = data["remediation"]
  // A command's own failure code, or the project or input code the command service reports when a
  // command threw one (`src/application/command-service.ts`), before the generic `COMMAND_FAILED`.
  const code =
    stringField(data, "failure_code") ??
    stringField(data, "project_code") ??
    stringField(data, "application_code") ??
    stringField(body, "code") ??
    cliErrorCode(invocation.stderr) ??
    "COMMAND_FAILED"
  const then =
    next ??
    (FRESH_START_CODES.has(code)
      ? FRESH_START_REMEDIATION
      : BUSY_CODES.has(code)
        ? BUSY_REMEDIATION
        : code === "PUBLICATION_SCAN_BUDGET_EXHAUSTED"
          ? PUBLICATION_WAIT_REMEDIATION
          : code === "EXECUTION_RECOVERY_REQUIRED"
            ? RECOVERY_REMEDIATION
            : code === "LOCAL_RUN_VIEW_UNREADABLE"
              ? UNREADABLE_VIEW_REMEDIATION
              : STEP_REMEDIATION)
  // The remediation of an unreadable view points to its cause, which a refusal shows nowhere else.
  const causes =
    code === "LOCAL_RUN_VIEW_UNREADABLE"
      ? z.array(z.string()).safeParse(data["causes"]).data
      : undefined
  return {
    failure_code: code,
    remediation: [
      ...(causes === undefined ? [] : [`The local run view cannot be read: ${causes.join("; ")}.`]),
      ...(typeof remediation === "string" ? [remediation] : []),
      then,
    ].join(" "),
    failed_command: { argv: invocation.argv, exit_code: invocation.exitCode },
  }
}

function exampleRefusal(cause: LocalExampleError): Refusal {
  switch (cause.code) {
    case "EXAMPLE_TEMPLATE_CHANGED":
      return {
        failure_code: cause.code,
        remediation: `goppi try fills the approval only for the example files it generated, and these no longer match them. goppi try does not approve an edited evalset. If an earlier goppi command was interrupted while writing these files, they can differ from the generated ones too, and a new --dir starts again from a complete example. Pass --dir <path> naming a new or empty directory; for your own evalset, follow ${TRY_DEFAULTS.documentation} and approve it yourself.`,
      }
    case "HARNESS_PATH_INVALID":
      return {
        failure_code: cause.code,
        remediation:
          "harness/tools/task-runner.mjs is no longer the single regular file goppi init example wrote (a link or a hard link stands in its place), so this is not the synthetic example. Pass --dir <path> naming a new or empty directory.",
      }
    case "NODE_VERSION_UNSUPPORTED":
      return { failure_code: cause.code, remediation: LOCAL_EXAMPLE_NODE_REMEDIATION }
    case "SCENARIO_CONFLICT":
      return {
        failure_code: cause.code,
        remediation:
          "This project already holds a different synthetic scenario. Pass --dir <path> naming a new or empty directory for this one.",
      }
  }
}

/**
 * What a run that stopped before its claim left on disk. "Nothing was written" only when it
 * created no directory and changed nothing else; a lock taken and released again leaves nothing.
 * A directory this run created but another goppi try now holds (`heldByAnother`) is that run's
 * to keep: the operator is neither told this run created it nor to remove it.
 */
export function unclaimedNote(
  progress: Pick<TryProgress, "created" | "changes">,
  heldByAnother = false,
): string {
  const created =
    progress.created === undefined
      ? []
      : [
          heldByAnother
            ? "The directory is now the other goppi try's, and this run left nothing of its own in it; leave it to that run."
            : `goppi try created ${progress.created}; remove that directory if you do not want it.`,
        ]
  const said = [...created, ...progress.changes]
  return said.length === 0 ? "Nothing was written." : said.join(" ")
}

function stringField(record: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = record[name]
  return typeof value === "string" ? value : undefined
}

function cliErrorCode(stderr: string): string | undefined {
  const error = parseJsonObject(stderr)?.["error"]
  if (typeof error !== "object" || error === null) return undefined
  const code = (error as Record<string, unknown>)["code"]
  return typeof code === "string" ? code : undefined
}

/** The code is held to the shape of every other failure code before it is printed as one. */
function systemError(cause: unknown): Readonly<{ code: string; syscall: string }> | undefined {
  if (!(cause instanceof Error) || !("syscall" in cause) || !("code" in cause)) return undefined
  const code = cause.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,127}$/u.test(code)
    ? { code, syscall: String(cause.syscall) }
    : undefined
}
