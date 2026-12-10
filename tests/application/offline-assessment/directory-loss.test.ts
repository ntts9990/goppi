import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryOpenRace = vi.hoisted(() => ({
  targetSuffix: undefined as string | undefined,
  action: "delete" as "delete" | "rename" | "replace",
  intercepted: false,
}))
const betweenStoreReads = vi.hoisted(() => ({
  target: undefined as string | undefined,
  seen: 0,
  removed: false,
  action: "delete" as "delete" | "replace",
}))
const pendingPublication = vi.hoisted(() => ({ bypassWait: false }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const path = String(args[0])
      if (
        directoryOpenRace.targetSuffix !== undefined &&
        path.endsWith(directoryOpenRace.targetSuffix)
      ) {
        directoryOpenRace.intercepted = true
        directoryOpenRace.targetSuffix = undefined
        if (directoryOpenRace.action === "delete") await actual.rm(path, { recursive: true })
        else {
          await actual.rename(path, `${path}-moved`)
          if (directoryOpenRace.action === "replace") await actual.mkdir(path, { mode: 0o700 })
        }
      }
      return actual.opendir(...args)
    },
  }
})

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async resolveOptionalProjectDirectoryWithIdentity(root: string, input: unknown) {
      if (typeof input === "string" && input === betweenStoreReads.target) {
        betweenStoreReads.seen += 1
        if (betweenStoreReads.seen === 2) {
          const fs = await import("node:fs/promises")
          const path = join(root, input)
          if (betweenStoreReads.action === "replace") {
            await fs.rename(path, `${path}-moved`)
            await fs.mkdir(path, { mode: 0o700 })
          } else await fs.rm(path, { recursive: true })
          betweenStoreReads.removed = true
        }
      }
      return actual.resolveOptionalProjectDirectoryWithIdentity(root, input)
    },
  }
})

vi.mock("../../../src/project/private-filesystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/private-filesystem.js")>()
  return {
    ...actual,
    async assertNoOrphanPrivateFilePublication(
      ...args: Parameters<typeof actual.assertNoOrphanPrivateFilePublication>
    ) {
      if (pendingPublication.bypassWait) return []
      return actual.assertNoOrphanPrivateFilePublication(...args)
    },
  }
})

import { inspectOperatorAnswerAssessment } from "../../../src/application/offline-assessment/service.js"
import {
  createOfflineAssessmentStore,
  probeOfflineAssessmentArtifacts,
} from "../../../src/application/offline-assessment/store.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"

const roots = new Set<string>()
const KEY = new Uint8Array(32).fill(7)
const ASSESSMENT_ID = "legacy-v1-terminal"
const ROOT = `.goppi/offline-assessments/${ASSESSMENT_ID}`

