import { createHash } from "node:crypto"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { runDockerCli } from "./docker-cli.js"
import {
  type DockerUnavailable,
  dockerTargetAbsent,
  inspectContainer,
  isRecord,
  PREFLIGHT_OUTPUT_LIMIT,
  removeContainerWithDisposition,
  unavailable,
} from "./docker-container-ops.js"
import {
  createTaskWorldWorkspaceFrameParser,
  TASK_WORLD_WORKSPACE_FRAMES,
  TASK_WORLD_WORKSPACE_STREAM_BYTES,
  type TaskWorldWorkspaceFrameEvent,
  type TaskWorldWorkspaceRefusal,
  taskWorldWorkspaceCollectSource,
  taskWorldWorkspaceFrameLine,
  taskWorldWorkspaceSeedSource,
} from "./task-world-workspace-frames.js"
import {
  readTaskWorldWorkspaceFile,
  type TaskWorldObservedFile,
} from "./task-world-workspace-reader.js"
import {
  checkTaskWorldWorkspaceRoster,
  judgeTaskWorldWorkspaceStatfs,
  TASK_WORLD_WORKSPACE_STATFS_SOURCE,
  type TaskWorldWorkspaceNames,
  type TaskWorldWorkspaceQuotaJudgment,
  type TaskWorldWorkspaceRoster,
  type TaskWorldWorkspaceRosterRefusal,
  type TaskWorldWorkspaceStage,
  type TaskWorldWorkspaceUsage,
  taskWorldWorkspaceExecArgv,
  taskWorldWorkspaceHolderCreateArgv,
  taskWorldWorkspaceVolumeCreateArgv,
  taskWorldWorkspaceVolumeOptions,
} from "./task-world-workspace-volume.js"
import {
  createTaskWorldCollectedDirectory,
  createTaskWorldCollectionDirectory,
  discardTaskWorldCollectionDirectory,
  openTaskWorldCollectedFile,
  type TaskWorldCollectedFile,
  type TaskWorldCollectionTarget,
} from "./task-world-workspace-writer.js"

// The effects of a bounded workspace volume, each one step that a journaling owner can record:
// create the volume, start its holder, seed it, measure it, collect it and remove both. Docker runs
// through the one Docker CLI owner; host files are read and written through the task-world
// workspace reader and writer. Nothing here starts a candidate or decides an attempt's outcome.
//
// Programs in the holder are named by the holder's name. A `docker exec` whose CLI did not complete
// (timeout, abort, output limit, a stopped stream) may leave its process running in the holder,
// where it holds pids and the volume. Such a holder is unusable: every later seed, measure or
// collect through it refuses as `WORKSPACE_HOLDER_UNUSABLE`, and the owner may only remove it.
// Removing the holder is the only real remedy. The programs check a deadline, but one blocked in
// a write to its stdout pipe (a Docker client killed or stopped mid-stream) never reaches the check,
// so a deadline does not end it.
//
// This mark lives in this process. The wiring owner must therefore journal an exec it started and
// did not see complete, and a recovery in another process must remove such a holder without
// collecting: an owner that crashes mid-attempt loses the volume's content.

type Docker = Readonly<{ executable: string; timeoutMs: number; signal?: AbortSignal }>
type ExecOutput = Readonly<{ kind: "output"; exitCode: number; text: string }> | DockerUnavailable

const unusableHolders = new Set<string>()
/** Holders this process started and has not removed: the only ones it may still exec in. */
const startedHolders = new Set<string>()
const HOLDER_UNUSABLE = "WORKSPACE_HOLDER_UNUSABLE"

/**
 * Whether this process may still seed, measure or collect through a holder: it started the holder
 * itself and saw every exec in it complete. A holder another process started (a crashed owner's,
 * seen by a recovery) is never usable here, since that process's unfinished execs are invisible.
 */
export function taskWorldWorkspaceHolderUsable(holder: string): boolean {
  return startedHolders.has(holder) && !unusableHolders.has(holder)
}

/** `docker volume create` silently reuses an existing name, so the volume is read back. */
export async function createTaskWorldWorkspaceVolume(
  input: Docker & Readonly<{ names: TaskWorldWorkspaceNames }>,
): Promise<Readonly<{ kind: "created" }> | DockerUnavailable> {
  await docker(input, taskWorldWorkspaceVolumeCreateArgv(input.names))
  const result = await docker(input, ["volume", "inspect", input.names.volume])
  if (result.kind !== "completed" || result.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  try {
    const values = result.stdout.json()
    const value = Array.isArray(values) && values.length === 1 ? values[0] : undefined
    if (
      isRecord(value) &&
      value["Name"] === input.names.volume &&
      value["Driver"] === "local" &&
      canonicalJson(value["Options"]) === canonicalJson(taskWorldWorkspaceVolumeOptions()) &&
      canonicalJson(value["Labels"]) === canonicalJson(input.names.labels)
    )
      return { kind: "created" }
  } catch {
    // An unreadable answer is not this volume.
  }
  return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false)
}

