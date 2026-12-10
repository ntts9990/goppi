import { createHash } from "node:crypto"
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
import { readStableRegularFile } from "../project/file-descriptors.js"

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

/** Fixture seams: smaller limits, and a step after each file's bytes are read. */
export type PackageMeasurementHooks = Readonly<{
  maxFiles?: number
  maxBytes?: number
  maxEntries?: number
  afterFileRead?: (name: string) => Promise<void> | void
}>

/**
 * `start` measures once per measurement and `confirm` measures again to compare. Neither rejects:
 * every failure is a reason in the returned build.
 */
export type PackageMeasurement = Readonly<{
  start: () => Promise<ProducerBuild>
  confirm: () => Promise<ProducerBuild>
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
  let started: Promise<Measured> | undefined
  const first = () => {
    started ??= measurePackage(source, hooks)
    return started
  }
  const build = (measured: Measured): ProducerBuild => ({
    package_name: PRODUCER_PACKAGE_NAME,
    package_version: source.packageVersion,
    build_digest: "dirHash" in measured ? { dirHash: measured.dirHash } : null,
    build_digest_unavailable_reason: "reason" in measured ? measured.reason : null,
  })
  return Object.freeze({
    start: async () => build(await first()),
    confirm: async () => {
      const initial = await first()
      if (!("dirHash" in initial)) return build(initial)
      const current = await measurePackage(source, hooks)
      if (!("dirHash" in current)) return build(UNVERIFIABLE)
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
export function startPackageMeasurement(): Promise<ProducerBuild> {
  return processPackageMeasurement.start()
}

/**
 * The dirHash of the installed package root around the module: the nearest directory, at most
 * three levels above the module's own, with a `package.json` naming this goppi's npm name and version, whose
 * `dist/` holds the module. Every regular file under it counts but the top-level `node_modules`.
 */
async function measurePackage(
  source: PackageMeasurementSource,
  hooks: PackageMeasurementHooks,
): Promise<Measured> {
  try {
    const url = new URL(source.moduleUrl)
    if (url.protocol !== "file:") return UNVERIFIABLE
    const modulePath = fileURLToPath(url)
    if (/\.[cm]?ts$/u.test(modulePath)) return SOURCE_CHECKOUT
    const module = await realpath(modulePath)
    const root = await packageRoot(dirname(module), source.packageName, source.packageVersion)
    if (root === undefined || !module.startsWith(`${join(root, "dist")}${sep}`)) return UNVERIFIABLE
    for (const marker of CHECKOUT_MARKERS)
      if (await present(join(root, marker))) return SOURCE_CHECKOUT
    return { dirHash: calculateDirHash(await packageFiles(root, hooks)) }
  } catch {
    return UNVERIFIABLE
  }
}

async function packageRoot(
  directory: string,
  name: string,
  version: string,
): Promise<string | undefined> {
  let candidate = directory
  for (let level = 0; level <= PACKAGE_ROOT_LEVELS; level += 1) {
    const manifestPath = join(candidate, "package.json")
    if (await present(manifestPath)) {
      const manifest = parseUtf8Json(
        await readStableRegularFile(manifestPath, PACKAGE_MANIFEST_MAX_BYTES),
      )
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

async function packageFiles(root: string, hooks: PackageMeasurementHooks): Promise<DirHashFile[]> {
  const maxFiles = hooks.maxFiles ?? PACKAGE_MAX_FILES
  const maxEntries = hooks.maxEntries ?? PACKAGE_MAX_ENTRIES
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > PACKAGE_MAX_ENTRIES)
    throw new TypeError("PACKAGE_ENTRY_LIMIT_INVALID")
  let remainingBytes = BigInt(hooks.maxBytes ?? PACKAGE_MAX_BYTES)
  const files: DirHashFile[] = []
  const entries: PackageEntrySnapshot[] = []
  let visitedEntries = 0
  const visit = async (relative: string): Promise<void> => {
    const directory = relative === "" ? root : join(root, relative)
    const before = await lstat(directory, { bigint: true })
    if (!before.isDirectory()) throw new TypeError("PACKAGE_DIRECTORY_CHANGED")
    const directoryEntries = await opendir(directory)
    const names: string[] = []
    try {
      let entry = await directoryEntries.read()
      while (entry !== null) {
        if (!(relative === "" && entry.name === "node_modules")) {
          visitedEntries += 1
          if (visitedEntries > maxEntries) throw new TypeError("PACKAGE_ENTRY_LIMIT_EXCEEDED")
          names.push(entry.name)
        }
        entry = await directoryEntries.read()
      }
    } finally {
      await directoryEntries.close()
    }
    const after = await lstat(directory, { bigint: true })
    if (!sameDirectoryIdentity(before, after)) throw new TypeError("PACKAGE_DIRECTORY_CHANGED")
    entries.push(packageEntrySnapshot(directory, after, "directory"))
    for (const entry of names) {
      const name = relative === "" ? entry : `${relative}/${entry}`
      if (!isDirHashName(name)) throw new TypeError("PACKAGE_NAME_INVALID")
      const path = join(root, name)
      const stats = await lstat(path, { bigint: true })
      if (stats.isDirectory()) await visit(name)
      else if (stats.isFile() && files.length < maxFiles) {
        const bytes = await readStableRegularFile(path, remainingBytes, {
          afterRead: () => hooks.afterFileRead?.(name),
        })
        const current = await lstat(path, { bigint: true })
        if (!sameEntrySnapshot(stats, current, "file")) throw new TypeError("PACKAGE_FILE_CHANGED")
        entries.push(packageEntrySnapshot(path, stats, "file"))
        remainingBytes -= BigInt(bytes.length)
        files.push({ name, sha256: createHash("sha256").update(bytes).digest("hex") })
      } else throw new TypeError("PACKAGE_ENTRY_INVALID")
    }
  }
  await visit("")
  for (const entry of entries) {
    const current = await lstat(entry.path, { bigint: true })
    if (!sameEntrySnapshot(entry, current, entry.kind)) throw new TypeError("PACKAGE_ENTRY_CHANGED")
  }
  return files
}

type PackageEntryKind = "directory" | "file"
type PackageEntryMetadata = Readonly<{
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}>
type PackageEntrySnapshot = PackageEntryMetadata &
  Readonly<{ path: string; kind: PackageEntryKind }>

function packageEntrySnapshot(
  path: string,
  stats: PackageEntryMetadata,
  kind: PackageEntryKind,
): PackageEntrySnapshot {
  return {
    path,
    kind,
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  }
}

function sameDirectoryIdentity(
  before: PackageEntryMetadata & { isDirectory: () => boolean },
  after: PackageEntryMetadata & { isDirectory: () => boolean },
): boolean {
  return (
    before.isDirectory() &&
    after.isDirectory() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  )
}

function sameEntrySnapshot(
  expected: PackageEntryMetadata,
  current: PackageEntryMetadata & { isDirectory: () => boolean; isFile: () => boolean },
  kind: PackageEntryKind,
): boolean {
  return (
    (kind === "directory" ? current.isDirectory() : current.isFile()) &&
    expected.dev === current.dev &&
    expected.ino === current.ino &&
    expected.size === current.size &&
    expected.mtimeNs === current.mtimeNs &&
    expected.ctimeNs === current.ctimeNs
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
