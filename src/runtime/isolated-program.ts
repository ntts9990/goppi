import { createHash } from "node:crypto"

import {
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
} from "../contracts/task-world-execution-v2.js"
import { DOCKER_CREATE_WITHOUT_PULL, isRecord } from "./docker-container-ops.js"
import {
  absentOrEmpty,
  commonHostPolicy,
  sameJson,
  singleInspection,
  volumeMount,
} from "./docker-container-policy.js"
import { DOCKER_LIMIT_CEILINGS, type DockerTerminalReason } from "./docker-contracts.js"
import type { TaskWorldObservedFile } from "./task-world-workspace-reader.js"
import {
  TASK_WORLD_WORKSPACE_MOUNT,
  TASK_WORLD_WORKSPACE_NODE,
  taskWorldWorkspaceCandidateArgs,
} from "./task-world-workspace-volume.js"

// One program that Goppi did not write, run once in one new container: the pure core. It holds the
// container's whole configuration, the check of what Docker made of it, the launcher that is the
// container's first process, and the reading of how the run ended. docker-isolated-program.ts runs
// the effects. Nothing here names a feature: the caller decides what the program and its files are.
//
// The container has no network, a read-only root, no capability, the dedicated candidate identity,
// limits for memory, CPU and pids, and one mount: the bounded workspace volume, which the caller
// makes read-only for a program that must not change it. No host path is mounted.

/**
 * The longest stdin of one run. It keeps the text that a caller stores and seals small; a longer
 * input belongs in a file of the workspace. No run depends on it: the text is streamed, so a
 * program that ends without reading its stdin ends like any other.
 */
export const ISOLATED_PROGRAM_STDIN_MAX_BYTES = 16_384
/** Where the workspace volume is mounted, and where the launcher starts the program. */
export const ISOLATED_PROGRAM_WORKSPACE = "/work"
/**
 * Where the container itself starts: the image's read-only root, never the volume. A program that
 * ran before can change the volume's root directory, for example to mode 000, and a container
 * whose working directory cannot be entered does not start. The launcher enters the workspace
 * instead, so such a directory is an exit that the program caused, not a failed start.
 */
const START_DIRECTORY = "/"
/** The dedicated identity that owns the workspace volume (the live policy owner's). */
export const ISOLATED_PROGRAM_USER = `${TASK_WORLD_LIVE_CANDIDATE_UID}:${TASK_WORLD_LIVE_CANDIDATE_GID}`
const HOME = "HOME=/tmp"
/**
 * The variables that the Docker CLI puts into each new container when its configuration file has
 * `proxies` (docker/cli `ParseProxyConfig`). Their values are the operator's and can hold a
 * password. A name without a value keeps the CLI from adding its own, and the daemon then leaves
 * the variable out of the container, also one that the image declares.
 */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "FTP_PROXY", "ALL_PROXY"].flatMap(
  (name) => [name, name.toLowerCase()],
)
const REPORT = "goppi-isolated-program: "
const REPORT_LINE = /^goppi-isolated-program: (not started|signal|status): ([A-Za-z0-9_]{1,32})\n/u
/** More than the longest line the launcher writes. A run's output limit does not count that line. */
export const ISOLATED_PROGRAM_REPORT_MAX_BYTES = 128

/**
 * The container's first process, a Node program from the image. Its arguments are the directory to
 * start in, the program and the program's arguments. It starts the program there with the
 * container's own stdin, stdout and stderr and ends with the program's exit status, or 128 plus
 * the number of the signal that ended it. When the launcher ends, the kernel ends every process
 * the program left in the container's PID namespace.
 *
 * A status alone does not say how the program ended, so the launcher writes one fixed line on
 * stderr after it, `goppi-isolated-program: ` and
 * - `not started: ENOENT`, with status 127 or 126, for a program it could not start (missing, not
 *   executable, no interpreter, a directory it cannot enter): an exit of the container, never a
 *   failed container start;
 * - `signal: SIGSEGV`, or `signal: unknown` for a signal without a name, such as a real-time one;
 * - `status: 139` for a program that itself ended with 128 or more.
 *
 * It waits with `spawnSync`: Node 26.15.1's `spawn` reports a program that a real-time signal
 * ended as an exit with 0 (measured 2026-12-22).
 */
