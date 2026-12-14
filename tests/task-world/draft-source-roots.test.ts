import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import { materializeTaskWorldCandidateWorkspace } from "../../src/application/task-world/candidate-workspace.js"
import { createTaskWorldDraft } from "../../src/application/task-world/draft.js"
import { createTaskWorldStatePrediction } from "../../src/application/task-world/state-prediction.js"
import { runTaskCli } from "../../src/cli/task.js"
import { runWorldCli } from "../../src/cli/world.js"
import { takeSourceRootOptions } from "../../src/cli/world-draft-options.js"
import { runWorldPredictCli } from "../../src/cli/world-predict.js"
import { runWorldProbeCli } from "../../src/cli/world-probe.js"
import { runWorldSelectFilesCli } from "../../src/cli/world-select-files.js"
import {
  createFixedRepository,
  SRC_LAYOUT_FILES,
  SRC_LAYOUT_FIX,
  SRC_LAYOUT_GOLDEN,
  TOTAL_TASK,
  ZERO_ELIGIBLE_FILES,
  ZERO_ELIGIBLE_FIX,
  ZERO_ELIGIBLE_GOLDEN,
} from "./draft-source-roots-fixture.js"

const repositories: string[] = []
const register = (path: string): void => {
  repositories.push(path)
}

afterEach(async () => {
  await Promise.all(
    repositories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

const MONOREPO_FILES = {
  "packages/web/src/total.mjs": "export const total = (a, b) => a + b\n",
  "packages/web/src/index.ts": "export { total } from './total.mjs'\n",
  "packages/web/tests/total.mjs": "export const totalCheck = 'HELD_TEST_SECRET'\n",
  "packages/api/src/server.ts": "export const serve = () => 'ok'\n",
  "tooling/build.mjs": "export const build = () => 'built'\n",
  "README.md": "monorepo\n",
} as const

function request(repository: string, fix: string, sourceRoots?: readonly string[]) {
  return {
    schema: "goppi.task_world_draft_request.v1",
    repository_path: repository,
    fix_commit: fix,
    ...TOTAL_TASK,
    ...(sourceRoots === undefined ? {} : { source_roots: sourceRoots }),
  }
}

function capture() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    context: (cwd: string) => ({
      cwd,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }),
  }
}

describe("task-world draft source roots", () => {
  it("keeps the src/ draft byte-identical to its golden output without source roots", async () => {
    const { repository, fix } = await createFixedRepository(
      SRC_LAYOUT_FILES,
      SRC_LAYOUT_FIX.path,
      SRC_LAYOUT_FIX.content,
      register,
    )
    expect(fix).toBe(SRC_LAYOUT_GOLDEN.fix_commit)

    const draft = createTaskWorldDraft(request(repository, fix))
    expect(JSON.stringify(draft.agent)).toBe(SRC_LAYOUT_GOLDEN.agent_json)
    expect(draft.review.content_digest).toBe(SRC_LAYOUT_GOLDEN.review_digest)

    const output = capture()
    const argv = ["draft", "--repo", repository, "--fix", fix]
    for (const [key, value] of Object.entries(TOTAL_TASK)) argv.push(`--${key}`, value)
    expect(runWorldCli(argv, output.context(repository))).toBe(0)
    expect(output.stdout.join("")).toBe(`${SRC_LAYOUT_GOLDEN.agent_json}\n`)
  })

  it("reuses an A3 scope for a monorepo with no default-eligible source", async () => {
    const { repository, fix } = await createFixedRepository(
      ZERO_ELIGIBLE_FILES,
      ZERO_ELIGIBLE_FIX.path,
      ZERO_ELIGIBLE_FIX.content,
      register,
    )
    expect(fix).toBe(ZERO_ELIGIBLE_GOLDEN.fix_commit)

    const draftRequest = request(repository, fix)
    const draft = createTaskWorldDraft(draftRequest)
    expect(JSON.stringify(draft.agent)).toBe(ZERO_ELIGIBLE_GOLDEN.agent_json)
    expect(draft.review.content_digest).toBe(ZERO_ELIGIBLE_GOLDEN.review_digest)

    const output = capture()
    const argv = ["draft", "--repo", repository, "--fix", fix]
    for (const [key, value] of Object.entries(TOTAL_TASK)) argv.push(`--${key}`, value)
    expect(runWorldCli(argv, output.context(repository))).toBe(0)
    expect(output.stdout.join("")).toBe(`${ZERO_ELIGIBLE_GOLDEN.agent_json}\n`)

    const selection = {
      schema: "goppi.task_world_candidate_scope_request.v1",
      draft: draftRequest,
      include: ["apps/web/lib/"],
    }
    const scope = createTaskWorldCandidateScope(selection)
    expect(scope.agent_draft_digest).toBe(draft.agent.content_digest)
    expect(scope.content_digest).toBe(ZERO_ELIGIBLE_GOLDEN.scope_digest)
    const outputRoot = await mkdtemp(join(tmpdir(), "goppi-a3-scope-"))
    register(outputRoot)
    const receipt = materializeTaskWorldCandidateWorkspace({
      schema: "goppi.task_world_candidate_workspace_request.v1",
      selection,
      expected_scope_digest: ZERO_ELIGIBLE_GOLDEN.scope_digest,
      output_directory: join(outputRoot, "selected"),
    })
    expect(receipt.scope_digest).toBe(ZERO_ELIGIBLE_GOLDEN.scope_digest)
  })

  it("finds monorepo files under an operator root and keeps tests excluded", async () => {
    const { repository, fix } = await createFixedRepository(
      MONOREPO_FILES,
      "packages/web/src/total.mjs",
      "export const total = (a, b) => Number(a) + Number(b)\n",
      register,
    )

    const unscoped = createTaskWorldDraft(request(repository, fix))
    expect(unscoped.agent.relevance_status).toBe("unsupported_source_layout")
    expect(unscoped.agent.search_scope).toMatchObject({
      profile: "src_only_excluding_tests_and_verifiers",
      eligible_files: 0,
    })
    expect(unscoped.agent.search_scope).not.toHaveProperty("source_roots")
    expect(unscoped.agent.search_scope).not.toHaveProperty("source_root_candidates")

    const scoped = createTaskWorldDraft(request(repository, fix, ["packages/", "packages"]))
    expect(scoped.agent.relevance_status).toBe("inferred_matches")
    expect(scoped.agent.search_scope).toEqual({
      profile: "source_roots_excluding_tests_and_verifiers",
      source_roots: ["packages"],
      eligible_files: 3,
      inspected_files: 3,
      skipped_large_files: 0,
      skipped_unreadable_files: 0,
      skipped_unsafe_paths: 0,
      complete: true,
    })
    expect(scoped.agent.relevant_files.map((file) => file.path)).toContain(
      "packages/web/src/total.mjs",
    )
    expect(JSON.stringify(scoped.agent)).not.toContain("packages/web/tests/")
    expect(JSON.stringify(scoped.agent)).not.toContain("HELD_TEST_SECRET")
    expect(scoped.agent.content_digest).not.toBe(unscoped.agent.content_digest)
    expect(createTaskWorldDraft(request(repository, fix, ["packages"])).agent).toEqual(scoped.agent)
  })

  it("keeps reference-only source paths out of the agent draft", async () => {
    const { repository, fix } = await createFixedRepository(
      { "apps/web/lib/total.mjs": "export const total = (a, b) => a + b\n" },
      "reference-only/total.mjs",
      "export const REFERENCE_ONLY_SECRET = true\n",
      register,
    )

    const draft = createTaskWorldDraft(request(repository, fix))
    expect(draft.agent.search_scope).not.toHaveProperty("source_root_candidates")
    expect(JSON.stringify(draft.agent)).not.toContain("reference-only")
    expect(JSON.stringify(draft.agent)).not.toContain(fix)
    expect(JSON.stringify(draft.review.model_probe)).not.toContain("reference-only")
    expect(JSON.stringify(draft.review.acceptance_candidate)).not.toContain("reference-only")
  })

  it("refuses roots outside the repository, the whole repository and held names", async () => {
    const { repository, fix } = await createFixedRepository(
      MONOREPO_FILES,
      "packages/web/src/total.mjs",
      "export const total = 1\n",
      register,
    )
    for (const roots of [
      [],
      [""],
      ["."],
      ["/"],
      ["../packages"],
      ["/tmp"],
      ["packages/../tooling"],
      ["packages//"],
      ["packages\\web"],
      ["tests"],
      ["packages/web/tests"],
      [".github"],
      ["__fixtures__"],
      ["private"],
      ["päckages"],
      ["a".repeat(257)],
      Array.from({ length: 17 }, (_, index) => `dir-${index}`),
    ]) {
      expect(() => createTaskWorldDraft(request(repository, fix, roots)), String(roots)).toThrow(
        z.ZodError,
      )
    }
  })

  it("accepts repeated --source-root on world draft for the reported apps/ layout", async () => {
    const { repository, fix } = await createFixedRepository(
      {
        "apps/web/lib/total.mjs": "export const total = (a, b) => a + b\n",
        "tooling/lint.mjs": "export const lint = () => true\n",
      },
      "apps/web/lib/total.mjs",
      "export const total = (a, b) => Number(a) + Number(b)\n",
      register,
    )
    const base = ["draft", "--repo", repository, "--fix", fix.slice(0, 7)]
    for (const [key, value] of Object.entries(TOTAL_TASK)) base.push(`--${key}`, value)

    const output = capture()
    expect(
      runWorldCli(
        [...base, "--source-root", "apps/", "--source-root", "tooling"],
        output.context(repository),
      ),
    ).toBe(0)
    const agent = JSON.parse(output.stdout.join(""))
    expect(agent.search_scope).toMatchObject({
      profile: "source_roots_excluding_tests_and_verifiers",
      source_roots: ["apps", "tooling"],
      eligible_files: 2,
      complete: true,
    })
    expect(agent.relevant_files.map((file: { path: string }) => file.path)).toContain(
      "apps/web/lib/total.mjs",
    )

    const missing = capture()
    expect(runWorldCli([...base, "--source-root"], missing.context(repository))).toBe(3)
    expect(missing.stderr.join("")).toContain("world_usage_invalid")
    const invalid = capture()
    expect(runWorldCli([...base, "--source-root", "../apps"], invalid.context(repository))).toBe(3)
    expect(invalid.stderr.join("")).toContain("world_request_invalid")
  })

  it("binds the same agent draft in select-files and accepts a rooted predict source", async () => {
    const { repository, fix } = await createFixedRepository(
      MONOREPO_FILES,
      "packages/web/src/total.mjs",
      "export const total = (a, b) => Number(a) + Number(b)\n",
      register,
    )
    const draft = createTaskWorldDraft(request(repository, fix, ["packages"]))
    const shared = ["--repo", repository, "--fix", fix, "--source-root", "packages"]
    for (const [key, value] of Object.entries(TOTAL_TASK)) shared.push(`--${key}`, value)

    const selection = capture()
    expect(
      runWorldSelectFilesCli(
        [...shared, "--include", "packages/web/src/"],
        selection.context(repository),
      ),
    ).toBe(0)
    expect(JSON.parse(selection.stdout.join("")).agent_draft_digest).toBe(
      draft.agent.content_digest,
    )

    const state = {
      name: "total",
      before: "12",
      after: "3",
      source_path: "packages/web/src/total.mjs",
      source_line: 1,
      observe: "call total('1','2')",
    }
    expect(() =>
      createTaskWorldStatePrediction({
        schema: "goppi.task_world_state_request.v1",
        draft: request(repository, fix),
        state,
      }),
    ).toThrowError(expect.objectContaining({ code: "source_not_candidate_visible" }))
    const prediction = createTaskWorldStatePrediction({
      schema: "goppi.task_world_state_request.v1",
      draft: request(repository, fix, ["packages"]),
      state,
    })
    expect(prediction.state.source.path).toBe("packages/web/src/total.mjs")

    const predicted = capture()
    expect(
      runWorldPredictCli(
        [
          ...shared,
          "--state",
          "total",
          "--after",
          "3",
          "--source",
          "packages/web/src/total.mjs",
          "--line",
          "1",
          "--observe",
          "call total",
        ],
        predicted.context(repository),
      ),
    ).toBe(0)
  })

  it("refuses --source-root on commands that build no draft", async () => {
    const task = capture()
    expect(
      await runTaskCli(
        ["show", "--project", "/nonexistent", "--task", "task-1", "--source-root", "apps"],
        task.context("/"),
      ),
    ).toBe(3)
    expect(task.stderr.join("")).toContain("usage")
    const probe = capture()
    expect(
      await runWorldProbeCli(
        "show-attempt",
        ["--project", "/nonexistent", "--attempt", "a-1", "--source-root", "apps"],
        probe.context("/"),
      ),
    ).toBe(3)
    expect(probe.stderr.join("")).toContain("usage")
  })

  it("collects every --source-root pair and refuses one without a value", () => {
    expect(
      takeSourceRootOptions(["--fix", "a", "--source-root", "x", "--source-root", "y"]),
    ).toEqual({ argv: ["--fix", "a"], sourceRoots: ["x", "y"] })
    expect(takeSourceRootOptions(["--source-root"])).toBeNull()
    expect(takeSourceRootOptions(["--source-root", "--fix", "a"])).toBeNull()
  })
})
