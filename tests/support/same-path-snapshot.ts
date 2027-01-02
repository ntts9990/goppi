import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { chmod, chown, cp, lstat, mkdir, readdir, readFile, readlink, rm } from "node:fs/promises"
import { basename, join, resolve, sep } from "node:path"
// Imported by name, so that the fake timers of a test do not stop a removal.
import { setTimeout as sleep } from "node:timers/promises"

/** The waits between the attempts are 0.6 seconds together, and `rm` waits as long in each one. */
const REMOVE_ATTEMPTS = 4
const REMOVE_RETRY_MS = 100

/**
 * One directory tree copied beside itself once and put back at its own absolute path on demand,
 * for a fixture whose records name the paths they were made at, so that it is reusable only there.
 *
 * - Each file is cloned (`COPYFILE_FICLONE`: copy-on-write where the file system supports it, a
 *   byte copy elsewhere), so every copy is a new inode with one link, like a file written anew. A
 *   hard link cannot be reproduced by a copy, so a tree holding one is refused.
 * - A symbolic link is copied as its text (`verbatimSymlinks`) and never followed; a socket, FIFO
 *   or device is refused.
 * - `fs.cp` keeps file timestamps (`preserveTimestamps`) and modes but not a directory's owner, and
 *   a new directory on macOS takes its parent's group (BSD semantics). Each directory made here is
 *   therefore created private, given the captured owner and group, and only then filled.
 * - A restore puts the tree back in place, and a directory that is there stays the one it is.
 *   Docker Desktop answers the daemon's lookups under a directory that has been bind-mounted from
 *   that directory for as long as it is the same one; once it is removed and made again at its
 *   path, every path beneath it is absent to the daemon until the directory itself is mounted. So
 *   only a directory that is missing, or that a test left as something else, is made. Under the
 *   others what the test added is removed, each file and link is written anew from the kept copy,
 *   and their modes and owners are set again.
 * - Every copy is checked against the inventory taken at capture: relative path, kind, mode, owner,
 *   group, size, SHA-256 and link target. The kept copy is checked again before each restore and
 *   the restored root after it.
 *
 * Imports no product module: it copies bytes and compares what the file system reports.
 */
export type SamePathSnapshot = Readonly<{
  /** The kept copy, `<root>.snapshot`, which `restore` copies back and `dispose` removes. */
  kept: string
  /**
   * Puts the captured tree back at the root: in place where a directory is there, made where none
   * is, with what a test added under the root removed.
   */
  restore: () => Promise<void>
  /** Removes the kept copy. */
  dispose: () => Promise<void>
}>

type Entry = Readonly<{
  path: string
  kind: "directory" | "file" | "symlink"
  mode: number
  uid: number
  gid: number
  size: number | null
  sha256: string | null
  target: string | null
}>

const COPY = Object.freeze({
  recursive: true,
  mode: constants.COPYFILE_FICLONE,
  preserveTimestamps: true,
  verbatimSymlinks: true,
  force: false,
  errorOnExist: true,
})

/**
 * Copies `root`, an absolute path other than `/` in its normal form, to its sibling
 * `<root>.snapshot`, which must not exist yet, and returns the way back.
 */
export async function captureSamePath(root: string): Promise<SamePathSnapshot> {
  if (root === sep || resolve(root) !== root)
    throw new Error(`SAME_PATH_SNAPSHOT_ROOT_INVALID: ${root}`)
  const expected = await inventory(root)
  const top = expected[0]
  if (top?.kind !== "directory") throw new Error(`SAME_PATH_SNAPSHOT_ROOT_INVALID: ${root}`)
  const kept = `${root}.snapshot`
  const children = childrenOf(expected)
  // Fails on any existing entry, so a kept copy this call did not create is never removed below.
  await mkdir(kept, { mode: 0o700 })
  try {
    await fillTree(root, kept, top)
    expectInventory(expected, await inventory(kept), "SAME_PATH_SNAPSHOT_COPY_MISMATCH")
  } catch (cause) {
    await removeTree(kept)
    throw cause
  }
  return Object.freeze({
    kept,
    async restore() {
      expectInventory(expected, await inventory(kept), "SAME_PATH_SNAPSHOT_COPY_CHANGED")
      await putBack(kept, root, top, children)
      expectInventory(expected, await inventory(root), "SAME_PATH_SNAPSHOT_RESTORE_MISMATCH")
    },
    dispose: () => removeTree(kept),
  })
}

/** The inventory's entries under each directory, by that directory's own path, in its order. */
function childrenOf(expected: readonly Entry[]): ReadonlyMap<string, readonly Entry[]> {
  const children = new Map<string, Entry[]>()
  for (const entry of expected) {
    if (entry.path === ".") continue
    const cut = entry.path.lastIndexOf("/")
    const parent = cut < 0 ? "." : entry.path.slice(0, cut)
    children.set(parent, [...(children.get(parent) ?? []), entry])
  }
  return children
}

