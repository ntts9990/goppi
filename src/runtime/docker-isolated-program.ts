import { randomBytes } from "node:crypto"

import { runDockerCli } from "./docker-cli.js"
import {
  LABEL_MANAGED,
  PREFLIGHT_OUTPUT_LIMIT,
  parseDockerTimestamp,
  removeContainerWithDisposition,
  runAttachedStart,
} from "./docker-container-ops.js"
import {
  createTaskWorldWorkspaceVolume,
  measureTaskWorldWorkspaceVolume,
  removeTaskWorldWorkspaceVolume,
  seedTaskWorldWorkspaceVolume,
  startTaskWorldWorkspaceHolder,
} from "./docker-workspace-volume.js"
import {
  checkIsolatedProgramInspection,
  ISOLATED_PROGRAM_REPORT_MAX_BYTES,
  ISOLATED_PROGRAM_STDIN_MAX_BYTES,
  type IsolatedProgramContainer,
  type IsolatedProgramFile,
  type IsolatedProgramLimits,
  type IsolatedProgramOutcome,
  isolatedProgramCreateArgv,
  isolatedProgramOutcome,
  isolatedProgramRoster,
} from "./isolated-program.js"
import {
  checkTaskWorldWorkspaceRoster,
  type TaskWorldWorkspaceNames,
  type TaskWorldWorkspaceRosterRefusal,
} from "./task-world-workspace-volume.js"

// The effects of running programs Goppi did not write: a bounded workspace volume seeded from
// regular files, and one new container for each run. The volume, its holder, the seed and the
// `statfs` measurement are the task-world workspace volume owner's; the start and the end of a run
// are the attached-start owner's. Every Docker call goes through the one Docker CLI owner, and no
// program ever runs on the host: without Docker the answer is `unavailable`.
//
// What a caller must give:
// - A daemon that runs Linux containers, and a local image with Node.js at /usr/local/bin/node (the
//   launcher and the volume's holder run on it). The image must declare no volume: Docker would add
//   a mount, and each run would end as `container_mismatch`.
// - A stdin of at most 16,384 bytes, a program name that is not empty, and limits that are positive
//   integers: at most 24 hours for `timeout_ms` and 64 MiB for `output_bytes`. Another value is a
//   mistake of the caller: `runIsolatedProgram` throws a TypeError before it makes a container, and
//   there is no result.
//
// What a caller can rely on:
// - A program runs only in a container that a full inspection showed to be the one asked for, and
//   its files go from memory to the volume: no host file system has to hold their names.
// - The time limit is the program's. Its clock begins when Docker's report that the container
//   started reaches Goppi: a late report only gives the program more time, and nothing that is
//   written inside the container can move it. An end that Docker reports after the deadline is the
//   time limit, so a program gains nothing by ending close to it. The start before the clock has
//   the limit of one Docker call and ends as `start_failed`.
// - An end the program can cause (its exit, a signal, a kill, a time, memory or output limit) is
//   `observed`. `unavailable` is only what Docker or the host did, so a program cannot choose it. A
//   program that does not read its stdin ends like any other.
// - A program that a signal ended has no exit status, so it is never taken for one that ended
//   itself with 128 plus that signal's number.
// - `not_started` proves less than an exit status. The launcher's report of it comes from inside
//   the container, and a program that ran and read its input can print the same report. Use it as
//   an explanation, and never give it a better result than a failed run.
// - The operator's proxy settings in the Docker CLI's configuration file do not reach a program.
// - A program can write to the workspace (when it is writable), to /tmp and to /dev/shm. The last
//   two are new in each container.
// - After a run its container is gone, and with it every process the program left behind.
//
// Limits: a Goppi process that is killed leaves its labelled volume and containers (the names
// start with `goppi-isolated-`); nothing here journals or recovers them.

export const ISOLATED_PROGRAM_LABEL = "dev.goppi.isolated-program"

type Docker = Readonly<{ executable: string; timeoutMs: number; signal?: AbortSignal }>

export type IsolatedProgramImage = Readonly<{ reference: string; imageId: string }>

export type IsolatedWorkspace = Readonly<{
  names: TaskWorldWorkspaceNames
  image: IsolatedProgramImage
}>

export type IsolatedWorkspaceOpened =
  | Readonly<{ kind: "opened"; workspace: IsolatedWorkspace }>
  /** The files do not fit a workspace; no program ran and nothing is left in Docker. */
  | Readonly<{
      kind: "refused"
      reason: TaskWorldWorkspaceRosterRefusal | "workspace_quota_exceeded"
    }>
  | Readonly<{
      kind: "unavailable"
      step: "volume" | "holder" | "seed"
      code: string
      cleanup: "complete" | "unresolved"
    }>

