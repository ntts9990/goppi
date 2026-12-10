import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"

const directoryOpenRace = vi.hoisted(() => ({
  target: undefined as string | undefined,
  action: "delete" as "delete" | "rename" | "replace" | "replace-with-file",
  intercepted: false,
  postReadTarget: undefined as string | undefined,
  postReadAction: "add" as "add" | "replace" | "churn",
  postReadChanges: 0,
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
      if (directoryOpenRace.action === "replace-with-file") {
        await writeFile(path, "replacement\n", { mode: 0o600 })
      }
    }
  }
  return {
    ...actual,
    async readObservedProjectDirectory<T>(
      observation: Parameters<typeof actual.readObservedProjectDirectory<T>>[0],
      artifact: string,
      read: Parameters<typeof actual.readObservedProjectDirectory<T>>[2],
    ) {
      return actual.readObservedProjectDirectory(observation, artifact, async (entries) => {
        const value = await read(entries)
        if (artifact === directoryOpenRace.postReadTarget) {
          if (directoryOpenRace.postReadAction !== "churn")
            directoryOpenRace.postReadTarget = undefined
          directoryOpenRace.postReadChanges += 1
          if (directoryOpenRace.postReadAction === "replace") {
            await rename(observation.path, `${observation.path}-moved`)
            await mkdir(observation.path, { mode: 0o700 })
          } else if (directoryOpenRace.postReadAction === "churn") {
            const temporary = join(observation.path, ".membership-churn.tmp")
            await writeFile(temporary, "change\n", { mode: 0o600 })
            await rm(temporary)
          } else {
            await writeFile(join(observation.path, "00000000-reserved.json"), "fixture\n", {
              mode: 0o600,
            })
          }
        }
        return value
      })
    },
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

import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"

const roots = new Set<string>()
const KEY = new Uint8Array(32)
const DIGEST = `sha256:${"a".repeat(64)}`
const OWNERS = ".goppi/baseline-discoveries/run/activity-owners"
const RECONCILIATIONS = ".goppi/baseline-discoveries/run/activity-reconciliations"

afterEach(async () => {
  directoryOpenRace.target = undefined
  directoryOpenRace.action = "delete"
  directoryOpenRace.intercepted = false
  directoryOpenRace.postReadTarget = undefined
  directoryOpenRace.postReadAction = "add"
  directoryOpenRace.postReadChanges = 0
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("baseline activity directory loss", () => {
  it("keeps an initially absent activity directory absent", async () => {
    const root = await temporaryRoot()

    await expect(store(root).listOwnerNames()).resolves.toEqual([])
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it("retries a same-directory membership change before reporting a complete owner list", async () => {
    const root = await temporaryRoot()
    await ensurePrivateProjectDirectory(root, OWNERS)
    directoryOpenRace.postReadTarget = OWNERS

    await expect(store(root).listOwnerNames()).resolves.toEqual(["00000000-reserved.json"])
    expect(directoryOpenRace.postReadChanges).toBe(1)
  })

  it("rejects an owner directory replaced after enumeration rather than retrying into it", async () => {
    const root = await temporaryRoot()
    await ensurePrivateProjectDirectory(root, OWNERS)
    directoryOpenRace.postReadTarget = OWNERS
    directoryOpenRace.postReadAction = "replace"

    await expect(store(root).listOwnerNames()).rejects.toThrow("BASELINE_ACTIVITY_HISTORY_INVALID")
    expect(directoryOpenRace.postReadChanges).toBe(1)
  })

  it("bounds repeated membership churn on the same activity directory", async () => {
    const root = await temporaryRoot()
    await ensurePrivateProjectDirectory(root, OWNERS)
    directoryOpenRace.postReadTarget = OWNERS
    directoryOpenRace.postReadAction = "churn"

    await expect(store(root).listOwnerNames()).rejects.toThrow("BASELINE_ACTIVITY_HISTORY_INVALID")
    expect(directoryOpenRace.postReadChanges).toBeGreaterThan(1)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "rejects an activity directory %s after positive observation",
    async (action) => {
      const root = await temporaryRoot()
      const directory = await ensurePrivateProjectDirectory(root, OWNERS)
      await writeFile(join(directory, "00000000-reserved.json"), "fixture\n", { mode: 0o600 })
      directoryOpenRace.target = OWNERS
      directoryOpenRace.action = action

      await expect(store(root).listOwnerNames()).rejects.toThrow(
        "BASELINE_ACTIVITY_HISTORY_INVALID",
      )
      expect(directoryOpenRace.intercepted).toBe(true)
    },
  )

  it.each(["delete", "rename", "replace"] as const)(
    "rejects a reconciliation root %s after positive observation",
    async (action) => {
      const root = await temporaryRoot()
      const directory = await ensurePrivateProjectDirectory(root, `${RECONCILIATIONS}/00000000`)
      await writeFile(join(directory, "0000-attestation.json"), "fixture\n", { mode: 0o600 })
      directoryOpenRace.target = RECONCILIATIONS
      directoryOpenRace.action = action

      await expect(store(root).listReconciliationNames(0)).rejects.toThrow(
        "BASELINE_ACTIVITY_HISTORY_INVALID",
      )
      expect(directoryOpenRace.intercepted).toBe(true)
    },
  )

  it.each(["delete", "rename", "replace"] as const)(
    "rejects a reconciliation generation %s after its parent yields it",
    async (action) => {
      const root = await temporaryRoot()
      const directory = await ensurePrivateProjectDirectory(root, `${RECONCILIATIONS}/00000000`)
      await writeFile(join(directory, "0000-attestation.json"), "fixture\n", { mode: 0o600 })

      await expect(
        store(root, {
          onReconciliationDirectoryObserved: async ({ admissionGeneration }) => {
            expect(admissionGeneration).toBe(0)
            await changeDirectory(directory, action)
          },
        }).listReconciliationNames(0),
      ).rejects.toThrow("BASELINE_ACTIVITY_HISTORY_INVALID")
    },
  )

  it("normalizes an invalid reconciliation-root replacement", async () => {
    const root = await temporaryRoot()
    const directory = await ensurePrivateProjectDirectory(root, `${RECONCILIATIONS}/00000000`)
    await writeFile(join(directory, "0000-attestation.json"), "fixture\n", { mode: 0o600 })
    directoryOpenRace.target = RECONCILIATIONS
    directoryOpenRace.action = "replace-with-file"

    await expect(store(root).listReconciliationNames(0)).rejects.toThrow(
      "BASELINE_ACTIVITY_HISTORY_INVALID",
    )
    expect(directoryOpenRace.intercepted).toBe(true)
  })

  it("allows attestation capacity initialization when the root is initially absent", async () => {
    const root = await temporaryRoot()
    const attestation = sealedAttestation(0)

    await expect(store(root).writeAttestation(attestation)).resolves.toBeUndefined()
    await expect(store(root).readAttestation(0, 0)).resolves.toEqual(attestation)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "rejects attestation capacity after reconciliation-root %s",
    async (action) => {
      const root = await temporaryRoot()
      const directory = await ensurePrivateProjectDirectory(root, `${RECONCILIATIONS}/00000000`)
      await writeFile(join(directory, "0000-attestation.json"), "fixture\n", { mode: 0o600 })
      directoryOpenRace.target = RECONCILIATIONS
      directoryOpenRace.action = action

      await expect(store(root).writeAttestation(sealedAttestation(1))).rejects.toThrow(
        "BASELINE_ACTIVITY_HISTORY_INVALID",
      )
      expect(directoryOpenRace.intercepted).toBe(true)
    },
  )

  it.each(["delete", "rename", "replace"] as const)(
    "rejects attestation capacity when a reconciliation generation is %s after its parent yields it",
    async (action) => {
      const root = await temporaryRoot()
      const directory = await ensurePrivateProjectDirectory(root, `${RECONCILIATIONS}/00000000`)
      await writeFile(join(directory, "0000-attestation.json"), "fixture\n", { mode: 0o600 })

      await expect(
        store(root, {
          onReconciliationDirectoryObserved: async ({ admissionGeneration }) => {
            expect(admissionGeneration).toBe(0)
            await changeDirectory(directory, action)
          },
        }).writeAttestation(sealedAttestation(1)),
      ).rejects.toThrow("BASELINE_ACTIVITY_HISTORY_INVALID")
    },
  )
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-activity-directory-loss-"))
  roots.add(root)
  return root
}

function store(
  root: string,
  testHooks?: {
    onReconciliationDirectoryObserved?: (observation: {
      admissionGeneration: number
    }) => void | Promise<void>
  },
): ReturnType<typeof createBaselineActivityStore> {
  return createBaselineActivityStore({
    projectRoot: root,
    alias: "run",
    key: KEY,
    budget: { remainingBytes: 1024 * 1024 },
    ...(testHooks === undefined ? {} : { publicationTestHooks: testHooks }),
  })
}

async function changeDirectory(
  directory: string,
  action: "delete" | "rename" | "replace",
): Promise<void> {
  if (action === "delete") {
    await rm(directory, { recursive: true })
    return
  }
  await rename(directory, `${directory}-moved`)
  if (action === "replace") await mkdir(directory, { mode: 0o700 })
}

function sealedAttestation(generation: number) {
  return sealBaselineActivityAttestation(
    {
      schema: "goppi.baseline_activity_attestation.v1",
      attestation_id: `attestation-${generation}`,
      run_alias: "run",
      operation: "execute_baseline",
      suite_id: null,
      preparation_digest: DIGEST,
      intent_digest: null,
      admission_reservation_digest: DIGEST,
      admission_generation: 0,
      activity_state_digest: DIGEST,
      reconciliation_target_digest: DIGEST,
      operator_id: "reviewer",
      attested_at: "2026-10-30T00:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
      attestation_generation: generation,
    },
    KEY,
  )
}
