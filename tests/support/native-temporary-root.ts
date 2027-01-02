import { randomBytes } from "node:crypto"
import type { Stats } from "node:fs"
import { chmod, chown, lstat, mkdir, readdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isExisting } from "../../src/project/private-filesystem.js"
import { NATIVE_RUN_DIRECTORY_MAX_BYTES } from "../../src/runtime/native-run-directory.js"
import { NATIVE_RUN_DIRECTORY_NAME_LENGTH } from "../../src/runtime/native-store.js"
import { removeTree } from "./same-path-snapshot.js"

const NAME_ATTEMPTS = 5

/**
 * What a run may leave: the compile caches of the tools that load TypeScript, and the copies of
 * executables that Goppi keeps for the next run of the same user.
 */
const KEPT = /^(?:tsx-\d+|node-compile-cache|jiti|goppi-\d+-executables)$/u
/** The names of a failed check that are printed; the first ones show which helper made them. */
const SHOWN_NAMES = 20

/**
 * Gives one Vitest run its own temporary directory, so that no test writes to the directories that
 * the Goppi runs of this user share. At the end it fails the run when a test left something there,
 * and then removes that one directory. Other programs keep the `TMPDIR` of the caller, so what they
 * make at the same time is neither counted nor removed. A test that names `/tmp` itself is not seen.
 *
 * The name must stay short enough for a native run directory. The `TMPDIR` of the caller is used
 * when it is; the next choice is `/dev/shm` when that `TMPDIR` is in it, because it is in memory and
 * the tests write many small files. Then follows `/var/tmp`, which is on a disk where `/tmp` can be
 * held in memory.
 */
// biome-ignore lint/style/noDefaultExport: Vitest loads a global setup file through a default export.
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  // The storage check names the file system of its `TMPDIR` in its record, so it must test there.
  // Other programs use that directory too, so nothing in it can be counted as left by a test.
  if (process.env["GOPPI_TEST_KEEP_TMPDIR"] === "1") return undefined
  const root = await shortTemporaryDirectory()
  const names = ["TMPDIR", "TMP", "TEMP"] as const
  const previous = names.map((name) => [name, process.env[name]] as const)
  for (const name of names) process.env[name] = root
  return async () => {
    for (const [name, value] of previous)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    const { left, problems } = await leftInTemporaryRoot(root)
    if (left.length > 0) failRun(leftMessage(left))
    for (const problem of problems)
      failRun(`TEST_TEMPORARY_CHECK_FAILED: ${JSON.stringify(root)}: ${messageOf(problem)}`)
    try {
      await removeTree(root)
    } catch (cause) {
      failRun(`TEST_TEMPORARY_DIRECTORY_STAYS: ${JSON.stringify(root)}: ${messageOf(cause)}`)
    }
  }
}

/** Vitest 4.1.12 prints an error that a teardown throws and still exits with 0, so nothing throws. */
function failRun(message: string): void {
  process.exitCode = 1
  console.error(message)
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * The entries that the tests of a run left in its temporary directory, by their path in it, and the
 * errors that kept a part of it from being read. An error does not hide what the rest holds.
 */
export async function leftInTemporaryRoot(
  root: string,
): Promise<Readonly<{ left: readonly string[]; problems: readonly unknown[] }>> {
  const runRoot = `goppi-${process.geteuid?.()}`
  const left: string[] = []
  const problems: unknown[] = []
  const list = async (path: string): Promise<readonly string[]> => {
    try {
      return (await readdir(path)).sort()
    } catch (cause) {
      problems.push(cause)
      return []
    }
  }
  try {
    const { mode } = await directoryAt(root)
    if ((mode & 0o700) !== 0o700) {
      problems.push(new Error(`a test changed its mode to ${(mode & 0o777).toString(8)}`))
      await chmod(root, 0o700)
    }
  } catch (cause) {
    return { left, problems: [...problems, cause] }
  }
  for (const name of await list(root)) {
    if (KEPT.test(name)) continue
    const path = join(root, name)
    // Goppi keeps this directory of native runs; each run removes its own directory in it. chmod
    // follows a link, so an entry of that name that is not a directory is only something left.
    const isRunRoot = name === runRoot && (await directoryAt(path).catch(() => null)) !== null
    if (isRunRoot) {
      await chmod(path, 0o700).catch((cause) => problems.push(cause))
      for (const run of await list(path)) left.push(`${name}/${run}`)
    } else left.push(name)
  }
  return { left, problems }
}

async function directoryAt(path: string): Promise<Stats> {
  const stats = await lstat(path)
  if (!stats.isDirectory()) throw new Error("a test put something else in the place of a directory")
  return stats
}

function leftMessage(left: readonly string[]): string {
  const more = left.length - SHOWN_NAMES
  return [
    `TEST_TEMPORARY_FILES_LEFT: the tests of this run left ${left.length} entries in their temporary directory.`,
    ...left.slice(0, SHOWN_NAMES).map((name) => `  ${JSON.stringify(name)}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
    "Make each directory with temporaryDirectory(), or call ownTemporaryRoot() in beforeEach when the",
    "code under test writes there (tests/support/temporary-directory.ts). This run removes them now.",
  ].join("\n")
}

/** A new directory below the first of the bases that leaves room for a native run directory. */
export async function shortTemporaryDirectory(): Promise<string> {
  for (const base of temporaryBases(await realpath(tmpdir()))) {
    const parent = await realpath(base)
    if (testRunDirectoryBytes(parent, process.geteuid?.() ?? 0) <= NATIVE_RUN_DIRECTORY_MAX_BYTES)
      return makeTemporaryDirectory(parent)
  }
  throw new Error("no temporary directory is short enough for a native run directory")
}

export function temporaryBases(temporary: string): readonly string[] {
  return [temporary, ...(temporary.startsWith("/dev/shm/") ? ["/dev/shm"] : []), "/var/tmp", "/tmp"]
}

/** The length of the working directory of a native run in a temporary directory of the tests. */
export function testRunDirectoryBytes(parent: string, user: number): number {
  return Buffer.byteLength(
    join(
      parent,
      temporaryName(),
      `goppi-${user}`,
      "0".repeat(NATIVE_RUN_DIRECTORY_NAME_LENGTH),
      "w",
    ),
  )
}

/** Six characters, which is what fits below the `/tmp` of macOS. `g-` tells whose it is. */
function temporaryName(): string {
  return `g-${randomBytes(2).toString("hex")}`
}

export async function makeTemporaryDirectory(parent: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const path = join(parent, temporaryName())
    try {
      await mkdir(path, { mode: 0o700 })
      // macOS gives a new directory the group of its parent, which is wheel in /tmp.
      await chown(path, process.geteuid?.() ?? -1, process.getegid?.() ?? -1)
      return path
    } catch (cause) {
      if (!isExisting(cause) || attempt === NAME_ATTEMPTS) throw cause
    }
  }
}
