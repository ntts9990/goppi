import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  target: undefined as string | undefined,
  action: "delete" as "delete" | "rename" | "replace",
  intercepted: false,
}))

vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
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

import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  WORKSPACE_AUTHORITY_PATHS,
} from "../../src/project/workspace-authority-store.js"

const roots = new Set<string>()
const RUNS = ".goppi/runs"

afterEach(async () => {
  directoryOpenRace.target = undefined
  directoryOpenRace.action = "delete"
  directoryOpenRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("workspace authority execution-directory loss", () => {
  it("allows activation when execution directories were absent initially", async () => {
    const root = await enrolledRoot()

    await expect(activateWorkspaceAuthority(root)).resolves.toMatchObject({
      disposition: "created",
    })
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "refuses activation when an observed execution directory is %s before open",
    async (action) => {
      const root = await enrolledRoot()
      const runs = await ensurePrivateProjectDirectory(root, RUNS)
      await writeFile(join(runs, "recorded-run"), "fixture\n", { mode: 0o600 })
      directoryOpenRace.target = RUNS
      directoryOpenRace.action = action

      await expect(activateWorkspaceAuthority(root)).rejects.toMatchObject({
        code: "WORKSPACE_AUTHORITY_AUDIT_INCOMPLETE",
      })
      expect(directoryOpenRace.intercepted).toBe(true)
      await expectAuthorityAbsent(root)
    },
  )
})

async function enrolledRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-workspace-authority-directory-loss-"))
  roots.add(root)
  await enrollProjectDataIdentity(root)
  return root
}

async function expectAuthorityAbsent(root: string): Promise<void> {
  await Promise.all(
    Object.values(WORKSPACE_AUTHORITY_PATHS).map((path) =>
      expect(stat(join(root, path))).rejects.toMatchObject({ code: "ENOENT" }),
    ),
  )
}
