import { isUtf8 } from "node:buffer"
import type { BigIntStats, Dirent, Stats } from "node:fs"
import { type FileHandle, lstat, mkdir, opendir, realpath } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { DigestSchema } from "../contracts/common.js"
import { PROJECT_FILE_READ_MAX_BYTES, RelativeProjectPathSchema } from "./contracts.js"
import { shellSingleQuote } from "./display-text.js"
import { ProjectError, storageFailureMayClear } from "./errors.js"
import { FileReadLimitError, openNonBlockingNoFollow, readFileAtMost } from "./file-descriptors.js"
import { GOPPI_DIRECTORY, GOPPI_IGNORE_FILE } from "./layout.js"
import {
  assertNoOrphanPrivateFilePublication,
  atomicReplaceCanonicalJson,
  canonicalProjectRoot,
  ensureAbsoluteDirectory,
  isExisting,
  isMissing,
  isSymbolicLinkError,
  type ParentDirectoryPolicy,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  type PrivateEntryIdentity,
  publishPrivateFileNoReplace,
  syncDirectory,
  verifyCanonicalDirectory,
  verifyCanonicalEntry,
  verifyPrivateDirectory,
  verifyPrivateRegularFile,
} from "./private-filesystem.js"

export type AtomicWriteOptions = Readonly<{
  readonly target: string
  readonly value: unknown
  readonly beforeRename?: () => void | Promise<void>
  readonly parent?: ParentDirectoryPolicy
}>

/** Context reason of a read refused because a private file's bytes are not UTF-8. */
const NOT_UTF8_REASON = "not_utf8"

export type ReadProjectByteBudget = { remainingBytes: number; maxBytes?: number }
export type ReadProjectFileOptions = Readonly<{
  readonly maxBytes?: number
  readonly budget?: ReadProjectByteBudget
}>

export class ProjectArtifactTooLargeError extends Error {
  readonly code = "ARTIFACT_TOO_LARGE"
  /** What a caller adds about the artifact, as a ProjectError's context does. */
  readonly context: Readonly<Record<string, string>>

  constructor(context: Readonly<Record<string, string>> = {}, options?: ErrorOptions) {
    super("ARTIFACT_TOO_LARGE", options)
    this.name = "ProjectArtifactTooLargeError"
    this.context = context
  }
}

export class ProjectReadBudgetExceededError extends Error {
  readonly code = "QUERY_READ_BUDGET_EXCEEDED"

  constructor() {
    super("QUERY_READ_BUDGET_EXCEEDED")
    this.name = "ProjectReadBudgetExceededError"
  }
}

export async function atomicWriteCanonicalJson(options: AtomicWriteOptions): Promise<void> {
  await atomicReplaceCanonicalJson(options)
}

export async function ensurePrivateProjectJsonTemplate(
  root: string,
  input: unknown,
  value: unknown,
  options: Readonly<{ beforePublish?: () => void }> = {},
): Promise<"created" | "existing"> {
  const projectRelative = parseRelativeProjectPath(input)
  await ensurePrivateProjectDirectory(root, dirname(projectRelative).replaceAll("\\", "/"))
  const target = await resolveProjectArtifactPath(root, projectRelative)
  options.beforePublish?.()
  try {
    const state = await publishPrivateFileNoReplace({
      target,
      artifact: basename(projectRelative),
      content: `${canonicalJson(value)}\n`,
    })
    await validatePrivateRegularFile(root, projectRelative)
    await syncDirectory(dirname(target))
    return state
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError(
      "ATOMIC_WRITE_FAILED",
      { artifact: basename(projectRelative) },
      { cause },
    )
  }
}

export async function readProjectFile(
  root: string,
  input: unknown,
  options: ReadProjectFileOptions = {},
): Promise<string> {
  return withPrivateProjectFile(root, input, async (handle, stats, artifact) => {
    const bytes = await readPrivateFileBytes(handle, stats, options)
    if (!isUtf8(bytes))
      throw new ProjectError("PATH_INVALID", { artifact, reason: NOT_UTF8_REASON })
    return bytes.toString("utf8")
  })
}

/**
 * The bytes of a private project file whose content is not text. The file passes the same access
 * rule as `readProjectFile`; only the UTF-8 rule is absent. A size limit is necessary.
 */
