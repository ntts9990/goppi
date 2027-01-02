import { createHash } from "node:crypto"
import { addAbortListener } from "node:events"
import type { BigIntStats } from "node:fs"
import { lstat, opendir, realpath } from "node:fs/promises"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

import {
  calculateDirHash,
  type DirHashFile,
  isDirHashName,
} from "../content-addressing/dir-hash.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import {
  type BuildDigestUnavailableReason,
  PRODUCER_PACKAGE_NAME,
  type ProducerBuild,
} from "../contracts/producer-build.js"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-info.js"
import { readStableRegularFile, sameFileState } from "../project/file-descriptors.js"

/** Entries directly in a package root that mark a source checkout, whatever their kind. */
const CHECKOUT_MARKERS = ["src", "pnpm-lock.yaml", "tsconfig.json"] as const
/** Ancestors above the module's directory that may hold its package root. */
const PACKAGE_ROOT_LEVELS = 3
const PACKAGE_MANIFEST_MAX_BYTES = 64n * 1024n
/** This measurer's limits, as for the installed Pi runtime; the dirHash value has none. */
const PACKAGE_MAX_FILES = 10_000
const PACKAGE_MAX_BYTES = 256 * 1024 * 1024
/** Also bounds empty directories and other non-file entries during recursive traversal. */
const PACKAGE_MAX_ENTRIES = 50_000
/** Passes over files whose links change: enough to outlast an installation in another project. */
const PACKAGE_MAX_PASSES = 300
const PACKAGE_MEASUREMENT_MAX_MS = 5_000

/**
 * The goppi that runs: one of its module URLs and the npm package name and version it was built
 * with. The record names the producer `goppi` whatever the npm name; the name here only finds the
 * installed package's own manifest.
 */
export type PackageMeasurementSource = Readonly<{
  moduleUrl: string
  packageName: string
  packageVersion: string
}>

/** Fixture seams: smaller limits, and a step after each read of a file's bytes. */
export type PackageMeasurementHooks = Readonly<{
  maxFiles?: number
  maxBytes?: number
  maxEntries?: number
  maxPasses?: number
  afterFileRead?: (name: string) => Promise<void> | void
}>

/**
 * `start` measures once per measurement and `confirm` measures again to compare. The initial
 * scan keeps its original owner and result. Other callers can cancel their wait for it.
 * Failures are reasons in the returned build.
 */
export type PackageMeasurement = Readonly<{
  start: (signal?: AbortSignal) => Promise<ProducerBuild>
  confirm: (signal?: AbortSignal) => Promise<ProducerBuild>
}>

type Measured = Readonly<{ dirHash: string }> | Readonly<{ reason: BuildDigestUnavailableReason }>

const UNVERIFIABLE: Measured = { reason: "package_unverifiable" }
const SOURCE_CHECKOUT: Measured = { reason: "source_checkout" }

/**
 * Measures the goppi package installed around a module. The first measurement is the start; each
 * confirmation measures again, and a different value is `package_changed_during_run` and a failed
 * one `package_unverifiable`. What ran between the module's load and the start is not covered.
 */
export function createPackageMeasurement(
  source: PackageMeasurementSource,
  hooks: PackageMeasurementHooks = {},
): PackageMeasurement {
  let started: { result: Promise<Measured>; signal: AbortSignal | undefined } | undefined
  const first = async (signal: AbortSignal | undefined) => {
    started ??= { result: measurePackage(source, hooks, signal), signal }
    if (signal === undefined || started.signal === signal) return started.result
    const cancelled = Promise.withResolvers<Measured>()
    const listener = addAbortListener(signal, () => cancelled.resolve(UNVERIFIABLE))
    try {
      return await Promise.race([started.result, cancelled.promise])
    } finally {
      listener[Symbol.dispose]()
    }
  }
  const build = (measured: Measured): ProducerBuild => ({
    package_name: PRODUCER_PACKAGE_NAME,
    package_version: source.packageVersion,
    build_digest: "dirHash" in measured ? { dirHash: measured.dirHash } : null,
    build_digest_unavailable_reason: "reason" in measured ? measured.reason : null,
  })
  return Object.freeze({
    start: async (signal?: AbortSignal) => {
      const measured = signal?.aborted ? UNVERIFIABLE : await first(signal)
      return build(signal?.aborted ? UNVERIFIABLE : measured)
    },
    confirm: async (signal?: AbortSignal) => {
      if (signal?.aborted) return build(UNVERIFIABLE)
      const initial = await first(signal)
      if (signal?.aborted) return build(UNVERIFIABLE)
      if (!("dirHash" in initial)) return build(initial)
      const current = await measurePackage(source, hooks, signal)
      if (signal?.aborted || !("dirHash" in current)) return build(UNVERIFIABLE)
      return build(
        current.dirHash === initial.dirHash ? initial : { reason: "package_changed_during_run" },
      )
    },
  })
}

