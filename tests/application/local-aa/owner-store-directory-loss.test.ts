import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const ownerEntryRace = vi.hoisted(() => ({
  action: undefined as "delete" | "rename" | undefined,
  directory: undefined as string | undefined,
  intercepted: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async opendir(...args: Parameters<typeof actual.opendir>) {
      const directory = await actual.opendir(...args)
      const path = String(args[0])
      if (ownerEntryRace.action === undefined || path !== ownerEntryRace.directory) return directory

      return new Proxy(directory, {
        get(target, property) {
          if (property === Symbol.asyncIterator) {
            return async function* () {
              const action = ownerEntryRace.action
              ownerEntryRace.action = undefined
              ownerEntryRace.intercepted = true
              const reservation = join(path, "00000000-reserved.json")
              if (action === "delete") await actual.rm(reservation)
              else await actual.rename(reservation, `${path}.lost-reservation.json`)
              for await (const entry of target) yield entry
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
})

import { acquireLocalAaOwner } from "../../../src/application/local-aa/owner-store.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const RUN = `sha256:${"a".repeat(64)}`
const ENROLLMENT = `sha256:${"b".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  ownerEntryRace.action = undefined
  ownerEntryRace.directory = undefined
  ownerEntryRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local A/A owner history directory membership", () => {
  it("preserves a genuinely absent owner directory as generation zero", async () => {
    const root = await temporaryRoot()

    await expect(acquire(root, 101)).resolves.toMatchObject({
      reservation: { generation: 0 },
    })
    expect(ownerEntryRace.intercepted).toBe(false)
  })

  it.each(["delete", "rename"] as const)(
    "rejects a reserved owner file %sd while its observed directory is enumerated",
    async (action) => {
      const root = await temporaryRoot()
      await acquire(root, 101)
      ownerEntryRace.directory = join(await realpath(root), ".goppi/aa-pairs/pair/owners")
      ownerEntryRace.action = action

      await expect(acquire(root, 102)).rejects.toMatchObject({
        code: "LOCAL_AA_HISTORY_INVALID",
      })
      expect(ownerEntryRace.intercepted).toBe(true)
    },
  )
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-aa-owner-directory-loss-"))
  roots.add(root)
  return root
}

function acquire(projectRoot: string, pid: number) {
  return acquireLocalAaOwner({
    projectRoot,
    key: KEY,
    budget: { remainingBytes: 64 * 1024 * 1024 },
    binding: {
      alias: "pair",
      aa_run_id: RUN,
      enrollment_digest: ENROLLMENT,
      arm_order: ["baseline", "candidate"],
    },
    testOptions: {
      pid,
      hostname: "host-a",
      instanceId: `sha256:${String(pid).padStart(64, "0")}`,
      isProcessAlive: () => false,
    },
  })
}