export async function readProjectFileBytes(
  root: string,
  input: unknown,
  options: Readonly<{ maxBytes: number }>,
): Promise<Buffer> {
  return withPrivateProjectFile(root, input, (handle, stats) =>
    readPrivateFileBytes(handle, stats, options),
  )
}

async function readPrivateFileBytes(
  handle: FileHandle,
  stats: Stats,
  options: ReadProjectFileOptions,
): Promise<Buffer> {
  const maxBytes = parseMaxBytes(options.maxBytes)
  if (maxBytes !== undefined && stats.size > maxBytes) {
    throw new ProjectArtifactTooLargeError()
  }
  const budget = options.budget
  consumeReadBudget(budget, stats.size)
  const budgetLimit =
    budget === undefined
      ? undefined
      : Math.min(maxBytes ?? Number.MAX_SAFE_INTEGER, stats.size + budget.remainingBytes)
  const effectiveLimit = budgetLimit ?? maxBytes
  const bytes =
    effectiveLimit === undefined
      ? await handle.readFile()
      : await readAtMost(
          handle,
          effectiveLimit,
          budgetLimit !== undefined && budgetLimit < (maxBytes ?? Number.MAX_SAFE_INTEGER),
        )
  if (bytes.length > stats.size) consumeReadBudget(budget, bytes.length - stats.size)
  return bytes
}

/**
 * Best-effort and informational only, like privateDirectoryRemediation: whether a refusal to read
 * this project file is about the file itself. The refusal names the file, a retry cannot clear
 * it, and a fresh lstat finds something other than a private regular file there. A refusal about
 * a directory on the way, or about the publication scan beside the file, is not.
 */
export async function isRefusalAboutProjectFile(
  root: string,
  input: unknown,
  cause: unknown,
): Promise<boolean> {
  if (!(cause instanceof ProjectError) || storageFailureMayClear(cause)) return false
  try {
    const projectRelative = parseRelativeProjectPath(input)
    if (cause.context["artifact"] !== basename(projectRelative)) return false
    const path = join(await canonicalProjectRoot(root), projectRelative)
    return !isPrivateProjectFile(await lstat(path, { bigint: true }), process.geteuid?.())
  } catch {
    // Any input it cannot judge, a root or path that is gone included, is not about the file.
    return false
  }
}

/** Whether a refusal to read a project file found bytes that are not UTF-8 in a private file. */
export function isNotUtf8ProjectFileRefusal(cause: unknown): boolean {
  return cause instanceof ProjectError && cause.context["reason"] === NOT_UTF8_REASON
}

