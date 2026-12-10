import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import { inspectTaskWorldCandidateWorkspace } from "../../src/application/task-world/candidate-workspace.js"
import {
  createTaskWorldTask,
  readTaskWorldTask,
} from "../../src/application/task-world/task-service.js"
import { configReferencesSource } from "../../src/application/task-world/workspace-git.js"
import {
  findTrustedGitExecutable,
  readOnlyGitEnvironment,
} from "../../src/evalset/git-executable.js"

import { gitSeam } from "./workspace-git-stand-in.js"

// Goppi's own owners resolve Git without an argument; the seam hands them the Git under test.
vi.mock("../../src/evalset/git-executable.js", async (importOriginal) =>
  (await import("./workspace-git-stand-in.js")).withGitSeam(await importOriginal()),
)

const gitExecutable =
  findTrustedGitExecutable(process.env["GOPPI_TEST_GIT_EXECUTABLE"]) ?? "/usr/bin/git"
const fixtureEnvironment = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Config Judgment Test",
  GIT_AUTHOR_EMAIL: "config-judgment@example.invalid",
  GIT_COMMITTER_NAME: "Config Judgment Test",
  GIT_COMMITTER_EMAIL: "config-judgment@example.invalid",
  LANG: "C",
  LC_ALL: "C",
}
let root = ""
let fix = ""
let scope: ReturnType<typeof createTaskWorldCandidateScope>
let project = ""
let taskId = ""
let workspace = ""
let originalConfig = ""
let included = ""
let plantedCommand = ""
let sentinel = ""

beforeAll(async () => {
  gitSeam.git = gitExecutable
  root = await mkdtemp(join(tmpdir(), "goppi-workspace-config-judgment-"))
  const source = join(root, "source")
  await mkdir(join(source, "src"), { recursive: true })
  git(source, ["init", "-q"])
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'damaged'\n")
  git(source, ["add", "."])
  git(source, ["commit", "-qm", "base"])
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'fixed'\n")
  git(source, ["commit", "-qam", "fix"])
  fix = git(source, ["rev-parse", "HEAD"])
  const selection = {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: fix,
      problem: "assessment show reports pending as damaged",
      action: "run assessment show",
      expected: "report pending review",
    },
    include: ["src/"],
  }
  scope = createTaskWorldCandidateScope(selection)
  project = join(root, "project")
  const workspaces = join(root, "workspaces")
  await mkdir(project)
  await mkdir(workspaces)
  const created = await createTaskWorldTask({
    schema: "goppi.task_world_task_create_request.v1",
    task_id: `task-${randomBytes(16).toString("hex")}`,
    project_root: project,
    workspace_root: workspaces,
    selection,
    expected_scope_digest: scope.content_digest,
  })
  taskId = created.task_id
  workspace = created.workspace_path ?? ""
  originalConfig = readFileSync(join(workspace, ".git/config"), "utf8")
  included = join(root, "included.config")
  await writeFile(included, `[remote "inc"]\n\turl = /x\n`)
  sentinel = join(root, "planted-command-ran")
  plantedCommand = join(root, "fsmonitor.sh")
  await writeFile(plantedCommand, `#!/bin/sh\n: > '${sentinel}'\n`, { mode: 0o700 })
  await chmod(plantedCommand, 0o700)
})

afterAll(async () => {
  gitSeam.git = undefined
  if (root !== "") await rm(root, { recursive: true, force: true })
})

// `git remote`, run with the workspace as its repository, is the oracle: "present" when it lists a
// remote, "absent" when it lists none, "error" when Git refuses the config. Goppi reads the same
// config only as data (`git config --file <copy> --no-includes -z --list`) and judges it: a remote
// as `git remote` would show it, or anything one file cannot settle (an include, a per-worktree
// config, a format or extension other than Goppi's), makes the workspace differ from its record.
type ConfigCase = readonly [
  name: string,
  config: (original: string) => string,
  oracle: "absent" | "present" | "error",
  judgment: "matches_record" | "changed" | "unavailable",
]
const append =
  (text: string) =>
  (original: string): string =>
    `${original}${text}`
