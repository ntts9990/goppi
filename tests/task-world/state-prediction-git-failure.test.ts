import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../src/application/task-world/materialize.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/application/task-world/materialize.js")>()
  const { GitHistoryImportError, GitHistoryImportErrorCode } = await import(
    "../../src/evalset/git-read-process.js"
  )
  return {
    ...original,
    inspectTaskWorldExposure: () => {
      throw new GitHistoryImportError(GitHistoryImportErrorCode.resource_limit, ["git", "ls-tree"])
    },
  }
})

import { createTaskWorldStatePrediction } from "../../src/application/task-world/state-prediction.js"
import { runWorldPredictCli } from "../../src/cli/world-predict.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("world prediction Git failure boundary", () => {
  it("turns an exposure Git resource limit into a stable application and CLI refusal", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-state-git-failure-"))
    roots.push(root)
    const git = (args: readonly string[]) =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
    git(["init", "-q"])
    git(["config", "user.name", "Task World Test"])
    git(["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(root, "src"))
    await writeFile(join(root, "src/service.ts"), "export const status = 'damaged'\n")
    git(["add", "."])
    git(["commit", "-qm", "base"])
    await writeFile(join(root, "src/service.ts"), "export const status = 'fixed'\n")
    git(["add", "."])
    git(["commit", "-qm", "fix"])
    const fix = git(["rev-parse", "HEAD"])
    const draft = {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: root,
      fix_commit: fix,
      problem: "status is damaged",
      action: "show status",
      expected: "report fixed status",
    }
    const state = {
      name: "review.status",
      before: "damaged",
      after: "fixed",
      source_path: "src/service.ts",
      source_line: 1,
      observe: "read status",
    }
    expect(() =>
      createTaskWorldStatePrediction({ schema: "goppi.task_world_state_request.v1", draft, state }),
    ).toThrowError(expect.objectContaining({ code: "resource_limit" }))

    const stderr: string[] = []
    const exit = runWorldPredictCli(
      [
        "--repo",
        root,
        "--fix",
        fix,
        "--problem",
        draft.problem,
        "--action",
        draft.action,
        "--expected",
        draft.expected,
        "--state",
        state.name,
        "--before",
        state.before,
        "--after",
        state.after,
        "--source",
        state.source_path,
        "--line",
        "1",
        "--observe",
        state.observe,
      ],
      { cwd: root, stdout: () => undefined, stderr: (text) => stderr.push(text) },
    )
    expect(exit).toBe(3)
    expect(JSON.parse(stderr.join(""))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "resource_limit",
        remediation:
          "Inspect the source repository and selected paths; run goppi world --help before retrying.",
      },
    })
    expect(git(["status", "--porcelain=v1"])).toBe("")
  })
})