/** Returns false only when the file was absent at inspection; observed loss is invalid. */
export async function projectFileExists(root: string, input: unknown): Promise<boolean> {
  try {
    await withPrivateProjectFile(root, input, async () => undefined)
    return true
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

/**
 * Compares exact UTF-8 bytes without imposing the generic project-read maximum.
 * A longer file is unequal before bytes beyond the single overflow byte are decoded.
 */
export async function projectFileContentEquals(
  root: string,
  input: unknown,
  expected: Buffer,
): Promise<boolean> {
  return withPrivateProjectFile(root, input, async (handle, _stats, artifact) => {
    let bytes: Buffer
    try {
      bytes = await readFileAtMost(handle, expected.length)
    } catch (cause) {
      if (cause instanceof FileReadLimitError) return false
      throw cause
    }
    if (!isUtf8(bytes))
      throw new ProjectError("PATH_INVALID", { artifact, reason: NOT_UTF8_REASON })
    return bytes.equals(expected)
  })
}

async function withPrivateProjectFile<T>(
  root: string,
  input: unknown,
  read: (handle: FileHandle, stats: Stats, artifact: string) => Promise<T>,
): Promise<T> {
  const projectRelative = parseRelativeProjectPath(input)
  const inspected = await inspectProjectArtifactPath(root, projectRelative)
  const target = inspected.path
  const artifact = basename(projectRelative)
  let handle: FileHandle | undefined
  let observedHandle = false
  try {
    for (let attempt = 0; ; attempt += 1) {
      const residue = await assertNoOrphanPrivateFilePublication(target, artifact)
      // A dead writer's completed publication may still hold its second name; a reader looks past it.
      const doubled = residue.find(
        ({ state, targetName }) => state === "completed" && targetName === basename(target),
      )?.identity
      const readable = (stats: BigIntStats, effectiveUser: number | undefined) =>
        isPrivateProjectFile(stats, effectiveUser) ||
        (doubled !== undefined &&
          stats.dev === doubled.dev &&
          stats.ino === doubled.ino &&
          isPrivateProjectFile(stats, effectiveUser, 2n))
      handle = await openNonBlockingNoFollow(target)
      observedHandle = true
      const stats = await handle.stat()
      const exact = await handle.stat({ bigint: true })
      const effectiveUser = process.geteuid?.()
      if (!readable(exact, effectiveUser)) {
        // A peer may link `target` between the publication scan and `open`, leaving it briefly at
        // two links; rescan once so a live writer is waited out (or exhausts the scan budget) and
        // an unrelated second link is still refused as PATH_INVALID.
        if (
          attempt === 0 &&
          doubled === undefined &&
          isPrivateProjectFile(exact, effectiveUser, 2n)
        ) {
          await handle.close()
          handle = undefined
          continue
        }
        throw new ProjectError("PATH_INVALID", { artifact })
      }
      const value = await read(handle, stats, artifact)
      const current = await lstat(target, { bigint: true })
      if (
        current.isSymbolicLink() ||
        current.dev !== exact.dev ||
        current.ino !== exact.ino ||
        !readable(current, effectiveUser)
      ) {
        throw new ProjectError("PATH_INVALID", { artifact })
      }
      await resolveProjectArtifactPath(root, projectRelative)
      return value
    }
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if ((inspected.targetObserved || observedHandle) && isMissing(cause)) {
      throw new ProjectError("PATH_INVALID", { artifact }, { cause })
    }
    if (isSymbolicLinkError(cause)) {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact })
    }
    throw cause
  } finally {
    await handle?.close()
  }
}

function consumeReadBudget(budget: ReadProjectByteBudget | undefined, bytes: number): void {
  if (budget === undefined) return
  const maxBytes = budget.maxBytes ?? 64 * 1024 * 1024
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 8 * 1024 * 1024 * 1024 ||
    !Number.isSafeInteger(budget.remainingBytes) ||
    budget.remainingBytes < 0 ||
    budget.remainingBytes > maxBytes
  ) {
    throw new TypeError("READ_BUDGET_INVALID")
  }
  if (bytes > budget.remainingBytes) throw new ProjectReadBudgetExceededError()
  budget.remainingBytes -= bytes
}

async function readAtMost(
  handle: FileHandle,
  maxBytes: number,
  budgetIsLimit: boolean,
): Promise<Buffer> {
  try {
    return await readFileAtMost(handle, maxBytes)
  } catch (cause) {
    if (!(cause instanceof FileReadLimitError)) throw cause
    throw budgetIsLimit ? new ProjectReadBudgetExceededError() : new ProjectArtifactTooLargeError()
  }
}

function parseMaxBytes(input: number | undefined): number | undefined {
  if (input === undefined) return undefined
  if (!Number.isSafeInteger(input) || input < 1 || input > PROJECT_FILE_READ_MAX_BYTES) {
    throw new TypeError("READ_MAX_BYTES_INVALID")
  }
  return input
}

export function isPrivateProjectFile(
  stats: BigIntStats,
  effectiveUser: number | undefined,
  links = 1n,
): boolean {
  return (
    stats.isFile() &&
    stats.nlink === links &&
    (stats.mode & 0o777n) === BigInt(PRIVATE_FILE_MODE) &&
    (effectiveUser === undefined || stats.uid === BigInt(effectiveUser))
  )
}

