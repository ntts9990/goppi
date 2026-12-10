import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { createTaskWorldStatePrediction } from "../../src/application/task-world/state-prediction.js"
import { runWorldPredictCli } from "../../src/cli/world-predict.js"
import { verifyTaskWorldStatePrediction } from "../../src/contracts/task-world-state.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("task-world state prediction", () => {
  it("binds an operator's falsifiable claim to an exact base line without claiming state observation", async () => {
    const fixture = await repositoryFixture()
    const before = git(fixture.root, ["status", "--porcelain=v1"])
    const first = createTaskWorldStatePrediction(request(fixture.root, fixture.fix))
    const second = createTaskWorldStatePrediction(request(fixture.root, fixture.fix.slice(0, 12)))

    expect(first).toEqual(second)
    expect(first).toMatchObject({
      schema: "goppi.task_world_state_prediction.v1",
      state: {
        name: "review.status",
        before: { value: "damaged", provenance: "operator_declared" },
        expected_after: "pending_review",
        comparison: "equals",
        source: {
          path: "src/service.ts",
          sha256: sha256(Buffer.from(fixture.baseSource)),
          line: 1,
          line_sha256: sha256(Buffer.from("export const status = 'damaged'\n")),
          evidence: "observed_base_blob",
          state_meaning: "not_verified",
        },
      },
      action: "show a pending review",
      requirement: "report pending review",
      relation_authority: "operator_declared",
      falsifier: "observed_after_differs_from_expected",
      observation: {
        instructions: "read the status field after the action",
        status: "not_run",
        executable_test: "not_authored",
      },
      review_status: "draft_not_approved",
      acceptance: "not_established",
    })
    expect(JSON.stringify(first)).not.toContain(fixture.fix)
    expect(JSON.stringify(first)).not.toContain("REFERENCE_FIX_SECRET")
    expect(JSON.stringify(first)).not.toContain("HELD_TEST_SECRET")
    expect(JSON.stringify(first)).not.toContain("tests/held.test.ts")
    expect(verifyTaskWorldStatePrediction(first)).toEqual(first)
    expect(() =>
      verifyTaskWorldStatePrediction({
        ...first,
        state: { ...first.state, expected_after: "wrong" },
      }),
    ).toThrow("TASK_WORLD_STATE_DIGEST_MISMATCH")
    expect(() =>
      verifyTaskWorldStatePrediction({ ...first, action: ` ${first.action} ` }),
    ).toThrow()
    expect(() =>
      verifyTaskWorldStatePrediction({
        ...first,
        state: { ...first.state, expected_after: ` ${first.state.expected_after} ` },
      }),
    ).toThrow()
    expect(git(fixture.root, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("preserves an unknown starting value rather than inventing the base state", async () => {
    const fixture = await repositoryFixture()
    const prediction = createTaskWorldStatePrediction({
      ...request(fixture.root, fixture.fix),
      state: { ...request(fixture.root, fixture.fix).state, before: null },
    })
    expect(prediction.state.before).toEqual({ value: null, provenance: "unavailable" })
  })

  it("refuses held or absent source paths and an invalid source line", async () => {
    const fixture = await repositoryFixture()
    const original = request(fixture.root, fixture.fix)
    for (const sourcePath of ["tests/held.test.ts", "src/missing.ts", "src/.private.ts"]) {
      expect(() =>
        createTaskWorldStatePrediction({
          ...original,
          state: { ...original.state, source_path: sourcePath },
        }),
      ).toThrowError(expect.objectContaining({ code: "source_not_candidate_visible" }))
    }
    for (const line of [2, 99]) {
      expect(() =>
        createTaskWorldStatePrediction({
          ...original,
          state: { ...original.state, source_line: line },
        }),
      ).toThrowError(expect.objectContaining({ code: "source_line_invalid" }))
    }
  })

  it("explains the limited prediction in JSON and human CLI output", async () => {
    const fixture = await repositoryFixture()
    const args = [
      "--repo",
      fixture.root,
      "--fix",
      fixture.fix,
      "--problem",
      "pending review is reported as damaged",
      "--action",
      "show a pending review",
      "--expected",
      "report pending review",
      "--state",
      "review.status",
      "--before",
      "damaged",
      "--after",
      "pending_review",
      "--source",
      "src/service.ts",
      "--line",
      "1",
      "--observe",
      "read the status field after the action",
    ]
    const json: string[] = []
    const stderr: string[] = []
    expect(
      runWorldPredictCli(args, {
        cwd: fixture.root,
        stdout: (text) => json.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(stderr).toEqual([])
    const parsed = JSON.parse(json.join("")) as Record<string, unknown>
    expect(parsed["schema"]).toBe("goppi.task_world_state_prediction.v1")
    const human: string[] = []
    expect(
      runWorldPredictCli([...args, "--human"], {
        cwd: fixture.root,
        stdout: (text) => human.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(human.join("")).toContain("state meaning unverified")
    expect(human.join("")).toContain("No test ran or independent acceptance was approved")
    expect(human.join("")).not.toContain("REFERENCE_FIX_SECRET")
  })

  it("treats a following option as a missing value without reading a repository", () => {
    const stderr: string[] = []
    expect(
      runWorldPredictCli(["--fix", "--human"], {
        cwd: "/missing",
        stdout: () => undefined,
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(3)
    expect(stderr.join("")).toContain("Invalid prediction inputs")
  })
})

async function repositoryFixture(): Promise<
  Readonly<{ root: string; fix: string; baseSource: string }>
> {
  const root = await mkdtemp(join(tmpdir(), "goppi-world-state-"))
  roots.push(root)
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "Task World Test"])
  git(root, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(root, "src"))
  await mkdir(join(root, "tests"))
  const baseSource = "export const status = 'damaged'\n\n"
  await writeFile(join(root, "src/service.ts"), baseSource)
  await writeFile(join(root, "tests/held.test.ts"), "HELD_TEST_SECRET\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "base"])
  await writeFile(
    join(root, "src/service.ts"),
    "export const status = 'pending_review' // REFERENCE_FIX_SECRET\n",
  )
  git(root, ["add", "src/service.ts"])
  git(root, ["commit", "-qm", "fix"])
  return { root, fix: git(root, ["rev-parse", "HEAD"]), baseSource }
}

function request(root: string, fix: string) {
  return {
    schema: "goppi.task_world_state_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: root,
      fix_commit: fix,
      problem: "pending review is reported as damaged",
      action: "show a pending review",
      expected: "report pending review",
    },
    state: {
      name: "review.status",
      before: "damaged",
      after: "pending_review",
      source_path: "src/service.ts",
      source_line: 1,
      observe: "read the status field after the action",
    },
  }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
}

function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