/** Creates and starts the holder, answering the ID Docker assigned to the container it created. */
export async function startTaskWorldWorkspaceHolder(
  input: Docker & Readonly<{ names: TaskWorldWorkspaceNames; image: string }>,
): Promise<Readonly<{ kind: "started"; holderId: string }> | DockerUnavailable> {
  const created = await docker(input, taskWorldWorkspaceHolderCreateArgv(input.names, input.image))
  const holderId = created.kind === "completed" ? created.stdout.exactText()?.trim() : undefined
  if (
    created.kind !== "completed" ||
    created.exitCode !== 0 ||
    !/^[0-9a-f]{64}$/u.test(holderId ?? "")
  )
    return unavailable("DOCKER_UNAVAILABLE", true)
  const id = holderId as string
  const started = await docker(input, ["start", id])
  if (started.kind !== "completed" || started.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  const state = await inspectContainer(input.executable, id, input.timeoutMs)
  if (state.kind === "unavailable") return unavailable(state.code, state.retryable)
  if (state.kind === "missing" || !state.state.running || state.state.name !== input.names.holder)
    return unavailable("DOCKER_UNAVAILABLE", true)
  startedHolders.add(input.names.holder)
  return { kind: "started", holderId: id }
}

export type TaskWorldWorkspaceSeedResult =
  | Readonly<{ kind: "seeded"; usage: TaskWorldWorkspaceUsage }>
  | Readonly<{
      kind: "refused"
      reason: TaskWorldWorkspaceRosterRefusal | "workspace_quota_exceeded"
    }>
  | DockerUnavailable

/**
 * Seeds an empty volume with a roster of regular files from `source`, then checks the volume with
 * `statfs` against the initial limits. A `source` that is a directory is read with the workspace
 * reader's stable read; a function answers the bytes of a file that the caller holds in memory, so
 * no host file system has to hold the file's name. The roster is checked before any Docker call,
 * and each file must match the roster's size and digest when it is read, or the seed stops as
 * `WORKSPACE_SOURCE_INVALID`. Bytes stream through the exec's stdin; no temporary file holds them.
 * A seed that fails may leave entries in the volume, and the seeder refuses a non-empty volume
 * (`SEED_VOLUME_NOT_EMPTY`), so the volume is removed and created again rather than seeded twice.
 */
export async function seedTaskWorldWorkspaceVolume(
  input: Docker &
    Readonly<{
      holder: string
      source: string | ((path: string) => Uint8Array)
      files: readonly TaskWorldObservedFile[]
    }>,
): Promise<TaskWorldWorkspaceSeedResult> {
  const { source } = input
  const read =
    typeof source === "string"
      ? (path: string): Uint8Array => readTaskWorldWorkspaceFile(source, path)
      : source
  const checked = checkTaskWorldWorkspaceRoster(input.files)
  if (checked.kind === "refused") return checked
  let changed = false
  const frames = async function* (roster: TaskWorldWorkspaceRoster) {
    yield taskWorldWorkspaceFrameLine({ frames: TASK_WORLD_WORKSPACE_FRAMES })
    for (const path of roster.directories)
      yield taskWorldWorkspaceFrameLine({ type: "dir", path, mode: 0o755 })
    for (const file of roster.files) {
      let bytes: Uint8Array
      try {
        bytes = read(file.path)
      } catch {
        changed = true
        throw new Error("WORKSPACE_SOURCE_INVALID")
      }
      if (bytes.byteLength !== file.size_bytes || sha256(bytes) !== file.sha256) {
        changed = true
        throw new Error("WORKSPACE_SOURCE_INVALID")
      }
      const mode = file.mode === "100755" ? 0o755 : 0o644
      yield taskWorldWorkspaceFrameLine({
        type: "file",
        path: file.path,
        mode,
        size: bytes.byteLength,
      })
      yield bytes
    }
    yield taskWorldWorkspaceFrameLine({
      type: "end",
      entries: roster.directories.length + roster.files.length,
    })
  }
  const seeded = await exec(
    input,
    input.holder,
    taskWorldWorkspaceSeedSource(input.timeoutMs),
    frames(checked.roster),
  )
  if (changed) return unavailable("WORKSPACE_SOURCE_INVALID", false)
  if (seeded.kind !== "output") return seeded
  const expected = checked.roster.directories.length + checked.roster.files.length
  if (
    seeded.exitCode !== 0 ||
    seeded.text !== `${JSON.stringify({ ok: true, entries: expected })}\n`
  )
    return unavailable("DOCKER_UNAVAILABLE", false, seedFailure(seeded.text))
  const judged = await measureTaskWorldWorkspaceVolume({ ...input, stage: "initial" })
  if (judged.kind === "unavailable")
    return judged.cause === "mount_mismatch"
      ? unavailable("DOCKER_UNAVAILABLE", false, "WORKSPACE_MOUNT_MISMATCH")
      : unavailable("DOCKER_UNAVAILABLE", true)
  if (judged.kind === "workspace_quota_exceeded")
    return { kind: "refused", reason: "workspace_quota_exceeded" }
  return { kind: "seeded", usage: judged.usage }
}

/** The seeder's own failure code, as a detail such as `SEED_VOLUME_NOT_EMPTY`. */
function seedFailure(text: string): string {
  try {
    const value = JSON.parse(text) as unknown
    const code = isRecord(value) && value["ok"] === false ? value["code"] : undefined
    if (typeof code === "string" && /^[a-z][a-z_]{0,63}$/u.test(code))
      return `SEED_${code.toUpperCase()}`
  } catch {
    // No result line: the seeder did not report a cause.
  }
  return "SEED_FAILED"
}

/** Reads the volume's `statfs` in the holder and judges it against one stage's limits. */
export async function measureTaskWorldWorkspaceVolume(
  input: Docker & Readonly<{ holder: string; stage: TaskWorldWorkspaceStage }>,
): Promise<TaskWorldWorkspaceQuotaJudgment> {
  const output = await exec(input, input.holder, TASK_WORLD_WORKSPACE_STATFS_SOURCE)
  if (output.kind !== "output" || output.exitCode !== 0)
    return { kind: "unavailable", cause: "measurement_failed" }
  try {
    return judgeTaskWorldWorkspaceStatfs(input.stage, JSON.parse(output.text))
  } catch {
    return judgeTaskWorldWorkspaceStatfs(input.stage, undefined)
  }
}

export type TaskWorldWorkspaceCollectResult =
  | Readonly<{
      kind: "collected"
      destination: string
      directories: readonly string[]
      files: readonly TaskWorldObservedFile[]
      bytes: number
    }>
  | Readonly<{ kind: "refused"; refusals: readonly TaskWorldWorkspaceRefusal[] }>
  | DockerUnavailable

/**
 * Collects the stopped candidate's volume into `destination`, a fresh owner-only directory: each
 * admitted directory at mode 0700 and file at 0600, created exclusively without following a link
 * after its parent is checked. An entry the host file system already holds under another name
 * (an alias the key did not foresee) is the refusal `path_collision`, and nothing more is written.
 * Any refusal, a broken stream or a failed write removes the whole destination, so a partial
 * collection is never left behind; the volume itself is untouched. A stream that ends unfinished
 * says nothing about the workspace and is `DOCKER_UNAVAILABLE`: retryable once the collector
 * exited, not after a CLI that did not complete, which leaves the holder unusable.
 */
export async function collectTaskWorldWorkspaceVolume(
  input: Docker & Readonly<{ holder: string; destination: string }>,
): Promise<TaskWorldWorkspaceCollectResult> {
  if (unusableHolders.has(input.holder))
    return unavailable("DOCKER_UNAVAILABLE", false, HOLDER_UNUSABLE)
  let target: TaskWorldCollectionTarget
  try {
    target = createTaskWorldCollectionDirectory(input.destination)
  } catch {
    return unavailable("STORAGE_FAILED", false)
  }
  const parser = createTaskWorldWorkspaceFrameParser()
  // The file being written; a closure assigns it, so it is held in an object.
  const current: { file: TaskWorldCollectedFile | null } = { file: null }
  let collision: TaskWorldWorkspaceRefusal | null = null
  let storageFailed = false
  const write = (event: TaskWorldWorkspaceFrameEvent): void => {
    if (collision !== null) return
    try {
      if (event.kind === "directory") createTaskWorldCollectedDirectory(target, event.path)
      else if (event.kind === "file_start")
        current.file = openTaskWorldCollectedFile(target, event.path)
      else if (event.kind === "file_bytes") current.file?.write(event.bytes)
      else {
        const file = current.file
        current.file = null
        file?.close()
      }
    } catch (cause) {
      // The target file system is the last word on aliases; keep reading to report the rest.
      if (
        event.kind !== "file_bytes" &&
        event.kind !== "file_end" &&
        errorCode(cause) === "EEXIST"
      ) {
        collision = { code: "path_collision", path: event.path }
        return
      }
      storageFailed = true
      throw cause
    }
  }
  const result = await runDockerCli({
    executable: input.executable,
    argv: taskWorldWorkspaceExecArgv(
      input.holder,
      taskWorldWorkspaceCollectSource(input.timeoutMs),
      false,
    ),
    timeoutMs: input.timeoutMs,
    outputLimitBytes: TASK_WORLD_WORKSPACE_STREAM_BYTES + PREFLIGHT_OUTPUT_LIMIT,
    discardStdout: true,
    // A broken stream or a failed write throws, which stops the collector's exec.
    onStdoutChunk: (chunk) => {
      if (!parser.push(chunk, write)) throw new Error("WORKSPACE_FRAMES_REFUSED")
    },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (result.kind !== "completed") unusableHolders.add(input.holder)
  try {
    current.file?.close()
  } catch {
    storageFailed = true
  }
  const parsed = parser.finish()
  const collection: typeof parsed =
    collision === null
      ? parsed
      : {
          kind: "refused",
          refusals: [collision, ...(parsed.kind === "refused" ? parsed.refusals : [])],
        }
  const failure: DockerUnavailable | null = storageFailed
    ? unavailable("STORAGE_FAILED", false)
    : input.signal?.aborted === true
      ? unavailable("ABORTED", true)
      : null
  const exited = result.kind === "completed" && result.exitCode === 0
  if (failure === null && collection.kind === "accepted" && exited)
    return {
      kind: "collected",
      destination: target.root,
      directories: collection.directories,
      files: collection.files,
      bytes: collection.bytes,
    }
  try {
    discardTaskWorldCollectionDirectory(target)
  } catch {
    return unavailable("STORAGE_FAILED", false)
  }
  if (failure !== null) return failure
  const truncatedOnly =
    collection.kind === "refused" &&
    collection.refusals.every((refusal) => refusal.code === "stream_truncated")
  if (collection.kind === "refused" && !truncatedOnly) return collection
  return result.kind === "completed"
    ? unavailable("DOCKER_UNAVAILABLE", true)
    : unavailable("DOCKER_UNAVAILABLE", false, HOLDER_UNUSABLE)
}

/**
 * Removes the holder, which unmounts and so discards the tmpfs, then the volume. Either may
 * already be gone; the answer is `removed` only once Docker confirms both absent. Removal is the
 * one step an unusable holder still allows, and it clears that mark.
 */
export async function removeTaskWorldWorkspaceVolume(
  input: Docker & Readonly<{ names: TaskWorldWorkspaceNames }>,
): Promise<Readonly<{ kind: "removed" }> | DockerUnavailable> {
  const holder = await removeContainerWithDisposition(
    input.executable,
    input.names.holder,
    input.timeoutMs,
  )
  if (holder === "unavailable") return unavailable("DOCKER_UNAVAILABLE", true)
  unusableHolders.delete(input.names.holder)
  startedHolders.delete(input.names.holder)
  const removed = await docker(input, ["volume", "rm", input.names.volume])
  if (dockerTargetAbsent(removed, "volume")) return { kind: "removed" }
  if (removed.kind !== "completed" || removed.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  return { kind: "removed" }
}

function docker(input: Docker, argv: readonly string[]) {
  return runDockerCli({
    executable: input.executable,
    argv,
    timeoutMs: input.timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

/** Runs one program in the holder; its whole stdout is a bounded UTF-8 text. */
async function exec(
  input: Docker,
  holder: string,
  source: string,
  stdin?: AsyncIterable<Uint8Array>,
): Promise<ExecOutput> {
  if (unusableHolders.has(holder)) return unavailable("DOCKER_UNAVAILABLE", false, HOLDER_UNUSABLE)
  const result = await runDockerCli({
    executable: input.executable,
    argv: taskWorldWorkspaceExecArgv(holder, source, stdin !== undefined),
    timeoutMs: input.timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    ...(stdin === undefined ? {} : { stdin }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  // A spawn_error never ran a program, but it is marked too: one rule for every incomplete CLI.
  if (result.kind !== "completed") unusableHolders.add(holder)
  if (result.kind === "aborted") return unavailable("ABORTED", false, HOLDER_UNUSABLE)
  const text = result.kind === "completed" ? result.stdout.exactText() : null
  if (result.kind !== "completed") return unavailable("DOCKER_UNAVAILABLE", false, HOLDER_UNUSABLE)
  if (text === null) return unavailable("DOCKER_UNAVAILABLE", true)
  return { kind: "output", exitCode: result.exitCode, text }
}

function errorCode(cause: unknown): unknown {
  return typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