export async function ensurePrivateProjectDirectory(root: string, input: unknown): Promise<string> {
  const projectRelative = parseRelativeProjectPath(input)
  const canonicalRoot = await canonicalProjectRoot(root)
  let current = canonicalRoot
  for (const [index, segment] of projectRelative.split("/").entries()) {
    current = join(current, segment)
    try {
      await mkdir(current, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }
    await verifyPrivateDirectory(current, segment)
    // Sync existing edges too: a prior attempt may have created the directory
    // but failed before synchronizing its parent.
    await syncDirectory(dirname(current))
    if (index === 0) await ensureIgnoreFile(canonicalRoot, projectRelative)
  }
  await assertContained(canonicalRoot, current)
  return current
}

/**
 * `.goppi/` holds signing keys and hidden cases, so its ignore file exists before anything else is
 * written there. A project of an earlier version gets it with its next write: a writer that does not
 * call `ensurePrivateProjectDirectory` calls this first, once it knows that `.goppi/` exists. For
 * a path outside `.goppi/` this does nothing. Whatever already has the name belongs to the user
 * and is not read, changed or replaced.
 */
export async function ensureIgnoreFile(root: string, projectRelative: string): Promise<void> {
  if (projectRelative.split("/")[0] !== GOPPI_DIRECTORY) return
  const target = join(await canonicalProjectRoot(root), GOPPI_IGNORE_FILE.path)
  try {
    await lstat(target)
    return
  } catch (cause) {
    if (!isMissing(cause)) throw cause
  }
  await publishPrivateFileNoReplace({
    target,
    artifact: basename(target),
    content: GOPPI_IGNORE_FILE.content,
  })
}

export async function resolveProjectArtifactPath(root: string, input: unknown): Promise<string> {
  return (await inspectProjectArtifactPath(root, input)).path
}

async function inspectProjectArtifactPath(
  root: string,
  input: unknown,
): Promise<Readonly<{ path: string; targetObserved: boolean }>> {
  const projectRelative = parseRelativeProjectPath(input)
  const canonicalRoot = await canonicalProjectRoot(root)
  const target = resolve(canonicalRoot, projectRelative)
  await assertContained(canonicalRoot, target)
  let current = canonicalRoot
  const segments = projectRelative.split("/")
  let privateNamespace = false
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    privateNamespace ||= index === 0 && segment === GOPPI_DIRECTORY
    try {
      await verifyCanonicalEntry(current, segment)
      if (privateNamespace && index < segments.length - 1) {
        await verifyPrivateNamespaceDirectory(
          current,
          segment,
          segments.slice(0, index + 1).join("/"),
        )
      }
    } catch (cause) {
      if (cause instanceof ProjectError) throw cause
      if (isMissing(cause)) return { path: target, targetObserved: false }
      throw new ProjectError("PATH_INVALID", { artifact: segment }, { cause })
    }
  }
  return { path: target, targetObserved: true }
}

/**
 * Wraps verifyPrivateDirectory with a remediation message that names the path, its current
 * mode and the required mode, and gives the exact chmod command -- so a spec (or other
 * private-namespace read, e.g. `goppi evalset draft --spec <path>`) whose containing directory
 * is not private refuses with actionable text instead of a bare PATH_INVALID. The refusal
 * itself is unchanged: same code, same condition as verifyPrivateDirectory.
 */
async function verifyPrivateNamespaceDirectory(
  path: string,
  artifact: string,
  relativePath: string,
): Promise<void> {
  try {
    await verifyPrivateDirectory(path, artifact)
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "PATH_INVALID") {
      const remediation = await privateDirectoryRemediation(path, relativePath)
      throw new ProjectError(
        "PATH_INVALID",
        remediation === undefined ? { artifact } : { artifact, ...remediation },
        { cause },
      )
    }
    throw cause
  }
}

/**
 * Best-effort and informational only: verifyPrivateDirectory above is the actual refusal --
 * same code, same condition, unaffected by anything here. This only decides what to say about
 * a refusal it already made, so a wrong guess here can only under-explain (fall through to the
 * generic remediation) and never soften or repeat the refusal itself.
 *
 * Names the path relative to `base`, never the private absolute filesystem path (see
 * PRODUCT_CONTRACT.md: an error must not include a private absolute path), and only proposes
 * `chmod 700` when a fresh lstat shows exactly that condition: a directory, owned by this
 * process, whose mode is not 0700. Each of the following instead gets its own honest text,
 * because a chmod cannot fix it: the segment is not a directory (verifyPrivateDirectory's
 * `open(..., O_DIRECTORY)` refused it with ENOTDIR), lstat itself fails, the directory is owned
 * by someone else, or the directory is already 0700 -- meaning the real failure was something
 * else entirely (e.g. an ACL denying `open`) and repeating "found mode 0700, required 0700"
 * would be nonsensical and would never let the refusal be resolved.
 */
