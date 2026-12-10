import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  publishTaskWorldAttemptCopy,
  type TaskWorldAttemptCopyFile,
} from "../../src/application/task-world/calibration-materialize.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import {
  writeTaskWorldCalibrationTest,
  writeTaskWorldPiControlFile,
} from "../../src/runtime/task-world-workspace-writer.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  acceptanceCreatesById,
  attemptConfig,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import { cleanupExecutionFixtures, readyPolicy, readyTask } from "./execution-run-fixture.js"

// The injection acts once while a test sets it; otherwise every call reaches the real module.
const injected = vi.hoisted(() => ({
  /** Runs once before the next publication of an attempt ID with `prefix`, as another publisher. */
  publishFirst: null as Readonly<{
    prefix: string
    publish: (root: string, attemptId: string, stagingParent: string) => void
  }> | null,
}))

vi.mock("../../src/runtime/task-world-workspace-writer.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/runtime/task-world-workspace-writer.js")>()
  return {
    ...original,
    publishTaskWorldAttemptDirectories: (
      ...input: Parameters<typeof original.publishTaskWorldAttemptDirectories>
    ) => {
      const first = injected.publishFirst
      if (first !== null && input[1].startsWith(first.prefix)) {
        injected.publishFirst = null
        first.publish(...input)
      }
      return original.publishTaskWorldAttemptDirectories(...input)
    },
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

const roots: string[] = []
afterEach(async () => {
  injected.publishFirst = null
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  await cleanupExecutionFixtures()
})

const files = [{ path: "src/state.js", mode: "100644" as const, bytes: Buffer.from("base\n") }]

/** A restartable copy beside its test, or a one-use copy beside Pi controls, as in production. */
function copy(
  root: string,
  attemptId: string,
  existing: "recheck" | "refuse",
  content: readonly TaskWorldAttemptCopyFile[] = files,
) {
  return publishTaskWorldAttemptCopy({
    workspaceRoot: root,
    attemptId,
    sidecar: existing === "recheck" ? "test" : "controls",
    existing,
    files: content,
    writeSidecar: (directory) =>
      existing === "recheck"
        ? writeTaskWorldCalibrationTest(join(directory, "test.mjs"), "export {}\n")
        : writeTaskWorldPiControlFile(directory, "models.json", "{}\n"),
  })
}

it("rechecks a copy already in place without staging it again", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3r1-race-"))
  roots.push(root)
  const attemptId = `cal-${"d".repeat(32)}`
  const first = copy(root, attemptId, "recheck")
  const again = publishTaskWorldAttemptCopy({
    workspaceRoot: root,
    attemptId,
    sidecar: "test",
    existing: "recheck",
    files,
    writeSidecar: () => {
      throw new Error("STAGED_AGAIN")
    },
  })
  expect(again).toEqual(first)
  expect(await readdir(root)).toEqual([attemptId])
})

it("throws an lstat failure other than absence instead of taking it for a copy in place", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3r1-race-"))
  roots.push(root)
  // Below a file, lstat of the attempt path fails with ENOTDIR: neither absent nor present.
  const file = join(root, "file")
  await writeFile(file, "")
  expect(() => copy(file, `pi-${"e".repeat(32)}`, "refuse")).toThrow("ENOTDIR")
})

it("adopts the same copy another publisher made visible first and refuses it for a one-use attempt", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3r1-race-"))
  roots.push(root)
  const calibration = `cal-${"a".repeat(32)}`
  let winner: ReturnType<typeof copy> | undefined
  injected.publishFirst = {
    prefix: "cal-",
    publish: () => {
      winner = copy(root, calibration, "recheck")
    },
  }
  expect(copy(root, calibration, "recheck")).toEqual(winner)
  const pi = `pi-${"b".repeat(32)}`
  injected.publishFirst = { prefix: "pi-", publish: () => copy(root, pi, "refuse") }
  expect(() => copy(root, pi, "refuse")).toThrow("TASK_WORLD_ATTEMPT_EXISTS")
  expect(injected.publishFirst).toBeNull()
  // Only the two published copies remain; neither losing staging copy is left beside them.
  expect((await readdir(root)).sort()).toEqual([calibration, pi])
  expect(await readFile(join(root, pi, "controls/models.json"), "utf8")).toBe("{}\n")
})

it("refuses a different copy another publisher made visible first and leaves it as it was", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3r1-race-"))
  roots.push(root)
  const attemptId = `acc-${"c".repeat(32)}`
  const other = [{ path: "src/state.js", mode: "100644" as const, bytes: Buffer.from("other\n") }]
  injected.publishFirst = { prefix: "acc-", publish: () => copy(root, attemptId, "recheck", other) }
  expect(() => copy(root, attemptId, "recheck")).toThrow("TASK_WORLD_ATTEMPT_WORKSPACE_CHANGED")
  expect(await readdir(root)).toEqual([attemptId])
  expect(await readFile(join(root, attemptId, "workspace/src/state.js"), "utf8")).toBe("other\n")
})

describeFlow("calibration and acceptance beside a concurrent publisher (fake Docker)", () => {
  it("calibrates a control whose copy another publisher made visible first", async () => {
    injected.publishFirst = { prefix: "cal-", publish: publishStagedCopyFirst }
    // The fixture calibrates and throws unless every control concludes as expected.
    const { fixture } = await readyTask()
    expect(injected.publishFirst).toBeNull()
    // Five exercises and six judges: the forged observation's control has no exercise.
    expect(await attemptEntries(fixture.calibrationRoot)).toEqual({ cal: 11, acc: 0, other: 0 })
  }, 120_000)

  it("judges in one run a sealed patch whose copy another publisher made visible first", async () => {
    const attempt = await ranAttempt(await readyPolicy(attemptConfig({ "src/state.js": PENDING })))
    injected.publishFirst = { prefix: "acc-", publish: publishStagedCopyFirst }
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      refusals: [],
    })
    expect(injected.publishFirst).toBeNull()
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
    expect(await attemptEntries(attempt.fixture.calibrationRoot)).toEqual({
      cal: 11,
      acc: 2,
      other: 0,
    })
  }, 180_000)
})

/** Another publisher's identical copy of the staged test input, made visible first. */
function publishStagedCopyFirst(root: string, attemptId: string, stagingParent: string): void {
  const staged = join(stagingParent, "workspace")
  // The phase's one script: an exercise's or a judge's.
  const [script = "test.mjs"] = readdirSync(join(stagingParent, "test"))
  publishTaskWorldAttemptCopy({
    workspaceRoot: root,
    attemptId,
    sidecar: "test",
    existing: "recheck",
    files: scanTaskWorldWorkspace(staged).files.map((file) => ({
      path: file.path,
      mode: file.mode,
      bytes: readFileSync(join(staged, file.path)),
    })),
    writeSidecar: (directory) =>
      writeTaskWorldCalibrationTest(
        join(directory, script),
        readFileSync(join(stagingParent, "test", script), "utf8"),
      ),
  })
}

/** The root's attempt directories by kind; a staging copy left behind counts as `other`. */
async function attemptEntries(root: string) {
  const entries = await readdir(root)
  const cal = entries.filter((entry) => /^cal-[a-f0-9]{32}$/u.test(entry)).length
  const acc = entries.filter((entry) => /^acc-[a-f0-9]{32}$/u.test(entry)).length
  return { cal, acc, other: entries.length - cal - acc }
}
