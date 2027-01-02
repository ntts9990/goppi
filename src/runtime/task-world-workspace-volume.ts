import {
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
} from "../contracts/task-world-execution-v2.js"
import {
  isSupportedTaskWorldPath,
  taskWorldWorkspaceCollisionKey,
} from "../contracts/task-world-path.js"
import { DOCKER_CREATE_WITHOUT_PULL } from "./docker-container-ops.js"
import type { TaskWorldObservedFile } from "./task-world-workspace-reader.js"

// The bounded per-attempt candidate workspace: a Docker-owned tmpfs volume that a non-root holder
// keeps mounted from seed through collection, so the candidate gets no host bind of its workspace.
// This module is the pure core: the limits, the Docker argv, the holder and statfs programs, the
// statfs judgment and the initial roster precheck. The frame format that seeds and collects the
// volume is task-world-workspace-frames.ts; docker-workspace-volume.ts runs the effects.
//
// Measured on macOS Docker Desktop 4.96.3, Engine 29.9.2, kernel 7.0.14-linuxkit (2026-11-18):
// a host bind is `fakeowner` there, so any container UID acts as its owner and a dedicated UID
// isolates nothing; a local tmpfs volume enforces bytes in 4 KiB pages and inodes including its
// root, both overflows failing with ENOSPC; and its data vanishes once no container mounts it.

/** The dedicated candidate identity (the live policy owner's) that owns the volume. */
const CANDIDATE_IDS = `${TASK_WORLD_LIVE_CANDIDATE_UID}:${TASK_WORLD_LIVE_CANDIDATE_GID}`
/** The holder only keeps the mount: `nobody`, which cannot enter the 0700 volume root. */
export const TASK_WORLD_WORKSPACE_HOLDER_USER = "65534:65534"
/** Where the holder mounts the volume; seed, statfs and collection run there as the candidate. */
export const TASK_WORLD_WORKSPACE_HOLDER_MOUNT = "/ws"
/** The pinned Node image's interpreter, the one program the holder image must provide. */
export const TASK_WORLD_WORKSPACE_NODE = "/usr/local/bin/node"

/** tmpfs accounts bytes in pages of this size (`statfs` `f_bsize`, PAGESIZE on the measured VM). */
export const TASK_WORLD_WORKSPACE_PAGE_BYTES = 4_096
/**
 * The live policy limits (`TASK_WORLD_LIVE_WORKSPACE_LIMITS`) in the volume's own units, judged with
 * `statfs` as used pages (`blocks - bfree`) and entries excluding the root (`files - ffree - 1`):
 * the initial cap is 64 MiB and 5,000 inodes, where directories count as entries and each non-empty
 * file takes whole pages, so it can be stricter than the workspace reader's 5,000 files and 64 MiB
 * of bytes.
 */
export const TASK_WORLD_WORKSPACE_LIMITS = Object.freeze({
  initial: Object.freeze({
    pages: pages(TASK_WORLD_LIVE_WORKSPACE_LIMITS.initial_bytes),
    entries: TASK_WORLD_LIVE_WORKSPACE_LIMITS.initial_entries,
  }),
  runtime: Object.freeze({
    pages: pages(TASK_WORLD_LIVE_WORKSPACE_LIMITS.runtime_bytes),
    entries: TASK_WORLD_LIVE_WORKSPACE_LIMITS.runtime_entries,
  }),
})
/** The most file bytes the runtime pages can hold, and so the most a collection carries. */
export const TASK_WORLD_WORKSPACE_RUNTIME_BYTES =
  TASK_WORLD_WORKSPACE_LIMITS.runtime.pages * TASK_WORLD_WORKSPACE_PAGE_BYTES
/**
 * The mount holds one page and one entry beyond the runtime policy (plus its root inode), so a
 * `statfs` can see a breach before the kernel's hard stop: at the policy limit `bfree`/`ffree` are
 * still 1, and one unit more is judged exceeded, not mistaken for an exactly full volume.
 */
export const TASK_WORLD_WORKSPACE_MOUNT = Object.freeze({
  bytes: (TASK_WORLD_WORKSPACE_LIMITS.runtime.pages + 1) * TASK_WORLD_WORKSPACE_PAGE_BYTES,
  inodes: TASK_WORLD_WORKSPACE_LIMITS.runtime.entries + 2,
})
/**
 * The holder's cgroup is charged with the tmpfs pages the seed writes (the first writer pays) and
 * runs each `docker exec` Node process: the 64 MiB initial content, one page, and room for the
 * holder's and an exec's Node. Swap equals memory, so a breach is an OOM kill, never VM swap.
 */