/** What is at `path`, or null when nothing is. */
function entryAt(path: string): Promise<Stats | null> {
  return lstat(path).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null
    throw cause
  })
}

/**
 * Puts the kept copy `from` back at `to` as `entry`, a directory, was: in place where a directory
 * is there, made as `fillTree` makes one where none is. A file or a link is written anew from the
 * kept copy. A directory's owner is set before anything is made below it, so that an entry takes
 * its group from the directory it belongs to under BSD semantics, and its mode last, so that a
 * directory a test closed can be filled before it is closed again.
 */
async function putBack(
  from: string,
  to: string,
  entry: Entry,
  children: ReadonlyMap<string, readonly Entry[]>,
): Promise<void> {
  const there = await entryAt(to)
  if (there === null || !there.isDirectory()) {
    if (there !== null) await removeTree(to)
    await mkdir(to, { mode: 0o700 })
    await fillTree(from, to, entry)
    return
  }
  if (there.uid !== entry.uid || there.gid !== entry.gid) await chown(to, entry.uid, entry.gid)
  if ((there.mode & 0o700) !== 0o700) await chmod(to, (there.mode & 0o7777) | 0o700)
  const wanted = children.get(entry.path) ?? []
  const names = new Set(wanted.map((child) => basename(child.path)))
  for (const name of await readdir(to)) if (!names.has(name)) await removeTree(join(to, name))
  for (const child of wanted) {
    const name = basename(child.path)
    if (child.kind === "directory") {
      await putBack(join(from, name), join(to, name), child, children)
      continue
    }
    if ((await entryAt(join(to, name))) !== null) await removeTree(join(to, name))
    await cp(join(from, name), join(to, name), COPY)
  }
  if (((await lstat(to)).mode & 0o7777) !== entry.mode) await chmod(to, entry.mode)
}

/** Gives the new private directory `to` the captured owner and group, fills it, then sets its mode. */
async function fillTree(from: string, to: string, top: Entry): Promise<void> {
  await chown(to, top.uid, top.gid)
  for (const name of (await readdir(from)).sort()) await cp(join(from, name), join(to, name), COPY)
  await chmod(to, top.mode)
}

/** Every entry under `root`, `root` itself first as `.`, in name order. */
async function inventory(root: string): Promise<readonly Entry[]> {
  const entries: Entry[] = []
  const visit = async (path: string, relativePath: string): Promise<void> => {
    const stats = await lstat(path)
    const owner = { path: relativePath, mode: stats.mode & 0o7777, uid: stats.uid, gid: stats.gid }
    if (stats.isDirectory()) {
      entries.push({ ...owner, kind: "directory", size: null, sha256: null, target: null })
      for (const name of (await readdir(path)).sort())
        await visit(join(path, name), relativePath === "." ? name : `${relativePath}/${name}`)
    } else if (stats.isSymbolicLink()) {
      const target = await readlink(path)
      entries.push({ ...owner, kind: "symlink", size: null, sha256: null, target })
    } else if (!stats.isFile()) {
      throw new Error(`SAME_PATH_SNAPSHOT_ENTRY_UNSUPPORTED: ${relativePath}`)
    } else if (stats.nlink !== 1) {
      throw new Error(`SAME_PATH_SNAPSHOT_HARD_LINK: ${relativePath}`)
    } else {
      const sha256 = createHash("sha256")
        .update(await readFile(path))
        .digest("hex")
      entries.push({ ...owner, kind: "file", size: stats.size, sha256, target: null })
    }
  }
  await visit(root, ".")
  return entries
}

function expectInventory(expected: readonly Entry[], actual: readonly Entry[], code: string): void {
  for (let index = 0; index < Math.max(expected.length, actual.length); index += 1) {
    const want = JSON.stringify(expected[index] ?? null)
    const got = JSON.stringify(actual[index] ?? null)
    if (want !== got) throw new Error(`${code}: expected ${want}, found ${got}`)
  }
}

/**
 * Removes a tree a test may have left unreadable: each directory gets its owner's rwx first. A
 * symbolic link is removed as a link, never followed. A child process of a test can still write or
 * remove files there for a moment after the test, so it tries again before it throws.
 */
export async function removeTree(path: string): Promise<void> {
  const openUp = async (directory: string): Promise<void> => {
    const stats = await entryAt(directory)
    if (stats === null || !stats.isDirectory()) return
    if ((stats.mode & 0o700) !== 0o700) await chmod(directory, (stats.mode & 0o7777) | 0o700)
    for (const name of await readdir(directory)) await openUp(join(directory, name))
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      await openUp(path)
      await rm(path, { recursive: true, force: true, maxRetries: 3 })
      return
    } catch (cause) {
      if (attempt === REMOVE_ATTEMPTS) throw cause
      await sleep(attempt * REMOVE_RETRY_MS)
    }
  }
}
