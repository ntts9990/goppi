import { execFile, execFileSync } from "node:child_process"
import {
  appendFile,
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createNativeRunDirectory,
  locateNativeRunRoot,
  NATIVE_RUN_DIRECTORY_MAX_BYTES,
  nativeRunDirectoryBases,
  projectPackageType,
  removeAbandonedNativeRunDirectories,
  removeNativeRunDirectory,
  standsOutsideProject,
} from "../../src/runtime/native-run-directory.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  makeTemporaryDirectory,
  temporaryBases,
  testRunDirectoryBytes,
} from "../support/native-temporary-root.js"

const USER = process.geteuid?.() ?? 0
/** Another group of this user that gives no rights over the host. */
const OTHER_GROUP = otherGroup()
const created: string[] = []
afterEach(async () => {
  for (const path of created.splice(0)) {
    // rm(1) and rm() cannot remove a per-user root with entries while it cannot be listed.
    for (const name of await readdir(path))
      if (name.startsWith(`goppi-${USER}`) && (await lstat(join(path, name))).isDirectory())
        await chmod(join(path, name), 0o700)
    await rm(path, { recursive: true, force: true })
  }
})

function otherGroup(): number | undefined {
  const list = (option: string) =>
    execFileSync("id", [option], { encoding: "utf8" }).trim().split(" ")
  const names = list("-Gn")
  const at = list("-G").findIndex(
    (id, index) =>
      Number(id) !== process.getegid?.() &&
      !/^(?:root|wheel|sudo|admin|adm|disk|docker|lxd)$/u.test(names[index] ?? "root"),
  )
  return at === -1 ? undefined : Number(list("-G")[at])
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-run-directory-"))
  created.push(root)
  return root
}
/**
 * A base directory that is short enough to hold run directories: six characters below the system
 * temporary directory. On macOS that leaves room for a user ID of up to three digits.
 */
async function shortBase(): Promise<string> {
  const base = await realpath(await mkdtemp("/tmp/"))
  created.push(base)
  return base
}
async function runRoot(projectRoot: string): Promise<string> {
  return locateNativeRunRoot(projectRoot, [await shortBase()])
}
const mode = async (path: string) => (await lstat(path)).mode & 0o777

