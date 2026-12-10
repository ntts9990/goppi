import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  targetSuffix: undefined as string | undefined,
  action: "delete" as "delete" | "rename" | "replace",
  phase: "before-open" as "before-open" | "after-open",
  intercepted: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const mutate = async (path: string) => {
    if (directoryOpenRace.action === "delete") {
      await actual.rm(path, { recursive: true })
    } else {
      await actual.rename(path, `${path}-moved`)
      if (directoryOpenRace.action === "replace") await actual.mkdir(path, { mode: 0o700 })
    }
  }
  return {
    ...actual,
    async opendir(...args: Parameters<typeof actual.opendir>) {
      const path = String(args[0])
      if (
        directoryOpenRace.targetSuffix === undefined ||
        !path.endsWith(directoryOpenRace.targetSuffix)
      )
        return actual.opendir(...args)
      directoryOpenRace.intercepted = true
      directoryOpenRace.targetSuffix = undefined
      if (directoryOpenRace.phase === "before-open") {
        await mutate(path)
        return actual.opendir(...args)
      }
      const handle = await actual.opendir(...args)
      await mutate(path)
      return handle
    },
  }
})

import { createBaselineVerifierControlStore } from "../../src/application/baseline-discovery/verifier-control-store.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"

const roots = new Set<string>()
const CONTROL_ROOT = ".goppi/baseline-discoveries/run/verifier-controls"

afterEach(async () => {
  directoryOpenRace.targetSuffix = undefined
  directoryOpenRace.action = "delete"
  directoryOpenRace.phase = "before-open"
  directoryOpenRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("baseline verifier-control directory loss", () => {
  it("keeps an initially absent control directory absent", async () => {
    const root = await temporaryRoot()

    await expect(store(root).listSuiteIds()).resolves.toEqual([])
    await expect(store(root).readHistory()).resolves.toEqual([])
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it("does not treat an empty suite directory as a history witness", async () => {
    const root = await temporaryRoot()
    await ensurePrivateProjectDirectory(root, `${CONTROL_ROOT}/empty-suite`)

    await expect(store(root).listSuiteIds()).resolves.toEqual(["empty-suite"])
    await expect(store(root).readHistory()).resolves.toEqual([])
  })

  it("rejects an observed suite artifact that disappears before authenticated read", async () => {
    const root = await temporaryRoot()
    await createControlFixture(root)
    let removed = false
    const historyTestHooks = {
      afterSuiteSnapshot: async ({ suiteId }: { suiteId: string }) => {
        if (removed) return
        removed = true
        await rm(join(root, `${CONTROL_ROOT}/${suiteId}/intent.json`))
      },
    }

    await expect(store(root, historyTestHooks).readHistory()).rejects.toThrow(
      "BASELINE_VERIFIER_CONTROL_HISTORY_INVALID",
    )
    expect(removed).toBe(true)
  })

  it.each([
    ["root", `/${CONTROL_ROOT}`],
    ["suite", `/${CONTROL_ROOT}/suite`],
  ] as const)("rejects %s loss after positive observation", async (_label, targetSuffix) => {
    for (const action of ["delete", "rename", "replace"] as const) {
      const root = await temporaryRoot()
      await createControlFixture(root)
      directoryOpenRace.targetSuffix = targetSuffix
      directoryOpenRace.action = action

      await expect(store(root).listSuiteIds()).rejects.toThrow(
        "BASELINE_VERIFIER_CONTROL_HISTORY_INVALID",
      )
      expect(directoryOpenRace.intercepted).toBe(true)
      directoryOpenRace.intercepted = false
    }
  })

  it.each([
    ["root", `/${CONTROL_ROOT}`],
    ["suite", `/${CONTROL_ROOT}/suite`],
  ] as const)("maps post-enumeration %s loss to history invalid", async (label, targetSuffix) => {
    const root = await temporaryRoot()
    if (label === "root") await ensurePrivateProjectDirectory(root, CONTROL_ROOT)
    else await createControlFixture(root)
    directoryOpenRace.targetSuffix = targetSuffix
    directoryOpenRace.action = "rename"
    directoryOpenRace.phase = "after-open"

    await expect(store(root).listSuiteIds()).rejects.toMatchObject({
      message: "BASELINE_VERIFIER_CONTROL_HISTORY_INVALID",
      cause: { code: "PATH_INVALID" },
    })
    expect(directoryOpenRace.intercepted).toBe(true)
  })

  it.each([
    ["root", `/${CONTROL_ROOT}`],
    ["suite", `/${CONTROL_ROOT}/suite`],
  ] as const)("keeps history probing fail-closed after %s loss", async (_label, targetSuffix) => {
    const root = await temporaryRoot()
    await createControlFixture(root)
    directoryOpenRace.targetSuffix = targetSuffix
    directoryOpenRace.action = "rename"
    directoryOpenRace.phase = "after-open"

    await expect(store(root).readHistory()).rejects.toThrow(
      "BASELINE_VERIFIER_CONTROL_HISTORY_INVALID",
    )
    expect(directoryOpenRace.intercepted).toBe(true)
  })
})

async function createControlFixture(root: string): Promise<void> {
  const suite = await ensurePrivateProjectDirectory(root, `${CONTROL_ROOT}/suite`)
  await writeFile(join(suite, "intent.json"), "fixture\n", { mode: 0o600 })
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-verifier-control-directory-loss-"))
  roots.add(root)
  return root
}

function store(
  projectRoot: string,
  historyTestHooks?: Parameters<typeof createBaselineVerifierControlStore>[0]["historyTestHooks"],
) {
  return createBaselineVerifierControlStore({
    projectRoot,
    alias: "run",
    key: new Uint8Array(32).fill(7),
    budget: { remainingBytes: 64 * 1024 * 1024 },
    ...(historyTestHooks === undefined ? {} : { historyTestHooks }),
  })
}