export const TASK_WORLD_WORKSPACE_HOLDER_MEMORY_BYTES = 256 * 1024 * 1024
/** Node starts about a dozen threads, each a pid: the holder plus two concurrent execs. */
export const TASK_WORLD_WORKSPACE_HOLDER_PIDS = 64

const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const LABEL_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/u
const LABEL_VALUE = /^[\x21-\x7e]{1,256}$/u
const IMAGE_REFERENCE = /^[a-zA-Z0-9][\x21-\x7e]{0,511}$/u

/** The holder's whole program: it keeps the mount alive until the owner removes it. */
export const TASK_WORLD_WORKSPACE_HOLDER_SOURCE = "setInterval(() => {}, 2147483647)"

/** Prints the volume's `statfs` counters as one JSON line. */
export const TASK_WORLD_WORKSPACE_STATFS_SOURCE = `"use strict";const s=require("node:fs").statfsSync(${JSON.stringify(TASK_WORLD_WORKSPACE_HOLDER_MOUNT)});process.stdout.write(JSON.stringify({bsize:s.bsize,blocks:s.blocks,bfree:s.bfree,files:s.files,ffree:s.ffree})+"\\n")`

/** The `-o` mount options; `nosuid,nodev` make a candidate's setuid bit or device node inert. */
export function taskWorldWorkspaceMountOptions(): string {
  const { bytes, inodes } = TASK_WORLD_WORKSPACE_MOUNT
  const uid = TASK_WORLD_LIVE_CANDIDATE_UID
  const gid = TASK_WORLD_LIVE_CANDIDATE_GID
  return `size=${bytes},nr_inodes=${inodes},uid=${uid},gid=${gid},mode=0700,nosuid,nodev`
}

/** The local driver options a created volume must read back exactly. */
export function taskWorldWorkspaceVolumeOptions(): Readonly<Record<string, string>> {
  return { device: "tmpfs", o: taskWorldWorkspaceMountOptions(), type: "tmpfs" }
}

export type TaskWorldWorkspaceNames = Readonly<{
  volume: string
  holder: string
  /** Ownership labels for both resources, chosen by the owning attempt. */
  labels: Readonly<Record<string, string>>
}>

export function taskWorldWorkspaceVolumeCreateArgv(names: TaskWorldWorkspaceNames): string[] {
  assertNames(names)
  return [
    "volume",
    "create",
    "--driver",
    "local",
    ...labelArgs(names.labels),
    ...Object.entries(taskWorldWorkspaceVolumeOptions()).flatMap(([key, value]) => [
      "--opt",
      `${key}=${value}`,
    ]),
    names.volume,
  ]
}

/** `nocopy`: Docker would otherwise copy image content at the mount point into an empty volume. */
function volumeMount(volume: string, target: string, readOnly = false): string {
  return `type=volume,src=${volume},dst=${target},volume-nocopy=true${readOnly ? ",readonly" : ""}`
}

export function taskWorldWorkspaceHolderCreateArgv(
  names: TaskWorldWorkspaceNames,
  image: string,
): string[] {
  assertNames(names)
  if (!IMAGE_REFERENCE.test(image)) throw new TypeError("TASK_WORLD_WORKSPACE_IMAGE_INVALID")
  const memory = String(TASK_WORLD_WORKSPACE_HOLDER_MEMORY_BYTES)
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    names.holder,
    ...labelArgs(names.labels),
    "--user",
    TASK_WORLD_WORKSPACE_HOLDER_USER,
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    memory,
    "--memory-swap",
    memory,
    "--pids-limit",
    String(TASK_WORLD_WORKSPACE_HOLDER_PIDS),
    "--mount",
    volumeMount(names.volume, TASK_WORLD_WORKSPACE_HOLDER_MOUNT),
    "--entrypoint",
    TASK_WORLD_WORKSPACE_NODE,
    image,
    "-e",
    TASK_WORLD_WORKSPACE_HOLDER_SOURCE,
  ]
}

/** One Node program run in the holder as the candidate UID; `-i` only when it reads stdin. */
export function taskWorldWorkspaceExecArgv(
  holder: string,
  source: string,
  stdin: boolean,
): string[] {
  if (!DOCKER_NAME.test(holder)) throw new TypeError("TASK_WORLD_WORKSPACE_NAME_INVALID")
  return [
    "exec",
    ...(stdin ? ["-i"] : []),
    "--user",
    CANDIDATE_IDS,
    holder,
    TASK_WORLD_WORKSPACE_NODE,
    "-e",
    source,
  ]
}

/**
 * The candidate's workspace mount and memory: the volume is its only workspace (no host bind), and
 * its cgroup, which tmpfs charges for the pages it writes, holds the whole mount beside the
 * process's own working set. Swap equals memory, so a full volume ends in ENOSPC, not swap or an
 * OOM kill that would hide the quota breach. `readOnly` mounts the volume read-only, for a
 * container that only uses what an earlier container left there.
 */
