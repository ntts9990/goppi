import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

import { publishTaskWorldAttemptCopy } from "../../src/application/task-world/calibration-materialize.js"
import {
  readTaskWorldWorkspaceFile,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../src/runtime/task-world-workspace-reader.js"
import {
  writeTaskWorldCalibrationTest,
  writeTaskWorldPiControlFile,
} from "../../src/runtime/task-world-workspace-writer.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const files = [{ path: "src/state.js", mode: "100644" as const, bytes: Buffer.from("base\n") }]

it("rechecks a calibration copy and refuses a group-writable directory or a non-empty .git", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e2-copy-"))
  roots.push(root)
  const attemptId = `cal-${"a".repeat(32)}`
  const publish = () =>
    publishTaskWorldAttemptCopy({
      workspaceRoot: root,
      attemptId,
      sidecar: "test",
      existing: "recheck",
      files,
      writeSidecar: (directory) =>
        writeTaskWorldCalibrationTest(join(directory, "test.mjs"), "export {}\n"),
    })
  const first = publish()
  expect(first.files).toEqual([expect.objectContaining({ path: "src/state.js", size_bytes: 5 })])
  expect(publish().workspace).toBe(first.workspace)
  await writeFile(join(first.workspace, ".git", "config"), "planted\n")
  expect(publish).toThrow("TASK_WORLD_ATTEMPT_GIT_NOT_EMPTY")
  await rm(join(first.workspace, ".git", "config"))
  await chmod(first.workspace, 0o775)
  expect(publish).toThrow("TASK_WORLD_ATTEMPT_DIRECTORY_UNSAFE")
  await chmod(first.workspace, 0o755)
  expect(publish().workspace).toBe(first.workspace)
})

it("never adopts an existing one-use Pi copy, even a dangling link in its place", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e2-copy-"))
  roots.push(root)
  const attemptId = `pi-${"b".repeat(32)}`
  const publish = () =>
    publishTaskWorldAttemptCopy({
      workspaceRoot: root,
      attemptId,
      sidecar: "controls",
      existing: "refuse",
      files,
      writeSidecar: (directory) => writeTaskWorldPiControlFile(directory, "models.json", "{}\n"),
    })
  await symlink(join(root, "missing-target"), join(root, attemptId))
  expect(publish).toThrow("TASK_WORLD_ATTEMPT_EXISTS")
  await rm(join(root, attemptId))
  const published = publish()
  expect(published.sidecar).toBe(join(root, attemptId, "controls"))
  expect(publish).toThrow("TASK_WORLD_ATTEMPT_EXISTS")
})

it("publishes a restartable acceptance copy only under an acc- or cal- test sidecar", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3-copy-"))
  roots.push(root)
  const publish = (attemptId: string, sidecar: "test" | "controls") =>
    publishTaskWorldAttemptCopy({
      workspaceRoot: root,
      attemptId,
      sidecar,
      existing: "recheck",
      files,
      writeSidecar: (directory) =>
        writeTaskWorldCalibrationTest(join(directory, "test.mjs"), "export {}\n"),
    })
  const accepted = publish(`acc-${"c".repeat(32)}`, "test")
  expect(publish(`acc-${"c".repeat(32)}`, "test").workspace).toBe(accepted.workspace)
  expect(() => publish(`acc-${"d".repeat(32)}`, "controls")).toThrow(
    "TASK_WORLD_ATTEMPT_ID_INVALID",
  )
  expect(() => publish(`pi-${"d".repeat(32)}`, "test")).toThrow("TASK_WORLD_ATTEMPT_ID_INVALID")
})

it("reads one stopped workspace file stably and refuses links of either kind", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3-read-"))
  roots.push(root)
  await mkdir(join(root, ".git"))
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src/state.js"), "after\n")
  expect(readTaskWorldWorkspaceFile(root, "src/state.js").toString("utf8")).toBe("after\n")
  await symlink(join(root, "src/state.js"), join(root, "src/linked.js"))
  expect(() => readTaskWorldWorkspaceFile(root, "src/linked.js")).toThrow("unsupported_tree_entry")
  await link(join(root, "src/state.js"), join(root, "src/hard.js"))
  expect(() => readTaskWorldWorkspaceFile(root, "src/state.js")).toThrow("unsupported_tree_entry")
  await symlink(join(root, "src"), join(root, "lib"))
  expect(() => readTaskWorldWorkspaceFile(root, "lib/hard.js")).toThrow("unsupported_tree_entry")
  expect(() => readTaskWorldWorkspaceFile(root, ".git/config")).toThrow("unsupported_tree_entry")
})

it("keeps each read code and names what stopped the read", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e3-cause-"))
  roots.push(root)
  await mkdir(join(root, ".git"))
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src/state.js"), "after\n")
  const stopped = (read: () => unknown) => {
    try {
      read()
    } catch (cause) {
      if (!(cause instanceof TaskWorldWorkspaceReadError)) throw cause
      return { code: cause.code, failure: cause.failure, errno: cause.errno }
    }
    throw new Error("READ_SUCCEEDED")
  }
  // A missing workspace fails its call; the reader refuses a hard link it observes itself.
  expect(stopped(() => scanTaskWorldWorkspace(join(root, "missing")))).toEqual({
    code: "workspace_invalid",
    failure: "system",
    errno: "ENOENT",
  })
  await link(join(root, "src/state.js"), join(root, "src/hard.js"))
  expect(stopped(() => scanTaskWorldWorkspace(root))).toEqual({
    code: "unsupported_tree_entry",
    failure: "refused",
    errno: null,
  })
  await rm(join(root, "src/hard.js"))
  // The time cap stops the scan with the size caps' code; only its cause tells it apart.
  let clock = 0
  const now = vi.spyOn(performance, "now").mockImplementation(() => {
    clock += 61_000
    return clock
  })
  try {
    expect(stopped(() => scanTaskWorldWorkspace(root))).toEqual({
      code: "resource_limit",
      failure: "time_limit",
      errno: null,
    })
  } finally {
    now.mockRestore()
  }
  expect(scanTaskWorldWorkspace(root).files).toEqual([
    expect.objectContaining({ path: "src/state.js", size_bytes: 6 }),
  ])
})
