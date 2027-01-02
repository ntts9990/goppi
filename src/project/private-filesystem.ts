import { type BigIntStats, constants, linkSync } from "node:fs"
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { ProjectError } from "./errors.js"
import { openNonBlockingNoFollow, readFileAtMost } from "./file-descriptors.js"
import { rejectMutableAncestorSymlinks } from "./project-path-boundary.js"

export const PRIVATE_DIRECTORY_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600
export type ParentDirectoryPolicy = "ensure" | "require_existing"
/** Transient ownership identity: keep exact stat values until the final comparison. */
export type PrivateEntryIdentity = Readonly<{ dev: bigint; ino: bigint }>

/** Reserve a fresh private directory outside the source project for a portable exchange. */
export async function reserveFreshPrivateExchangeDirectory(
  projectRoot: string,
  outputRoot: string,
): Promise<string> {
  const target = await freshOutputOutsideProject(projectRoot, outputRoot)
  await mkdir(target, { mode: PRIVATE_DIRECTORY_MODE })
  // A path chmod would follow a symbolic link swapped in after mkdir; the mode is set through the
  // created directory's own no-follow handle instead.
  const directory = await open(
    target,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    const created = await directory.stat({ bigint: true })
    const current = await lstat(target, { bigint: true })
    const owner = process.geteuid?.()
    if (
      !created.isDirectory() ||
      created.dev !== current.dev ||
      created.ino !== current.ino ||
      (owner !== undefined && created.uid !== BigInt(owner))
    )
      throw new Error("exchange output identity changed")
    await directory.chmod(PRIVATE_DIRECTORY_MODE)
  } finally {
    await directory.close()
  }
  await syncDirectory(dirname(target))
  return target
}

/**
 * The canonical path of a fresh entry, file or directory, whose parent chain does not reach the
 * source project. Containment compares directory identities as well as path strings, so another
 * name for the project root itself, such as a macOS firmlink alias (`/System/Volumes/Data/...`)
 * that `realpath` leaves distinct, is still inside it.
 */
export async function freshOutputOutsideProject(
  projectRoot: string,
  outputPath: string,
): Promise<string> {
  if (!isAbsolute(outputPath) || resolve(outputPath) !== outputPath)
    throw new Error("exchange output must be normalized and absolute")
  const source = await realpath(projectRoot)
  const parent = await realpath(dirname(outputPath))
  const target = join(parent, basename(outputPath))
  if (pathContains(source, target) || pathContains(target, source))
    throw new Error("unsafe exchange output containment")
  const project = await stat(source, { bigint: true })
  for (let ancestor = parent; ; ancestor = dirname(ancestor)) {
    const entry = await stat(ancestor, { bigint: true })
    if (entry.dev === project.dev && entry.ino === project.ino)
      throw new Error("unsafe exchange output containment")
    if (dirname(ancestor) === ancestor) break
  }
  try {
    await lstat(target)
    throw new Error("exchange output exists")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
  }
  return target
}

function pathContains(root: string, candidate: string): boolean {
  const nested = relative(root, candidate)
  return nested === "" || (nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested))
}

type ActivePrivateFilePublication = {
  readonly target: string
  readonly completion: Promise<void>
  identity?: PrivateEntryIdentity
}

const activePrivateFilePublications = new Map<string, ActivePrivateFilePublication>()
/**
 * The scan's work is bounded by the two ceilings below; each carries its own note on whether
 * it is a verdict about the directory or a statement about this moment. This wall-clock stop
 * is a backstop for a host that has stopped making progress, independent of the work ceilings,
 * and the only bound on how many ordinary entries one walk passes.
 *
 * A busy host can exhaust elapsed time before the scan visits any directory entry. That says
 * nothing about path safety, so elapsed-time exhaustion uses the budget code rather than
 * PATH_INVALID. The deadline allows scheduling delays without permitting an indefinite scan,
 * and it is also the only bound on a wait for this process's own publications.
 */
const PUBLICATION_SCAN_STOP_MS = 30_000
const PUBLICATION_SCAN_MAX_PASSES = 128
const PUBLICATION_SCAN_MAX_DEEP_INSPECTIONS = 256
/**
 * Entries one directory read takes into memory. The walk streams, so this stays fixed however many
 * entries the directory holds. With Node's default of 32, a walk of 20,000 files on macOS took 3 to
 * 4 times as long.
 */
const PUBLICATION_SCAN_READ_ENTRIES = 256
const EXTERNAL_PUBLICATION_SETTLE_DELAY_MS = 1

export type PrivateFilePublicationScanCounters = {
  passes: number
  entryVisits: number
  deepInspections: number
  deadlineChecks: number
}

export type PrivateFilePublicationScanObservation = Readonly<{
  readonly target: string
  readonly temporary: string
  readonly identity: PrivateEntryIdentity
  readonly phase: "before_link" | "after_link"
}>

export type PrivateFilePublicationScanOptions = Readonly<{
  readonly monotonicNow?: () => number
  readonly counters?: PrivateFilePublicationScanCounters
  readonly observer_validated_external_temp?: (
    observation: PrivateFilePublicationScanObservation,
  ) => void | Promise<void>
}>

type PrivateFilePublicationScanBudget = {
  readonly startedAt: number
  readonly stopAt: number
  readonly monotonicNow: () => number
  readonly counters: PrivateFilePublicationScanCounters
  readonly observerValidatedExternalTemp:
    | ((observation: PrivateFilePublicationScanObservation) => void | Promise<void>)
    | undefined
  passes: number
  /** Distinct temporary names, for the life of the scan. Re-seeing one costs nothing. */
  deepInspectionNames: Set<string>
  /** Set by the pass that saw a second link unresolved, cleared when the next begins. */
  unresolvedLink: boolean
  /** Only a publication, which already holds the right to write here, removes dead residue. */
  readonly removeResidue: boolean
}

