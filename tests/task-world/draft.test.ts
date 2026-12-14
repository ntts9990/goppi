import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  createTaskWorldDraft,
  TaskWorldDraftError,
} from "../../src/application/task-world/draft.js"
import { runWorldCli } from "../../src/cli/world.js"

const repositories: string[] = []

afterEach(async () => {
  await Promise.all(
    repositories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

describe("historical task-world draft", () => {
  it("uses base blobs in the agent view and holds the reference fix for review", async () => {
    const { repository, base, fix } = await createRepository()
    const before = git(repository, ["status", "--porcelain=v1"])

    const first = createTaskWorldDraft(request(repository, fix.slice(0, 12)))
    git(repository, ["config", "core.abbrev", "7"])
    git(repository, ["config", "diff.renames", "true"])
    const second = createTaskWorldDraft(request(repository, fix))

    expect(first).toEqual(second)
    expect(first.agent.base_commit).toBe(base)
    expect(first.agent.reference_isolation).toBe("not_established")
    expect(first.review.reference_fix_commit).toBe(fix)
    expect(first.agent.relevant_files.map((file) => file.path)).toContain("src/assessment.ts")
    expect(first.agent.relevant_files[0]?.matching_lines[0]).toBeGreaterThan(0)
    expect(first.review.model_probe.schema).toBe("goppi.model_probe_draft.v1")
    expect(first.review.acceptance_candidate).toMatchObject({
      schema: "goppi.acceptance_candidate_draft.v1",
      executable_test: "not_authored",
      review_status: "pending_independent_review",
    })
    expect(first.review.model_probe.content_digest).not.toBe(
      first.review.acceptance_candidate.content_digest,
    )
    expect(JSON.stringify(first.agent)).not.toContain(fix)
    expect(JSON.stringify(first.agent)).not.toContain("REFERENCE_ONLY_SECRET")
    expect(JSON.stringify(first.agent)).not.toContain("HELD_VERIFIER_SECRET")
    expect(JSON.stringify(first.agent)).not.toContain("export function assessmentShow")
    expect(JSON.stringify(first.agent)).not.toContain("src/.hidden/")
    expect(JSON.stringify(first.agent)).not.toContain("src/verifier.ts")
    expect(JSON.stringify(first.agent)).not.toContain("src/verifier-helper.ts")
    expect(JSON.stringify(first.agent)).not.toContain("src/verifiers/")
    expect(JSON.stringify(first.agent)).not.toContain("src/__fixtures__/")
    expect(JSON.stringify(first.agent)).not.toContain("src/ｔｅｓｔｓ/")
    expect(JSON.stringify(first.agent)).not.toContain("src/．private/")
    expect(JSON.stringify(first.agent)).not.toContain("src/tеsts/")
    expect(JSON.stringify(first.agent)).not.toContain("src/рrivate/")
    expect(first.agent.relevant_files.every((file) => file.path.startsWith("src/"))).toBe(true)
    expect(first.agent.search_scope).toMatchObject({
      profile: "src_only_excluding_tests_and_verifiers",
      complete: true,
      skipped_unsafe_paths: 0,
    })
    expect(git(repository, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("rejects a root commit and keeps an absent relevant source as unknown", async () => {
    const { repository, base, fix } = await createRepository()
    expect(() => createTaskWorldDraft(request(repository, base))).toThrowError(
      expect.objectContaining({ code: "unsupported_commit_topology" }),
    )
    const draft = createTaskWorldDraft({
      ...request(repository, fix),
      problem: "quartz zinnia phenomenon",
      action: "activate quartz zinnia",
      expected: "the quartz zinnia appears",
    })
    expect(draft.agent.relevance_status).toBe("no_matches")
    expect(draft.review.model_probe.status).toBe("insufficient_context")
  })

  it("rejects a merge commit instead of guessing which parent is the task base", async () => {
    const { repository, base } = await createRepository()
    const mainBranch = git(repository, ["branch", "--show-current"]).trim()
    git(repository, ["switch", "-qc", "alternate", base])
    await writeFile(join(repository, "src/alternate.ts"), "export const alternate = true\n")
    git(repository, ["add", "src/alternate.ts"])
    git(repository, ["commit", "-qm", "alternate change"])
    git(repository, ["switch", "-q", mainBranch])
    git(repository, ["merge", "--no-ff", "-qm", "merge alternate", "alternate"])
    const merge = git(repository, ["rev-parse", "HEAD"]).trim()

    expect(() => createTaskWorldDraft(request(repository, merge))).toThrowError(
      expect.objectContaining({ code: "unsupported_commit_topology" }),
    )
  })

  it("finds a source match in a generic filename by reading bounded base content", async () => {
    const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-content-"))
    repositories.push(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(repository, "src"))
    await writeFile(join(repository, "src/utils.ts"), "export const quartzZinnia = 'broken'\n")
    git(repository, ["add", "src/utils.ts"])
    git(repository, ["commit", "-qm", "base"])
    await writeFile(join(repository, "src/utils.ts"), "export const quartzZinnia = 'fixed'\n")
    git(repository, ["add", "src/utils.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()

    const draft = createTaskWorldDraft({
      ...request(repository, fix),
      problem: "quartz zinnia is broken",
      action: "inspect quartz zinnia",
      expected: "quartz zinnia is fixed",
    })
    expect(draft.agent.relevant_files.map((file) => file.path)).toContain("src/utils.ts")
    expect(draft.agent.relevance_status).toBe("inferred_matches")
    expect(draft.agent.search_scope.complete).toBe(true)
  })

  it("marks a large unscanned source tree incomplete instead of claiming no match", async () => {
    const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-large-"))
    repositories.push(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(repository, "src"))
    for (let index = 0; index < 70; index += 1) {
      await writeFile(join(repository, `src/file-${index}.ts`), `export const value = ${index}\n`)
    }
    git(repository, ["add", "src"])
    git(repository, ["commit", "-qm", "base"])
    await writeFile(join(repository, "src/file-0.ts"), "export const value = 100\n")
    git(repository, ["add", "src/file-0.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()

    const draft = createTaskWorldDraft({
      ...request(repository, fix),
      problem: "quartz zinnia",
      action: "inspect quartz zinnia",
      expected: "quartz zinnia changes",
    })
    expect(draft.agent.relevant_files).toEqual([])
    expect(draft.agent.relevance_status).toBe("incomplete_search")
    expect(draft.agent.search_scope).toMatchObject({
      eligible_files: 70,
      complete: false,
    })
    expect(draft.agent.search_scope.inspected_files).toBeLessThan(70)
    expect(draft.agent.search_scope.inspected_files).toBe(64)
  })

  it("counts an oversized relevant source file as uninspected", async () => {
    const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-oversized-"))
    repositories.push(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(repository, "src"))
    await writeFile(join(repository, "src/utils.ts"), "export const ordinary = 1\n")
    await writeFile(
      join(repository, "src/large.ts"),
      `export const quartzZinnia = 1\n${"x".repeat(65_536)}`,
    )
    git(repository, ["add", "src"])
    git(repository, ["commit", "-qm", "base"])
    await writeFile(join(repository, "src/utils.ts"), "export const ordinary = 2\n")
    git(repository, ["add", "src/utils.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()

    const draft = createTaskWorldDraft({
      ...request(repository, fix),
      problem: "quartz zinnia",
      action: "inspect quartz zinnia",
      expected: "quartz zinnia changes",
    })
    expect(draft.agent.relevance_status).toBe("incomplete_search")
    expect(draft.agent.search_scope).toMatchObject({
      eligible_files: 2,
      inspected_files: 1,
      skipped_large_files: 1,
      complete: false,
    })
  })

  it("skips an undecodable source blob and marks the scan incomplete", async () => {
    const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-binary-"))
    repositories.push(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(repository, "src"))
    await writeFile(join(repository, "src/assessment.ts"), "export const assessmentShow = 1\n")
    await writeFile(join(repository, "src/binary.ts"), Buffer.from([0xff, 0xfe]))
    git(repository, ["add", "src"])
    git(repository, ["commit", "-qm", "base"])
    await writeFile(join(repository, "src/assessment.ts"), "export const assessmentShow = 2\n")
    git(repository, ["add", "src/assessment.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()

    const draft = createTaskWorldDraft(request(repository, fix))
    expect(draft.agent.relevant_files.map((file) => file.path)).toContain("src/assessment.ts")
    expect(draft.agent.search_scope).toMatchObject({
      eligible_files: 2,
      inspected_files: 2,
      skipped_unreadable_files: 1,
      complete: false,
    })
  })

  it("does not run repository Git helpers while reading the base tree", async () => {
    const { repository, fix } = await createRepository()
    const sentinel = join(repository, "helper-ran")
    const helper = join(repository, "helper.sh")
    await writeFile(helper, `#!/bin/sh\ntouch '${sentinel}'\n`, "utf8")
    await chmod(helper, 0o700)
    git(repository, ["config", "core.fsmonitor", helper])
    git(repository, ["config", "diff.external", helper])
    git(repository, ["config", "diff.foo.textconv", helper])

    createTaskWorldDraft(request(repository, fix))

    await expect(readFile(sentinel, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("selects one CLI view without mixing the reference into agent output", async () => {
    const { repository, fix } = await createRepository()
    const stdout: string[] = []
    const stderr: string[] = []
    const argv = [
      "draft",
      "--repo",
      repository,
      "--fix",
      fix,
      "--problem",
      "assessment show marks pending as damaged",
      "--action",
      "run assessment show",
      "--expected",
      "pending remains pending",
    ]
    expect(
      runWorldCli(argv, {
        cwd: repository,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(stderr).toEqual([])
    expect(JSON.parse(stdout.join("")).schema).toBe("goppi.task_world_agent_draft.v1")
    expect(stdout.join("")).not.toContain(fix)
    expect(stdout.join("")).not.toContain("REFERENCE_ONLY_SECRET")
    const reviewOutput: string[] = []
    expect(
      runWorldCli([...argv, "--view", "review"], {
        cwd: repository,
        stdout: (text) => reviewOutput.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(JSON.parse(reviewOutput.join("")).reference_fix_commit).toBe(fix)
    for (const [view, schema] of [
      ["probe", "goppi.model_probe_draft.v1"],
      ["acceptance", "goppi.acceptance_candidate_draft.v1"],
    ] as const) {
      const output: string[] = []
      expect(
        runWorldCli([...argv, "--view", view], {
          cwd: repository,
          stdout: (text) => output.push(text),
          stderr: (text) => stderr.push(text),
        }),
      ).toBe(0)
      expect(JSON.parse(output.join("")).schema).toBe(schema)
      expect(output.join("")).not.toContain(fix)
    }
    expect(
      runWorldCli(["draft", "--fix"], {
        cwd: repository,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(3)
    expect(stderr.join("")).toContain("world_usage_invalid")
  })

  it("prints usage for each subcommand's --help", () => {
    for (const action of ["draft", "materialize", "exposure", "delta"]) {
      const stdout: string[] = []
      const stderr: string[] = []
      expect(
        runWorldCli([action, "--help"], {
          cwd: tmpdir(),
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
        }),
      ).toBe(0)
      expect(stderr).toEqual([])
      expect(stdout.join("")).toContain(`goppi world ${action} [--repo <path>] --fix <commit>`)
      expect(stdout.join("")).toContain("Revision names such as HEAD or a branch are not resolved")
    }
  })

  it("names --fix and how to fix it when given a revision name", async () => {
    const { repository } = await createRepository()
    const draft = ["--repo", repository, "--fix", "HEAD", "--problem", "p", "--action", "a"]
    for (const argv of [
      ["draft", ...draft, "--expected", "e"],
      ["materialize", ...draft, "--expected", "e", "--output", join(repository, "..", "out")],
    ]) {
      const stdout: string[] = []
      const stderr: string[] = []
      expect(
        runWorldCli(argv, {
          cwd: repository,
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
        }),
      ).toBe(3)
      expect(stdout).toEqual([])
      const error = JSON.parse(stderr.join("")).error
      expect(error).toMatchObject({ code: "world_request_invalid", option: "--fix" })
      expect(error.message).toContain("hexadecimal commit ID")
      expect(error.message).toContain('--fix "$(git rev-parse HEAD)"')
    }
  })

  it("fails closed for an invalid repository or commit", async () => {
    const { repository } = await createRepository()
    expect(() =>
      createTaskWorldDraft(request(repository, "ffffffffffffffffffffffffffffffffffffffff")),
    ).toThrowError(expect.objectContaining({ code: "git_read_failed" }))
    expect(() =>
      createTaskWorldDraft(request(join(repository, "missing"), "abcdef0")),
    ).toThrowError(TaskWorldDraftError)
  })
})

function request(repository: string, fix: string) {
  return {
    schema: "goppi.task_world_draft_request.v1",
    repository_path: repository,
    fix_commit: fix,
    problem: "assessment show marks a pending assessment as damaged evidence",
    action: "run assessment show on a prepared assessment",
    expected: "show reports pending review without launching a verifier",
  }
}

async function createRepository(): Promise<{ repository: string; base: string; fix: string }> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-"))
  repositories.push(repository)
  git(repository, ["init", "-q"])
  git(repository, ["config", "user.name", "Task World Test"])
  git(repository, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(repository, "src"))
  await mkdir(join(repository, "src", ".hidden"))
  await mkdir(join(repository, "src", "verifiers"))
  await mkdir(join(repository, "src", "__fixtures__"))
  await mkdir(join(repository, "src", "ｔｅｓｔｓ"))
  await mkdir(join(repository, "src", "．private"))
  await mkdir(join(repository, "src", "tеsts"))
  await mkdir(join(repository, "src", "рrivate"))
  await mkdir(join(repository, "experiments", "sample", "verifier"), { recursive: true })
  await mkdir(join(repository, "tests", "verifier"), { recursive: true })
  await writeFile(
    join(repository, "experiments/sample/verifier/index.mjs"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/assessment.ts"),
    "export function assessmentShow() { return 'damaged' }\n",
  )
  await writeFile(
    join(repository, "src/.hidden/secret.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/verifier.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/verifier-helper.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/verifiers/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/__fixtures__/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/ｔｅｓｔｓ/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/．private/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/tеsts/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "src/рrivate/assessment.ts"),
    "export const assessmentShow = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(
    join(repository, "tests/verifier/assessment.ts"),
    "export const expectedAssessment = 'HELD_VERIFIER_SECRET'\n",
  )
  await writeFile(join(repository, "notes\\name.txt"), "unrelated unusual Git path\n")
  git(repository, ["add", "-A"])
  git(repository, ["commit", "-qm", "base"])
  const base = git(repository, ["rev-parse", "HEAD"]).trim()
  await writeFile(
    join(repository, "src/assessment.ts"),
    "export function assessmentShow() { return 'pending' }\n// REFERENCE_ONLY_SECRET\n",
  )
  git(repository, ["add", "src/assessment.ts"])
  git(repository, ["commit", "-qm", "fix: pending assessment state"])
  const fix = git(repository, ["rev-parse", "HEAD"]).trim()
  return { repository, base, fix }
}

function git(repository: string, arguments_: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...arguments_], { encoding: "utf8" })
}