const configCases: readonly ConfigCase[] = [
  ["no remote", append(""), "absent", "matches_record"],
  ["a remote section without variables", append(`[remote "origin"]\n`), "absent", "matches_record"],
  ["remote url", append(`[remote "origin"]\n\turl = /src\n`), "present", "changed"],
  [
    "remote fetch only",
    append(`[remote "o"]\n\tfetch = +refs/heads/*:refs/remotes/o/*\n`),
    "present",
    "changed",
  ],
  ["remote boolean without a value", append(`[remote "o"]\n\tmirror\n`), "present", "changed"],
  ["section name case", append(`[ReMoTe "Origin"]\n\turl = /src\n`), "present", "changed"],
  ["deprecated subsection syntax", append(`[remote.Origin]\n\turl = /src\n`), "present", "changed"],
  [
    "a remote name starting with /",
    append(`[remote "/abs"]\n\turl = /src\n`),
    "absent",
    "matches_record",
  ],
  ["an empty remote name", append(`[remote ""]\n\turl = /src\n`), "present", "changed"],
  [
    "an escaped quote in the name",
    append(`[remote "a\\"b"]\n\turl = /src\n`),
    "present",
    "changed",
  ],
  ["a dot in the name", append(`[remote "a.b"]\n\turl = /src\n`), "present", "changed"],
  ["a space in the name", append(`[remote "x y"]\n\turl = /src\n`), "present", "changed"],
  [
    "remote.pushDefault only",
    append(`[remote]\n\tpushdefault = origin\n`),
    "absent",
    "matches_record",
  ],
  [
    "a continuation swallowing a header",
    append(`[core]\n\tx = a\\\n[remote "h"]\n\turl = /src\n`),
    "absent",
    "matches_record",
  ],
  ["a header in a comment", append(`[core] # [remote "c"]\n\tx = 1\n`), "absent", "matches_record"],
  [
    "a header in a quoted value",
    append(`[core]\n\tx = "a [remote \\"q\\"] b"\n`),
    "absent",
    "matches_record",
  ],
  [
    "a header and variable on one line",
    append(`[remote "same"] url = /src\n`),
    "present",
    "changed",
  ],
  ["a CRLF remote", append(`[remote "crlf"]\r\n\turl = /src\r\n`), "present", "changed"],
  [
    "a variable before any section",
    (original) => `orphan = 1\n${original}`,
    "absent",
    "matches_record",
  ],
  // An existing gap the oracle shares: `git remote` hides it, though `git fetch` follows it.
  [
    "branch.<name>.remote as a path",
    append(`[branch "main"]\n\tremote = /src\n`),
    "absent",
    "matches_record",
  ],
  ["an unclosed section header", append(`[remote "x"\n\turl = /src\n`), "error", "unavailable"],
  // What one file cannot settle; the oracle sees a remote in each.
  [
    "include.path",
    () => `${originalConfig}[include]\n\tpath = ${included}\n`,
    "present",
    "changed",
  ],
  [
    "includeIf",
    () => `${originalConfig}[includeIf "gitdir:/"]\n\tpath = ${included}\n`,
    "present",
    "changed",
  ],
  [
    "a planted fsmonitor beside an include",
    () =>
      `${originalConfig}[core]\n\tfsmonitor = ${plantedCommand}\n[include]\n\tpath = ${included}\n`,
    "present",
    "changed",
  ],
  [
    "extensions.worktreeConfig",
    append(`[extensions]\n\tworktreeConfig = true\n`),
    "present",
    "changed",
  ],
  // Git refuses these before it reads the objects or refs (`git remote` reads neither and may list
  // nothing); Goppi's own directory would read on, so Goppi refuses them instead.
  [
    "repository format version 99",
    append(`[core]\n\trepositoryformatversion = 99\n`),
    "error",
    "changed",
  ],
  [
    "an unknown extension",
    append(`[core]\n\trepositoryformatversion = 1\n[extensions]\n\tgoppiunknown = true\n`),
    "error",
    "changed",
  ],
  [
    "a SHA-256 object format on a SHA-1 record",
    append(`[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n`),
    "absent",
    "changed",
  ],
  [
    "an object format in a version 0 repository",
    append(`[extensions]\n\tobjectformat = sha1\n`),
    "error",
    "changed",
  ],
  [
    "the reftable ref storage",
    append(`[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefstorage = reftable\n`),
    "absent",
    "changed",
  ],
]

describe("workspace config judged as data", () => {
  it.each(configCases)("%s", async (name, config, oracle, judgment) => {
    await rm(join(workspace, ".git/config.worktree"), { force: true })
    await writeFile(join(workspace, ".git/config"), config(originalConfig))
    if (name === "extensions.worktreeConfig")
      await writeFile(join(workspace, ".git/config.worktree"), `[remote "wt"]\n\turl = /src\n`)

    expect(gitRemote(workspace), "the oracle").toBe(oracle)
    expect((await readTaskWorldTask(project, taskId, true))?.workspace_integrity).toBe(judgment)
    expect(candidateOutcome()).toBe(
      judgment === "matches_record"
        ? "receipt"
        : judgment === "changed"
          ? "reference_object_present"
          : "tree_mismatch",
    )
    expect(existsSync(sentinel), "a planted command ran").toBe(false)
  })
})