/**
 * What a private writer killed while it held a temporary of this naming scheme leaves, once the
 * PID in the name names no process on this host (`kill(pid, 0)` fails with ESRCH). Its private
 * temporary is in one of two shapes:
 *
 * - `pre_link`: the temporary at one link. It is its inode's only name, so its writer never
 *   published it: `publishPrivateFileNoReplace` was killed before its link or after a link that
 *   met an existing target, or `atomicReplaceCanonicalJson` before its rename. A target may stand
 *   beside it or not; the temporary is not a record, and removing it removes no target.
 * - `completed`: the temporary at two links, its target the same inode at two links: killed between
 *   the link and the unlink. The bytes were fsynced before the link, so the target is a complete
 *   record and the temporary only a second name for it.
 *
 * A publication removes either one before it publishes: it re-verifies the temporary through a
 * retained descriptor (and, for `completed`, that the target still names it), unlinks the
 * temporary's name, confirms the descriptor lost exactly that link and fsyncs the directory. It
 * never unlinks a target. When another publication removed the same temporary first, it reads the
 * directory again instead of refusing. Every other scan only reads, so it reports these instead
 * of mutating: a `pre_link` temporary is not a record, and a `completed` target is readable at its
 * two links, for that identity only. Anything else a dead writer left -- a link elsewhere, a third
 * link, a mode or owner that is not private -- stays PATH_INVALID, and a PID that names a process
 * (reused or not), or whose probe fails otherwise, is a writer to wait for.
 *
 * This rests on two premises. PIDs are judged in this host's PID namespace, so a directory that
 * another host or PID namespace writes into (a shared network filesystem, a bind mount a container
 * writes) is outside it: there a live writer's temporary could look dead. And no one unlinks a
 * published target alone: one unlinked by hand while a `completed` temporary held it leaves that
 * temporary at one link, which reads as `pre_link`. A rename that replaces such a target leaves
 * the same, harmlessly: the temporary then holds only the bytes the rename replaced.
 */
export type PrivateFilePublicationResidue = Readonly<{
  readonly temporaryName: string
  readonly targetName: string
  readonly state: "pre_link" | "completed"
  readonly identity: PrivateEntryIdentity
}>

export type AtomicReplaceOptions = Readonly<{
  readonly target: string
  readonly value: unknown
  readonly beforeRename?: () => void | Promise<void>
  readonly parent?: ParentDirectoryPolicy
}>

export type PrivateFilePublicationOptions = Readonly<{
  readonly target: string
  readonly artifact: string
  readonly content: string
  /** Synchronous gate after temp fsync and immediately before the hard-link commit. */
  readonly beforeTargetLink?: () => void
  readonly afterTargetLink?: () => void | Promise<void>
  readonly observerRetainedHandle?: (observation: {
    readonly phase: "before_link" | "after_link" | "after_unlink"
    readonly identity: {
      readonly dev: bigint
      readonly ino: bigint
      readonly uid: number
      readonly mode: number
      readonly isFile: boolean
      readonly nlink: number
    }
  }) => void | Promise<void>
  readonly scan?: PrivateFilePublicationScanOptions
}>

export async function atomicReplaceCanonicalJson(options: AtomicReplaceOptions): Promise<void> {
  const requestedDirectory = dirname(options.target)
  const parentPolicy = options.parent ?? "ensure"
  let temporary: string | undefined
  let temporaryCreated = false
  let releaseActivePublication: (() => void) | undefined
  let parentIdentity: PrivateEntryIdentity | undefined
  try {
    const normalizedDirectory = await rejectMutableAncestorSymlinks(requestedDirectory)
    parentIdentity = await prepareAtomicParent(normalizedDirectory, parentPolicy)
    const directory = await realpath(normalizedDirectory)
    const target = join(directory, basename(options.target))
    temporary = join(directory, `.${basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`)
    await rejectSymbolicLink(target)
    const targetIdentity =
      parentPolicy === "require_existing" ? await privateTargetIdentity(target) : undefined
    const active = registerActivePrivateFilePublication(temporary, target)
    releaseActivePublication = active.release
    const handle = await openExclusiveFile(temporary)
    temporaryCreated = true
    try {
      const identity = await handle.stat({ bigint: true })
      active.publication.identity = { dev: identity.dev, ino: identity.ino }
      await handle.writeFile(`${canonicalJson(options.value)}\n`, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await verifyPrivateRegularFile(temporary, basename(temporary))
    await options.beforeRename?.()
    await prepareAtomicParent(directory, parentPolicy, parentIdentity)
    await rejectSymbolicLink(target)
    if (parentPolicy === "require_existing") await assertSameTargetIdentity(target, targetIdentity)
    await rename(temporary, target)
    await prepareAtomicParent(directory, parentPolicy, parentIdentity)
    await verifyPrivateRegularFile(target, basename(target))
    await syncDirectory(directory)
  } catch (cause) {
    if (temporary !== undefined && temporaryCreated)
      await removeTemporaryFromStableDirectory(temporary, parentPolicy, parentIdentity)
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: basename(options.target) }, { cause })
  } finally {
    releaseActivePublication?.()
  }
}

async function prepareAtomicParent(
  directory: string,
  policy: ParentDirectoryPolicy,
  expected?: PrivateEntryIdentity,
): Promise<PrivateEntryIdentity | undefined> {
  if (policy === "ensure") {
    await ensureAbsoluteDirectory(directory)
    return undefined
  }
  const normalizedDirectory = await rejectMutableAncestorSymlinks(directory)
  const canonical = await realpath(normalizedDirectory)
  const actual = await verifyPrivateDirectory(canonical, basename(canonical))
  if (expected !== undefined && (actual.dev !== expected.dev || actual.ino !== expected.ino))
    throw new ProjectError("PATH_INVALID", { artifact: basename(directory) })
  return actual
}

async function privateTargetIdentity(target: string): Promise<PrivateEntryIdentity | undefined> {
  let before: BigIntStats
  try {
    before = await lstat(target, { bigint: true })
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
  await verifyPrivateRegularFile(target, basename(target))
  const after = await lstat(target, { bigint: true })
  if (before.dev !== after.dev || before.ino !== after.ino)
    throw new ProjectError("PATH_INVALID", { artifact: basename(target) })
  return { dev: after.dev, ino: after.ino }
}

async function assertSameTargetIdentity(
  target: string,
  expected: PrivateEntryIdentity | undefined,
): Promise<void> {
  const current = await privateTargetIdentity(target)
  if (
    (expected === undefined) !== (current === undefined) ||
    (expected !== undefined &&
      current !== undefined &&
      (expected.dev !== current.dev || expected.ino !== current.ino))
  )
    throw new ProjectError("PATH_INVALID", { artifact: basename(target) })
}

export async function canonicalProjectRoot(root: string): Promise<string> {
  if (root.length === 0) throw new ProjectError("PATH_INVALID", { artifact: "project_root" })
  const normalizedRoot = await rejectMutableAncestorSymlinks(root)
  let handle: FileHandle | undefined
  try {
    handle = await open(
      normalizedRoot,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    const opened = await handle.stat({ bigint: true })
    if (!opened.isDirectory()) {
      throw new ProjectError("PATH_INVALID", { artifact: "project_root" })
    }
    const canonical = await realpath(normalizedRoot)
    const current = await lstat(normalizedRoot, { bigint: true })
    const canonicalStats = await lstat(canonical, { bigint: true })
    if (
      current.isSymbolicLink() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      opened.dev !== canonicalStats.dev ||
      opened.ino !== canonicalStats.ino
    ) {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact: "project_root" })
    }
    return canonical
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (isSymbolicLinkError(cause) || (await isSymbolicLinkPath(normalizedRoot))) {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact: "project_root" }, { cause })
    }
    throw new ProjectError("PATH_INVALID", { artifact: "project_root" }, { cause })
  } finally {
    await handle?.close()
  }
}