/** The measurement of the goppi package this process runs from. */
export const processPackageMeasurement: PackageMeasurement = createPackageMeasurement({
  moduleUrl: import.meta.url,
  packageName: PACKAGE_NAME,
  packageVersion: PACKAGE_VERSION,
})

/** Starts this process's measurement; a long-lived host calls it once it starts serving. */
export function startPackageMeasurement(signal?: AbortSignal): Promise<ProducerBuild> {
  return processPackageMeasurement.start(signal)
}

/**
 * The dirHash of the installed package root around the module: the nearest directory, at most
 * three levels above the module's own, with a `package.json` naming this goppi's npm name and version, whose
 * `dist/` holds the module. Every regular file under it counts but the top-level `node_modules`.
 */
async function measurePackage(
  source: PackageMeasurementSource,
  hooks: PackageMeasurementHooks,
  externalSignal: AbortSignal | undefined,
): Promise<Measured> {
  const deadline = performance.now() + PACKAGE_MEASUREMENT_MAX_MS
  const timeout = new AbortController()
  const signal =
    externalSignal === undefined
      ? timeout.signal
      : AbortSignal.any([externalSignal, timeout.signal])
  const checkBudget = () => {
    signal.throwIfAborted()
    if (performance.now() >= deadline) throw new TypeError("PACKAGE_MEASUREMENT_TIME_LIMIT")
  }
  // Interrupt an active file read's retry delay as well as checking elapsed time between steps.
  const timer = setTimeout(() => timeout.abort(), PACKAGE_MEASUREMENT_MAX_MS)
  timer.unref()
  try {
    checkBudget()
    const url = new URL(source.moduleUrl)
    if (url.protocol !== "file:") return UNVERIFIABLE
    const modulePath = fileURLToPath(url)
    if (/\.[cm]?ts$/u.test(modulePath)) return SOURCE_CHECKOUT
    const module = await realpath(modulePath)
    const root = await packageRoot(dirname(module), source.packageName, source.packageVersion, {
      signal,
      checkBudget,
    })
    checkBudget()
    if (root === undefined || !module.startsWith(`${join(root, "dist")}${sep}`)) return UNVERIFIABLE
    for (const marker of CHECKOUT_MARKERS) {
      const found = await present(join(root, marker))
      checkBudget()
      if (found) return SOURCE_CHECKOUT
    }
    const dirHash = calculateDirHash(await packageFiles(root, hooks, { signal, checkBudget }))
    checkBudget()
    return { dirHash }
  } catch {
    return UNVERIFIABLE
  } finally {
    clearTimeout(timer)
  }
}

type MeasurementBudget = Readonly<{ signal: AbortSignal; checkBudget: () => void }>

async function packageRoot(
  directory: string,
  name: string,
  version: string,
  { signal, checkBudget }: MeasurementBudget,
): Promise<string | undefined> {
  let candidate = directory
  for (let level = 0; level <= PACKAGE_ROOT_LEVELS; level += 1) {
    checkBudget()
    const manifestPath = join(candidate, "package.json")
    if (await present(manifestPath)) {
      checkBudget()
      const manifest = parseUtf8Json(
        await readStableRegularFile(manifestPath, PACKAGE_MANIFEST_MAX_BYTES, { signal }),
      )
      checkBudget()
      return typeof manifest === "object" &&
        manifest !== null &&
        "name" in manifest &&
        manifest.name === name &&
        "version" in manifest &&
        manifest.version === version
        ? realpath(candidate)
        : undefined
    }
    candidate = dirname(candidate)
  }
  return undefined
}

/**
 * The SHA-256 of every file that counts. After the first reads, a pass over all files must find each
 * one as it was before its last read, and then each directory as it was listed. So the package had
 * exactly these files at one moment: when that pass began.
 *
 * As in `readStableRegularFile`, a changed change time alone means another read of the file, whose
 * content must be the same, and then another pass: a package store that hard-links the file into
 * another project changes that time. A directory has no hard links, so any change to it is refused.
 */