export const ISOLATED_PROGRAM_LAUNCHER_SOURCE = `"use strict";const{spawnSync}=require("node:child_process");const{constants}=require("node:os");const[cwd,program,...args]=process.argv.slice(1);const{error,status,signal}=spawnSync(program,args,{cwd,stdio:"inherit"});const end=(code,report)=>{process.exitCode=code;if(report!==undefined)process.stderr.write(${JSON.stringify(REPORT)}+report+"\\n")};if(error!==undefined)end(error.code==="ENOENT"?127:126,"not started: "+error.code);else if(status===null)end(128+(constants.signals[signal]??0),"signal: "+(signal||"unknown"));else end(status,status<128?undefined:"status: "+status);`

/** One file of a new workspace, which the host holds only in memory. */
export type IsolatedProgramFile = Readonly<{
  path: string
  mode: "100644" | "100755"
  bytes: Uint8Array
}>

/** The files as the workspace volume's owner checks them and seeds them. */
export function isolatedProgramRoster(
  files: readonly IsolatedProgramFile[],
): TaskWorldObservedFile[] {
  return files.map(({ path, mode, bytes }) => ({
    path,
    mode,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size_bytes: bytes.byteLength,
  }))
}

export type IsolatedProgramLimits = Readonly<{
  /**
   * From Docker's report that the container started to the program's end, so it holds the start of
   * the launcher, a Node process. The start of the container is not in it and has its own limit.
   * At most 24 hours: a timer of Node.js ends at once above 2^31 - 1 ms.
   */
  timeout_ms: number
  /** The program's own working set; its cgroup also holds the workspace volume. */
  memory_bytes: number
  cpu_count: number
  pids: number
  /** The writable `/tmp`, which is memory too. */
  tmpfs_bytes: number
  /** stdout and stderr together, without the launcher's own line. At most 64 MiB. */
  output_bytes: number
}>

export type IsolatedProgramContainer = Readonly<{
  name: string
  labels: Readonly<Record<string, string>>
  /** The local image as the owner inspected it: the reference it creates from and its ID. */
  image: Readonly<{ reference: string; imageId: string }>
  volume: string
  access: "read_only" | "read_write"
  /** The program and its arguments. A name without a slash is searched on the image's PATH. */
  argv: readonly string[]
  limits: IsolatedProgramLimits
}>

