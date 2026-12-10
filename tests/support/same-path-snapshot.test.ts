import {
  appendFile,
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { HOST_TEMPORARY_ROOT } from "./host-temporary-root.mjs"
import { captureSamePath, removeTree, type SamePathSnapshot } from "./same-path-snapshot.js"

// `after` runs after each child the helper copies, as a broken copy or another writer would act;
// null leaves every copy as `fs.cp` made it. A refused root must be refused before any read, so
// reading `/` fails here instead of walking the whole file system.
const copying = vi.hoisted(() => ({
  after: null as ((destination: string) => Promise<void>) | null,
}))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    cp: async (...input: Parameters<typeof actual.cp>) => {
      await actual.cp(...input)
      await copying.after?.(String(input[1]))
    },
    lstat: async (...input: Parameters<typeof actual.lstat>) => {
      if (input[0] === "/") throw new Error("TEST_READ_THE_FILE_SYSTEM_ROOT")
      return actual.lstat(...input)
    },
  }
})

const describePosix = process.platform === "win32" ? describe.skip : describe
const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.())
const parents: string[] = []
const snapshots: SamePathSnapshot[] = []

afterEach(async () => {
  copying.after = null
  for (const snapshot of snapshots.splice(0)) await snapshot.dispose()
  for (const parent of parents.splice(0)) await removeTree(parent)
})

/**
 * A small tree under a private parent: a read-only file, a private directory and a link in a root
 * of mode 0750 that takes this process's own group, as a task fixture's root does, whatever group
 * the parent has. `state.js` is its last entry in inventory order.
 */
async function tree(): Promise<string> {
  const parent = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-same-path-"))
  parents.push(parent)
  const root = join(parent, "root")
  await mkdir(root, { mode: 0o700 })
  await chown(root, process.getuid?.() ?? -1, process.getgid?.() ?? -1)
  await chmod(root, 0o750)
  await mkdir(join(root, "records"), { mode: 0o700 })
  await writeFile(join(root, "records/sealed.json"), '{"verdict":"accept"}\n', { mode: 0o444 })
  await writeFile(join(root, "state.js"), "export const state = 'pending'\n", { mode: 0o600 })
  await utimes(join(root, "state.js"), 1_000, 2_000)
  await symlink("records/sealed.json", join(root, "latest"))
  return root
}

async function capture(root: string): Promise<SamePathSnapshot> {
  const snapshot = await captureSamePath(root)
  snapshots.push(snapshot)
  return snapshot
}

/**
 * `lstat` of the root and of every directory under it, by relative path, as the device and inode
 * numbers that tell whether a path still leads to the directory it did. Files and links are left
 * out: a restore writes each of them anew.
 */
async function directoryIdentities(
  root: string,
): Promise<Record<string, { dev: number; ino: number }>> {
  const found: Record<string, { dev: number; ino: number }> = {}
  const visit = async (path: string, relativePath: string): Promise<void> => {
    const stats = await lstat(path)
    if (!stats.isDirectory()) return
    found[relativePath] = { dev: stats.dev, ino: stats.ino }
    for (const name of (await readdir(path)).sort())
      await visit(join(path, name), relativePath === "." ? name : `${relativePath}/${name}`)
  }
  await visit(root, ".")
  return found
}

