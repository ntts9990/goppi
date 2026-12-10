import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createTaskWorldCandidateScope,
  verifyTaskWorldCandidateScope,
} from "../../src/application/task-world/candidate-scope.js"
import { runWorldSelectFilesCli } from "../../src/cli/world-select-files.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("candidate-visible file scope", () => {
  it("selects exact base blobs while listing held descendants and requiring review", async () => {
    const fixture = await repositoryFixture()
    const before = git(fixture.root, ["status", "--porcelain=v1"])
    const first = createTaskWorldCandidateScope(
      request(fixture.root, fixture.fix, ["src/", "package.json"]),
    )
    const second = createTaskWorldCandidateScope(
      request(fixture.root, fixture.fix.slice(0, 12), ["package.json", "src/", "src/"]),
    )

    expect(first).toEqual(second)
    expect(first).toMatchObject({
      schema: "goppi.task_world_candidate_scope.v1",
      base_commit: fixture.base,
      candidate_file_count: 3,
      exposure_file_count: 14,
      excluded_file_count: 11,
      selectors: ["package.json", "src/"],
      files: [
        { path: "package.json", mode: "100644" },
        { path: "src/assessment.ts", mode: "100644" },
        { path: "src/my file.ts", mode: "100644" },
      ],
      blocked_paths: [
        "src/assessment.test.ts",
        "src/module．spec.ts",
        "src/private/module.ts",
        "src/tеsts/secret.ts",
        "src/рrivate/secret.ts",
        "src/모듈.ts",
        "src/．private/secret.ts",
        "src/ｔｅｓｔｓ/secret.ts",
      ],
      audience: "operator_only",
      review_status: "human_content_review_required",
      answer_leakage_review: "not_performed",
      host_filesystem_scope: "not_assessed",
    })
    expect(first.candidate_byte_count).toBe(
      first.files.reduce((sum, file) => sum + file.size_bytes, 0),
    )
    expect(verifyTaskWorldCandidateScope(first)).toEqual(first)
    expect(JSON.stringify(first)).not.toContain(fixture.fix)
    expect(JSON.stringify(first)).not.toContain("REFERENCE_ONLY_SECRET")
    expect(JSON.stringify(first)).not.toContain("HELD_TEST_SECRET")
    expect(JSON.stringify(first)).not.toContain(".goppi/held.txt")
    expect(git(fixture.root, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("rejects held, unsafe, missing and empty selections before calling them a workspace", async () => {
    const fixture = await repositoryFixture()
    for (const include of [
      ".goppi/held.txt",
      "src/private/module.ts",
      "src/assessment.test.ts",
      "src/．private/secret.ts",
      "src/ｔｅｓｔｓ/secret.ts",
      "src/module．spec.ts",
      "src/tеsts/secret.ts",
      "src/рrivate/secret.ts",
      "src/모듈.ts",
    ]) {
      expect(() =>
        createTaskWorldCandidateScope(request(fixture.root, fixture.fix, [include])),
      ).toThrowError(expect.objectContaining({ code: "held_selection" }))
    }
    for (const include of ["src/../tests/", ".git/config", "src//", "/src/"]) {
      expect(() =>
        createTaskWorldCandidateScope(request(fixture.root, fixture.fix, [include])),
      ).toThrowError(expect.objectContaining({ code: "selector_invalid" }))
    }
    expect(() =>
      createTaskWorldCandidateScope(request(fixture.root, fixture.fix, ["src/missing.ts"])),
    ).toThrowError(expect.objectContaining({ code: "selector_missing" }))
    expect(() =>
      createTaskWorldCandidateScope(request(fixture.root, fixture.fix, ["data/"])),
    ).toThrowError(expect.objectContaining({ code: "scope_empty" }))
  })

  it("rejects changed digest, unsafe file roster and duplicate selectors", async () => {
    const fixture = await repositoryFixture()
    const scope = createTaskWorldCandidateScope(request(fixture.root, fixture.fix, ["src/"]))
    expect(() => verifyTaskWorldCandidateScope({ ...scope, excluded_file_count: 0 })).toThrow()
    expect(() =>
      verifyTaskWorldCandidateScope({ ...scope, files: [...scope.files].reverse() }),
    ).toThrow()
    expect(() => verifyTaskWorldCandidateScope({ ...scope, selectors: ["src/", "src/"] })).toThrow()
    expect(() =>
      verifyTaskWorldCandidateScope({
        ...scope,
        files: [{ ...scope.files[0], path: "src/assessment.test.ts" }, ...scope.files.slice(1)],
      }),
    ).toThrow()
  })

  it("prints one machine-readable scope and an honest short human view", async () => {
    const fixture = await repositoryFixture()
    const args = [
      "--repo",
      fixture.root,
      "--fix",
      fixture.fix,
      "--problem",
      "assessment show is damaged",
      "--action",
      "run assessment show",
      "--expected",
      "show reports pending review",
      "--include",
      "src/",
      "--include",
      "package.json",
    ]
    const stdout: string[] = []
    const stderr: string[] = []
    expect(
      runWorldSelectFilesCli(args, {
        cwd: fixture.root,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(stderr).toEqual([])
    const output = JSON.parse(stdout.join("")) as Record<string, unknown>
    expect(output["schema"]).toBe("goppi.task_world_candidate_scope.v1")
    const human: string[] = []
    expect(
      runWorldSelectFilesCli([...args, "--human"], {
        cwd: fixture.root,
        stdout: (text) => human.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(human.join("")).toContain("3 included, 8 withheld")
    expect(human.join("")).toContain("Keep this operator review away from the candidate")
    expect(human.join("")).toContain("No workspace was made, no agent or test ran")
    expect(git(fixture.root, ["status", "--porcelain=v1"])).toBe("")
  })

  it("rejects an option supplied as an include value before Git access", () => {
    const stderr: string[] = []
    expect(
      runWorldSelectFilesCli(["--include", "--human"], {
        cwd: "/missing",
        stdout: () => undefined,
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(3)
    expect(stderr.join("")).toContain("Invalid candidate file inputs")
  })
})

async function repositoryFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-candidate-scope-"))
  roots.push(root)
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "Candidate Scope Test"])
  git(root, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(root, "src/private"), { recursive: true })
  await mkdir(join(root, "src/．private"), { recursive: true })
  await mkdir(join(root, "src/ｔｅｓｔｓ"), { recursive: true })
  await mkdir(join(root, "src/tеsts"), { recursive: true })
  await mkdir(join(root, "src/рrivate"), { recursive: true })
  await mkdir(join(root, ".goppi"))
  await mkdir(join(root, "data"))
  await writeFile(join(root, ".gitignore"), "ignored\n")
  await writeFile(join(root, ".goppi/held.txt"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "data/hidden.txt"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "package.json"), '{"name":"candidate"}\n')
  await writeFile(join(root, "src/assessment.ts"), "export const status = 'damaged'\n")
  await writeFile(join(root, "src/assessment.test.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/private/module.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/．private/secret.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/ｔｅｓｔｓ/secret.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/module．spec.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/tеsts/secret.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/рrivate/secret.ts"), "HELD_TEST_SECRET\n")
  await writeFile(join(root, "src/모듈.ts"), "export const ordinary = true\n")
  await writeFile(join(root, "src/my file.ts"), "export const ordinary = true\n")
  git(root, ["add", "-f", "."])
  git(root, ["commit", "-qm", "base"])
  const base = git(root, ["rev-parse", "HEAD"])
  await writeFile(
    join(root, "src/assessment.ts"),
    "export const status = 'fixed' // REFERENCE_ONLY_SECRET\n",
  )
  git(root, ["add", "src/assessment.ts"])
  git(root, ["commit", "-qm", "fix"])
  return { root, base, fix: git(root, ["rev-parse", "HEAD"]) }
}

function request(root: string, fix: string, include: readonly string[]) {
  return {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: root,
      fix_commit: fix,
      problem: "assessment show is damaged",
      action: "run assessment show",
      expected: "show reports pending review",
    },
    include,
  }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
}
