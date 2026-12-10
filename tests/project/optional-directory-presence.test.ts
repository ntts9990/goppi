import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

import { resolveOptionalProjectDirectoryPath } from "../../src/project/artifacts.js"

const relative = ".goppi/observations/private/pending-baseline"
const roots: string[] = []
const disappearance = vi.hoisted(() => ({
  target: undefined as string | undefined,
  after: undefined as "lstat" | "realpath" | undefined,
  observed: false,
}))
const appearance = vi.hoisted(() => ({
  ancestor: undefined as string | undefined,
  target: undefined as string | undefined,
  observed: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      let result: Awaited<ReturnType<typeof actual.lstat>>
      try {
        result = await actual.lstat(...args)
      } catch (cause) {
        if (
          appearance.ancestor !== undefined &&
          String(args[0]) === appearance.ancestor &&
          (cause as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          const ancestor = appearance.ancestor
          const target = appearance.target
          if (target === undefined) throw new Error("missing appearance fixture target")
          appearance.observed = true
          appearance.ancestor = undefined
          await actual.mkdir(target, { recursive: true, mode: 0o700 })
          await actual.chmod(ancestor, 0o755)
        }
        throw cause
      }
      if (disappearance.after === "lstat" && String(args[0]) === disappearance.target) {
        disappearance.after = undefined
        disappearance.observed = true
        await actual.rm(String(args[0]), { recursive: true })
      }
      return result
    }) as typeof actual.lstat,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      const result = await actual.realpath(...args)
      if (disappearance.after === "realpath" && String(args[0]) === disappearance.target) {
        disappearance.after = undefined
        disappearance.observed = true
        await actual.rm(String(args[0]), { recursive: true })
      }
      return result
    }) as typeof actual.realpath,
  }
})

afterEach(async () => {
  disappearance.target = undefined
  disappearance.after = undefined
  disappearance.observed = false
  appearance.ancestor = undefined
  appearance.target = undefined
  appearance.observed = false
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it("returns undefined when an optional private directory is absent when inspected", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-optional-absent-"))
  roots.push(root)

  await expect(resolveOptionalProjectDirectoryPath(root, relative)).resolves.toBeUndefined()
})

it("returns an existing optional private directory", async () => {
  const { root, target } = await existingDirectory()

  await expect(resolveOptionalProjectDirectoryPath(root, relative)).resolves.toBe(target)
})

it("does not accept a new target after its private ancestor was missing when inspected", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-optional-appearing-"))
  roots.push(root)
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  const canonicalRoot = await realpath(root)
  appearance.ancestor = join(canonicalRoot, ".goppi/observations")
  appearance.target = join(canonicalRoot, relative)

  await expect(resolveOptionalProjectDirectoryPath(root, relative)).resolves.toBeUndefined()
  expect(appearance.observed).toBe(true)
})

it.each(["lstat", "realpath"] as const)(
  "refuses a directory lost after a positive %s observation",
  async (after) => {
    const { root, target } = await existingDirectory()
    disappearance.target = target
    disappearance.after = after

    await expect(resolveOptionalProjectDirectoryPath(root, relative)).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
    expect(disappearance.observed).toBe(true)
  },
)

async function existingDirectory() {
  const root = await mkdtemp(join(tmpdir(), "goppi-optional-present-"))
  roots.push(root)
  await mkdir(join(root, relative), { recursive: true, mode: 0o700 })
  return { root, target: join(await realpath(root), relative) }
}