/**
 * Walks from an account-owned base directory down `segments` and returns the leaf path. The base
 * and every segment must be a directory, not a symbolic link, owned by the effective user and not
 * writable by its group or others; the leaf must be exactly private. With `create`, each missing
 * segment is made private, and every segment's parent is synced, an existing one too, since an
 * earlier walk may have created it and stopped before its sync. Without `create`, a missing segment
 * returns undefined and nothing is created or synced. Errors name the offending segment, or
 * `account_home` for the base. Like the other pathname checks here, this cannot exclude a
 * same-user race after the check.
 */
export async function walkOwnedDirectoryChain(
  base: string,
  segments: readonly string[],
  create: boolean,
): Promise<string | undefined> {
  let current = await canonicalProjectRoot(base)
  await verifyOwnedDirectory(current, "account_home", false)
  for (const [index, segment] of segments.entries()) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.includes(sep))
      throw new ProjectError("PATH_INVALID", { artifact: "directory_segment" })
    const parent = current
    current = join(parent, segment)
    try {
      await lstat(current)
    } catch (cause) {
      if (!isMissing(cause))
        throw new ProjectError("PATH_INVALID", { artifact: segment }, { cause })
      if (!create) return undefined
      try {
        await mkdir(current, { mode: PRIVATE_DIRECTORY_MODE })
      } catch (mkdirCause) {
        if (!isExisting(mkdirCause)) throw mkdirCause
      }
    }
    if (create) await syncDirectory(parent)
    await verifyOwnedDirectory(current, segment, index === segments.length - 1)
  }
  if (segments.length > 0) await verifyPrivateDirectory(current, basename(current))
  return current
}

async function verifyOwnedDirectory(path: string, artifact: string, leaf: boolean): Promise<void> {
  let stats: BigIntStats
  try {
    stats = await lstat(path, { bigint: true })
  } catch (cause) {
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  }
  if (stats.isSymbolicLink()) throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
  if (
    !stats.isDirectory() ||
    !isCurrentEffectiveUser(stats.uid) ||
    (stats.mode & 0o022n) !== 0n ||
    (leaf && (stats.mode & 0o777n) !== BigInt(PRIVATE_DIRECTORY_MODE))
  )
    throw new ProjectError("PATH_INVALID", { artifact })
}

export async function ensureAbsoluteDirectory(directory: string): Promise<void> {
  const normalizedDirectory = await rejectMutableAncestorSymlinks(directory)
  const missing: string[] = []
  let current = normalizedDirectory
  while (true) {
    try {
      const stats = await lstat(current)
      if (stats.isSymbolicLink()) {
        throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact: basename(current) })
      }
      if (!stats.isDirectory()) {
        throw new ProjectError("PATH_INVALID", { artifact: basename(current) })
      }
      break
    } catch (cause) {
      if (cause instanceof ProjectError) throw cause
      if (!isMissing(cause)) throw cause
      missing.push(basename(current))
      const parent = dirname(current)
      if (parent === current) throw cause
      current = parent
    }
  }
  // The last existing edge may be a previous interrupted mkdir publication.
  await syncDirectory(dirname(current))
  for (const segment of missing.reverse()) {
    current = join(current, segment)
    try {
      await mkdir(current, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }
    await verifyPrivateDirectory(current, segment)
    await syncDirectory(dirname(current))
  }
  await rejectMutableAncestorSymlinks(normalizedDirectory)
}

export async function rejectSymbolicLink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact: basename(path) })
    }
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (!isMissing(cause)) throw cause
  }
}

export async function enforcePrivateRegularFile(path: string, artifact: string): Promise<void> {
  await verifyPrivateRegularFile(path, artifact)
}

export async function verifyPrivateRegularFile(
  path: string,
  artifact: string,
): Promise<PrivateEntryIdentity> {
  return withCanonicalEntryHandle(path, artifact, "file", PRIVATE_FILE_MODE)
}

/**
 * Read-only: never mutates the directory. Returns the dead writers' residue the final pass
 * looked past (see `PrivateFilePublicationResidue`); a reader of a `completed` target accepts its
 * second link for that identity only.
 */
export async function assertNoOrphanPrivateFilePublication(
  target: string,
  artifact: string,
  options: PrivateFilePublicationScanOptions = {},
): Promise<readonly PrivateFilePublicationResidue[]> {
  return assertNoOrphanPrivateFilePublicationWithinBudget(
    target,
    artifact,
    createPrivateFilePublicationScanBudget(options, false),
  )
}