describe("root of native run directories", () => {
  it("is a private per-user directory below the first usable base", async () => {
    // Given
    const projectRoot = await project()
    const base = await shortBase()
    // When
    const root = await locateNativeRunRoot(projectRoot, [base])
    // Then
    expect(root).toBe(join(base, `goppi-${USER}`))
    expect(await mode(root)).toBe(0o300)
    expect(await locateNativeRunRoot(projectRoot, [base])).toBe(root)
  })
  it.skipIf(USER === 0)("cannot be listed, but each name in it can be opened", async () => {
    // Given: the user root of the system ignores directory modes, so it is not tested here
    const root = await runRoot(await project())
    await mkdir(join(root, "known"))
    // When / Then
    await expect(readdir(root)).rejects.toMatchObject({ code: "EACCES" })
    expect(await readdir(join(root, "known"))).toEqual([])
  })
  it("stops the listing of a root that its user opened", async () => {
    // Given: a user opens the mode to remove the executable copies
    const projectRoot = await project()
    const base = await shortBase()
    const root = await locateNativeRunRoot(projectRoot, [base])
    await chmod(root, 0o700)
    // When / Then
    expect(await locateNativeRunRoot(projectRoot, [base])).toBe(root)
    expect(await mode(root)).toBe(0o300)
  })
  it("leaves a base whose run directories would pass the socket path budget", async () => {
    // Given: the project's own parent is a usable directory, but its name is too long
    const projectRoot = await project()
    const long = join(await project(), "a".repeat(NATIVE_RUN_DIRECTORY_MAX_BYTES))
    await mkdir(long)
    const base = await shortBase()
    // When
    const root = await locateNativeRunRoot(projectRoot, [long, base])
    // Then
    expect(root).toBe(join(base, `goppi-${USER}`))
    expect(await readdir(long)).toEqual([])
    expect(Buffer.byteLength(join(root, "0".repeat(16), "w"))).toBeLessThanOrEqual(
      NATIVE_RUN_DIRECTORY_MAX_BYTES,
    )
  })
  it("leaves a base that is the project, by any name of the project", async () => {
    // Given: a project with a name short enough for run directories, and a link to it
    const projectRoot = await shortBase()
    const alias = join(await shortBase(), "p")
    await symlink(projectRoot, alias)
    // When / Then
    for (const base of [projectRoot, alias])
      await expect(locateNativeRunRoot(projectRoot, [base])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
      })
    expect(await readdir(projectRoot)).toEqual([])
  })
  it.each([
    [
      "a link",
      async (root: string) => {
        const elsewhere = join(dirname(root), "elsewhere")
        await mkdir(elsewhere, { mode: 0o700 })
        await symlink(elsewhere, root)
      },
    ],
    [
      "a directory that other users can use",
      async (root: string) => {
        await mkdir(root)
        await chmod(root, 0o755)
      },
    ],
    ["a file", async (root: string) => writeFile(root, "")],
  ])("leaves a base whose per-user root is %s", async (_label, occupy) => {
    // Given
    const projectRoot = await project()
    const taken = await shortBase()
    await occupy(join(taken, `goppi-${USER}`))
    const free = await shortBase()
    // When / Then
    await expect(locateNativeRunRoot(projectRoot, [taken])).rejects.toMatchObject({
      code: "RUN_DIRECTORY_UNAVAILABLE",
    })
    expect(await locateNativeRunRoot(projectRoot, [taken, free])).toBe(join(free, `goppi-${USER}`))
  })
  it.each([
    ["node_modules in the base", "node_modules", "directory"],
    ["node_modules beside the run directories", `goppi-${USER}/node_modules`, "directory"],
    ["a file of that name", "node_modules", "file"],
    ["a link of that name to nothing", `goppi-${USER}/node_modules`, "link"],
  ])("leaves a base with %s, which a process would read", async (_label, entry, kind) => {
    // Given: the base was used before
    const projectRoot = await project()
    const base = await shortBase()
    const free = await shortBase()
    const root = await locateNativeRunRoot(projectRoot, [base])
    const planted = join(base, entry)
    if (kind === "directory") await mkdir(planted)
    else if (kind === "file") await writeFile(planted, "{}")
    else await symlink("/nowhere", planted)
    // When / Then
    await expect(locateNativeRunRoot(projectRoot, [base])).rejects.toMatchObject({
      code: "RUN_DIRECTORY_UNAVAILABLE",
      context: { remediation: expect.stringContaining(planted) },
    })
    expect(await locateNativeRunRoot(projectRoot, [base, free])).toBe(join(free, `goppi-${USER}`))
    await rm(planted, { recursive: true })
    expect(await locateNativeRunRoot(projectRoot, [base])).toBe(root)
  })
  it("leaves a base that does not permit execution, and leaves no file there", async () => {
    // Given: access(2) answers so for a file system that is mounted noexec
    const projectRoot = await project()
    const [closed, free] = [await shortBase(), await shortBase()]
    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        access: async (path: string, access: number) => {
          if (path.startsWith(closed)) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
          return actual.access(path, access)
        },
      }
    })
    const { locateNativeRunRoot: locate } = await import(
      "../../src/runtime/native-run-directory.js"
    )
    vi.doUnmock("node:fs/promises")
    // When / Then
    expect(await locate(projectRoot, [closed, free])).toBe(join(free, `goppi-${USER}`))
    await expect(locate(projectRoot, [closed])).rejects.toMatchObject({
      code: "RUN_DIRECTORY_UNAVAILABLE",
    })
    for (const base of [closed, free]) {
      await chmod(join(base, `goppi-${USER}`), 0o700)
      expect(await readdir(join(base, `goppi-${USER}`))).toEqual([])
    }
  })
  it("is below the caller's TMPDIR, then /tmp, then /var/tmp", () => {
    vi.stubEnv("TMPDIR", "/chosen")
    expect(nativeRunDirectoryBases()).toEqual(["/chosen", "/tmp", "/var/tmp"])
    vi.unstubAllEnvs()
  })
  it("fits in the temporary directory of these tests on macOS and in shared memory", () => {
    for (const [parent, user] of [
      ["/private/tmp", 501],
      ["/dev/shm", 1000],
    ] as const)
      expect(testRunDirectoryBytes(parent, user)).toBeLessThanOrEqual(
        NATIVE_RUN_DIRECTORY_MAX_BYTES,
      )
    // The tests of a caller that chose shared memory stay in it.
    expect(temporaryBases("/dev/shm/long/name").slice(0, 2)).toEqual([
      "/dev/shm/long/name",
      "/dev/shm",
    ])
    expect(temporaryBases("/srv/name")).toEqual(["/srv/name", "/var/tmp", "/tmp"])
  })
  // Linux does this below a directory with the set-group-ID bit, and macOS below each directory.
  it.skipIf(OTHER_GROUP === undefined)(
    "gives the temporary directory of these tests the group of the user and not of its parent",
    async () => {
      const base = await project()
      await chown(base, USER, OTHER_GROUP ?? -1)
      await chmod(base, 0o2700)
      const plain = join(base, "plain")
      await mkdir(plain)
      expect((await lstat(plain)).gid).toBe(OTHER_GROUP)
      expect((await lstat(await makeTemporaryDirectory(base))).gid).toBe(process.getegid?.())
    },
  )
  it("leaves a base that is missing", async () => {
    // Given
    const projectRoot = await project()
    // When / Then
    await expect(
      locateNativeRunRoot(projectRoot, [join(await shortBase(), "missing")]),
    ).rejects.toMatchObject({ code: "RUN_DIRECTORY_UNAVAILABLE" })
  })
  it("compares directories by identity, not by name", async () => {
    // Given
    const projectRoot = await project()
    await mkdir(join(projectRoot, "a/b"), { recursive: true })
    const alias = join(await project(), "alias")
    await symlink(projectRoot, alias)
    // When / Then
    expect(await standsOutsideProject(projectRoot, join(projectRoot, "a/b"))).toBe(false)
    expect(await standsOutsideProject(projectRoot, join(alias, "a"))).toBe(false)
    expect(await standsOutsideProject(projectRoot, dirname(projectRoot))).toBe(true)
    expect(await standsOutsideProject(projectRoot, dirname(alias))).toBe(true)
  })
})

