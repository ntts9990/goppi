import type { BigIntStats } from "node:fs"
import { lstat, readlink } from "node:fs/promises"
import { basename, isAbsolute, parse, resolve, sep } from "node:path"

import { ProjectError } from "./errors.js"

const MAX_SYMLINK_HOPS = 40

export type PathBoundaryStats = Pick<BigIntStats, "dev" | "ino" | "mode" | "uid" | "gid"> &
  Readonly<{
    isDirectory: () => boolean
    isSymbolicLink: () => boolean
  }>

export type PathBoundaryFilesystem = Readonly<{
  lstat: (path: string) => Promise<PathBoundaryStats>
  readlink: (path: string) => Promise<string>
}>

export type PathBoundaryIdentity = Readonly<{
  uid: bigint
  gids: ReadonlySet<bigint>
}>

export type PathBoundaryProcess = Readonly<{
  geteuid?: () => number
  getuid?: () => number
  getegid?: () => number
  getgid?: () => number
  getgroups?: () => number[]
}>

type ResolvedComponent = Readonly<{ path: string; namespaceMutable: boolean }>
type QueueEntry =
  | Readonly<{ kind: "component"; value: string }>
  | Readonly<{ kind: "target_end"; identity: string }>

const nodeFilesystem: PathBoundaryFilesystem = {
  lstat: async (path) => lstat(path, { bigint: true }),
  readlink,
}

/**
 * Rejects a symlink below a process-mutable namespace and returns the one lexical absolute path
 * that every caller must subsequently use. This is not an OS sandbox: Node lacks openat-style
 * directory anchoring, so a same-user process can still race pathname operations after the check.
 */
export async function rejectMutableAncestorSymlinks(path: string): Promise<string> {
  return walkProjectPathBoundary(
    path,
    nodeFilesystem,
    pathBoundaryIdentityForProcess(process),
    process.cwd(),
  )
}

/** Module-only seam for deterministic component-walker tests; not exported by the package root. */
export async function walkProjectPathBoundary(
  path: string,
  filesystem: PathBoundaryFilesystem,
  identity: PathBoundaryIdentity,
  cwd: string,
): Promise<string> {
  const normalized = resolve(cwd, path)
  const rootPath = parse(normalized).root
  const rootStats = await boundaryLstat(filesystem, rootPath, "project_root")
  if (!rootStats.isDirectory()) {
    throw new ProjectError("PATH_INVALID", { artifact: "project_root" })
  }
  const root: ResolvedComponent = {
    path: rootPath,
    namespaceMutable: processCanModifyDirectoryForIdentity(rootStats, identity),
  }
  let resolved: ResolvedComponent[] = [root]
  let missingDepth = 0
  let hops = 0
  const activeLinks = new Set<string>()
  const queue: QueueEntry[] = components(normalized.slice(rootPath.length)).map((value) => ({
    kind: "component",
    value,
  }))

  while (queue.length > 0) {
    const entry = queue.shift()
    if (entry === undefined) break
    if (entry.kind === "target_end") {
      activeLinks.delete(entry.identity)
      continue
    }
    const component = entry.value
    if (component === "" || component === ".") continue
    if (component === "..") {
      if (missingDepth > 0) missingDepth -= 1
      else if (resolved.length > 1) resolved.pop()
      continue
    }
    if (missingDepth > 0) {
      missingDepth += 1
      continue
    }

    const parent = resolved.at(-1)
    if (parent === undefined) throw new ProjectError("PATH_INVALID", { artifact: component })
    const candidate = resolve(parent.path, component)
    let stats: PathBoundaryStats
    try {
      stats = await filesystem.lstat(candidate)
    } catch (cause) {
      if (isMissing(cause)) {
        missingDepth = 1
        continue
      }
      throw invalidPath(component, cause)
    }

    if (stats.isSymbolicLink()) {
      if (parent.namespaceMutable) {
        throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact: basename(candidate) })
      }
      hops += 1
      if (hops > MAX_SYMLINK_HOPS) throw rejectedLink(candidate)
      const linkIdentity = `${stats.dev}:${stats.ino}`
      if (activeLinks.has(linkIdentity)) throw rejectedLink(candidate)

      let target: string
      let verified: PathBoundaryStats
      try {
        target = await filesystem.readlink(candidate)
        verified = await filesystem.lstat(candidate)
      } catch (cause) {
        if (isMissing(cause)) throw rejectedLink(candidate, cause)
        throw invalidPath(component, cause)
      }
      if (target.length === 0) throw invalidPath(component)
      if (!verified.isSymbolicLink() || stats.dev !== verified.dev || stats.ino !== verified.ino) {
        throw rejectedLink(candidate)
      }

      activeLinks.add(linkIdentity)
      if (isAbsolute(target)) resolved = [root]
      queue.unshift(
        ...components(target).map<QueueEntry>((value) => ({ kind: "component", value })),
        { kind: "target_end", identity: linkIdentity },
      )
      continue
    }
    if (!stats.isDirectory()) {
      throw new ProjectError("PATH_INVALID", { artifact: basename(candidate) })
    }
    resolved.push({
      path: candidate,
      namespaceMutable:
        parent.namespaceMutable || processCanModifyDirectoryForIdentity(stats, identity),
    })
  }

  return normalized
}

/** Module-only predicate seam; the production wrapper supplies the current effective identity. */
export function processCanModifyDirectoryForIdentity(
  stats: Pick<PathBoundaryStats, "uid" | "gid" | "mode">,
  identity: PathBoundaryIdentity,
): boolean {
  const mask = stats.uid === identity.uid ? 0o300n : identity.gids.has(stats.gid) ? 0o030n : 0o003n
  return (stats.mode & mask) === mask
}

/** Module-only effective-identity seam; not exported by the package root. */
export function pathBoundaryIdentityForProcess(runtime: PathBoundaryProcess): PathBoundaryIdentity {
  const uid = runtime.geteuid?.() ?? runtime.getuid?.() ?? -1
  const primaryGid = runtime.getegid?.() ?? runtime.getgid?.() ?? -1
  return {
    uid: BigInt(uid),
    gids: new Set([primaryGid, ...(runtime.getgroups?.() ?? [])].map(BigInt)),
  }
}

function components(path: string): string[] {
  return path.split(sep).filter((component) => component.length > 0)
}

async function boundaryLstat(
  filesystem: PathBoundaryFilesystem,
  path: string,
  artifact: string,
): Promise<PathBoundaryStats> {
  try {
    return await filesystem.lstat(path)
  } catch (cause) {
    throw invalidPath(artifact, cause)
  }
}

function rejectedLink(path: string, cause?: unknown): ProjectError {
  return new ProjectError("PATH_SYMLINK_REJECTED", { artifact: basename(path) }, { cause })
}

function invalidPath(artifact: string, cause?: unknown): ProjectError {
  return new ProjectError("PATH_INVALID", { artifact }, { cause })
}

function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}