async function assertNoOrphanPrivateFilePublicationWithinBudget(
  target: string,
  artifact: string,
  budget: PrivateFilePublicationScanBudget,
): Promise<readonly PrivateFilePublicationResidue[]> {
  const directory = dirname(target)
  await rejectSymbolicLink(target)
  await verifyPrivatePublicationDirectory(directory, artifact)
  while (true) {
    try {
      admitPublicationScanPass(budget, artifact)
      await verifyPrivatePublicationDirectory(directory, artifact)
      const activeAtPassStart = new Map(activePrivateFilePublications)
      const publicationsToAwait = new Set<Promise<void>>()
      const residue: PrivateFilePublicationResidue[] = []
      const liveExternalTargets: Array<
        Readonly<{ targetName: string; identity: PrivateEntryIdentity }>
      > = []
      let externalPublicationObserved = false
      let unsafePublicationObserved = false
      const stream = await opendir(directory, { bufferSize: PUBLICATION_SCAN_READ_ENTRIES })
      try {
        while (true) {
          admitPublicationScanEntryVisit(budget, artifact)
          const entry = await stream.read()
          if (entry === null) break
          if (!isReservedPrivateFilePublicationTemporary(entry.name)) continue
          const parsed = parsePrivateFilePublicationTemporary(entry.name)
          if (parsed === undefined) throw new ProjectError("PATH_INVALID", { artifact })
          const temporary = join(directory, entry.name)
          const active =
            activeAtPassStart.get(temporary) ?? activePrivateFilePublications.get(temporary)
          if (active === undefined) admitPublicationScanDeepInspection(budget, artifact, entry.name)
          else assertPublicationScanStop(budget, artifact)

          let temporaryStats: BigIntStats
          try {
            temporaryStats = await lstat(temporary, { bigint: true })
          } catch (cause) {
            if (isMissing(cause)) {
              externalPublicationObserved = true
              continue
            }
            throw cause
          }
          if (!isPrivatePublicationTemporary(temporaryStats)) {
            if (!(await pathStillNamesIdentity(temporary, temporaryStats))) {
              externalPublicationObserved = true
              continue
            }
            unsafePublicationObserved = true
            continue
          }
          if (active !== undefined) {
            if (
              active.identity !== undefined &&
              (temporaryStats.dev !== active.identity.dev ||
                temporaryStats.ino !== active.identity.ino)
            ) {
              unsafePublicationObserved = true
              continue
            }
            publicationsToAwait.add(active.completion)
            continue
          }
          if (!isLiveProcess(parsed.pid)) {
            if (!(await pathStillNamesIdentity(temporary, temporaryStats))) {
              externalPublicationObserved = true
              continue
            }
            const state = await deadPublicationResidueState(
              directory,
              parsed.targetName,
              temporaryStats,
            )
            if (state === undefined) {
              // Another publication may have removed this temporary since its lstat, dropping
              // its target to one link; then the next pass reads the directory again.
              if (await pathStillNamesIdentity(temporary, temporaryStats))
                unsafePublicationObserved = true
              else externalPublicationObserved = true
            } else if (!budget.removeResidue) {
              residue.push({
                temporaryName: entry.name,
                targetName: parsed.targetName,
                state,
                identity: { dev: temporaryStats.dev, ino: temporaryStats.ino },
              })
            } else if (
              !(await removeDeadPublicationResidue(
                directory,
                parsed.targetName,
                temporary,
                temporaryStats,
                state,
                artifact,
                budget,
              ))
            ) {
              externalPublicationObserved = true
            }
            continue
          }
          if (temporaryStats.nlink === 1n) {
            if (!(await pathStillNamesIdentity(temporary, temporaryStats))) {
              externalPublicationObserved = true
              continue
            }
            liveExternalTargets.push({
              targetName: parsed.targetName,
              identity: { dev: temporaryStats.dev, ino: temporaryStats.ino },
            })
          } else {
            const linkedToTarget = await isCompletedPublicationTargetPair(
              directory,
              parsed.targetName,
              temporaryStats,
            )
            if (!(await pathStillNamesIdentity(temporary, temporaryStats))) {
              externalPublicationObserved = true
              continue
            }
            // A live writer between linkSync and unlink holds its temporary and its own target on
            // one inode at two links; outlasting the scan passes there is a slow completion, not
            // residue. A two-link temporary whose other link is not its target stays unresolved.
            if (linkedToTarget) {
              liveExternalTargets.push({
                targetName: parsed.targetName,
                identity: { dev: temporaryStats.dev, ino: temporaryStats.ino },
              })
            } else {
              budget.unresolvedLink = true
            }
          }
          await budget.observerValidatedExternalTemp?.({
            target: join(directory, parsed.targetName),
            temporary,
            identity: { dev: temporaryStats.dev, ino: temporaryStats.ino },
            phase: temporaryStats.nlink === 1n ? "before_link" : "after_link",
          })
          externalPublicationObserved = true
        }
      } finally {
        await stream.close()
      }

      try {
        const stats = await lstat(target, { bigint: true })
        if (!stats.isFile() || stats.nlink !== 1n) {
          const active = activePublicationForTargetIdentity(
            target,
            stats,
            activeAtPassStart.values(),
          )
          if (active !== undefined) {
            publicationsToAwait.add(active.completion)
          } else if (
            stats.isFile() &&
            stats.nlink === 2n &&
            residue.some(
              ({ state, targetName, identity }) =>
                state === "completed" &&
                targetName === basename(target) &&
                identity.dev === stats.dev &&
                identity.ino === stats.ino,
            )
          ) {
            // A dead writer's completed publication: the second link is its temporary.
          } else if (
            stats.isFile() &&
            stats.nlink === 2n &&
            liveExternalTargets.some(
              ({ targetName, identity }) =>
                targetName === basename(target) &&
                identity.dev === stats.dev &&
                identity.ino === stats.ino,
            )
          ) {
            // A live writer's publication of this target: the second link is its temporary, so
            // outlasting the settling passes exhausts patience rather than judging residue.
            externalPublicationObserved = true
          } else if (stats.isFile() && stats.nlink === 2n) {
            // The link may have linearized after this directory pass began, or a second link
            // stands outside any live publication temporary.
            // A bounded retry distinguishes that live transition from durable residue.
            budget.unresolvedLink = true
            externalPublicationObserved = true
          } else {
            unsafePublicationObserved = true
          }
        }
      } catch (cause) {
        if (!isMissing(cause)) throw cause
      }

      if (unsafePublicationObserved) throw new ProjectError("PATH_INVALID", { artifact })
      if (publicationsToAwait.size === 0 && !externalPublicationObserved) return residue
      // The pass ceiling is patience for publications only the directory can report. A pass
      // that saw one, or a second link nobody here holds, is charged even when it also waits
      // on this process's own; a pass that saw only this process's own is given back.
      if (externalPublicationObserved) admitPublicationScanWait(budget, artifact)
      else budget.passes -= 1
      if (publicationsToAwait.size > 0) {
        await awaitOwnPublications(publicationsToAwait, budget, artifact)
      } else {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, EXTERNAL_PUBLICATION_SETTLE_DELAY_MS),
        )
      }
    } catch (cause) {
      if (cause instanceof ProjectError) throw cause
      throw new ProjectError("PATH_INVALID", { artifact }, { cause })
    }
  }
}

/**
 * Waits for publications this process is making itself. Their completion is known exactly, so
 * the scan waits for it instead of polling the directory. Neither ceiling is charged for them:
 * both are for other processes' publications, which only the directory can report. The stop
 * still bounds the wait, and reaching it is the elapsed budget.
 *
 * No two waits form a loop. Only a registered publication is waited on, and a publication
 * registers once its own first scan has returned. The one scan it can run while registered
 * starts after it has removed a temporary whose bytes reached no target, and no pass sees it
 * after that. So if publication A's scan waits on B while A is itself waited on, A's scan
 * began after A removed its temporary and B was seen before B removed its own: A removed
 * first. Each wait in a chain leads to a later removal, so the chain never returns to where it
 * began. Two waits lie outside that premise and end a chain instead, because the publication
 * waited on never scans again: `atomicReplaceCanonicalJson` registers without any scan, and the
 * target branch waits only on a publication that has already linked. A scan added to
 * `atomicReplaceCanonicalJson` after it registers would meet its own temporary and wait on
 * itself until the stop. A caller's callback (`beforeRename`, `afterTargetLink`, the
 * observers) is outside this order too; one that waits on a scan of its own directory does
 * close a loop, and the stop ends it.
 */