// The judgment over a listing as `git config --file <file> --no-includes -z --list` prints it:
// entries end in NUL, and a key is followed by a line feed and its value when it has one. The
// configs Goppi writes must pass; each kind of entry it does not settle must not.
const goppiSha1 = [
  "core.repositoryformatversion\n0",
  "core.filemode\ntrue",
  "core.bare\nfalse",
  "core.logallrefupdates\ntrue",
]
const goppiSha256 = [
  "core.repositoryformatversion\n1",
  "core.filemode\ntrue",
  "core.bare\nfalse",
  "core.logallrefupdates\ntrue",
  "extensions.objectformat\nsha256",
]
const listings: readonly (readonly [string, readonly string[], "sha1" | "sha256", boolean])[] = [
  ["Goppi's SHA-1 config", goppiSha1, "sha1", false],
  ["Goppi's SHA-256 config", goppiSha256, "sha256", false],
  [
    "files ref storage named in a SHA-256 config",
    [...goppiSha256, "extensions.refstorage\nfiles"],
    "sha256",
    false,
  ],
  [
    "files ref storage named in a version 1 SHA-1 config",
    ["core.repositoryformatversion\n1", "extensions.refstorage\nfiles"],
    "sha1",
    false,
  ],
  [
    "SHA-1 named in a version 1 config",
    ["core.repositoryformatversion\n1", "extensions.objectformat\nsha1"],
    "sha1",
    false,
  ],
  ["a remote name starting with /", [...goppiSha1, "remote./abs.url\n/src"], "sha1", false],
  ["remote.pushDefault", [...goppiSha1, "remote.pushdefault\norigin"], "sha1", false],
  ["a variable before any section", ["orphan\n1", ...goppiSha1], "sha1", false],
  ["a remote", [...goppiSha1, "remote.origin.url\n/src"], "sha1", true],
  ["an empty remote name", [...goppiSha1, "remote..url\n/src"], "sha1", true],
  ["include.path", [...goppiSha1, "include.path\n/x"], "sha1", true],
  ["includeIf", [...goppiSha1, "includeif.gitdir:/.path\n/x"], "sha1", true],
  ["a SHA-256 record whose config names no object format", goppiSha1, "sha256", true],
  [
    "a SHA-256 record whose version 1 config names no object format",
    ["core.repositoryformatversion\n1"],
    "sha256",
    true,
  ],
  [
    "an object format in a version 0 config",
    ["core.repositoryformatversion\n0", "extensions.objectformat\nsha256"],
    "sha256",
    true,
  ],
  ["reftable ref storage", [...goppiSha256, "extensions.refstorage\nreftable"], "sha256", true],
  ["worktreeConfig", [...goppiSha256, "extensions.worktreeconfig\ntrue"], "sha256", true],
  ["an unknown extension", [...goppiSha256, "extensions.goppiunknown\ntrue"], "sha256", true],
  ["a format version without a value", ["core.repositoryformatversion"], "sha1", true],
  ["format version 2", ["core.repositoryformatversion\n2"], "sha1", true],
]

describe("workspace config judgment over a listing", () => {
  it.each(listings)("%s", (_name, entries, objectFormat, referencesSource) => {
    expect(
      configReferencesSource(entries.map((entry) => `${entry}\0`).join(""), objectFormat),
    ).toBe(referencesSource)
  })
})

function candidateOutcome(): string {
  try {
    inspectTaskWorldCandidateWorkspace(scope, workspace, fix)
    return "receipt"
  } catch (cause) {
    return String(Reflect.get(cause as object, "code"))
  }
}

function gitRemote(repository: string): "absent" | "present" | "error" {
  const result = spawnSync(gitExecutable, ["--no-pager", "remote"], {
    cwd: repository,
    env: readOnlyGitEnvironment(),
    encoding: "utf8",
  })
  if (result.status !== 0) return "error"
  return result.stdout === "" ? "absent" : "present"
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(gitExecutable, ["-C", cwd, ...args], {
    encoding: "utf8",
    env: fixtureEnvironment,
  }).trim()
}
