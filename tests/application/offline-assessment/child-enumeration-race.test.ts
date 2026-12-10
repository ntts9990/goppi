import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const childRace = vi.hoisted(() => ({
  directorySuffix: undefined as string | undefined,
  childName: undefined as string | undefined,
  action: "remove" as "remove" | "rename",
  intercepted: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const directory = String(args[0])
      const handle = await actual.opendir(...args)
      if (
        childRace.directorySuffix === undefined ||
        childRace.childName === undefined ||
        !directory.endsWith(childRace.directorySuffix)
      )
        return handle

      const childName = childRace.childName
      childRace.directorySuffix = undefined
      return new Proxy(handle, {
        get(target, property) {
          if (property === Symbol.asyncIterator)
            return async function* () {
              const child = join(directory, childName)
              childRace.intercepted = true
              if (childRace.action === "remove") await actual.rm(child, { recursive: true })
              else await actual.rename(child, join(dirname(directory), `${childName}-moved`))
              yield* target
            }
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
})

import {
  createOfflineAssessmentStore,
  probeOfflineAssessmentArtifacts,
} from "../../../src/application/offline-assessment/store.js"

const roots = new Set<string>()
const KEY = new Uint8Array(32).fill(7)
const ASSESSMENT_ID = "enumeration-race"
const ASSESSMENT_ROOT = `.goppi/offline-assessments/${ASSESSMENT_ID}`

afterEach(async () => {
  childRace.directorySuffix = undefined
  childRace.childName = undefined
  childRace.action = "remove"
  childRace.intercepted = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("offline assessment child enumeration races", () => {
  it.each([
    ["probe", (root: string) => probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID)],
    ["artifact presence", (root: string) => assessmentStore(root).hasAnyArtifacts()],
  ] as const)(
    "rejects %s when the only artifact is removed during enumeration",
    async (_label, run) => {
      const root = await temporaryRoot()
      await mkdir(join(root, ASSESSMENT_ROOT), { recursive: true, mode: 0o700 })
      await writeFile(join(root, ASSESSMENT_ROOT, "intent.json"), "artifact", { mode: 0o600 })
      race(ASSESSMENT_ROOT, "intent.json", "remove")

      await expect(run(root)).rejects.toMatchObject({
        code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
      })
      expect(childRace.intercepted).toBe(true)
    },
  )

  it("does not reuse an admission slot removed during enumeration", async () => {
    const root = await temporaryRoot()
    await assessmentStore(root, "admitted-first").claimAdmission()
    race(".goppi/offline-assessments/.admissions", "0000.json", "remove")

    await expect(assessmentStore(root, "admitted-second").claimAdmission()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })
    expect(childRace.intercepted).toBe(true)
  })

  it("does not truncate row inventory when a row is renamed during enumeration", async () => {
    const root = await temporaryRoot()
    const rows = `${ASSESSMENT_ROOT}/rows`
    await mkdir(join(root, rows), { recursive: true, mode: 0o700 })
    await writeFile(join(root, rows, "0000.json"), "row", { mode: 0o600 })
    race(rows, "0000.json", "rename")

    await expect(assessmentStore(root).listRowOrdinals()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })
    expect(childRace.intercepted).toBe(true)
  })
})

function race(directory: string, childName: string, action: "remove" | "rename"): void {
  childRace.directorySuffix = `/${directory}`
  childRace.childName = childName
  childRace.action = action
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-offline-child-race-"))
  roots.add(root)
  return root
}

function assessmentStore(
  root: string,
  assessmentId = ASSESSMENT_ID,
): ReturnType<typeof createOfflineAssessmentStore> {
  return createOfflineAssessmentStore({
    projectRoot: root,
    assessmentId,
    key: KEY,
    budget: { remainingBytes: 8 * 1_024 * 1_024 },
  })
}
