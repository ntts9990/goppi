import { randomBytes } from "node:crypto"
import { chmod, chown, mkdir, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isExisting } from "../../src/project/private-filesystem.js"
import { NATIVE_RUN_DIRECTORY_MAX_BYTES } from "../../src/runtime/native-run-directory.js"
import { NATIVE_RUN_DIRECTORY_NAME_LENGTH } from "../../src/runtime/native-store.js"

const NAME_ATTEMPTS = 5

/**
 * Gives one Vitest run its own temporary directory, so that no test writes to the directories that
 * the Goppi runs of this user share, and one removal at the end shows none of them behind. The name
 * must stay short enough for a native run directory. The `TMPDIR` of the caller is used when it
 * is; the next choice is `/dev/shm` when that `TMPDIR` is in it, because it is in memory and the
 * tests write many small files. Then follows `/var/tmp`, which is on a disk where `/tmp` can be held
 * in memory.
 */
// biome-ignore lint/style/noDefaultExport: Vitest loads a global setup file through a default export.
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  // The storage check names the file system of its `TMPDIR` in its record, so it must test there.
  if (process.env["GOPPI_TEST_KEEP_TMPDIR"] === "1") return undefined
  const root = await shortTemporaryDirectory()
  const names = ["TMPDIR", "TMP", "TEMP"] as const
  const previous = names.map((name) => [name, process.env[name]] as const)
  for (const name of names) process.env[name] = root
  return async () => {
    for (const [name, value] of previous)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    const runRoot = join(root, `goppi-${process.geteuid?.()}`)
    await chmod(runRoot, 0o700).catch(ignoreMissing)
    // The copies of verifiers are in a directory that cannot be listed, and rm cannot empty it.
    await chmod(`${runRoot}-executables/verifiers`, 0o700).catch(ignoreMissing)
    const left = await readdir(runRoot).catch(ignoreMissing)
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
    if (left !== undefined && left.length > 0)
      throw new Error(`tests left ${left.length} native run directories: ${left.join(" ")}`)
  }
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

function ignoreMissing(cause: unknown): undefined {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined
  throw cause
}
