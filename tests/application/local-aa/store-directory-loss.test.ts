import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  target: undefined as string | undefined,
  action: "delete" as "delete" | "rename" | "replace",
  intercepted: false,
}))

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  const intercept = async (input: unknown, path: string) => {
    if (input !== directoryOpenRace.target) return

    directoryOpenRace.intercepted = true
    directoryOpenRace.target = undefined
    if (directoryOpenRace.action === "delete") {
      await rm(path, { recursive: true })
    } else {
      await rename(path, `${path}-moved`)
      if (directoryOpenRace.action === "replace") await mkdir(path, { mode: 0o700 })
    }
  }
  return {
    ...actual,
    async resolveProjectDirectoryPath(root: string, input: unknown) {
      const path = await actual.resolveProjectDirectoryPath(root, input)
      await intercept(input, path)
      return path
    },
    async resolveOptionalProjectDirectoryWithIdentity(root: string, input: unknown) {
      const observed = await actual.resolveOptionalProjectDirectoryWithIdentity(root, input)
      if (observed !== undefined) await intercept(input, observed.path)
      return observed
    },
  }
})

import { createLocalAaStore } from "../../../src/application/local-aa/store.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import { createFrozenLocalAaEnrollment } from "./contract-fixtures.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const roots = new Set<string>()

afterEach(async () => {
  directoryOpenRace.target = undefined
  directoryOpenRace.action = "delete"
  directoryOpenRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local A/A exact-membership directory observation", () => {
  it("preserves a genuinely absent observation directory as empty history", async () => {
    const { store, plan, enrollment } = await fixture()
    directoryOpenRace.target = `${store.paths.root}/observations`

    await expect(store.loadFacts(plan, enrollment)).resolves.toMatchObject({
      processObservations: [],
      parsedOutcomes: [],
    })
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "rejects an observation directory %sd after positive observation",
    async (action) => {
      const { root, store, plan, enrollment } = await fixture()
      await ensurePrivateProjectDirectory(root, `${store.paths.root}/observations`)
      directoryOpenRace.target = `${store.paths.root}/observations`
      directoryOpenRace.action = action

      await expect(store.loadFacts(plan, enrollment)).rejects.toMatchObject({
        code: "PATH_INVALID",
      })
      expect(directoryOpenRace.intercepted).toBe(true)
    },
  )
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-local-aa-directory-loss-"))
  roots.add(root)
  const { plan, enrollment } = createFrozenLocalAaEnrollment()
  const store = createLocalAaStore({
    projectRoot: root,
    alias: plan.plan_id,
    key: KEY,
    budget: { remainingBytes: 64 * 1024 * 1024 },
  })
  return { root, store, plan, enrollment }
}