export function taskWorldWorkspaceCandidateArgs(
  input: Readonly<{
    volume: string
    target: string
    workingSetBytes: number
    readOnly?: boolean
  }>,
): string[] {
  if (!DOCKER_NAME.test(input.volume)) throw new TypeError("TASK_WORLD_WORKSPACE_NAME_INVALID")
  if (!/^\/[a-z0-9/_-]{1,63}$/u.test(input.target) || input.target.includes("//"))
    throw new TypeError("TASK_WORLD_WORKSPACE_TARGET_INVALID")
  if (!Number.isSafeInteger(input.workingSetBytes) || input.workingSetBytes < 64 * 1024 * 1024)
    throw new TypeError("TASK_WORLD_WORKSPACE_MEMORY_INVALID")
  const memory = String(TASK_WORLD_WORKSPACE_MOUNT.bytes + input.workingSetBytes)
  return [
    "--mount",
    volumeMount(input.volume, input.target, input.readOnly === true),
    "--memory",
    memory,
    "--memory-swap",
    memory,
  ]
}

export type TaskWorldWorkspaceUsage = Readonly<{ pages: number; entries: number }>
export type TaskWorldWorkspaceStage = keyof typeof TASK_WORLD_WORKSPACE_LIMITS
export type TaskWorldWorkspaceQuotaJudgment =
  | Readonly<{ kind: "within_limit"; usage: TaskWorldWorkspaceUsage }>
  | Readonly<{
      kind: "workspace_quota_exceeded"
      usage: TaskWorldWorkspaceUsage
      exceeded: readonly ("pages" | "entries")[]
    }>
  /**
   * `mount_mismatch`: the counters are not this mount's (another volume, another page size or
   * malformed output), a lasting condition. `measurement_failed`: no counters were read.
   */
  | Readonly<{ kind: "unavailable"; cause: "mount_mismatch" | "measurement_failed" }>

const MOUNT_MISMATCH = { kind: "unavailable", cause: "mount_mismatch" } as const

/**
 * Judges the statfs program's output against a stage's limits. Anything other than counters of
 * this exact mount (page size, block and inode totals) is `unavailable`: the volume is not the one
 * created, or the host's page size differs from the measured one, and no usage can be inferred.
 */
export function judgeTaskWorldWorkspaceStatfs(
  stage: TaskWorldWorkspaceStage,
  output: unknown,
): TaskWorldWorkspaceQuotaJudgment {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return MOUNT_MISMATCH
  const keys = Object.keys(output).sort()
  if (keys.join(",") !== "bfree,blocks,bsize,ffree,files") return MOUNT_MISMATCH
  const value = output as Record<string, unknown>
  const counter = (key: string): number =>
    Number.isSafeInteger(value[key]) && (value[key] as number) >= 0 ? (value[key] as number) : -1
  const [bsize, blocks, bfree, files, ffree] = ["bsize", "blocks", "bfree", "files", "ffree"].map(
    counter,
  ) as [number, number, number, number, number]
  const { bytes, inodes } = TASK_WORLD_WORKSPACE_MOUNT
  if (
    bsize !== TASK_WORLD_WORKSPACE_PAGE_BYTES ||
    blocks !== bytes / TASK_WORLD_WORKSPACE_PAGE_BYTES ||
    files !== inodes ||
    bfree < 0 ||
    ffree < 0 ||
    bfree > blocks ||
    ffree >= files
  )
    return MOUNT_MISMATCH
  const usage = { pages: blocks - bfree, entries: files - ffree - 1 }
  const limits = TASK_WORLD_WORKSPACE_LIMITS[stage]
  const exceeded = (["pages", "entries"] as const).filter((unit) => usage[unit] > limits[unit])
  return exceeded.length === 0
    ? { kind: "within_limit", usage }
    : { kind: "workspace_quota_exceeded", usage, exceeded }
}

export type TaskWorldWorkspaceRosterRefusal =
  | "path_unsupported"
  | "git_alias"
  | "path_collision"
  | "file_directory_conflict"
  | "size_invalid"
  | "initial_quota_exceeded"

export type TaskWorldWorkspaceRoster = Readonly<{
  /** Every ancestor directory of a file, parents before children. */
  directories: readonly string[]
  /** The files in path order. */
  files: readonly TaskWorldObservedFile[]
  usage: TaskWorldWorkspaceUsage
  bytes: number
}>