async function awaitOwnPublications(
  publications: ReadonlySet<Promise<void>>,
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): Promise<void> {
  const remaining = assertPublicationScanStop(budget, artifact)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const settled = await Promise.race([
      Promise.allSettled(publications).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining)
      }),
    ])
    if (!settled) throw publicationScanBudgetExhausted(budget, artifact, "elapsed")
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** @deprecated Use assertNoOrphanPrivateFilePublication. This function never repairs. */
export async function recoverInterruptedPrivateFilePublication(
  target: string,
  artifact: string,
): Promise<false> {
  await assertNoOrphanPrivateFilePublication(target, artifact)
  return false
}

/**
 * Publishes a private file with portable no-replace semantics. Only this live
 * operation's retained descriptor is trusted to authorize cleanup of its own temporary;
 * its scans also remove a dead writer's residue in the two shapes
 * `PrivateFilePublicationResidue` names, by the same retained-descriptor rule.
 */
export async function publishPrivateFileNoReplace(
  options: PrivateFilePublicationOptions,
): Promise<"created" | "existing"> {
  if (!options.content.isWellFormed()) {
    throw new ProjectError("PATH_INVALID", { artifact: options.artifact })
  }
  const content = Buffer.from(options.content, "utf8")
  const scanBudget = createPrivateFilePublicationScanBudget(options.scan ?? {}, true)
  const directory = dirname(options.target)
  const contentSize = BigInt(content.length)
  await assertNoOrphanPrivateFilePublicationWithinBudget(
    options.target,
    options.artifact,
    scanBudget,
  )
  const scanPausedAt = scanBudget.monotonicNow()
  const temporary = join(
    directory,
    `.${basename(options.target)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  )
  let handle: FileHandle | undefined
  let identity: BigIntStats | undefined
  let targetLinked = false
  let temporaryUnlinked = false
  let failure: unknown
  const active = registerActivePrivateFilePublication(temporary, options.target)

  try {
    handle = await openExclusiveFile(temporary)
    identity = await handle.stat({ bigint: true })
    active.publication.identity = { dev: identity.dev, ino: identity.ino }
    assertPrivatePublicationFile(identity, options.artifact, 1, 0n)
    await verifyHandleAtCanonicalPath(temporary, options.artifact, handle)

    await handle.writeFile(content)
    await handle.sync()
    const written = await handle.stat({ bigint: true })
    assertSamePrivatePublicationFile(identity, written, options.artifact, 1, contentSize)
    await verifyHandleAtCanonicalPath(temporary, options.artifact, handle)
    await observeRetainedHandle(options, "before_link", written)
    // The gate and the hard link are synchronous, so cancellation cannot run between them.
    options.beforeTargetLink?.()

    try {
      linkSync(temporary, options.target)
      targetLinked = true
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }

    if (targetLinked) {
      const linked = await handle.stat({ bigint: true })
      assertSamePrivatePublicationFile(identity, linked, options.artifact, 2, contentSize)
      await verifyPublishedTarget(options.target, options.artifact, identity, content, 2)
      await observeRetainedHandle(options, "after_link", linked)
      await options.afterTargetLink?.()
      const unlinked = await unlinkRetainedTemporary(
        temporary,
        options.artifact,
        handle,
        identity,
        2,
        1,
      )
      temporaryUnlinked = true
      await observeRetainedHandle(options, "after_unlink", unlinked)
      await syncDirectory(directory)
    } else {
      await unlinkRetainedTemporary(temporary, options.artifact, handle, identity, 1, 0)
      temporaryUnlinked = true
      const scanResumedAt = scanBudget.monotonicNow()
      // This publication's own interval is not scan time, so both ends move together and
      // the reported elapsed stays the time the scan actually spent scanning.
      const paused = Math.max(0, scanResumedAt - scanPausedAt)
      await assertNoOrphanPrivateFilePublicationWithinBudget(options.target, options.artifact, {
        ...scanBudget,
        startedAt: scanBudget.startedAt + paused,
        stopAt: scanBudget.stopAt + paused,
      })
    }
  } catch (cause) {
    failure = cause
  } finally {
    if (handle !== undefined && identity !== undefined && !temporaryUnlinked) {
      try {
        await unlinkRetainedTemporary(
          temporary,
          options.artifact,
          handle,
          identity,
          targetLinked ? 2 : 1,
          targetLinked ? 1 : 0,
        )
        if (targetLinked) await syncDirectory(directory)
      } catch (cleanupCause) {
        failure = cleanupCause
      }
    }
    try {
      await handle?.close()
    } finally {
      active.release()
    }
  }

  if (failure !== undefined) throw failure
  if (targetLinked) {
    if (identity === undefined)
      throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: options.artifact })
    await verifyPublishedTarget(options.target, options.artifact, identity, content, 1)
  }
  return targetLinked ? "created" : "existing"
}

async function verifyPrivatePublicationDirectory(
  directory: string,
  artifact: string,
): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    const stats = await handle.stat()
    if (
      !stats.isDirectory() ||
      !isCurrentEffectiveUser(stats.uid) ||
      (stats.mode & 0o777) !== PRIVATE_DIRECTORY_MODE
    )
      throw new ProjectError("PATH_INVALID", { artifact })
    await verifyHandleAtCanonicalPath(directory, artifact, handle)
  } finally {
    await handle?.close()
  }
}

export async function enforcePrivateDirectory(path: string, artifact: string): Promise<void> {
  await verifyPrivateDirectory(path, artifact)
}

export async function verifyPrivateDirectory(
  path: string,
  artifact: string,
): Promise<PrivateEntryIdentity> {
  return withCanonicalEntryHandle(path, artifact, "directory", PRIVATE_DIRECTORY_MODE)
}

export async function verifyCanonicalDirectory(
  path: string,
  artifact: string,
): Promise<PrivateEntryIdentity> {
  return withCanonicalEntryHandle(path, artifact, "directory")
}

async function withCanonicalEntryHandle(
  path: string,
  artifact: string,
  kind: "file" | "directory",
  privateMode?: number,
): Promise<PrivateEntryIdentity> {
  let handle: FileHandle | undefined
  try {
    const flags =
      constants.O_RDONLY |
      constants.O_NOFOLLOW |
      (kind === "directory" ? constants.O_DIRECTORY : constants.O_NONBLOCK)
    handle = await open(path, flags)
    const stats = await handle.stat({ bigint: true })
    if (
      (kind === "file" && (!stats.isFile() || stats.nlink !== 1n)) ||
      (kind === "directory" && !stats.isDirectory()) ||
      (privateMode !== undefined &&
        (!isCurrentEffectiveUser(Number(stats.uid)) ||
          (stats.mode & 0o777n) !== BigInt(privateMode)))
    ) {
      throw new ProjectError("PATH_INVALID", { artifact })
    }
    await verifyHandleAtCanonicalPath(path, artifact, handle)
    return { dev: stats.dev, ino: stats.ino }
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (isSymbolicLinkError(cause) || (await isSymbolicLinkPath(path))) {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact }, { cause })
    }
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  } finally {
    await handle?.close()
  }
}

export async function verifyCanonicalEntry(path: string, artifact: string): Promise<void> {
  let entry: Awaited<ReturnType<typeof lstat>>
  try {
    entry = await lstat(path)
  } catch (cause) {
    if (isMissing(cause)) throw cause
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  }
  if (entry.isSymbolicLink()) throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
  try {
    if ((await realpath(path)) !== path)
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  }
}

/**
 * The last step of a lookup that found nothing at `path`. The lookup saw the absence at an earlier
 * moment, and a folder above `path` can have moved away and back since. This one call decides on
 * the state at the end: a path that is there now throws `LOOKUP_PATH_CHANGED`, which may be retried.
 */
export async function assertStillMissing(path: string, artifact: string): Promise<void> {
  try {
    await lstat(path)
  } catch (cause) {
    if (isMissing(cause)) return
    throw cause
  }
  throw new ProjectError("LOOKUP_PATH_CHANGED", { artifact })
}

async function verifyHandleAtCanonicalPath(
  path: string,
  artifact: string,
  handle: FileHandle,
): Promise<void> {
  if ((await realpath(path)) !== path) {
    throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
  }
  const [opened, current] = await Promise.all([
    handle.stat({ bigint: true }),
    lstat(path, { bigint: true }),
  ])
  if (current.isSymbolicLink() || opened.dev !== current.dev || opened.ino !== current.ino) {
    throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
  }
}

export async function openExclusiveFile(path: string) {
  return open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    PRIVATE_FILE_MODE,
  )
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function removeTemporary(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (cause) {
    if (!isMissing(cause)) throw cause
  }
}

async function removeTemporaryFromStableDirectory(
  path: string,
  policy: ParentDirectoryPolicy = "ensure",
  expected?: PrivateEntryIdentity,
): Promise<void> {
  try {
    await prepareAtomicParent(dirname(path), policy, expected)
    await removeTemporary(path)
  } catch (cause) {
    if (isMissing(cause)) return
    if (
      cause instanceof ProjectError &&
      (cause.code === "PATH_INVALID" || cause.code === "PATH_SYMLINK_REJECTED")
    ) {
      return
    }
    throw cause
  }
}

export function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}

/**
 * True when a bounded scan stopped before it could finish. Nothing was written and the path
 * was never shown to be unsafe, so a caller that must fail closed can still say so without
 * calling the store corrupt.
 */
export function isPublicationScanBudgetExhausted(cause: unknown): boolean {
  return cause instanceof ProjectError && cause.code === "PUBLICATION_SCAN_BUDGET_EXHAUSTED"
}

export function isExisting(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "EEXIST"
}

export function isSymbolicLinkError(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ELOOP"
}

async function unlinkRetainedTemporary(
  temporary: string,
  artifact: string,
  handle: FileHandle,
  identity: BigIntStats,
  beforeLinks: number,
  afterLinks: number,
): Promise<BigIntStats> {
  const before = await handle.stat({ bigint: true })
  assertSamePrivatePublicationFile(identity, before, artifact, beforeLinks, before.size)
  await verifyHandleAtCanonicalPath(temporary, artifact, handle)
  await unlink(temporary)
  const after = await handle.stat({ bigint: true })
  assertSamePrivatePublicationFile(identity, after, artifact, afterLinks, before.size)
  return after
}

async function observeRetainedHandle(
  options: PrivateFilePublicationOptions,
  phase: "before_link" | "after_link" | "after_unlink",
  stats: BigIntStats,
): Promise<void> {
  await options.observerRetainedHandle?.({
    phase,
    identity: {
      dev: stats.dev,
      ino: stats.ino,
      uid: Number(stats.uid),
      mode: Number(stats.mode & 0o777n),
      isFile: stats.isFile(),
      nlink: Number(stats.nlink),
    },
  })
}

async function verifyPublishedTarget(
  target: string,
  artifact: string,
  identity: BigIntStats,
  content: Buffer,
  expectedLinks: 1 | 2,
): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await openNonBlockingNoFollow(target)
    const stats = await handle.stat({ bigint: true })
    assertSamePrivatePublicationFile(
      identity,
      stats,
      artifact,
      expectedLinks,
      BigInt(content.length),
    )
    await verifyHandleAtCanonicalPath(target, artifact, handle)
    if (!(await readFileAtMost(handle, content.length)).equals(content))
      throw new ProjectError("PATH_INVALID", { artifact })
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (isSymbolicLinkError(cause) || (await isSymbolicLinkPath(target)))
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact }, { cause })
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  } finally {
    await handle?.close()
  }
}

function assertSamePrivatePublicationFile(
  identity: BigIntStats,
  current: BigIntStats,
  artifact: string,
  links: number,
  size: bigint,
): void {
  if (current.dev !== identity.dev || current.ino !== identity.ino)
    throw new ProjectError("PATH_INVALID", { artifact })
  assertPrivatePublicationFile(current, artifact, links, size)
}

function assertPrivatePublicationFile(
  stats: BigIntStats,
  artifact: string,
  links: number,
  size: bigint,
): void {
  if (
    !stats.isFile() ||
    !isCurrentEffectiveUser(stats.uid) ||
    (stats.mode & 0o777n) !== BigInt(PRIVATE_FILE_MODE) ||
    stats.nlink !== BigInt(links) ||
    stats.size !== size
  )
    throw new ProjectError("PATH_INVALID", { artifact })
}

function isCurrentEffectiveUser(uid: number | bigint): boolean {
  if (process.geteuid === undefined) return true
  const expected = process.geteuid()
  return uid === (typeof uid === "bigint" ? BigInt(expected) : expected)
}

function createPrivateFilePublicationScanBudget(
  options: PrivateFilePublicationScanOptions,
  removeResidue: boolean,
): PrivateFilePublicationScanBudget {
  const monotonicNow = options.monotonicNow ?? monotonicMilliseconds
  const startedAt = monotonicNow()
  return {
    startedAt,
    stopAt: startedAt + PUBLICATION_SCAN_STOP_MS,
    monotonicNow,
    counters: options.counters ?? {
      passes: 0,
      entryVisits: 0,
      deepInspections: 0,
      deadlineChecks: 0,
    },
    observerValidatedExternalTemp: options.observer_validated_external_temp,
    passes: 0,
    deepInspectionNames: new Set(),
    unresolvedLink: false,
    removeResidue,
  }
}

function admitPublicationScanPass(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): void {
  assertPublicationScanStop(budget, artifact)
  assertPublicationScanPasses(budget, artifact)
  budget.passes += 1
  budget.counters.passes += 1
  budget.unresolvedLink = false
}

/**
 * Counts every entry the walk reads, and refuses none for being there. An ordinary entry costs one
 * name comparison and says nothing about leftover temporaries, and a content-addressed directory
 * keeps growing while its project is used. A ceiling on it once refused every read and publication
 * in a directory of 4,096 valid files. What the walk looks for is still capped, by the ceiling
 * below, and the stop ends a walk that does not finish.
 */
function admitPublicationScanEntryVisit(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): void {
  assertPublicationScanStop(budget, artifact)
  budget.counters.entryVisits += 1
}

/**
 * Counts distinct temporary names for the life of the scan, not inspections, so what it
 * measures is how many different publications this directory has shown the scan -- which is
 * a fact about the directory. Re-seeing a name the scan has already accounted for is free.
 *
 * Counting every inspection would charge a steady neighbour again on each pass, causing
 * concurrent publishers to exhaust the directory ceiling sooner. Counting distinct names
 * instead charges each neighbour once, independent of how long its publication overlaps.
 * This process's own publications are not charged at all: the scan knows each one and waits
 * for its completion, so however many of them it meets says nothing about the directory.
 *
 * Churn still reaches it, because churn is exactly a directory showing the scan new names --
 * `PUB-13 bounds continuous publication-name churn by the inspection budget` mints 257 of
 * them and still stops at 256. The case this does move is an adversary minting one fresh
 * name per pass: 128 distinct names stays under the ceiling, so the pass ceiling answers
 * first and, with no second link unresolved, answers with the budget code. The refusal is
 * identical; only the noun changes, and a name-per-pass adversary is indistinguishable from
 * 128 honest publishers arriving in sequence, so the budget code is the more honest noun.
 */
function admitPublicationScanDeepInspection(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
  temporaryName: string,
): void {
  assertPublicationScanStop(budget, artifact)
  if (budget.deepInspectionNames.has(temporaryName)) return
  if (budget.deepInspectionNames.size >= PUBLICATION_SCAN_MAX_DEEP_INSPECTIONS)
    throw new ProjectError("PATH_INVALID", { artifact })
  budget.deepInspectionNames.add(temporaryName)
  budget.counters.deepInspections += 1
}

/**
 * Gates settling again, and deliberately consults only the pass ceiling. It used to consult
 * the inspection ceiling too, so a pass ending exactly at it refused rather than settling; now
 * it settles once more, and if that pass walks clean the scan returns success where the old code
 * refused. That is the right answer -- the extra pass is a complete, clean observation of the
 * directory -- and the work stays bounded because the inspection admission still throws on the
 * new name after the ceiling.
 */
function admitPublicationScanWait(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): void {
  assertPublicationScanStop(budget, artifact)
  assertPublicationScanPasses(budget, artifact)
}

/**
 * The settling passes answer two different questions through one counter, and only one of
 * them is a verdict.
 *
 * An unexplained second link that will not resolve -- a target at `nlink === 2` with no
 * matching live publication temporary, or a temporary at `nlink === 2` whose other link is
 * not its own target -- is about this directory: it either linearizes within a pass or two,
 * or it is durable residue. Surviving all 128 passes settles that, and it stays PATH_INVALID;
 * this is what the immutable-target-hard-link boundary rests on, and it is also what an extra
 * link hung on someone else's publication temporary is. A dead writer's completed publication
 * never reaches this: the walk recognizes its temporary first.
 *
 * Everything else that makes the scan pass again is a foreign publisher mid-flight -- either
 * at one link before its hard link, or at two links paired with its own target between
 * `linkSync` and `unlink` while its encoded PID names a live process. That is a statement
 * about the host and its other processes, not proof of an invalid path, so exhaustion uses
 * the budget code instead. Each pass ends in a 1 ms sleep, so 128 of them provide bounded
 * patience while scheduling and filesystem operations can add elapsed time. This process's
 * own publications never reach this ceiling: the scan waits for them to complete instead
 * (`awaitOwnPublications`).
 */
function assertPublicationScanPasses(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): void {
  if (budget.passes < PUBLICATION_SCAN_MAX_PASSES) return
  if (budget.unresolvedLink) throw new ProjectError("PATH_INVALID", { artifact })
  throw publicationScanBudgetExhausted(budget, artifact, "passes")
}

/**
 * The one budget that measures the host rather than the directory, and so the one that
 * cannot be a verdict on the path. The scan still refuses to publish -- an unfinished scan
 * has cleared nothing -- but it says so in its own code, and reports what it had managed so
 * that a caller can tell a stalled host from a directory that needed real work, such as one of
 * millions of ordinary entries.
 *
 * The counter keeps its old name: it counts every admission check, this one included. Returns
 * the milliseconds left before the stop.
 */
function assertPublicationScanStop(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
): number {
  budget.counters.deadlineChecks += 1
  const now = budget.monotonicNow()
  if (now < budget.stopAt) return budget.stopAt - now
  throw publicationScanBudgetExhausted(budget, artifact, "elapsed", now)
}

/**
 * Names which budget ran out and what the scan had managed before it did. The scan refuses
 * to publish either way -- an unfinished scan has cleared nothing -- but neither of these
 * says the path is unsafe, so they do not borrow a code that does.
 */
function publicationScanBudgetExhausted(
  budget: PrivateFilePublicationScanBudget,
  artifact: string,
  exhausted: "elapsed" | "passes",
  now = budget.monotonicNow(),
): ProjectError {
  return new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", {
    artifact,
    budget: exhausted,
    elapsed_ms: String(Math.round(now - budget.startedAt)),
    passes: String(budget.passes),
    entry_visits: String(budget.counters.entryVisits),
    deep_inspections: String(budget.counters.deepInspections),
  })
}

function monotonicMilliseconds(): number {
  return Number(process.hrtime.bigint()) / 1_000_000
}

function isReservedPrivateFilePublicationTemporary(name: string): boolean {
  return name.startsWith(".") && name.endsWith(".tmp")
}

const MAX_PID = 2_147_483_647

export function parsePrivateFilePublicationTemporary(
  name: string,
): { readonly targetName: string; readonly pid: number } | undefined {
  const match =
    /^\.(.+)\.([1-9]\d*)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.exec(
      name,
    )
  if (match === null) return undefined
  const pid = Number(match[2])
  const targetName = match[1]
  if (
    targetName === undefined ||
    targetName === "." ||
    targetName === ".." ||
    basename(targetName) !== targetName ||
    // pid_t is a signed 32-bit integer: no writer on any supported host has a larger PID.
    !Number.isSafeInteger(pid) ||
    pid > MAX_PID
  )
    return undefined
  return { targetName, pid }
}

function isPrivatePublicationTemporary(stats: BigIntStats): boolean {
  return (
    stats.isFile() &&
    isCurrentEffectiveUser(stats.uid) &&
    (stats.mode & 0o777n) === BigInt(PRIVATE_FILE_MODE) &&
    (stats.nlink === 1n || stats.nlink === 2n)
  )
}

/**
 * Whether a process holds `pid` on this host. As every owner judgment here, only ESRCH says none
 * does: EPERM is a process this user may not signal, and any other failure says nothing.
 */
function isLiveProcess(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH")
  }
}

/**
 * Whether the private writers resolve `temporary` themselves (`PrivateFilePublicationResidue`): a
 * private temporary of their naming scheme in a private directory, whose writer's PID names no
 * process on this host, in either crash shape. Reads look past it and the next publication into
 * its directory removes it, so it stops no read or write; any other reserved name does. Read-only.
 */
export async function isResolvablePrivateFilePublicationResidue(
  temporary: string,
): Promise<boolean> {
  const parsed = parsePrivateFilePublicationTemporary(basename(temporary))
  if (parsed === undefined || isLiveProcess(parsed.pid)) return false
  const directory = dirname(temporary)
  try {
    await verifyPrivatePublicationDirectory(directory, parsed.targetName)
    const stats = await lstat(temporary, { bigint: true })
    return (
      isPrivatePublicationTemporary(stats) &&
      (await deadPublicationResidueState(directory, parsed.targetName, stats)) !== undefined
    )
  } catch {
    return false
  }
}

/** Which of the two crash shapes a dead writer's private temporary is in, if either. */
async function deadPublicationResidueState(
  directory: string,
  targetName: string,
  temporary: BigIntStats,
): Promise<PrivateFilePublicationResidue["state"] | undefined> {
  // Its inode's only name: never published, whatever stands at the target.
  if (temporary.nlink === 1n) return "pre_link"
  return (await isCompletedPublicationTargetPair(directory, targetName, temporary))
    ? "completed"
    : undefined
}

/** Whether a two-link private temporary shares its inode with its own target at two links. */
async function isCompletedPublicationTargetPair(
  directory: string,
  targetName: string,
  temporary: BigIntStats,
): Promise<boolean> {
  let target: BigIntStats
  try {
    target = await lstat(join(directory, targetName), { bigint: true })
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
  return (
    temporary.nlink === 2n &&
    target.isFile() &&
    target.nlink === 2n &&
    target.dev === temporary.dev &&
    target.ino === temporary.ino
  )
}

/**
 * Removes a dead writer's temporary by the retained-descriptor rule its writer would have used.
 * False when another publication removed it first -- its name is gone and its inode lost exactly
 * that link -- which the next pass settles. Any other change between the scan and the unlink --
 * another inode at the name, another link count, a target that no longer names a completed
 * temporary -- refuses before the unlink. POSIX unlinks a name, not an inode, so a file renamed
 * onto that name between the last check and the unlink is not detectable here: its rename takes
 * exactly the link the descriptor expects to lose. The owner-only directory is that boundary.
 */
async function removeDeadPublicationResidue(
  directory: string,
  targetName: string,
  temporary: string,
  scanned: BigIntStats,
  state: PrivateFilePublicationResidue["state"],
  artifact: string,
  budget: PrivateFilePublicationScanBudget,
): Promise<boolean> {
  const target = join(directory, targetName)
  let handle: FileHandle
  try {
    handle = await openNonBlockingNoFollow(temporary)
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
  const links = state === "pre_link" ? 1 : 2
  try {
    await budget.observerValidatedExternalTemp?.({
      target,
      temporary,
      identity: { dev: scanned.dev, ino: scanned.ino },
      phase: state === "pre_link" ? "before_link" : "after_link",
    })
    try {
      if (state === "completed") {
        const current = await lstat(target, { bigint: true }).catch((cause: unknown) => {
          if (isMissing(cause)) return undefined
          throw cause
        })
        if (
          current === undefined ||
          current.dev !== scanned.dev ||
          current.ino !== scanned.ino ||
          current.nlink !== 2n
        )
          throw new ProjectError("PATH_INVALID", { artifact })
      }
      await unlinkRetainedTemporary(temporary, artifact, handle, scanned, links, links - 1)
    } catch (cause) {
      if (await removedByAnotherPublication(temporary, handle, links)) return false
      throw cause
    }
  } finally {
    await handle.close()
  }
  await syncDirectory(directory)
  return true
}

/** The end state another publication's removal leaves: the name gone, one link fewer. */
async function removedByAnotherPublication(
  temporary: string,
  handle: FileHandle,
  links: number,
): Promise<boolean> {
  try {
    await lstat(temporary)
    return false
  } catch (cause) {
    if (!isMissing(cause)) throw cause
  }
  return (await handle.stat({ bigint: true })).nlink === BigInt(links - 1)
}

async function pathStillNamesIdentity(path: string, identity: BigIntStats): Promise<boolean> {
  try {
    const current = await lstat(path, { bigint: true })
    return current.dev === identity.dev && current.ino === identity.ino
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

function registerActivePrivateFilePublication(
  temporary: string,
  target: string,
): {
  readonly publication: ActivePrivateFilePublication
  readonly release: () => void
} {
  let complete!: () => void
  const completion = new Promise<void>((resolve) => {
    complete = resolve
  })
  const publication: ActivePrivateFilePublication = { target, completion }
  activePrivateFilePublications.set(temporary, publication)
  return {
    publication,
    release: () => {
      if (activePrivateFilePublications.get(temporary) === publication)
        activePrivateFilePublications.delete(temporary)
      complete()
    },
  }
}

function activePublicationForTargetIdentity(
  target: string,
  stats: BigIntStats,
  snapshot: Iterable<ActivePrivateFilePublication>,
): ActivePrivateFilePublication | undefined {
  for (const active of [...snapshot, ...activePrivateFilePublications.values()]) {
    if (
      active.target === target &&
      active.identity !== undefined &&
      active.identity.dev === stats.dev &&
      active.identity.ino === stats.ino
    ) {
      return active
    }
  }
  return undefined
}

async function isSymbolicLinkPath(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}
