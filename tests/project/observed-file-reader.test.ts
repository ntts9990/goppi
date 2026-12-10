import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

const fileOpenRace = vi.hoisted(() => ({
  target: undefined as string | undefined,
  createBeforeOpen: undefined as string | undefined,
  removeAfterStat: undefined as string | undefined,
  opened: undefined as string | undefined,
  largeIdentity: undefined as
    | {
        target: string
        field: "dev" | "ino"
        before: bigint
        after: bigint
        descriptorObserved: boolean
      }
    | undefined,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      const stats = await actual.lstat(...args)
      const identity = fileOpenRace.largeIdentity
      if (identity?.target !== String(args[0]) || !identity.descriptorObserved) return stats
      const options = args[1]
      const exact =
        typeof options === "object" &&
        options !== null &&
        "bigint" in options &&
        options.bigint === true
      return new Proxy(stats, {
        get(target, property) {
          if (property === identity.field) return exact ? identity.after : Number(identity.after)
          return Reflect.get(target, property, target)
        },
      })
    },
  }
})

vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return {
    ...actual,
    async openNonBlockingNoFollow(path: string | URL) {
      fileOpenRace.opened = String(path)
      if (fileOpenRace.target === String(path)) {
        fileOpenRace.target = undefined
        await rm(String(path))
      }
      if (fileOpenRace.createBeforeOpen === String(path)) {
        fileOpenRace.createBeforeOpen = undefined
        await writeFile(String(path), "{}\n", { mode: 0o600 })
      }
      const handle = await actual.openNonBlockingNoFollow(path)
      if (fileOpenRace.removeAfterStat === String(path)) {
        const stat = handle.stat.bind(handle)
        Object.defineProperty(handle, "stat", {
          value: async (options?: { bigint?: boolean }) => {
            const stats = await stat(options)
            fileOpenRace.removeAfterStat = undefined
            await rm(String(path))
            return stats
          },
        })
      }
      if (fileOpenRace.largeIdentity?.target === String(path)) {
        const stat = handle.stat.bind(handle)
        Object.defineProperty(handle, "stat", {
          value: async (options?: { bigint?: boolean }) => {
            const stats = await stat(options)
            const identity = fileOpenRace.largeIdentity
            if (identity === undefined) return stats
            identity.descriptorObserved = true
            return new Proxy(stats, {
              get(target, property) {
                if (property === identity.field)
                  return options?.bigint === true ? identity.before : Number(identity.before)
                return Reflect.get(target, property, target)
              },
            })
          },
        })
      }
      return handle
    },
  }
})

import { projectFileExists, readProjectFile } from "../../src/project/artifacts.js"

const relative = ".goppi/records/item.json"
const roots = new Set<string>()

afterEach(async () => {
  fileOpenRace.target = undefined
  fileOpenRace.createBeforeOpen = undefined
  fileOpenRace.removeAfterStat = undefined
  fileOpenRace.opened = undefined
  fileOpenRace.largeIdentity = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it("rejects loss after opening a file that appeared after the initial path inspection", async () => {
  const root = await temporaryRoot()
  await mkdir(join(root, ".goppi/records"), { recursive: true, mode: 0o700 })
  const canonicalTarget = await realpath(join(root, ".goppi/records"))
  fileOpenRace.removeAfterStat = join(canonicalTarget, "item.json")
  fileOpenRace.createBeforeOpen = fileOpenRace.removeAfterStat
  const originalOpen = fileOpenRace.removeAfterStat

  const result = await projectFileExists(root, relative).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  expect(fileOpenRace.opened).toBe(originalOpen)
  expect(result).toMatchObject({
    error: { code: "PATH_INVALID", context: { artifact: "item.json" } },
  })
})

it("rejects file loss after a positive file observation", async () => {
  const root = await temporaryRoot()
  await expect(projectFileExists(root, relative)).resolves.toBe(false)
  await expect(readProjectFile(root, relative)).rejects.toMatchObject({ code: "ENOENT" })

  await mkdir(join(root, ".goppi/records"), { recursive: true, mode: 0o700 })
  const target = join(root, relative)
  await writeFile(target, "{}\n", { mode: 0o600 })
  const canonicalTarget = await realpath(target)
  await expect(projectFileExists(root, relative)).resolves.toBe(true)
  fileOpenRace.target = canonicalTarget

  const result = await projectFileExists(root, relative).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  expect(fileOpenRace.opened).toBe(canonicalTarget)
  expect(result).toMatchObject({
    error: { code: "PATH_INVALID", context: { artifact: "item.json" } },
  })
})

it.each(["dev", "ino"] as const)(
  "rejects a changed exact %s even when Number rounds both identities together",
  async (field) => {
    const root = await temporaryRoot()
    const target = join(root, relative)
    await mkdir(join(root, ".goppi/records"), { recursive: true, mode: 0o700 })
    await writeFile(target, "{}\n", { mode: 0o600 })
    const first = 2n ** 53n
    const second = first + 1n
    expect(first).not.toBe(second)
    expect(Number(first)).toBe(Number(second))
    fileOpenRace.largeIdentity = {
      target: await realpath(target),
      field,
      before: first,
      after: second,
      descriptorObserved: false,
    }

    await expect(readProjectFile(root, relative)).rejects.toMatchObject({
      code: "PATH_INVALID",
      context: { artifact: "item.json" },
    })
  },
)

it.each(["dev", "ino"] as const)(
  "accepts an unchanged large exact %s for a normal private file",
  async (field) => {
    const root = await temporaryRoot()
    const target = join(root, relative)
    await mkdir(join(root, ".goppi/records"), { recursive: true, mode: 0o700 })
    await writeFile(target, "{}\n", { mode: 0o600 })
    const identity = 2n ** 53n + 1n
    fileOpenRace.largeIdentity = {
      target: await realpath(target),
      field,
      before: identity,
      after: identity,
      descriptorObserved: false,
    }

    await expect(readProjectFile(root, relative)).resolves.toBe("{}\n")
  },
)

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-observed-file-"))
  roots.add(root)
  return root
}