/**
 * Makes a new bounded tmpfs volume, keeps it mounted with a holder container from `image` and
 * seeds it with `files`: regular files with the modes 100644 and 100755, at most 64 MiB and 5,000
 * entries in all.
 */
export async function openIsolatedWorkspace(
  input: Docker & Readonly<{ image: IsolatedProgramImage; files: readonly IsolatedProgramFile[] }>,
): Promise<IsolatedWorkspaceOpened> {
  const files = isolatedProgramRoster(input.files)
  const checked = checkTaskWorldWorkspaceRoster(files)
  if (checked.kind === "refused") return checked
  const contents = new Map(input.files.map((file) => [file.path, file.bytes]))
  const id = randomBytes(8).toString("hex")
  const workspace: IsolatedWorkspace = {
    names: {
      volume: `goppi-isolated-${id}-workspace`,
      holder: `goppi-isolated-${id}-holder`,
      labels: { [LABEL_MANAGED]: "true", [ISOLATED_PROGRAM_LABEL]: id },
    },
    image: input.image,
  }
  const docker = dockerOf(input)
  const failed = async (step: "volume" | "holder" | "seed", code: string) =>
    ({
      kind: "unavailable",
      step,
      code,
      cleanup: (await closeIsolatedWorkspace({ ...input, workspace })).kind,
    }) as const
  const volume = await createTaskWorldWorkspaceVolume({ ...docker, names: workspace.names })
  if (volume.kind === "unavailable") return failed("volume", volume.code)
  const holder = await startTaskWorldWorkspaceHolder({
    ...docker,
    names: workspace.names,
    image: input.image.reference,
  })
  if (holder.kind === "unavailable") return failed("holder", holder.code)
  const seeded = await seedTaskWorldWorkspaceVolume({
    ...docker,
    holder: workspace.names.holder,
    // The roster names exactly the files of the map.
    source: (path) => contents.get(path) as Uint8Array,
    files,
  })
  if (seeded.kind === "unavailable") return failed("seed", seeded.detail ?? seeded.code)
  if (seeded.kind === "refused") {
    const closed = await closeIsolatedWorkspace({ ...input, workspace })
    return closed.kind === "complete"
      ? seeded
      : { kind: "unavailable", step: "seed", code: "REMOVE_FAILED", cleanup: "unresolved" }
  }
  return { kind: "opened", workspace }
}

/**
 * What the workspace holds after a program wrote to it, judged against the runtime limits (128 MiB
 * and 10,000 entries). The mount itself stops a write one page beyond them.
 */
export async function measureIsolatedWorkspace(
  input: Docker & Readonly<{ workspace: IsolatedWorkspace }>,
): Promise<"within_limit" | "workspace_quota_exceeded" | "unavailable"> {
  const judged = await measureTaskWorldWorkspaceVolume({
    ...dockerOf(input),
    holder: input.workspace.names.holder,
    stage: "runtime",
  })
  return judged.kind
}

/** Removes the holder and the volume. A caller's stop does not stop this removal. */
export async function closeIsolatedWorkspace(
  input: Docker & Readonly<{ workspace: IsolatedWorkspace }>,
): Promise<Readonly<{ kind: "complete" | "unresolved" }>> {
  const removed = await removeTaskWorldWorkspaceVolume({
    executable: input.executable,
    timeoutMs: input.timeoutMs,
    names: input.workspace.names,
  })
  return { kind: removed.kind === "removed" ? "complete" : "unresolved" }
}

export type IsolatedProgramRun =
  | (IsolatedProgramOutcome &
      Readonly<{
        kind: "observed"
        /** Docker's time from the container's start to its end; null when Docker gave no times. */
        duration_ms: number | null
      }>)
  | Readonly<{
      kind: "unavailable"
      code:
        | "create_failed"
        | "container_mismatch"
        /** Docker did not start the container, or did not report its start in time. */
        | "start_failed"
        | "transport_failed"
        | "aborted"
        | "end_unconfirmed"
        | "remove_failed"
      /** A start was sent, and Docker did not show that it failed. */
      may_have_run: boolean
      cleanup: "complete" | "unresolved"
    }>

/**
 * One run of one program in one new container on the workspace. The container is created without
 * a pull, inspected, started only when the inspection shows the configuration asked for, brought
 * to an observed end, and removed.
 */