export async function privateDirectoryRemediation(
  path: string,
  relativePath: string,
  base = "the project root",
): Promise<Record<string, string> | undefined> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(path)
  } catch {
    return undefined
  }
  const quoted = shellSingleQuote(relativePath)
  if (!stats.isDirectory()) {
    return { path: relativePath, remediation: `${quoted} is not a directory.` }
  }
  const currentUid = typeof process.geteuid === "function" ? process.geteuid() : undefined
  if (currentUid !== undefined && stats.uid !== currentUid) {
    return {
      path: relativePath,
      remediation: `${quoted} is owned by uid ${stats.uid}, not you (uid ${currentUid}): fix ownership (for example \`chown\`).`,
    }
  }
  const requiredMode = PRIVATE_DIRECTORY_MODE.toString(8).padStart(4, "0")
  const mode = (stats.mode & 0o777).toString(8).padStart(4, "0")
  if (mode === requiredMode) return undefined
  return {
    path: relativePath,
    mode,
    required_mode: requiredMode,
    remediation: `${quoted} is not private: found mode ${mode}, required ${requiredMode}. From ${base}, run: chmod ${requiredMode.slice(1)} ${quoted}`,
  }
}

export async function resolveProjectDirectoryPath(root: string, input: unknown): Promise<string> {
  return (await inspectProjectDirectoryPath(root, input)).path
}

/** Reports absence at path inspection without forgetting a positively observed target. */
export async function resolveOptionalProjectDirectoryPath(
  root: string,
  input: unknown,
): Promise<string | undefined> {
  const directory = await inspectProjectDirectoryPath(root, input)
  return directory.exists ? directory.path : undefined
}

/** Keeps the identity captured by the resolver's positive path observation. */
export async function resolveOptionalProjectDirectoryWithIdentity(
  root: string,
  input: unknown,
): Promise<Readonly<{ path: string; identity: PrivateEntryIdentity }> | undefined> {
  const { path, targetObserved } = await inspectProjectArtifactPath(root, input)
  if (!targetObserved) return undefined
  return { path, identity: await verifyCanonicalDirectory(path, basename(path)) }
}

/** Returns false only for absence at initial inspection; loss after observation is invalid. */
export async function projectDirectoryExists(root: string, input: string): Promise<boolean> {
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, input)
  if (observed === undefined) return false
  await readObservedProjectDirectory(observed, input, async () => undefined)
  return true
}

/**
 * Rejects persistent loss or replacement after a positive directory observation.
 * Also rejects membership changes observed during enumeration. Path-based Node
 * enumeration is not atomic and cannot exclude a same-user replace/read/restore
 * race on supported macOS.
 */
export async function readObservedProjectDirectory<T>(
  observation: Readonly<{ path: string; identity: PrivateEntryIdentity }>,
  artifact: string,
  read: (entries: AsyncIterable<Dirent>) => Promise<T>,
): Promise<T> {
  let directory: Awaited<ReturnType<typeof opendir>>
  try {
    directory = await opendir(observation.path)
  } catch (cause) {
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  }

  let value: T
  let before: Awaited<ReturnType<typeof lstat>>
  try {
    try {
      before = await lstat(observation.path, { bigint: true })
    } catch (cause) {
      throw new ProjectError("PATH_INVALID", { artifact }, { cause })
    }
    if (before.isSymbolicLink())
      throw new ProjectError(
        "PATH_INVALID",
        { artifact },
        { cause: new ProjectError("PATH_SYMLINK_REJECTED", { artifact }) },
      )
    if (
      !before.isDirectory() ||
      before.dev !== observation.identity.dev ||
      before.ino !== observation.identity.ino
    )
      throw new ProjectError(
        "PATH_INVALID",
        { artifact },
        { cause: new Error("DIRECTORY_REPLACED") },
      )
    value = await read(directory)
  } finally {
    await directory.close().catch(() => undefined)
  }

  let after: PrivateEntryIdentity
  let afterStat: Awaited<ReturnType<typeof lstat>>
  try {
    after = await verifyCanonicalDirectory(observation.path, artifact)
    afterStat = await lstat(observation.path, { bigint: true })
  } catch (cause) {
    throw new ProjectError("PATH_INVALID", { artifact }, { cause })
  }
  if (
    observation.identity.dev !== after.dev ||
    observation.identity.ino !== after.ino ||
    !afterStat.isDirectory() ||
    before.dev !== afterStat.dev ||
    before.ino !== afterStat.ino ||
    before.mtimeNs !== afterStat.mtimeNs ||
    before.ctimeNs !== afterStat.ctimeNs
  ) {
    throw new ProjectError("PATH_INVALID", { artifact }, { cause: new Error("DIRECTORY_CHANGED") })
  }
  return value
}