/**
 * Checks a roster of regular files, as the workspace reader describes one (it admits no link,
 * device or `.git` alias), against the initial limits before any Docker call: the files and their
 * directories at most 5,000 entries (2 directories and 4,999 files already exceed it), their bytes
 * at most 64 MiB and at most 16,384 pages, each
 * path a supported task-world path with no segment that may name `.git` under the collision key,
 * and no two paths that one host file system could alias.
 * The post-seed `statfs` stays the authority; this refusal only avoids starting a doomed seed.
 */
export function checkTaskWorldWorkspaceRoster(
  files: readonly TaskWorldObservedFile[],
):
  | Readonly<{ kind: "accepted"; roster: TaskWorldWorkspaceRoster }>
  | Readonly<{ kind: "refused"; reason: TaskWorldWorkspaceRosterRefusal }> {
  const directories = new Set<string>()
  const fileKeys = new Set<string>()
  const aliases = new Map<string, string>()
  const limits = TASK_WORLD_WORKSPACE_LIMITS.initial
  let bytes = 0
  let pages = 0
  if (files.length > limits.entries) return { kind: "refused", reason: "initial_quota_exceeded" }
  for (const file of files) {
    if (!isWorkspaceEntryPath(file.path)) return { kind: "refused", reason: "path_unsupported" }
    if (isGitAlias(file.path)) return { kind: "refused", reason: "git_alias" }
    if (!Number.isSafeInteger(file.size_bytes) || file.size_bytes < 0)
      return { kind: "refused", reason: "size_invalid" }
    const segments = file.path.split("/")
    for (let index = 1; index <= segments.length; index += 1) {
      const path = segments.slice(0, index).join("/")
      const key = taskWorldWorkspaceAliasKey(path)
      const known = aliases.get(key)
      if (known !== undefined && known !== path)
        return { kind: "refused", reason: "path_collision" }
      aliases.set(key, path)
      if (index < segments.length) directories.add(key)
    }
    const key = taskWorldWorkspaceAliasKey(file.path)
    if (fileKeys.has(key)) return { kind: "refused", reason: "path_collision" }
    fileKeys.add(key)
    bytes += file.size_bytes
    pages += Math.ceil(file.size_bytes / TASK_WORLD_WORKSPACE_PAGE_BYTES)
  }
  for (const key of fileKeys)
    if (directories.has(key)) return { kind: "refused", reason: "file_directory_conflict" }
  const usage = { pages, entries: files.length + directories.size }
  if (
    usage.entries > limits.entries ||
    usage.pages > limits.pages ||
    bytes > limits.pages * TASK_WORLD_WORKSPACE_PAGE_BYTES
  )
    return { kind: "refused", reason: "initial_quota_exceeded" }
  return {
    kind: "accepted",
    roster: {
      directories: [...directories].map((key) => aliases.get(key) as string).sort(compareText),
      files: [...files].sort((left, right) => compareText(left.path, right.path)),
      usage,
      bytes,
    },
  }
}

/** A supported task-world path whose segments also fit NAME_MAX (255 bytes) on both sides. */
export function isWorkspaceEntryPath(path: string): boolean {
  return (
    isSupportedTaskWorldPath(path) &&
    path.split("/").every((segment) => Buffer.byteLength(segment) <= 255)
  )
}

/** Whether any segment may name `.git` on a target file system, under the collision key. */
export function isGitAlias(path: string): boolean {
  return path.split("/").some((segment) => taskWorldWorkspaceCollisionKey(segment) === ".git")
}

/** The key under which a host file system that folds case or normalization may alias a path. */
export function taskWorldWorkspaceAliasKey(path: string): string {
  return path.split("/").map(taskWorldWorkspaceCollisionKey).join("/")
}

/** Whole pages of a byte limit that is a page multiple, as the policy's limits are. */
function pages(bytes: number): number {
  if (bytes % TASK_WORLD_WORKSPACE_PAGE_BYTES !== 0)
    throw new TypeError("TASK_WORLD_WORKSPACE_LIMIT_NOT_PAGE_ALIGNED")
  return bytes / TASK_WORLD_WORKSPACE_PAGE_BYTES
}

function assertNames(names: TaskWorldWorkspaceNames): void {
  if (!DOCKER_NAME.test(names.volume) || !DOCKER_NAME.test(names.holder))
    throw new TypeError("TASK_WORLD_WORKSPACE_NAME_INVALID")
  labelArgs(names.labels)
}

function labelArgs(labels: Readonly<Record<string, string>>): string[] {
  const entries = Object.entries(labels).sort(([left], [right]) => compareText(left, right))
  if (entries.length === 0) throw new TypeError("TASK_WORLD_WORKSPACE_LABELS_REQUIRED")
  return entries.flatMap(([key, value]) => {
    if (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value))
      throw new TypeError("TASK_WORLD_WORKSPACE_LABEL_INVALID")
    return ["--label", `${key}=${value}`]
  })
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