async function packageFiles(
  root: string,
  hooks: PackageMeasurementHooks,
  { signal, checkBudget }: MeasurementBudget,
): Promise<DirHashFile[]> {
  const maxFiles = hooks.maxFiles ?? PACKAGE_MAX_FILES
  const maxEntries = hooks.maxEntries ?? PACKAGE_MAX_ENTRIES
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > PACKAGE_MAX_ENTRIES)
    throw new TypeError("PACKAGE_ENTRY_LIMIT_INVALID")
  let remainingBytes = BigInt(hooks.maxBytes ?? PACKAGE_MAX_BYTES)
  const files: (DirHashFile & Seen)[] = []
  const directories: Seen[] = []
  let visitedEntries = 0
  const fileSha256 = async (name: string, maxBytes: bigint): Promise<string> => {
    const bytes = await readStableRegularFile(join(root, name), maxBytes, {
      signal,
      afterRead: () => hooks.afterFileRead?.(name),
    })
    checkBudget()
    return createHash("sha256").update(bytes).digest("hex")
  }
  const visit = async (relative: string): Promise<void> => {
    checkBudget()
    const directory = relative === "" ? root : join(root, relative)
    const before = await lstat(directory, { bigint: true })
    checkBudget()
    if (!before.isDirectory()) throw new TypeError("PACKAGE_DIRECTORY_CHANGED")
    const directoryEntries = await opendir(directory)
    const names: string[] = []
    try {
      for (;;) {
        checkBudget()
        const entry = await directoryEntries.read()
        if (entry === null) break
        if (!(relative === "" && entry.name === "node_modules")) {
          visitedEntries += 1
          if (visitedEntries > maxEntries) throw new TypeError("PACKAGE_ENTRY_LIMIT_EXCEEDED")
          names.push(entry.name)
        }
      }
    } finally {
      await directoryEntries.close()
    }
    checkBudget()
    const after = await lstat(directory, { bigint: true })
    if (!sameDirectory(before, after)) throw new TypeError("PACKAGE_DIRECTORY_CHANGED")
    directories.push({ name: relative, stats: after })
    for (const entry of names) {
      checkBudget()
      const name = relative === "" ? entry : `${relative}/${entry}`
      if (!isDirHashName(name)) throw new TypeError("PACKAGE_NAME_INVALID")
      const path = join(root, name)
      const stats = await lstat(path, { bigint: true })
      checkBudget()
      if (stats.isDirectory()) await visit(name)
      else if (stats.isFile() && files.length < maxFiles) {
        const sha256 = await fileSha256(name, remainingBytes)
        remainingBytes -= stats.size
        files.push({ name, stats, sha256 })
      } else throw new TypeError("PACKAGE_ENTRY_INVALID")
    }
  }
  /** Whether no file changed since its last read. One that may have changed is read again. */
  const filesUnchanged = async (): Promise<boolean> => {
    let unchanged = true
    for (const file of files) {
      checkBudget()
      const current = await lstat(join(root, file.name), { bigint: true })
      checkBudget()
      if (!sameFileState(file.stats, current)) throw new TypeError("PACKAGE_FILE_CHANGED")
      if (file.stats.ctimeNs === current.ctimeNs) continue
      if ((await fileSha256(file.name, current.size)) !== file.sha256)
        throw new TypeError("PACKAGE_FILE_CHANGED")
      file.stats = current
      unchanged = false
    }
    return unchanged
  }
  await visit("")
  // Without a pause, because no file may change between its last read and the end of the last pass.
  for (let passes = 1; !(await filesUnchanged()); passes += 1)
    if (passes >= (hooks.maxPasses ?? PACKAGE_MAX_PASSES))
      throw new TypeError("PACKAGE_FILE_CHANGED")
  for (const { name, stats } of directories) {
    checkBudget()
    if (!sameDirectory(stats, await lstat(join(root, name), { bigint: true })))
      throw new TypeError("PACKAGE_DIRECTORY_CHANGED")
  }
  checkBudget()
  return files
}

/** A file before its last read, or a directory when it was listed; the name is relative to the root. */
type Seen = { readonly name: string; stats: BigIntStats }

function sameDirectory(seen: BigIntStats, current: BigIntStats): boolean {
  return (
    current.isDirectory() &&
    seen.dev === current.dev &&
    seen.ino === current.ino &&
    seen.size === current.size &&
    seen.mtimeNs === current.mtimeNs &&
    seen.ctimeNs === current.ctimeNs
  )
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false
    throw cause
  }
}