describePosix("same-path snapshot", () => {
  it.each([
    ["the root still there", false],
    ["the root removed", true],
  ])(
    "puts the captured bytes, modes, timestamps and link text back with %s",
    async (_case, gone) => {
      const root = await tree()
      const snapshot = await capture(root)
      await chmod(join(root, "records/sealed.json"), 0o644)
      await writeFile(join(root, "records/sealed.json"), '{"verdict":"reject"}\n')
      await rm(join(root, "latest"))
      await writeFile(join(root, "added.txt"), "left by a test\n")
      await chmod(root, 0o700)
      if (gone) await rm(root, { recursive: true, force: true })
      await snapshot.restore()
      expect(await readFile(join(root, "records/sealed.json"), "utf8")).toBe(
        '{"verdict":"accept"}\n',
      )
      expect((await stat(join(root, "records/sealed.json"))).mode & 0o777).toBe(0o444)
      expect((await stat(join(root, "records"))).mode & 0o777).toBe(0o700)
      expect((await stat(root)).mode & 0o777).toBe(0o750)
      expect((await stat(join(root, "state.js"))).mtimeMs).toBe(2_000_000)
      expect(await readlink(join(root, "latest"))).toBe("records/sealed.json")
      await expect(lstat(join(root, "added.txt"))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("restores each file as a new single-link inode, never a link to the kept copy", async () => {
    const root = await tree()
    const snapshot = await capture(root)
    await snapshot.restore()
    const restored = await stat(join(root, "state.js"))
    const kept = await stat(join(snapshot.kept, "state.js"))
    expect(restored.nlink).toBe(1)
    expect(restored.ino).not.toBe(kept.ino)
  })

  // Docker Desktop answers the daemon's lookups under a directory that has been bind-mounted from
  // that directory for as long as it is the same one. Once it is removed and made again at its
  // path, every path beneath it is absent to the daemon until the directory itself is mounted, so
  // a restore that replaces the root makes the next bind under it fail on a real daemon.
  it("keeps the root and every directory under it on the device and inode they had", async () => {
    const root = await tree()
    await mkdir(join(root, "workspaces/cal-1/ws"), { recursive: true })
    await writeFile(
      join(root, "workspaces/cal-1/ws/state.js"),
      "export const state = 'calibrated'\n",
    )
    const snapshot = await capture(root)
    const before = await directoryIdentities(root)
    // As a test leaves it: a subtree beside the kept ones and one under the first of them, a
    // rewritten file, a closed directory, another link.
    await mkdir(join(root, "attempts/pi-1/workspace"), { recursive: true })
    await mkdir(join(root, "records/pi-1/workspace"), { recursive: true })
    await chmod(join(root, "records/sealed.json"), 0o644)
    await writeFile(join(root, "records/sealed.json"), '{"verdict":"reject"}\n')
    await chmod(join(root, "records"), 0o000)
    await rm(join(root, "latest"))
    await symlink("workspaces", join(root, "latest"))
    await snapshot.restore()
    expect(await directoryIdentities(root)).toEqual(before)
    await expect(lstat(join(root, "attempts"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(join(root, "records/pi-1"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readlink(join(root, "latest"))).toBe("records/sealed.json")
  })

  it("makes again a directory a test removed and leaves the root as it was", async () => {
    const root = await tree()
    const snapshot = await capture(root)
    const before = await directoryIdentities(root)
    await rm(join(root, "records"), { recursive: true, force: true })
    await snapshot.restore()
    expect((await directoryIdentities(root))["."]).toEqual(before["."])
    expect((await stat(join(root, "records"))).mode & 0o777).toBe(0o700)
    expect((await stat(join(root, "records/sealed.json"))).mode & 0o777).toBe(0o444)
    expect(await readFile(join(root, "records/sealed.json"), "utf8")).toBe('{"verdict":"accept"}\n')
  })

  it("opens up a root and a directory a test left unreadable, keeping both", async () => {
    const root = await tree()
    const snapshot = await capture(root)
    const before = await directoryIdentities(root)
    await writeFile(join(root, "records/stray.json"), "{}\n")
    await chmod(join(root, "records"), 0o000)
    await chmod(root, 0o000)
    await snapshot.restore()
    expect(await directoryIdentities(root)).toEqual(before)
    expect((await stat(root)).mode & 0o777).toBe(0o750)
    expect((await stat(join(root, "records"))).mode & 0o777).toBe(0o700)
    await expect(lstat(join(root, "records/stray.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  // The kept copy itself is where a link a test puts could lead; nothing is written through it.
  it("replaces what a test left where a directory, a file and a link belong, following no link", async () => {
    const root = await tree()
    const snapshot = await capture(root)
    const sealed = await readFile(join(snapshot.kept, "records/sealed.json"))
    await rm(join(root, "records"), { recursive: true, force: true })
    await symlink(snapshot.kept, join(root, "records"))
    await rm(join(root, "state.js"))
    await mkdir(join(root, "state.js"))
    await writeFile(join(root, "state.js/inside.txt"), "left by a test\n")
    await rm(join(root, "latest"))
    await writeFile(join(root, "latest"), "not a link\n")
    await snapshot.restore()
    expect((await lstat(join(root, "records"))).isSymbolicLink()).toBe(false)
    expect(await readFile(join(root, "records/sealed.json"))).toEqual(sealed)
    expect((await stat(join(root, "state.js"))).isFile()).toBe(true)
    expect(await readlink(join(root, "latest"))).toBe("records/sealed.json")
    // The kept copy is as it was: the next restore checks it before it reads from it.
    await snapshot.restore()
  })

  it("refuses to capture a tree holding a hard link a copy cannot reproduce", async () => {
    const root = await tree()
    await link(join(root, "state.js"), join(root, "state-link.js"))
    await expect(captureSamePath(root)).rejects.toThrow("SAME_PATH_SNAPSHOT_HARD_LINK")
  })

  it("refuses to capture beside a kept-copy path it did not create and leaves that path alone", async () => {
    const root = await tree()
    await mkdir(`${root}.snapshot`, { mode: 0o700 })
    await writeFile(join(`${root}.snapshot`, "someone-else.txt"), "not this snapshot's\n")
    await expect(captureSamePath(root)).rejects.toMatchObject({ code: "EEXIST" })
    expect(await readFile(join(`${root}.snapshot`, "someone-else.txt"), "utf8")).toBe(
      "not this snapshot's\n",
    )
  })

  it.each([
    ["a relative path", "relative/root"],
    ["an empty path", ""],
    ["the file system root", "/"],
    ["a trailing slash", join(HOST_TEMPORARY_ROOT, "goppi-same-path-absent/")],
    ["a dot-dot segment", `${join(HOST_TEMPORARY_ROOT, "goppi-same-path-absent")}/../root`],
  ])("refuses a root given as %s before reading or writing anything", async (_kind, root) => {
    await expect(captureSamePath(root)).rejects.toThrow("SAME_PATH_SNAPSHOT_ROOT_INVALID")
  })

  it("refuses a kept copy that does not match the tree it was copied from, and removes it", async () => {
    const root = await tree()
    copying.after = async (destination) => {
      if (destination === join(`${root}.snapshot`, "state.js")) await appendFile(destination, " ")
    }
    await expect(captureSamePath(root)).rejects.toThrow("SAME_PATH_SNAPSHOT_COPY_MISMATCH")
    await expect(lstat(`${root}.snapshot`)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([
    {
      change: "one byte changed at the same size",
      apply: async (kept: string) => {
        const path = join(kept, "state.js")
        await writeFile(path, (await readFile(path, "utf8")).replace("pending", "pendinG"))
      },
    },
    { change: "a changed mode", apply: (kept: string) => chmod(join(kept, "state.js"), 0o640) },
    {
      change: "a link with another target",
      apply: async (kept: string) => {
        await rm(join(kept, "latest"))
        await symlink("records/sealed.jsn", join(kept, "latest"))
      },
    },
    {
      change: "an entry added after the last one",
      apply: (kept: string) => writeFile(join(kept, "zz-added.txt"), ""),
    },
    { change: "its last entry removed", apply: (kept: string) => rm(join(kept, "state.js")) },
  ])("refuses to restore from a kept copy with $change", async ({ apply }) => {
    const root = await tree()
    const snapshot = await capture(root)
    await apply(snapshot.kept)
    await expect(snapshot.restore()).rejects.toThrow("SAME_PATH_SNAPSHOT_COPY_CHANGED")
  })

  it.skipIf(otherGroup === undefined)(
    "refuses to restore from a kept copy with a file of another group",
    async () => {
      const root = await tree()
      const snapshot = await capture(root)
      await chown(join(snapshot.kept, "state.js"), process.getuid?.() ?? -1, otherGroup ?? -1)
      await expect(snapshot.restore()).rejects.toThrow("SAME_PATH_SNAPSHOT_COPY_CHANGED")
    },
  )

  it("refuses a restored root another writer changed while it was being restored", async () => {
    const root = await tree()
    const snapshot = await capture(root)
    copying.after = async (destination) => {
      if (destination === join(root, "state.js")) await appendFile(destination, " ")
    }
    await expect(snapshot.restore()).rejects.toThrow("SAME_PATH_SNAPSHOT_RESTORE_MISMATCH")
  })

  // Under BSD semantics a new directory takes its parent's group; a root the restore makes must not.
  it.skipIf(otherGroup === undefined)(
    "gives the restored root its captured group under a parent of another group",
    async () => {
      const root = await tree()
      const snapshot = await capture(root)
      await rm(root, { recursive: true, force: true })
      await chown(join(root, ".."), process.getuid?.() ?? -1, otherGroup ?? -1)
      await snapshot.restore()
      expect((await stat(root)).gid).toBe(process.getgid?.())
      expect((await stat(join(root, "records"))).gid).toBe(process.getgid?.())
    },
  )
})
