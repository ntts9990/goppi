import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  action: undefined as "delete" | "rename" | "replace" | undefined,
  intercepted: false,
  parent: undefined as string | undefined,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async opendir(...args: Parameters<typeof actual.opendir>) {
      const path = String(args[0])
      const action = directoryOpenRace.action
      const directory = await actual.opendir(...args)
      if (action === undefined || path !== directoryOpenRace.parent) return directory

      return new Proxy(directory, {
        get(target, property) {
          if (property === Symbol.asyncIterator) {
            return async function* () {
              for await (const entry of target) {
                if (entry.name === ".goppi" && entry.isDirectory()) {
                  directoryOpenRace.action = undefined
                  directoryOpenRace.intercepted = true
                  const child = join(path, entry.name)
                  if (action === "delete") await actual.rm(child, { recursive: true })
                  else if (action === "rename") await actual.rename(child, `${child}-moved`)
                  else {
                    await actual.rm(child, { recursive: true })
                    await actual.mkdir(child, { mode: 0o700 })
                  }
                }
                yield entry
              }
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
})

import { createIdentityBearingObservationArchive } from "../../src/application/observations/identity-archive.js"
import { saveBaselineObservation } from "../../src/application/observations/store.js"
import { adoptIdentityBearingObservationArchive } from "../../src/application/project-adoption.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  directoryOpenRace.action = undefined
  directoryOpenRace.intercepted = false
  directoryOpenRace.parent = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("project adoption destination directory observation", () => {
  it("preserves a genuinely absent destination namespace", async () => {
    const value = await archiveFixture("initially-absent")
    const destination = await temporaryRoot("initially-absent-destination")
    directoryOpenRace.action = "delete"

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.identityArchiveId,
        ports: {
          afterIntent: () => {
            throw new Error("fixture-initial-absence")
          },
        },
      }),
    ).rejects.toThrow("fixture-initial-absence")
    expect(directoryOpenRace.intercepted).toBe(false)
  })

  it.each(["delete", "rename", "replace"] as const)(
    "refuses a destination namespace %s after its parent announced it",
    async (action) => {
      const value = await archiveFixture(`observed-${action}`)
      const destination = await temporaryRoot(`observed-${action}-destination`)
      await expect(
        adoptIdentityBearingObservationArchive({
          archiveProjectRoot: value.archiveRoot,
          destinationProjectRoot: destination,
          identityArchiveId: value.identityArchiveId,
          ports: {
            afterIntent: () => {
              throw new Error("fixture-intent")
            },
          },
        }),
      ).rejects.toThrow("fixture-intent")

      const afterIntent = vi.fn()
      directoryOpenRace.action = action
      directoryOpenRace.parent = await realpath(destination)
      await expect(
        adoptIdentityBearingObservationArchive({
          archiveProjectRoot: value.archiveRoot,
          destinationProjectRoot: destination,
          identityArchiveId: value.identityArchiveId,
          ports: { afterIntent },
        }),
      ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })

      expect(directoryOpenRace.intercepted).toBe(true)
      expect(afterIntent).not.toHaveBeenCalled()
    },
  )
})

async function archiveFixture(label: string) {
  const source = await temporaryRoot(`${label}-source`)
  const archiveRoot = await temporaryRoot(`${label}-archive`)
  await enrollProjectDataIdentity(source)
  const observation = await saveBaselineObservation(source, {
    identity: {
      case_id: "first",
      repeat_index: 0,
      attempt_id: `attempt-${label}`,
      evalset_digest: DIGEST_A,
      input_digest: DIGEST_B,
      verifier_digest: DIGEST_C,
    },
    retention_profile: "audit_private",
    answer: { answer: "Paris" },
    receipt: { attempt_id: `attempt-${label}` },
    verifier_result: { passed: true },
  })
  const archive = await createIdentityBearingObservationArchive(source, archiveRoot, [
    observation.observation_id,
  ])
  return { archiveRoot, identityArchiveId: archive.identity_archive_id }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