export function isolatedProgramCreateArgv(container: IsolatedProgramContainer): string[] {
  const { limits } = container
  // Node starts no program with an empty name, and the launcher would end without a report.
  if (!container.argv[0] || container.argv.some((part) => part.includes("\0")))
    throw new TypeError("ISOLATED_PROGRAM_ARGV_INVALID")
  for (const value of [
    limits.timeout_ms,
    limits.cpu_count,
    limits.pids,
    limits.tmpfs_bytes,
    limits.output_bytes,
  ])
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError("ISOLATED_PROGRAM_LIMIT_INVALID")
  if (
    limits.timeout_ms > DOCKER_LIMIT_CEILINGS.workload_timeout_ms ||
    limits.output_bytes > DOCKER_LIMIT_CEILINGS.output_bytes
  )
    throw new TypeError("ISOLATED_PROGRAM_LIMIT_INVALID")
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    container.name,
    ...Object.entries(container.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--user",
    ISOLATED_PROGRAM_USER,
    "--interactive",
    "--read-only",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    ...taskWorldWorkspaceCandidateArgs({
      volume: container.volume,
      target: ISOLATED_PROGRAM_WORKSPACE,
      workingSetBytes: limits.memory_bytes,
      readOnly: container.access === "read_only",
    }),
    "--cpus",
    String(limits.cpu_count),
    "--pids-limit",
    String(limits.pids),
    "--log-driver",
    "none",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${limits.tmpfs_bytes}`,
    "--env",
    HOME,
    ...PROXY_NAMES.flatMap((name) => ["--env", name]),
    "--workdir",
    START_DIRECTORY,
    "--entrypoint",
    TASK_WORLD_WORKSPACE_NODE,
    container.image.reference,
    ...launcherCommand(container.argv),
  ]
}

function launcherCommand(argv: readonly string[]): string[] {
  return ["-e", ISOLATED_PROGRAM_LAUNCHER_SOURCE, "--", ISOLATED_PROGRAM_WORKSPACE, ...argv]
}

/**
 * Whether a full `docker container inspect` shows exactly the container the argv asked for. The
 * owner starts a container only after this check, so a daemon, a CLI plugin or an image that adds
 * a mount, a network, a capability or another command never runs the program.
 */
export function checkIsolatedProgramInspection(
  container: IsolatedProgramContainer,
  inspection: unknown,
  containerId: string,
): boolean {
  const value = singleInspection(inspection, containerId, container.image.imageId)
  if (value === null) return false
  const { config, host, mounts, networks } = value
  const { limits } = container
  const memory = TASK_WORLD_WORKSPACE_MOUNT.bytes + limits.memory_bytes
  const labels = config["Labels"]
  const environment = Array.isArray(config["Env"]) ? config["Env"] : []
  const tmpfs = host["Tmpfs"]
  return (
    isRecord(labels) &&
    Object.entries(container.labels).every(([key, expected]) => labels[key] === expected) &&
    mounts.length === 1 &&
    volumeMount(
      mounts[0],
      container.volume,
      ISOLATED_PROGRAM_WORKSPACE,
      container.access === "read_write",
    ) &&
    absentOrEmpty(host["Binds"]) &&
    absentOrEmpty(host["VolumesFrom"]) &&
    absentOrEmpty(host["Devices"]) &&
    config["User"] === ISOLATED_PROGRAM_USER &&
    config["WorkingDir"] === START_DIRECTORY &&
    config["OpenStdin"] === true &&
    sameJson(config["Entrypoint"], [TASK_WORLD_WORKSPACE_NODE]) &&
    sameJson(config["Cmd"], launcherCommand(container.argv)) &&
    environment.includes(HOME) &&
    !PROXY_NAMES.some((name) =>
      environment.some((entry) => typeof entry === "string" && entry.startsWith(`${name}=`)),
    ) &&
    host["NetworkMode"] === "none" &&
    Object.keys(networks).every((network) => network === "none") &&
    isRecord(host["LogConfig"]) &&
    host["LogConfig"]["Type"] === "none" &&
    absentOrEmpty(host["CapAdd"]) &&
    isRecord(tmpfs) &&
    Object.keys(tmpfs).join() === "/tmp" &&
    tmpfs["/tmp"] === `rw,nosuid,nodev,size=${limits.tmpfs_bytes}` &&
    host["MemorySwap"] === memory &&
    commonHostPolicy(host, { memory_bytes: memory, cpu_count: limits.cpu_count, pids: limits.pids })
  )
}

/**
 * How a run ended, when the program or a limit ended it.
 * - `exited`: the program ended itself with a status.
 * - `signaled`: a signal other than SIGKILL ended the program.
 * - `killed`: SIGKILL ended the program or its whole container, and neither this owner sent it nor
 *   Docker reported it as an OOM kill. The program can cause it itself, so it is never read as a
 *   failure of the host. A status of 128 or more without a report of the launcher is the same end:
 *   nothing says that the program chose that status.
 */
export type IsolatedProgramEnd =
  | "exited"
  | "signaled"
  | "killed"
  | "timeout"
  | "output_limit"
  | "oom"

export type IsolatedProgramOutcome = Readonly<{
  end: IsolatedProgramEnd
  /** The program's own exit status; null for every end but `exited`. */
  exit_code: number | null
  /** The name of the signal, or `unknown` for one without a name; null for every end but `signaled`. */
  signal: string | null
  /**
   * The launcher reported that it could not start the program, and the exit status is the
   * launcher's. A program that ran and read its input can print that report and end with that
   * status, so this proves less than an exit status: it only explains an end that is the program's.
   */
  not_started: boolean
  /** What the program wrote, without the launcher's line: all of it, or the part before a limit. */
  stdout: Uint8Array
  stderr: Uint8Array
}>

const ENDS: Partial<Record<DockerTerminalReason, IsolatedProgramEnd>> = {
  completed: "exited",
  killed_cause_unknown: "killed",
  timeout: "timeout",
  output_limit: "output_limit",
  oom: "oom",
}
/** What Docker reports for a process that SIGKILL ended. */
const SIGKILL_STATUS = 137

/**
 * Reads how a run ended, or answers null when Docker or the host ended it. The streams may hold
 * up to `ISOLATED_PROGRAM_REPORT_MAX_BYTES` more than the output limit, so that the launcher's
 * line does not make a program exceed it.
 *
 * The launcher's report comes from inside the container, and a program can print the same line. It
 * then describes itself as one that a signal ended, or as one that did not start although it ran
 * and read its input, or it gives the status that it really has. The report never changes a status
 * that Docker saw. A caller must thus never treat `not_started` better than a failed run.
 */
export function isolatedProgramOutcome(
  input: Readonly<{
    reason: DockerTerminalReason
    /** Docker's exit status of the container; null for a run that this owner stopped. */
    status: number | null
    stdout: Uint8Array
    stderr: Uint8Array
    outputLimitBytes: number
  }>,
): IsolatedProgramOutcome | null {
  const { status, outputLimitBytes } = input
  const end = ENDS[input.reason]
  if (end === undefined) return null
  const report = status === null ? null : launcherReport(status, input.stdout, input.stderr)
  const { stdout } = input
  const stderr = report?.stderr ?? input.stderr
  const outcome = (
    ended: IsolatedProgramEnd,
    detail: Partial<IsolatedProgramOutcome> = {},
  ): IsolatedProgramOutcome => ({
    end: ended,
    exit_code: null,
    signal: null,
    not_started: false,
    stdout,
    stderr,
    ...detail,
  })
  // These bytes arrived before the run ended, so the output limit is the first one it reached.
  if (stdout.byteLength + stderr.byteLength > outputLimitBytes) {
    const kept = stdout.subarray(0, outputLimitBytes)
    return outcome("output_limit", {
      stdout: kept,
      stderr: stderr.subarray(0, outputLimitBytes - kept.byteLength),
    })
  }
  if (status === null || (end !== "exited" && end !== "killed")) return outcome(end)
  if (status < 128 || report?.kind === "status")
    return outcome("exited", { exit_code: status, not_started: report?.kind === "not started" })
  return report?.kind === "signal" && status !== SIGKILL_STATUS
    ? outcome("signaled", { signal: report.detail })
    : outcome("killed")
}

/**
 * The launcher's report and the stderr without it, or null when stderr holds none that agrees with
 * the container's exit status. The last such line counts: a process that the program left behind
 * can still write after the launcher did.
 */
function launcherReport(
  status: number,
  stdout: Uint8Array,
  stderr: Uint8Array,
): Readonly<{ kind: string; detail: string; stderr: Uint8Array }> | null {
  const bytes = Buffer.from(stderr.buffer, stderr.byteOffset, stderr.byteLength)
  const start = bytes.lastIndexOf(REPORT)
  if (start < 0) return null
  const [line, kind, detail] =
    REPORT_LINE.exec(
      bytes.subarray(start, start + ISOLATED_PROGRAM_REPORT_MAX_BYTES).toString("latin1"),
    ) ?? []
  if (line === undefined || kind === undefined || detail === undefined) return null
  const agrees =
    kind === "not started"
      ? // No program ran, so nothing else was written.
        (status === 126 || status === 127) &&
        stdout.byteLength === 0 &&
        stderr.byteLength === line.length
      : status >= 128 && (kind === "signal" || detail === String(status))
  if (!agrees) return null
  const rest = new Uint8Array(stderr.byteLength - line.length)
  rest.set(stderr.subarray(0, start))
  rest.set(stderr.subarray(start + line.length), start)
  return { kind, detail, stderr: rest }
}