async function inspectProjectDirectoryPath(
  root: string,
  input: unknown,
): Promise<
  | Readonly<{ path: string; exists: false }>
  | Readonly<{ path: string; exists: true; identity: PrivateEntryIdentity }>
> {
  const { path: target, targetObserved } = await inspectProjectArtifactPath(root, input)
  if (!targetObserved) return { path: target, exists: false }
  const identity = await verifyCanonicalDirectory(target, basename(target))
  return { path: target, exists: true, identity }
}

export async function reserveRunDirectory(
  runsRoot: string,
  digestInput: unknown,
  options: Readonly<{ parent?: ParentDirectoryPolicy }> = {},
): Promise<string> {
  return (await reserveRunDirectoryClaim(runsRoot, digestInput, options)).path
}

/** Returns the identity captured at exclusive creation for callers that must retain ownership. */
export async function reserveRunDirectoryClaim(
  runsRoot: string,
  digestInput: unknown,
  options: Readonly<{ parent?: ParentDirectoryPolicy }> = {},
): Promise<Readonly<{ path: string; identity: PrivateEntryIdentity }>> {
  const parsedDigest = DigestSchema.safeParse(digestInput)
  if (!parsedDigest.success) {
    throw new ProjectError(
      "DIGEST_INVALID",
      { artifact: "run_directory" },
      { cause: parsedDigest.error },
    )
  }
  const digestName = parsedDigest.data.slice("sha256:".length)
  try {
    if (options.parent !== "require_existing") await ensureAbsoluteDirectory(runsRoot)
    const parentBefore =
      options.parent === "require_existing"
        ? await verifyPrivateDirectory(runsRoot, basename(runsRoot))
        : undefined
    const runDirectory = join(await realpath(runsRoot), digestName)
    let existingCause: unknown
    try {
      await mkdir(runDirectory, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (cause) {
      if (!isExisting(cause)) throw cause
      existingCause = cause
    }
    const identity = await verifyPrivateDirectory(runDirectory, "run_directory")
    await syncDirectory(dirname(runDirectory))
    const after = await verifyPrivateDirectory(runDirectory, "run_directory")
    if (identity.dev !== after.dev || identity.ino !== after.ino)
      throw new ProjectError("PATH_INVALID", { artifact: "run_directory" })
    if (parentBefore !== undefined) {
      const parentAfter = await verifyPrivateDirectory(runsRoot, basename(runsRoot))
      if (parentBefore.dev !== parentAfter.dev || parentBefore.ino !== parentAfter.ino)
        throw new ProjectError("PATH_INVALID", { artifact: basename(runsRoot) })
    }
    if (existingCause !== undefined) {
      throw new ProjectError(
        "RUN_ALREADY_RESERVED",
        { digest: parsedDigest.data },
        { cause: existingCause },
      )
    }
    return { path: runDirectory, identity }
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "run_directory" }, { cause })
  }
}

async function validatePrivateRegularFile(root: string, projectRelative: string): Promise<void> {
  const target = await resolveProjectArtifactPath(root, projectRelative)
  await verifyPrivateRegularFile(target, basename(projectRelative))
  await resolveProjectArtifactPath(root, projectRelative)
}

function parseRelativeProjectPath(input: unknown): string {
  const parsed = RelativeProjectPathSchema.safeParse(input)
  if (!parsed.success) {
    throw new ProjectError(
      "PATH_INVALID",
      { artifact: "project_artifact" },
      { cause: parsed.error },
    )
  }
  return parsed.data
}

async function assertContained(root: string, target: string): Promise<void> {
  const targetRelative = relative(root, target)
  if (targetRelative.startsWith(`..${sep}`) || targetRelative === "..") {
    throw new ProjectError("PATH_INVALID", { artifact: "project_artifact" })
  }
}