afterEach(async () => {
  directoryOpenRace.targetSuffix = undefined
  directoryOpenRace.intercepted = false
  directoryOpenRace.action = "delete"
  betweenStoreReads.target = undefined
  betweenStoreReads.seen = 0
  betweenStoreReads.removed = false
  betweenStoreReads.action = "delete"
  pendingPublication.bypassWait = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("offline assessment directory loss", () => {
  it("keeps initially absent assessment and row directories absent", async () => {
    const root = await temporaryRoot()
    const store = assessmentStore(root)

    await expect(probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID)).resolves.toBe(false)
    await expect(store.hasAnyArtifacts()).resolves.toBe(false)
    await expect(store.assertLayout()).resolves.toBeUndefined()
    await expect(store.listRowOrdinals()).resolves.toEqual([])
  })

  it.each([
    [
      "probe after delete",
      "delete",
      ROOT,
      (root: string): Promise<boolean> => probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID),
    ],
    [
      "probe after rename",
      "rename",
      ROOT,
      (root: string): Promise<boolean> => probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID),
    ],
    [
      "probe after replacement",
      "replace",
      ROOT,
      (root: string): Promise<boolean> => probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID),
    ],
    [
      "artifact presence",
      "delete",
      ROOT,
      (root: string): Promise<boolean> => assessmentStore(root).hasAnyArtifacts(),
    ],
    [
      "layout root",
      "delete",
      ROOT,
      (root: string): Promise<void> => assessmentStore(root).assertLayout(),
    ],
    [
      "row inventory",
      "delete",
      `${ROOT}/rows`,
      (root: string): Promise<readonly number[]> => assessmentStore(root).listRowOrdinals(),
    ],
    [
      "layout rows",
      "delete",
      `${ROOT}/rows`,
      (root: string): Promise<void> => assessmentStore(root).assertLayout(),
    ],
  ] as const)(
    "refuses %s after positive directory observation",
    async (_label, action, target, run) => {
      const root = await temporaryRoot()
      await mkdir(join(root, ROOT, "rows"), { recursive: true, mode: 0o700 })
      directoryOpenRace.targetSuffix = `/${target}`
      directoryOpenRace.action = action

      await expect(run(root)).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
      expect(directoryOpenRace.intercepted).toBe(true)
    },
  )

  it.each([".goppi/offline-assessments", ".goppi/offline-assessments/.admissions"])(
    "does not allocate an admission after %s is lost before opening",
    async (target) => {
      const root = await temporaryRoot()
      await mkdir(join(root, ".goppi/offline-assessments/.admissions"), {
        recursive: true,
        mode: 0o700,
      })
      directoryOpenRace.targetSuffix = `/${target}`

      await expect(assessmentStore(root).claimAdmission()).rejects.toMatchObject({
        code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
      })
      expect(directoryOpenRace.intercepted).toBe(true)
      const admissions = join(root, ".goppi/offline-assessments/.admissions")
      const entries = await readdir(admissions).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return []
        throw cause
      })
      expect(entries).toEqual([])
    },
  )

  it("refuses a completed assessment inspection when its observed history disappears", async () => {
    const root = await materializeLegacyOfflineAssessmentFixture()
    roots.add(root)
    directoryOpenRace.targetSuffix = `/${ROOT}`
    directoryOpenRace.action = "rename"

    await expect(
      inspectOperatorAnswerAssessment({ projectRoot: root, assessmentId: ASSESSMENT_ID }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    expect(directoryOpenRace.intercepted).toBe(true)
  })

  it("does not forget a previously observed assessment between probe and inspection", async () => {
    const root = await materializeLegacyOfflineAssessmentFixture()
    roots.add(root)
    betweenStoreReads.target = ROOT

    await expect(
      inspectOperatorAnswerAssessment({ projectRoot: root, assessmentId: ASSESSMENT_ID }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    expect(betweenStoreReads.removed).toBe(true)
  })

  it("rejects a replacement between temporary-publication scan passes", async () => {
    const root = await temporaryRoot()
    await mkdir(join(root, ROOT), { recursive: true, mode: 0o700 })
    const temporary = `.intent.json.${process.pid}.00000000-0000-4000-8000-000000000000.tmp`
    await writeFile(join(root, ROOT, temporary), "pending", { mode: 0o600 })
    pendingPublication.bypassWait = true
    betweenStoreReads.target = ROOT
    betweenStoreReads.action = "replace"

    await expect(probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID)).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })
    expect(betweenStoreReads.removed).toBe(true)
    expect(betweenStoreReads.seen).toBe(2)
  })

  it.each([
    ["live writer", process.pid, 0o600, "OFFLINE_ASSESSMENT_READ_INCOMPLETE"],
    // A dead writer's one-link temporary with no target never published anything.
    ["orphaned writer", 2_147_483_647, 0o600, undefined],
    ["unsafe mode", process.pid, 0o644, "OFFLINE_ASSESSMENT_ARTIFACT_INVALID"],
  ] as const)(
    "classifies a %s publication temporary without changing it",
    async (_label, pid, mode, code) => {
      const root = await temporaryRoot()
      const directory = join(root, ROOT)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const name = `.intent.json.${pid}.00000000-0000-4000-8000-000000000001.tmp`
      const temporary = join(directory, name)
      const content = "pending-publication"
      await writeFile(temporary, content, { mode })
      await chmod(temporary, mode)

      const probe = probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID)
      if (code === undefined) await expect(probe).resolves.toBe(false)
      else await expect(probe).rejects.toMatchObject({ code })

      expect(await readFile(temporary, "utf8")).toBe(content)
      expect((await lstat(temporary)).mode & 0o777).toBe(mode)
    },
  )

  it("probes a dead writer's completed publication as present without changing it", async () => {
    const root = await temporaryRoot()
    const directory = join(root, ROOT)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, "intent.json")
    await writeFile(target, "published", { mode: 0o600 })
    // Killed between its link and its unlink: the temporary is a second name for the target.
    const temporary = join(
      directory,
      ".intent.json.2147483647.00000000-0000-4000-8000-000000000001.tmp",
    )
    await link(target, temporary)

    await expect(probeOfflineAssessmentArtifacts(root, ASSESSMENT_ID)).resolves.toBe(true)
    expect(await readFile(temporary, "utf8")).toBe("published")
    expect((await lstat(temporary)).nlink).toBe(2)
  })
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-offline-directory-loss-"))
  roots.add(root)
  return root
}

function assessmentStore(root: string): ReturnType<typeof createOfflineAssessmentStore> {
  return createOfflineAssessmentStore({
    projectRoot: root,
    assessmentId: ASSESSMENT_ID,
    key: KEY,
    budget: { remainingBytes: 8 * 1_024 * 1_024 },
  })
}