describe("run directory of one native attempt", () => {
  it("is fresh, private and named by the project's key", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    // When
    const run = await createNativeRunDirectory(store, root, "attempt")
    // Then
    expect(run.root).toBe(join(root, store.runDirectoryName("attempt")))
    expect(basename(run.root)).toMatch(/^[a-f0-9]{16}$/u)
    expect(basename(run.root)).not.toBe(
      (await createNativeAttemptStore(await project())).runDirectoryName("attempt"),
    )
    for (const directory of [run.root, run.work, run.home, run.tmp, run.snapshot])
      expect(await mode(directory), directory).toBe(0o700)
    expect((await readdir(run.root)).sort()).toEqual([
      "h",
      "owner.json",
      "package.json",
      "s",
      "t",
      "w",
    ])
    expect(JSON.parse(await readFile(join(run.root, "owner.json"), "utf8"))).toEqual({
      schema: "goppi.native_run_directory.v1",
      attempt_id: "attempt",
    })
    for (const directory of [run.work, run.home, run.tmp])
      expect(Buffer.byteLength(directory)).toBeLessThanOrEqual(NATIVE_RUN_DIRECTORY_MAX_BYTES)
  })
  it("never reuses a directory that is already there", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const run = await createNativeRunDirectory(store, root, "attempt")
    await writeFile(join(run.work, "kept"), "kept")
    // When / Then
    await expect(createNativeRunDirectory(store, root, "attempt")).rejects.toMatchObject({
      code: "EEXIST",
    })
    expect(await readFile(join(run.work, "kept"), "utf8")).toBe("kept")
  })
  it("is removed with all that the run left in it, and stays removed", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const run = await createNativeRunDirectory(store, await runRoot(projectRoot), "attempt")
    await mkdir(join(run.home, ".config/tool"), { recursive: true })
    await writeFile(join(run.home, ".config/tool/state"), "state", { mode: 0o400 })
    // When
    await removeNativeRunDirectory(run.owned)
    // Then
    await expect(lstat(run.root)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(removeNativeRunDirectory(run.owned)).resolves.toBeUndefined()
  })
  it("is removed by two callers at the same time without a failure of either", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const { owned, home } = await createNativeRunDirectory(
      store,
      await runRoot(projectRoot),
      "attempt",
    )
    for (let index = 0; index < 400; index += 1) {
      await mkdir(join(home, String(index)))
      await writeFile(join(home, String(index), "file"), "")
    }
    // When
    const removals = [0, 1, 2, 4].map(async (milliseconds) => {
      await delay(milliseconds)
      await removeNativeRunDirectory(owned)
    })
    // Then
    expect(await Promise.allSettled(removals)).toEqual(
      removals.map(() => ({ status: "fulfilled", value: undefined })),
    )
    await expect(lstat(owned.directory)).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("keeps its owner file until everything else is gone, so that a removal can go on later", async () => {
    // Given: a removal that fails at one entry, as one does that is cut off
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const run = await createNativeRunDirectory(store, await runRoot(projectRoot), "attempt")
    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        readdir: async (path: string) => (await actual.readdir(path)).sort().reverse(),
        rm: async (path: string, options: object) => {
          if (path === run.home) throw Object.assign(new Error("EIO"), { code: "EIO" })
          return actual.rm(path, options)
        },
      }
    })
    const cutOff = await import("../../src/runtime/native-run-directory.js")
    vi.doUnmock("node:fs/promises")
    // When
    await expect(cutOff.removeNativeRunDirectory(run.owned)).rejects.toThrow("EIO")
    // Then
    expect((await readdir(run.root)).sort()).toEqual(["h", "owner.json"])
    await removeNativeRunDirectory(run.owned)
    await expect(lstat(run.root)).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("is not removed for another attempt or another inode", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const { owned } = await createNativeRunDirectory(store, await runRoot(projectRoot), "attempt")
    const { dev, ino } = owned.identity
    // When / Then
    await chmod(owned.directory, 0)
    for (const other of [
      { ...owned, attemptId: "another" },
      { ...owned, identity: { dev, ino: ino + 1n } },
      { ...owned, identity: { dev: dev + 1n, ino } },
      { ...owned, directory: `${owned.directory}/` },
      { ...owned, directory: `${owned.directory}/../${basename(owned.directory)}` },
    ]) {
      await expect(removeNativeRunDirectory(other)).rejects.toThrow("NATIVE_RUN_DIRECTORY_MISMATCH")
      // A closed directory that is not recognized is as closed as before.
      expect((await lstat(owned.directory)).mode & 0o777).toBe(0)
    }
    await chmod(owned.directory, 0o700)
  })
  it.each([
    [
      "that is a link",
      async (root: string) => {
        await rename(root, `${root}-real`)
        await symlink(`${root}-real`, root)
      },
    ],
    [
      "whose base became a link",
      async (root: string) => {
        created.push(`${dirname(root)}-real`)
        await rename(dirname(root), `${dirname(root)}-real`)
        await symlink(`${dirname(root)}-real`, dirname(root))
      },
    ],
    ["that other users can use", async (root: string) => chmod(root, 0o755)],
  ])("is not removed below a per-user root %s", async (_label, change) => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const { owned } = await createNativeRunDirectory(store, await runRoot(projectRoot), "attempt")
    await change(dirname(owned.directory))
    // When / Then
    await expect(removeNativeRunDirectory(owned)).rejects.toThrow("NATIVE_USER_ROOT_INVALID")
    expect((await lstat(owned.directory)).isDirectory()).toBe(true)
  })
  it("is not removed from a place that is no per-user root, or under another form of name", async () => {
    // Given: directories with an owner file, outside every run root or with a name that is no key's
    const projectRoot = await project()
    const root = await runRoot(projectRoot)
    for (const directory of [
      join(await project(), "0".repeat(16)),
      join(root, "executables"),
      join(root, "0".repeat(17)),
    ]) {
      await mkdir(directory, { mode: 0o700 })
      await writeFile(
        join(directory, "owner.json"),
        '{"attempt_id":"attempt","schema":"goppi.native_run_directory.v1"}\n',
      )
      const identity = await lstat(directory, { bigint: true })
      // When / Then
      await expect(
        removeNativeRunDirectory({ directory, attemptId: "attempt", identity }),
      ).rejects.toThrow("NATIVE_RUN_DIRECTORY_MISMATCH")
      expect(await readdir(directory)).toEqual(["owner.json"])
    }
  })
  it("leaves nothing when it cannot be made completely", async () => {
    // Given: a full disk, for example, stops the creation after the directory itself was made
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const previous = process.umask(0o777)
    // When
    try {
      await expect(createNativeRunDirectory(store, root, "attempt")).rejects.toThrow()
    } finally {
      process.umask(previous)
    }
    // Then
    await expect(lstat(join(root, store.runDirectoryName("attempt")))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})

describe("the package.json of a run directory", () => {
  it.each([
    ["module", '{"name":"secret","type":"module","imports":{"#a":"./a.js"}}', { type: "module" }],
    ["commonjs", '{"type":"commonjs"}', { type: "commonjs" }],
    ["no type", '{"name":"secret"}', {}],
    ["another type", '{"type":"/secret"}', {}],
    ["damage", "{", {}],
  ])("has only the type of the project's when that has %s", async (_label, content, expected) => {
    const projectRoot = await project()
    await writeFile(join(projectRoot, "package.json"), content)
    const run = await createNativeRunDirectory(
      await createNativeAttemptStore(projectRoot),
      await runRoot(projectRoot),
      "attempt",
      await projectPackageType(projectRoot),
    )
    expect(JSON.parse(await readFile(join(run.root, "package.json"), "utf8"))).toEqual(expected)
    // What a model installs in its working directory goes there, and goes away with the run.
    await mkdir(join(run.root, "node_modules/installed"), { recursive: true })
    await removeNativeRunDirectory(run.owned)
    await expect(lstat(run.root)).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("has the type of the repository when the project has no package.json", async () => {
    const repository = await project()
    await writeFile(join(repository, "package.json"), '{"type":"module"}')
    await mkdir(join(repository, "packages/app"), { recursive: true })
    expect(await projectPackageType(join(repository, "packages/app"))).toBe("module")
  })
  it.each([
    ["module", "module"],
    ["commonjs", "commonjs"],
    [undefined, "commonjs"],
  ] as const)("lets Node read a .js file as in a project of type %s", async (type, expected) => {
    // Given: a file that Node can read in both ways, and a package.json above that is damaged
    const projectRoot = await project()
    const base = await shortBase()
    const source = 'globalThis.seen = typeof arguments === "undefined" ? "module" : "commonjs"'
    await writeFile(join(projectRoot, "package.json"), JSON.stringify({ type }))
    await writeFile(join(projectRoot, "a.js"), source)
    await writeFile(join(base, "package.json"), "{")
    const run = await createNativeRunDirectory(
      await createNativeAttemptStore(projectRoot),
      await locateNativeRunRoot(projectRoot, [base]),
      "attempt",
      await projectPackageType(projectRoot),
    )
    await writeFile(join(run.snapshot, "a.js"), source)
    // When / Then
    for (const directory of [projectRoot, run.snapshot]) {
      const url = JSON.stringify(pathToFileURL(join(directory, "a.js")).href)
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        `await import(${url}); console.log(seen)`,
      ])
      expect(stdout.trim(), directory).toBe(expected)
    }
  })
})
describe("run directories that dead runs left", () => {
  /** Gives each attempt its directory in the project's records, as a reservation does. */
  async function recorded(projectRoot: string, ...attemptIds: string[]): Promise<void> {
    for (const attemptId of attemptIds)
      await mkdir(join(projectRoot, ".goppi/native-attempts", attemptId), { mode: 0o700 })
  }
  it.each([
    ["is missing", async (owner: string) => rm(owner)],
    ["is damaged", async (owner: string) => writeFile(owner, "{")],
    ["is too large", async (owner: string) => appendFile(owner, " ".repeat(4096))],
    [
      "is a link",
      async (owner: string) => {
        await rename(owner, `${owner}-real`)
        await symlink(`${owner}-real`, owner)
      },
    ],
    [
      "names another attempt",
      async (owner: string) =>
        writeFile(owner, (await readFile(owner, "utf8")).replace("dead", "another")),
    ],
  ])("keeps a directory whose owner file %s", async (_label, change) => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const dead = await createNativeRunDirectory(store, root, "dead")
    await recorded(projectRoot, "dead")
    await change(join(dead.root, "owner.json"))
    // When
    await removeAbandonedNativeRunDirectories(store, root, async () => true)
    // Then
    expect((await lstat(dead.work)).isDirectory()).toBe(true)
  })
  it("keeps what stands in the place of a recorded run directory", async () => {
    // Given: a link to a directory, and a file, under the names of two recorded attempts
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    await recorded(projectRoot, "link", "file")
    const target = await project()
    await writeFile(
      join(target, "owner.json"),
      '{"attempt_id":"link","schema":"goppi.native_run_directory.v1"}\n',
    )
    await symlink(target, join(root, store.runDirectoryName("link")))
    await writeFile(join(root, store.runDirectoryName("file")), "kept")
    // When
    await removeAbandonedNativeRunDirectories(store, root, async () => true)
    // Then
    expect(await readdir(target)).toEqual(["owner.json"])
    expect((await lstat(join(root, store.runDirectoryName("link")))).isSymbolicLink()).toBe(true)
    expect(await readFile(join(root, store.runDirectoryName("file")), "utf8")).toBe("kept")
  })
  it("removes each directory of this project whose attempt is abandoned", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const dead = await createNativeRunDirectory(store, root, "dead")
    const alive = await createNativeRunDirectory(store, root, "alive")
    await recorded(projectRoot, "dead", "alive")
    await writeFile(join(dead.work, "left"), "left")
    // When
    await removeAbandonedNativeRunDirectories(
      store,
      root,
      async (attemptId) => attemptId === "dead",
    )
    // Then
    await expect(lstat(dead.root)).rejects.toMatchObject({ code: "ENOENT" })
    expect((await lstat(alive.root)).isDirectory()).toBe(true)
  })
  it("removes the others when the system removed the whole directory of one dead run", async () => {
    // Given: three recorded attempts, and the directory of the second one is gone
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const dead: string[] = []
    for (const attemptId of ["a", "b", "c"])
      dead.push((await createNativeRunDirectory(store, root, attemptId)).root)
    await recorded(projectRoot, "a", "b", "c")
    await rm(dead[1] ?? "", { recursive: true })
    // When
    await removeAbandonedNativeRunDirectories(store, root, async () => true)
    // Then
    await chmod(root, 0o700)
    expect(await readdir(root)).toEqual([])
  })
  it("keeps every entry that is not a run directory of this project", async () => {
    // Given: one root that two projects share, and entries that only look like run directories
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const otherProject = await createNativeAttemptStore(await project())
    const foreign = await createNativeRunDirectory(otherProject, root, "attempt")
    const unmarked = join(root, "0".repeat(16))
    await mkdir(unmarked, { mode: 0o700 })
    const renamed = join(root, "1".repeat(16))
    await mkdir(renamed, { mode: 0o700 })
    await writeFile(
      join(renamed, "owner.json"),
      '{"attempt_id":"attempt","schema":"goppi.native_run_directory.v1"}\n',
    )
    const damaged = join(root, "2".repeat(16))
    await mkdir(damaged, { mode: 0o700 })
    await writeFile(join(damaged, "owner.json"), "{")
    const target = join(await project(), "target")
    await mkdir(target)
    const link = join(root, "3".repeat(16))
    await symlink(target, link)
    const file = join(root, "4".repeat(16))
    await writeFile(file, "")
    const named = join(root, "notes")
    await mkdir(named)
    // Another project's attempt has the same ID, so only the key tells the two directories apart.
    await recorded(projectRoot, "attempt")
    const asked: string[] = []
    // When
    await removeAbandonedNativeRunDirectories(store, root, async (attemptId) => {
      asked.push(attemptId)
      return true
    })
    // Then
    expect(asked).toEqual([])
    await chmod(root, 0o700)
    expect((await readdir(root)).sort()).toEqual(
      [foreign.root, unmarked, renamed, damaged, link, file, named]
        .map((path) => basename(path))
        .sort(),
    )
    expect((await lstat(target)).isDirectory()).toBe(true)
    expect((await readdir(foreign.root)).sort()).toEqual([
      "h",
      "owner.json",
      "package.json",
      "s",
      "t",
      "w",
    ])
  })
  it("keeps a directory when the question about its attempt fails", async () => {
    // Given
    const projectRoot = await project()
    const store = await createNativeAttemptStore(projectRoot)
    const root = await runRoot(projectRoot)
    const unknown = await createNativeRunDirectory(store, root, "unknown")
    const dead = await createNativeRunDirectory(store, root, "dead")
    await recorded(projectRoot, "unknown", "dead")
    // When
    await removeAbandonedNativeRunDirectories(store, root, async (attemptId) => {
      if (attemptId === "unknown") throw new Error("records cannot be read")
      return true
    })
    // Then
    expect((await lstat(unknown.root)).isDirectory()).toBe(true)
    await expect(lstat(dead.root)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
