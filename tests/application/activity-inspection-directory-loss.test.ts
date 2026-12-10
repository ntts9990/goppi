import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const attemptDirectoryRace = vi.hoisted(() => ({
  action: undefined as "delete" | "rename" | "replace" | undefined,
  intercepted: false,
}))

vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  const intercept = async (input: unknown, path: string) => {
    const action = attemptDirectoryRace.action
    if (input !== ".goppi/native-attempts" || action === undefined) return
    attemptDirectoryRace.action = undefined
    attemptDirectoryRace.intercepted = true
    if (action === "delete") await rm(path, { recursive: true })
    else {
      await rename(path, `${path}-moved`)
      if (action === "replace") await mkdir(path, { mode: 0o700 })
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
      const resolved = await actual.resolveOptionalProjectDirectoryWithIdentity(root, input)
      if (resolved !== undefined) await intercept(input, resolved.path)
      return resolved
    },
  }
})

import { readAttemptStates } from "../../src/application/baseline-discovery/activity-inspection.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"

const roots = new Set<string>()

afterEach(async () => {
  attemptDirectoryRace.action = undefined
  attemptDirectoryRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("activity inspection attempt directory loss", () => {
  it("keeps a truly absent attempt directory absent", async () => {
    const root = await temporaryRoot()

    await expect(read(root)).resolves.toMatchObject([
      { attempt_id: "attempt", state: "absent", cleanup: "none", receipt_digest: null },
    ])
    expect(attemptDirectoryRace.intercepted).toBe(false)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "rejects an attempt directory %sd after positive observation",
    async (action) => {
      const root = await temporaryRoot()
      await ensurePrivateProjectDirectory(root, ".goppi/native-attempts")
      attemptDirectoryRace.action = action

      await expect(read(root)).rejects.toMatchObject({
        code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
      })
      expect(attemptDirectoryRace.intercepted).toBe(true)
    },
  )
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-activity-inspection-directory-loss-"))
  roots.add(root)
  return root
}

function read(root: string) {
  return readAttemptStates(root, ["attempt"], { remainingBytes: 1024 * 1024 })
}
