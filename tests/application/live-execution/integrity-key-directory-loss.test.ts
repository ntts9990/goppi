import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  targetSuffix: undefined as string | undefined,
  action: undefined as "delete" | "rename" | "replace" | undefined,
  intercepted: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async opendir(...args: Parameters<typeof actual.opendir>) {
      const path = String(args[0])
      const action = directoryOpenRace.action
      const targetSuffix = directoryOpenRace.targetSuffix
      if (action === undefined || targetSuffix === undefined || !path.endsWith(targetSuffix))
        return actual.opendir(...args)
      directoryOpenRace.action = undefined
      directoryOpenRace.targetSuffix = undefined
      directoryOpenRace.intercepted = true
      if (action === "delete") await actual.rm(path, { recursive: true })
      else {
        await actual.rename(path, `${path}-moved`)
        if (action === "replace") await actual.mkdir(path, { mode: 0o700 })
      }
      return actual.opendir(...args)
    },
  }
})

import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"

const roots = new Set<string>()
const KEY_PATH = ".goppi/local-integrity/key.json"
const IDENTITY_PATH = ".goppi/local-integrity/identity.json"

afterEach(async () => {
  directoryOpenRace.targetSuffix = undefined
  directoryOpenRace.action = undefined
  directoryOpenRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local integrity key directory loss", () => {
  it("creates local integrity material when the run namespaces were initially absent", async () => {
    const root = await temporaryRoot()

    await expect(loadLocalIntegrityKey(root, { create: true })).resolves.toHaveLength(32)
    await expect(stat(join(root, KEY_PATH))).resolves.toBeDefined()
    await expect(stat(join(root, IDENTITY_PATH))).resolves.toBeDefined()
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it.each([
    ["run aliases", "/.goppi/runs/by-alias", "LOCAL_INTEGRITY_RUN_STATE_UNAVAILABLE"],
    ["AA state", "/.goppi/aa-pairs", "LOCAL_INTEGRITY_AA_STATE_UNAVAILABLE"],
    [
      "case inventory",
      "/.goppi/case-inventory",
      "LOCAL_INTEGRITY_CASE_INVENTORY_STATE_UNAVAILABLE",
    ],
  ] as const)(
    "does not create local integrity authority when observed %s is lost before open",
    async (kind, targetSuffix, errorCode) => {
      for (const action of ["delete", "rename", "replace"] as const) {
        const root = await temporaryRoot()
        const artifact =
          kind === "run aliases"
            ? ".goppi/runs/by-alias/demo.json"
            : kind === "AA state"
              ? ".goppi/aa-pairs/pair/plan.json"
              : ".goppi/case-inventory/by-id/demo/private.json"
        await writeImmutableProjectJson(root, artifact, { fixture: true })
        directoryOpenRace.targetSuffix = targetSuffix
        directoryOpenRace.action = action

        await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toMatchObject({
          code: errorCode,
          message: errorCode,
        })
        expect(directoryOpenRace.intercepted).toBe(true)
        directoryOpenRace.intercepted = false
        await expect(stat(join(root, KEY_PATH))).rejects.toMatchObject({ code: "ENOENT" })
        await expect(stat(join(root, IDENTITY_PATH))).rejects.toMatchObject({ code: "ENOENT" })
      }
    },
  )
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-integrity-directory-loss-"))
  roots.add(root)
  return root
}