export async function runIsolatedProgram(
  input: Docker &
    Readonly<{
      workspace: IsolatedWorkspace
      access: "read_only" | "read_write"
      argv: readonly string[]
      stdin: string
      limits: IsolatedProgramLimits
    }>,
): Promise<IsolatedProgramRun> {
  if (Buffer.byteLength(input.stdin) > ISOLATED_PROGRAM_STDIN_MAX_BYTES)
    throw new TypeError("ISOLATED_PROGRAM_STDIN_TOO_LARGE")
  const { executable, timeoutMs, workspace } = input
  const container: IsolatedProgramContainer = {
    name: `${workspace.names.volume.replace(/-workspace$/u, "")}-run-${randomBytes(4).toString("hex")}`,
    labels: workspace.names.labels,
    image: workspace.image,
    volume: workspace.names.volume,
    access: input.access,
    argv: input.argv,
    limits: input.limits,
  }
  const docker = dockerOf(input)
  const remove = async (target: string): Promise<"complete" | "unresolved"> =>
    (await removeContainerWithDisposition(executable, target, timeoutMs)) === "unavailable"
      ? "unresolved"
      : "complete"
  const unavailable = async (
    code: Extract<IsolatedProgramRun, { kind: "unavailable" }>["code"],
    target: string,
    mayHaveRun: boolean,
  ) =>
    ({
      kind: "unavailable",
      code,
      may_have_run: mayHaveRun,
      cleanup: await remove(target),
    }) as const

  const created = await runDockerCli({
    ...docker,
    argv: isolatedProgramCreateArgv(container),
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  const id = created.kind === "completed" ? created.stdout.exactText()?.trim() : undefined
  // A create that did not answer an ID may still have made the container, so its name is removed.
  if (created.kind !== "completed" || created.exitCode !== 0 || !/^[0-9a-f]{64}$/u.test(id ?? ""))
    return unavailable(
      created.kind === "aborted" ? "aborted" : "create_failed",
      container.name,
      false,
    )
  const containerId = id as string
  const inspected = await runDockerCli({
    ...docker,
    argv: ["container", "inspect", containerId],
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  let inspection: unknown
  try {
    inspection =
      inspected.kind === "completed" && inspected.exitCode === 0 ? inspected.stdout.json() : null
  } catch {
    inspection = null
  }
  if (!checkIsolatedProgramInspection(container, inspection, containerId))
    return unavailable(
      inspected.kind === "aborted" ? "aborted" : "container_mismatch",
      containerId,
      false,
    )
  // The only start of this container.
  const terminal = await runAttachedStart({
    executable,
    containerId,
    createdAt: parseDockerTimestamp((inspection as readonly { Created?: unknown }[])[0]?.Created),
    // The inspection.
    dockerCallsBeforeStart: 1,
    // Nothing here journals an intent to start.
    beforeStart: async () => {},
    // A stream, because a text that the program does not read would end as an error of the CLI.
    stdin: (async function* () {
      if (input.stdin !== "") yield Buffer.from(input.stdin)
    })(),
    outputLimitBytes: input.limits.output_bytes + ISOLATED_PROGRAM_REPORT_MAX_BYTES,
    workloadTimeoutMs: input.limits.timeout_ms,
    startWaitMs: timeoutMs,
    cliTimeoutMs: timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const mayHaveRun =
    terminal.startIssued && !(terminal.kind === "ended" && terminal.reason === "start_failed")
  if (terminal.kind === "unconfirmed")
    return unavailable("end_unconfirmed", containerId, mayHaveRun)
  const outcome = isolatedProgramOutcome({
    reason: terminal.reason,
    status: terminal.process.kind === "completed" ? terminal.process.exitCode : null,
    stdout: terminal.output?.stdout.bytes() ?? new Uint8Array(),
    stderr: terminal.output?.stderr.bytes() ?? new Uint8Array(),
    outputLimitBytes: input.limits.output_bytes,
  })
  if (outcome === null) {
    const { reason, cli, startEventObserved } = terminal
    // Goppi stopped the attach before it saw a start: Docker was too slow, or its reports ended.
    const startNotSeen = !startEventObserved && (cli.kind === "aborted" || cli.kind === "timeout")
    return unavailable(
      reason === "aborted"
        ? "aborted"
        : reason === "start_failed" || startNotSeen
          ? "start_failed"
          : "transport_failed",
      containerId,
      mayHaveRun,
    )
  }
  const cleanup = await remove(containerId)
  if (cleanup === "unresolved")
    return { kind: "unavailable", code: "remove_failed", may_have_run: mayHaveRun, cleanup }
  const startedAt = terminal.state?.startedAt ?? null
  const finishedAt = terminal.state?.finishedAt ?? null
  const duration =
    startedAt === null || finishedAt === null
      ? null
      : Date.parse(finishedAt) - Date.parse(startedAt)
  return {
    kind: "observed",
    ...outcome,
    duration_ms: duration !== null && Number.isFinite(duration) && duration >= 0 ? duration : null,
  }
}

function dockerOf(input: Docker): Docker {
  return {
    executable: input.executable,
    timeoutMs: input.timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
}
