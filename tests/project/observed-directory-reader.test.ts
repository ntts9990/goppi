import type { Dir } from "node:fs"
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

const directoryProbe = vi.hoisted(() => ({
  opened: undefined as Dir | undefined,
  removeBeforeOpen: undefined as string | undefined,
  largeInode: undefined as Readonly<{ path: string; ino: bigint }> | undefined,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args)
      if (String(args[0]) !== directoryProbe.largeInode?.path) return handle
      return new Proxy(handle, {
        get(target, property) {
          if (property === "stat") {
            return async (options?: { bigint?: boolean }) => {
              const stats = await Reflect.apply(target.stat, target, [options])
              return options?.bigint === true ? withLargeInode(stats) : stats
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
    async lstat(...args: Parameters<typeof actual.lstat>) {
      const stats = await Reflect.apply(actual.lstat, actual, args)
      const options = args[1]
      return String(args[0]) === directoryProbe.largeInode?.path &&
        typeof options === "object" &&
        options !== null &&
        "bigint" in options &&
        options.bigint === true
        ? withLargeInode(stats)
        : stats
    },
    async opendir(...args: Parameters<typeof actual.opendir>) {
      if (directoryProbe.removeBeforeOpen === String(args[0])) {
        directoryProbe.removeBeforeOpen = undefined
        await rm(String(args[0]), { recursive: true })
      }
      const directory = await actual.opendir(...args)
      directoryProbe.opened = directory
      return directory
    },
  }

  function withLargeInode<Metadata extends object>(stats: Metadata): Metadata {
    return new Proxy(stats, {
      get(target, property) {
        if (property === "ino") return directoryProbe.largeInode?.ino
        return Reflect.get(target, property, target)
      },
    })
  }
})

import {
  ensurePrivateProjectDirectory,
  projectDirectoryExists,
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../src/project/artifacts.js"

const relative = ".goppi/runs/by-alias"
const artifact = relative
const roots = new Set<string>()

afterEach(async () => {
  directoryProbe.opened = undefined
  directoryProbe.removeBeforeOpen = undefined
  directoryProbe.largeInode = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it("leaves initial absence with the optional resolver and does not start a read", async () => {
  const root = await temporaryRoot()
  const read = vi.fn()
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)

  expect(observed).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})

it("reports false only for initial absence and rejects loss after a positive directory observation", async () => {
  const root = await temporaryRoot()
  await expect(projectDirectoryExists(root, relative)).resolves.toBe(false)
  const target = await ensurePrivateProjectDirectory(root, relative)
  directoryProbe.removeBeforeOpen = target

  await expect(projectDirectoryExists(root, relative)).rejects.toMatchObject({
    code: "PATH_INVALID",
    context: { artifact: relative },
  })
})

it.each(["delete", "rename", "replace"] as const)(
  "rejects a directory %sd after it was observed and before it is opened",
  async (action) => {
    const { target, observed } = await observedDirectory()
    if (action === "delete") await rm(target, { recursive: true })
    else {
      await rename(target, `${target}-moved`)
      if (action === "replace") await mkdir(target, { mode: 0o700 })
    }

    const rejection = readObservedProjectDirectory(observed, artifact, collectNames)
    await expect(rejection).rejects.toMatchObject({
      code: "PATH_INVALID",
      context: { artifact },
      cause: expect.anything(),
    })
  },
)

it("rejects replacement after enumeration instead of returning the observed entries", async () => {
  const { target, observed } = await observedDirectory()

  const rejection = readObservedProjectDirectory(observed, artifact, async (entries) => {
    const names = await collectNames(entries)
    await rename(target, `${target}-moved`)
    await mkdir(target, { mode: 0o700 })
    return names
  })

  await expect(rejection).rejects.toMatchObject({
    code: "PATH_INVALID",
    context: { artifact },
    cause: expect.anything(),
  })
})

it("rejects a membership change during enumeration even when the directory inode remains", async () => {
  const { target, observed } = await observedDirectory()

  await expect(
    readObservedProjectDirectory(observed, artifact, async (entries) => {
      const names = await collectNames(entries)
      await writeFile(join(target, "late.json"), "{}\n", { mode: 0o600 })
      return names
    }),
  ).rejects.toMatchObject({ code: "PATH_INVALID", context: { artifact } })
})

it("normalizes a symlink substituted after observation to PATH_INVALID", async () => {
  const { target, observed } = await observedDirectory()
  const moved = `${target}-moved`
  await rename(target, moved)
  await symlink(moved, target)

  await expect(
    readObservedProjectDirectory(observed, artifact, collectNames),
  ).rejects.toMatchObject({
    code: "PATH_INVALID",
    context: { artifact },
    cause: { code: "PATH_SYMLINK_REJECTED" },
  })
})

it("preserves a callback error and closes the opened directory", async () => {
  const { observed } = await observedDirectory()
  const callbackError = new Error("CALLBACK_FAILED")

  await expect(
    readObservedProjectDirectory(observed, artifact, async () => {
      throw callbackError
    }),
  ).rejects.toBe(callbackError)

  const opened = directoryProbe.opened
  expect(opened).toBeDefined()
  await expect(opened?.read()).rejects.toMatchObject({ code: "ERR_DIR_CLOSED" })
})

it("returns a successful read and closes the opened directory", async () => {
  const { observed } = await observedDirectory()

  await expect(readObservedProjectDirectory(observed, artifact, collectNames)).resolves.toEqual([
    "run.json",
  ])

  const opened = directoryProbe.opened
  expect(opened).toBeDefined()
  await expect(opened?.read()).rejects.toMatchObject({ code: "ERR_DIR_CLOSED" })
})

it("reads a directory whose exact inode exceeds Number.MAX_SAFE_INTEGER", async () => {
  const { target } = await observedDirectory()
  const root = join(target, "../../..")
  const largeIno = BigInt(Number.MAX_SAFE_INTEGER) + 2n
  directoryProbe.largeInode = { path: target, ino: largeIno }
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
  if (observed === undefined) throw new Error("expected observed directory")

  expect(observed.identity.ino).toBe(largeIno)
  await expect(readObservedProjectDirectory(observed, artifact, collectNames)).resolves.toEqual([
    "run.json",
  ])
})

it("rejects distinct large inodes even when Number would round them together", async () => {
  const { target } = await observedDirectory()
  const root = join(target, "../../..")
  const largeIno = BigInt(Number.MAX_SAFE_INTEGER) + 2n
  directoryProbe.largeInode = { path: target, ino: largeIno }
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
  if (observed === undefined) throw new Error("expected observed directory")
  directoryProbe.largeInode = { path: target, ino: largeIno - 1n }

  await expect(
    readObservedProjectDirectory(observed, artifact, collectNames),
  ).rejects.toMatchObject({
    code: "PATH_INVALID",
    context: { artifact },
  })
})

async function observedDirectory() {
  const root = await temporaryRoot()
  const target = await ensurePrivateProjectDirectory(root, relative)
  await writeFile(join(target, "run.json"), "{}\n", { mode: 0o600 })
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
  if (observed === undefined) throw new Error("expected observed directory")
  return { target, observed }
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-observed-directory-reader-"))
  roots.add(root)
  return root
}

async function collectNames(entries: AsyncIterable<{ readonly name: string }>): Promise<string[]> {
  const names: string[] = []
  for await (const entry of entries) names.push(entry.name)
  return names
}
