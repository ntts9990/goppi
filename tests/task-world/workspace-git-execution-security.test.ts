import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { appendFile, chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { readTaskWorldTaskResultForHosts } from "../../src/application/assembly/task-world.js"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  inspectTaskWorldCandidateWorkspace,
  inspectTaskWorldCandidateWorkspaceFromIntent,
} from "../../src/application/task-world/candidate-workspace.js"
import {
  createTaskWorldTask,
  readTaskWorldFileManifest,
  readTaskWorldTask,
} from "../../src/application/task-world/task-service.js"
import { inspectTaskWorldWorkspaceGit } from "../../src/application/task-world/workspace-git.js"
import { findTrustedGitExecutable } from "../../src/evalset/git-executable.js"
import { executeReadOnlyGitProcess } from "../../src/evalset/git-read-process.js"
import { readGitCommitHeader } from "../../src/evalset/git-read-runtime.js"
import { runWorkspaceGit } from "../../src/runtime/task-world-git-process.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import {
  createTaskWorldGitStaging,
  discardTaskWorldGitStaging,
} from "../../src/runtime/task-world-workspace-writer.js"
import { mcpGetTask, mcpSubject } from "./execution-run-fixture.js"

import { gitSeam, writeStandInGit } from "./workspace-git-stand-in.js"

vi.mock("../../src/evalset/git-executable.js", async (importOriginal) =>
  (await import("./workspace-git-stand-in.js")).withGitSeam(await importOriginal()),
)

// A task workspace is a host directory whose .git a same-user process can write. These attacks
// plant a command in that writable metadata; inspecting the workspace must never run it. Goppi
// inspects through a bare Git directory of its own and reads the workspace's .git only as data,
// so each attack also runs with no execution pairs or lazy-fetch guards in the environment.
// GOPPI_TEST_GIT_EXECUTABLE lets the reviewer rerun the version-gated cells against a built Git.
const gitExecutable =
  findTrustedGitExecutable(process.env["GOPPI_TEST_GIT_EXECUTABLE"]) ?? "/usr/bin/git"
const gitVersion = detectGitVersion(gitExecutable)
// Configured hooks (hook.<name>.command/.event) arrived in Git 2.54. Below that the plant cannot
// arm, so its cells are skipped with the version rather than counted as passing.
const supportsConfiguredHooks =
  gitVersion !== null && (gitVersion[0] > 2 || (gitVersion[0] === 2 && gitVersion[1] >= 54))
const configuredHookSkipNote = `Git ${gitVersion?.join(".") ?? "unknown"} at ${gitExecutable} predates configured hooks (2.54), so the plant cannot arm`
// Each cell creates a task workspace (about twenty Git processes) and runs a freshly written
// command; on a loaded macOS host whose policy daemon assesses each new executable, one cell
// took longer than the default 10 s (the same cells take about 0.15 s on Linux).
const CELL_TIMEOUT_MS = 30_000
const fixtureEnvironment = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Workspace Attack Test",
  GIT_AUTHOR_EMAIL: "workspace-attack@example.invalid",
  GIT_COMMITTER_NAME: "Workspace Attack Test",
  GIT_COMMITTER_EMAIL: "workspace-attack@example.invalid",
  LANG: "C",
  LC_ALL: "C",
}
let root = ""
let source = ""
let fix = ""
let selection: ReturnType<typeof selectionRequest>
let scope: ReturnType<typeof createTaskWorldCandidateScope>

beforeAll(async () => {
  gitSeam.git = gitExecutable
  root = await mkdtemp(join(tmpdir(), "goppi-workspace-git-attack-"))
  source = join(root, "source")
  await mkdir(join(source, "src"), { recursive: true })
  git(source, ["init", "-q"])
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'damaged'\n")
  await writeFile(join(source, "src/notes.ts"), "export const notes = 'unchanged'\n")
  git(source, ["add", "."])
  git(source, ["commit", "-qm", "base"])
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'fixed'\n")
  git(source, ["commit", "-qam", "fix"])
  fix = git(source, ["rev-parse", "HEAD"])
  selection = selectionRequest(source, fix)
  scope = createTaskWorldCandidateScope(selection)
})

afterAll(async () => {
  gitSeam.git = undefined
  if (root !== "") await rm(root, { recursive: true, force: true })
})

type Attack = Readonly<{
  name: string
  /** A plain Git command that runs the planted command, proving the attack is armed. */
  control: readonly string[]
  plant(workspace: string, cell: string, sentinel: string): Promise<void>
  /** The plant includes another config file, which Goppi does not read, so the check refuses it. */
  includesConfig?: true
}>

const fsmonitorCommand: Attack = {
  name: "V1 core.fsmonitor",
  control: ["ls-files", "-s"],
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "fsmonitor.sh"), sentinel)
    await appendFile(join(workspace, ".git/config"), `[core]\n\tfsmonitor = ${command}\n`)
  },
}
const repositoryHook: Attack = {
  name: "V2 hooks/post-index-change",
  control: ["status", "--porcelain=v1"],
  plant: async (workspace, _cell, sentinel) => {
    await mkdir(join(workspace, ".git/hooks"), { recursive: true })
    await writeCommand(join(workspace, ".git/hooks/post-index-change"), sentinel)
  },
}
const cleanFilter: Attack = {
  name: "V3 info/attributes clean filter",
  control: ["status", "--porcelain=v1"],
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "filter.sh"), sentinel)
    await mkdir(join(workspace, ".git/info"), { recursive: true })
    await writeFile(join(workspace, ".git/info/attributes"), "* filter=planted\n")
    await appendFile(join(workspace, ".git/config"), `[filter "planted"]\n\tclean = ${command}\n`)
  },
}
const hooksPathHook: Attack = {
  name: "V4 core.hooksPath",
  control: ["status", "--porcelain=v1"],
  plant: async (workspace, cell, sentinel) => {
    await mkdir(join(cell, "hooks"))
    await writeCommand(join(cell, "hooks/post-index-change"), sentinel)
    await appendFile(join(workspace, ".git/config"), `[core]\n\thooksPath = ${cell}/hooks\n`)
  },
}
// A configured hook (Git 2.54+) is collected apart from core.hooksPath, so the env turns off every
// known hook event rather than only the hooks directory.
const configuredHook: Attack = {
  name: "V6 hook.<name>.command post-index-change",
  control: ["update-index", "--refresh"],
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "configured-hook.sh"), sentinel)
    await appendFile(
      join(workspace, ".git/config"),
      `[hook "planted"]\n\tcommand = ${command}\n\tevent = post-index-change\n`,
    )
  },
}
const namedEventHook: Attack = {
  name: "V7 configured hook named after its event",
  control: ["update-index", "--refresh"],
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "named-hook.sh"), sentinel)
    await appendFile(
      join(workspace, ".git/config"),
      `[hook "planted"]\n\tcommand = ${command}\n\tevent = post-index-change\n` +
        `[hook "post-index-change"]\n\tcommand = ${command}\n`,
    )
  },
}
const includedFsmonitorCommand: Attack = {
  name: "V5 include.path core.fsmonitor",
  control: ["ls-files", "-s"],
  includesConfig: true,
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "included-fsmonitor.sh"), sentinel)
    await writeFile(join(cell, "included.config"), `[core]\n\tfsmonitor = ${command}\n`)
    await appendFile(
      join(workspace, ".git/config"),
      `[include]\n\tpath = ${join(cell, "included.config")}\n`,
    )
  },
}
// `commondir` moves where Git reads the config from; here it names the workspace .git itself, and
// an inspection directory that copied it would follow the workspace's config again.
const commonDirectoryConfig: Attack = {
  name: "V8 commondir core.fsmonitor",
  control: ["ls-files", "-s"],
  plant: async (workspace, cell, sentinel) => {
    const command = await writeCommand(join(cell, "common-fsmonitor.sh"), sentinel)
    await writeFile(join(workspace, ".git/commondir"), `${join(workspace, ".git")}\n`)
    await appendFile(join(workspace, ".git/config"), `[core]\n\tfsmonitor = ${command}\n`)
  },
}
const attacks = [
  fsmonitorCommand,
  repositoryHook,
  cleanFilter,
  hooksPathHook,
  includedFsmonitorCommand,
  commonDirectoryConfig,
]

type PreparedTask = Readonly<{
  project: string
  taskId: string
  workspace: string
  derivedTree: string
}>

const entryPoints: readonly (readonly [
  string,
  (task: PreparedTask) => Promise<unknown>,
  (task: PreparedTask) => unknown,
])[] = [
  [
    "readTaskWorldTask(check)",
    async (task) => (await readTaskWorldTask(task.project, task.taskId, true))?.workspace_integrity,
    () => "matches_record",
  ],
  // The task result entry the CLI's show, check and result share, and MCP's goppi_get_task.
  [
    "readTaskWorldTaskResultForHosts(check)",
    async (task) => {
      const read = await readTaskWorldTaskResultForHosts(task.project, task.taskId, true)
      return read.state === "found" ? read.result.view.workspace_integrity : read.state
    },
    () => "matches_record",
  ],
  [
    "MCP goppi_get_task(check_workspace)",
    async (task) =>
      (
        mcpSubject((await mcpGetTask(task.project, task.taskId, true)).structuredContent) as {
          view: { workspace_integrity: string }
        }
      ).view.workspace_integrity,
    () => "matches_record",
  ],
  [
    "readTaskWorldFileManifest",
    async (task) => (await readTaskWorldFileManifest(task.project, task.taskId))?.files.length,
    () => scope.files.length,
  ],
  [
    "inspectTaskWorldCandidateWorkspaceFromIntent",
    async (task) => {
      const stored = await (await openTaskWorldTaskStore(task.project, task.taskId)).inspect()
      return inspectTaskWorldCandidateWorkspaceFromIntent(stored?.intent).derived_tree_oid
    },
    (task) => task.derivedTree,
  ],
  [
    "inspectTaskWorldCandidateWorkspace",
    async (task) => inspectTaskWorldCandidateWorkspace(scope, task.workspace, fix).derived_tree_oid,
    (task) => task.derivedTree,
  ],
]

// The second environment drops every execution pair and lazy-fetch guard: a Git directory Goppi
// wrote must keep the plant from running without them.
const guards = [
  ["the read-only environment", false],
  ["no execution pairs or lazy-fetch guards", true],
] as const
const guardedEntryPoints = entryPoints.flatMap(([name, run, expected]) =>
  guards.map(
    ([environment, withoutGuards]) => [name, environment, run, expected, withoutGuards] as const,
  ),
)

describe.each(attacks)("workspace inspection under $name", (attack) => {
  it.for(guardedEntryPoints)(
    "%s under %s does not run the planted command",
    { timeout: CELL_TIMEOUT_MS },
    ([name, , run, expected, withoutGuards]) =>
      expectInspectionRunsNothing(
        attack,
        run,
        attack.includesConfig === true
          ? () => refusedOutcome(name, "references_source")
          : (task) => ({ value: expected(task) }),
        withoutGuards,
      ),
  )
})

// On Git 2.56.1 a repository that also names a hook after its event turns the env's event switch
// into a switch for that named hook only. No read writes the index or a ref, so the inspection
// entry points still reach no hook; creation writes them only in a Goppi-owned staging directory
// (workspace-git-directory-security.test.ts).
describe("workspace inspection under a configured hook named after its event", () => {
  it.for(guardedEntryPoints)(
    "%s under %s does not run the planted command",
    { timeout: CELL_TIMEOUT_MS },
    async ([, , run, expected, withoutGuards], context) => {
      context.skip(!supportsConfiguredHooks, configuredHookSkipNote)
      await expectInspectionRunsNothing(
        namedEventHook,
        run,
        (task) => ({ value: expected(task) }),
        withoutGuards,
      )
    },
  )
})

// A promisor remote makes Git fetch a missing object through the remote's transport; HEAD naming a
// commit the workspace lacks reaches that fetch on the first read of HEAD's tree.
describe("workspace inspection of a promisor workspace whose HEAD is missing", () => {
  it.for(
    entryPoints.flatMap(([name, run]) =>
      guards.map(
        ([environment, withoutGuards]) => [name, environment, run, withoutGuards] as const,
      ),
    ),
  )(
    "%s under %s does not run the promisor transport",
    { timeout: CELL_TIMEOUT_MS },
    async ([name, , run, withoutGuards]) => {
      const cell = await mkdtemp(join(root, "promisor-head-"))
      const task = await prepareTask(cell)
      const sentinel = join(cell, "transport-ran")
      const transport = await writeCommand(join(cell, "ext.sh"), sentinel)
      git(task.workspace, ["config", "core.repositoryformatversion", "1"])
      git(task.workspace, ["config", "extensions.partialClone", "origin"])
      git(task.workspace, ["config", "remote.origin.url", `ext::${transport} %S`])
      git(task.workspace, ["config", "remote.origin.promisor", "true"])
      git(task.workspace, ["config", "protocol.ext.allow", "always"])
      const missing = git(
        task.workspace,
        ["hash-object", "-t", "commit", "--stdin"],
        `tree ${git(task.workspace, ["rev-parse", "HEAD^{tree}"])}\nauthor g <g@x.invalid> 1 +0000\ncommitter g <g@x.invalid> 1 +0000\n\nmissing\n`,
      )
      await writeFile(
        join(task.workspace, ".git", git(task.workspace, ["symbolic-ref", "HEAD"])),
        `${missing}\n`,
      )
      // The attack is armed: plain Git fetches HEAD's commit through the transport.
      spawnSync(gitExecutable, ["-C", task.workspace, "rev-parse", "HEAD^{tree}"], {
        env: fixtureEnvironment,
        stdio: "ignore",
      })
      expect(existsSync(sentinel), "the planted promisor transport is armed for this Git").toBe(
        true,
      )
      await rm(sentinel)
      if (withoutGuards)
        gitSeam.git = await writeStandInGit(join(cell, "git"), {
          git: gitExecutable,
          withoutGuards,
        })
      let outcome: unknown
      try {
        outcome = await run(task).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
      } finally {
        gitSeam.git = gitExecutable
      }

      expect(existsSync(sentinel), "the planted promisor transport ran").toBe(false)
      expect(outcome).toEqual(refusedOutcome(name, "unreadable"))
    },
  )
})

// Goppi writes an index, a ref and a commit only in the staging Git directory it builds a workspace
// in. A same-user process that can write the workspace root could still find that directory while
// Goppi builds in it; there the environment is the second layer.
describe("read-only Git environment owner", () => {
  it.for([
    ["a repository hook", repositoryHook],
    ["a core.hooksPath hook", hooksPathHook],
    ["a configured hook", configuredHook],
  ] as const)(
    "does not run %s when a process owner writes the index",
    { timeout: CELL_TIMEOUT_MS },
    async ([, attack], context) => {
      if (attack === configuredHook) context.skip(!supportsConfiguredHooks, configuredHookSkipNote)
      const cell = await mkdtemp(join(root, "owner-hook-"))
      const workspace = join(cell, "created")
      await mkdir(join(workspace, "src"), { recursive: true })
      for (const file of scope.files) await writeFile(join(workspace, file.path), `${file.path}\n`)
      const staging = createTaskWorldGitStaging(workspace)
      const gitDirectory = join(staging, ".git")
      try {
        runWorkspaceGit(gitExecutable, { gitDirectory, workTree: null }, ["init", "-q"])
        runWorkspaceGit(gitExecutable, { gitDirectory, workTree: workspace }, ["add", "-A"])
        const sentinel = join(cell, "planted-command-ran")
        // The plant writes `<staging>/.git`, the Git directory Goppi builds in.
        await attack.plant(staging, cell, sentinel)
        await markWorkspaceStatDirty(workspace, 1_000_000_000)
        spawnSync(
          gitExecutable,
          [`--git-dir=${gitDirectory}`, `--work-tree=${workspace}`, "update-index", "--refresh"],
          { cwd: workspace, env: fixtureEnvironment, stdio: "ignore" },
        )
        expect(existsSync(sentinel), "the planted hook is armed for this Git").toBe(true)
        await rm(sentinel)
        await markWorkspaceStatDirty(workspace, 1_100_000_000)

        runWorkspaceGit(gitExecutable, { gitDirectory, workTree: workspace }, [
          "update-index",
          "--refresh",
        ])

        expect(existsSync(sentinel), "the planted hook ran").toBe(false)
      } finally {
        discardTaskWorldGitStaging(workspace, staging)
      }
    },
  )

  // Each plant is checked alone, because a failing pre-commit hook would stop a plain commit before
  // it could sign.
  it.for([
    [
      "sign it through the repository gpg program",
      (command: string) => `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${command}\n`,
      false,
    ],
    [
      "run a configured pre-commit hook",
      (command: string) => `[hook "planted"]\n\tcommand = ${command}\n\tevent = pre-commit\n`,
      true,
    ],
  ] as const)(
    "does not %s on the base-only commit",
    { timeout: CELL_TIMEOUT_MS },
    async ([, plant, needsConfiguredHooks], context) => {
      context.skip(needsConfiguredHooks && !supportsConfiguredHooks, configuredHookSkipNote)
      const cell = await mkdtemp(join(root, "owner-commit-"))
      const workspace = join(cell, "created")
      await mkdir(join(workspace, "src"), { recursive: true })
      await writeFile(join(workspace, "src/a.ts"), "export const a = 1\n")
      const staging = createTaskWorldGitStaging(workspace)
      const gitDirectory = join(staging, ".git")
      const repository = { gitDirectory, workTree: workspace }
      try {
        runWorkspaceGit(gitExecutable, { gitDirectory, workTree: null }, [
          "-c",
          "init.templateDir=",
          "init",
          "-q",
        ])
        runWorkspaceGit(gitExecutable, repository, ["add", "-f", "--all", "--", "."])
        const sentinel = join(cell, "planted-command-ran")
        const command = await writeCommand(join(cell, "planted.sh"), sentinel)
        await appendFile(join(gitDirectory, "config"), plant(command))
        // The plant is armed: a plain commit runs it, and the command's failure stops that commit.
        spawnSync(
          gitExecutable,
          [`--git-dir=${gitDirectory}`, `--work-tree=${workspace}`].concat([
            "commit",
            "--allow-empty",
            "-qm",
            "control",
          ]),
          { cwd: workspace, env: fixtureEnvironment, stdio: "ignore" },
        )
        expect(existsSync(sentinel), "the planted command is armed for this Git").toBe(true)
        await rm(sentinel)

        // The planted command fails, so a commit that ran it would also fail; check the run first.
        const committed = (() => {
          try {
            runWorkspaceGit(gitExecutable, repository, ["commit", "--allow-empty", "-qm", "base"])
            return true
          } catch {
            return false
          }
        })()

        expect(existsSync(sentinel), "the planted command ran").toBe(false)
        expect(committed).toBe(true)
      } finally {
        discardTaskWorldGitStaging(workspace, staging)
      }
    },
  )

  it(
    "does not run a repository external diff through the source read owner",
    async () => {
      const cell = await mkdtemp(join(root, "owner-diff-"))
      const repository = join(cell, "repository")
      await mkdir(repository)
      git(repository, ["init", "-q"])
      await writeFile(join(repository, "value.txt"), "before\n")
      git(repository, ["add", "value.txt"])
      git(repository, ["commit", "-qm", "before"])
      await writeFile(join(repository, "value.txt"), "after\n")
      git(repository, ["commit", "-qam", "after"])
      const sentinel = join(cell, "planted-command-ran")
      const helper = await writeCommand(join(cell, "diff.sh"), sentinel)
      git(repository, ["config", "diff.external", helper])
      spawnSync(gitExecutable, ["-C", repository, "diff", "HEAD~1", "HEAD"], {
        env: fixtureEnvironment,
        stdio: "ignore",
      })
      expect(existsSync(sentinel), "the planted external diff is armed for this Git").toBe(true)
      await rm(sentinel)

      // An empty diff.external makes a patch fail closed instead of running the helper.
      expect(() => executeReadOnlyGitProcess(repository, ["diff", "HEAD~1", "HEAD"], {})).toThrow()
      expect(existsSync(sentinel), "the planted external diff ran").toBe(false)
    },
    CELL_TIMEOUT_MS,
  )
})

describe("source repository signature and lazy fetch", () => {
  it(
    "does not verify a signed fix commit through the repository gpg program",
    async () => {
      const cell = await mkdtemp(join(root, "signed-source-"))
      const repository = join(cell, "source")
      await mkdir(join(repository, "src"), { recursive: true })
      git(repository, ["init", "-q"])
      await writeFile(
        join(repository, "src/assessment.ts"),
        "export const assessment = 'damaged'\n",
      )
      git(repository, ["add", "."])
      git(repository, ["commit", "-qm", "base"])
      await writeFile(join(repository, "src/assessment.ts"), "export const assessment = 'fixed'\n")
      git(repository, ["commit", "-qam", "fix"])
      // Forge a signature header so reading this commit would call the repository's gpg program.
      const raw = git(repository, ["cat-file", "commit", "HEAD"]).replace(
        /^(committer .*\n)/m,
        "$1gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n",
      )
      const signed = git(repository, ["hash-object", "-t", "commit", "-w", "--stdin"], raw)
      git(repository, ["update-ref", "refs/heads/signed", signed])
      const sentinel = join(cell, "gpg-ran")
      const signer = await writeCommand(join(cell, "gpg.sh"), sentinel)
      git(repository, ["config", "log.showSignature", "true"])
      git(repository, ["config", "gpg.program", signer])
      // The attack is armed: a plain show of this commit verifies through the planted gpg program.
      spawnSync(gitExecutable, ["-C", repository, "show", "-s", signed], {
        env: fixtureEnvironment,
        stdio: "ignore",
      })
      expect(existsSync(sentinel), "the planted gpg program is armed for this Git").toBe(true)
      await rm(sentinel)

      const header = readGitCommitHeader(repository, signed)

      expect(existsSync(sentinel), "the planted gpg program ran").toBe(false)
      expect(header.startsWith(`${signed}\0`)).toBe(true)
    },
    CELL_TIMEOUT_MS,
  )

  it(
    "does not fetch a missing object from a promisor remote when probing it",
    async () => {
      const cell = await mkdtemp(join(root, "promisor-source-"))
      const task = await prepareTask(cell)
      const sentinel = join(cell, "transport-ran")
      const transport = await writeCommand(join(cell, "ext.sh"), sentinel)
      // Turn the workspace into a partial clone whose promisor remote is an ext:: transport command.
      git(task.workspace, ["config", "core.repositoryformatversion", "1"])
      git(task.workspace, ["config", "extensions.partialClone", "origin"])
      git(task.workspace, ["config", "remote.origin.url", `ext::${transport} %S`])
      git(task.workspace, ["config", "remote.origin.promisor", "true"])
      git(task.workspace, ["config", "protocol.ext.allow", "always"])
      const tree = git(task.workspace, ["rev-parse", "HEAD^{tree}"])
      const missing = git(
        task.workspace,
        ["hash-object", "-t", "commit", "--stdin"],
        `tree ${tree}\nauthor g <g@x.invalid> 1 +0000\ncommitter g <g@x.invalid> 1 +0000\n\nmissing\n`,
      )
      // The attack is armed: without --no-lazy-fetch, probing the missing object runs the transport.
      spawnSync(gitExecutable, ["-C", task.workspace, "cat-file", "-e", `${missing}^{commit}`], {
        env: { ...fixtureEnvironment, GIT_CONFIG_GLOBAL: devNull },
        stdio: "ignore",
      })
      expect(existsSync(sentinel), "the planted promisor transport is armed for this Git").toBe(
        true,
      )
      await rm(sentinel)

      // The inspection directory Goppi probes has no promisor remote to fetch from.
      expect(
        inspectTaskWorldWorkspaceGit(gitExecutable, task.workspace, "sha1", (repository) =>
          repository.hasCommit(missing),
        ),
      ).toEqual({ borrowsObjects: false, value: false })

      expect(existsSync(sentinel), "the planted promisor transport ran").toBe(false)
    },
    CELL_TIMEOUT_MS,
  )

  it(
    "reports an intent-to-add selected path as a change rather than hiding it",
    async () => {
      const cell = await mkdtemp(join(root, "ita-source-"))
      const emptySource = join(cell, "source")
      await mkdir(join(emptySource, "src"), { recursive: true })
      git(emptySource, ["init", "-q"])
      await writeFile(join(emptySource, "src/empty.ts"), "")
      await writeFile(join(emptySource, "src/value.ts"), "export const value = 1\n")
      git(emptySource, ["add", "."])
      git(emptySource, ["commit", "-qm", "base"])
      await writeFile(join(emptySource, "src/value.ts"), "export const value = 2\n")
      git(emptySource, ["commit", "-qam", "fix"])
      const emptyFix = git(emptySource, ["rev-parse", "HEAD"])
      const emptySelection = selectionRequest(emptySource, emptyFix)
      const emptyScope = createTaskWorldCandidateScope(emptySelection)
      const project = join(cell, "project")
      const workspaces = join(cell, "workspaces")
      await mkdir(project)
      await mkdir(workspaces)
      const created = await createTaskWorldTask({
        schema: "goppi.task_world_task_create_request.v1",
        task_id: `task-${randomBytes(16).toString("hex")}`,
        project_root: project,
        workspace_root: workspaces,
        selection: emptySelection,
        expected_scope_digest: emptyScope.content_digest,
      })
      const workspace = created.workspace_path ?? ""
      const indexChanges = () => {
        const inspection = inspectTaskWorldWorkspaceGit(gitExecutable, workspace, "sha1", (git) =>
          git.indexChanges(),
        )
        return inspection.borrowsObjects ? "borrows objects" : inspection.value
      }
      // A clean workspace is a clean workspace; the empty selected file is unchanged.
      expect(indexChanges()).toBe("")
      // Re-stage the empty file as intent-to-add. A plain cached diff hides it, so the check uses
      // --ita-invisible-in-index, which treats the entry as not in the index and surfaces the path.
      git(workspace, ["rm", "--cached", "-q", "src/empty.ts"])
      git(workspace, ["add", "-N", "src/empty.ts"])
      expect(git(workspace, ["diff-index", "--cached", "--name-only", "HEAD", "--"])).toBe("")
      expect(indexChanges().split("\n")).toContain("src/empty.ts")

      expect(() =>
        inspectTaskWorldCandidateWorkspace(emptyScope, workspace, emptyFix),
      ).toThrowError(expect.objectContaining({ code: "tree_mismatch" }))
    },
    CELL_TIMEOUT_MS,
  )
})

describe("recovered workspace Git binding", () => {
  it(
    "refuses a HEAD tree the index does not match even when the files and index do",
    async () => {
      const cell = await mkdtemp(join(root, "head-tree-"))
      const task = await prepareTask(cell)
      const blob = git(task.workspace, ["hash-object", "-w", "--stdin"], "HEAD_ONLY\n")
      const temporaryIndex = join(cell, "head-only-index")
      const indexEnvironment = { ...fixtureEnvironment, GIT_INDEX_FILE: temporaryIndex }
      git(task.workspace, ["read-tree", "HEAD"], undefined, indexEnvironment)
      git(
        task.workspace,
        ["update-index", "--add", "--cacheinfo", `100644,${blob},src/head-only.ts`],
        undefined,
        indexEnvironment,
      )
      const tree = git(task.workspace, ["write-tree"], undefined, indexEnvironment)
      const commit = git(task.workspace, ["commit-tree", tree, "-m", "head only"])
      git(task.workspace, ["update-ref", "HEAD", commit])
      git(task.workspace, ["reflog", "expire", "--expire=now", "--all"])
      git(task.workspace, ["-c", "core.hooksPath=/dev/null", "gc", "-q", "--prune=now"])
      const stored = await (await openTaskWorldTaskStore(task.project, task.taskId)).inspect()

      expect(() => inspectTaskWorldCandidateWorkspaceFromIntent(stored?.intent)).toThrowError(
        expect.objectContaining({ code: "tree_mismatch" }),
      )
      expect(() => inspectTaskWorldCandidateWorkspace(scope, task.workspace, fix)).toThrowError(
        expect.objectContaining({ code: "tree_mismatch" }),
      )
      expect(await readTaskWorldTask(task.project, task.taskId, true)).toMatchObject({
        workspace_integrity: "changed",
      })
    },
    CELL_TIMEOUT_MS,
  )
})

/** Arms the plant with plain Git, then runs one inspection entry point and expects no command. */
async function expectInspectionRunsNothing(
  attack: Attack,
  run: (task: PreparedTask) => Promise<unknown>,
  expected: (task: PreparedTask) => unknown,
  withoutGuards: boolean,
): Promise<void> {
  const cell = await mkdtemp(join(root, "cell-"))
  const task = await prepareTask(cell)
  const sentinel = join(cell, "planted-command-ran")
  await attack.plant(task.workspace, cell, sentinel)
  await markWorkspaceStatDirty(task.workspace, 1_000_000_000)
  spawnSync(gitExecutable, ["-C", task.workspace, ...attack.control], {
    env: fixtureEnvironment,
    stdio: "ignore",
  })
  expect(existsSync(sentinel), "the planted command is armed for this Git").toBe(true)
  await rm(sentinel)
  await markWorkspaceStatDirty(task.workspace, 1_100_000_000)
  if (withoutGuards)
    gitSeam.git = await writeStandInGit(join(cell, "git"), { git: gitExecutable, withoutGuards })
  let outcome: unknown
  try {
    outcome = await run(task).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
  } finally {
    gitSeam.git = gitExecutable
  }

  expect(existsSync(sentinel), "the planted command ran during inspection").toBe(false)
  expect(outcome).toEqual(expected(task))
}

/**
 * What each entry point answers for a workspace whose config names what Goppi cannot settle, so it
 * may reach source material, or whose Git cannot read HEAD's tree.
 */
function refusedOutcome(entryPoint: string, refusal: "references_source" | "unreadable"): unknown {
  switch (entryPoint) {
    case "readTaskWorldTask(check)":
    case "readTaskWorldTaskResultForHosts(check)":
    case "MCP goppi_get_task(check_workspace)":
      return { value: refusal === "references_source" ? "changed" : "unavailable" }
    case "readTaskWorldFileManifest":
      return { error: expect.objectContaining({ code: "workspace_not_ready" }) }
    default:
      return {
        error: expect.objectContaining({
          code: refusal === "references_source" ? "reference_object_present" : "tree_mismatch",
        }),
      }
  }
}

async function prepareTask(cell: string): Promise<PreparedTask> {
  const project = join(cell, "project")
  const workspaces = join(cell, "workspaces")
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
  if (created.workspace_path === null || created.derived_tree_oid === null)
    throw new TypeError("TASK_WORKSPACE_MISSING")
  return {
    project,
    taskId: created.task_id,
    workspace: created.workspace_path,
    derivedTree: created.derived_tree_oid,
  }
}

/** Gives every selected file a stat that disagrees with the index, so Git must reread it. */
async function markWorkspaceStatDirty(workspace: string, seconds: number): Promise<void> {
  for (const file of scope.files) await utimes(join(workspace, file.path), seconds, seconds)
}

async function writeCommand(path: string, sentinel: string): Promise<string> {
  await writeFile(path, `#!/bin/sh\n: > '${sentinel}'\nexit 1\n`, { mode: 0o700 })
  await chmod(path, 0o700)
  return path
}

function selectionRequest(repository: string, fixCommit: string) {
  return {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: repository,
      fix_commit: fixCommit,
      problem: "assessment show reports pending as damaged",
      action: "run assessment show",
      expected: "report pending review",
    },
    include: ["src/"],
  }
}

function git(
  cwd: string,
  args: readonly string[],
  input?: string,
  env: NodeJS.ProcessEnv = fixtureEnvironment,
): string {
  return execFileSync(gitExecutable, ["-C", cwd, ...args], {
    encoding: "utf8",
    env,
    ...(input === undefined ? {} : { input }),
  }).trim()
}

function detectGitVersion(executable: string): readonly [number, number] | null {
  const output = spawnSync(executable, ["--version"], { encoding: "utf8" }).stdout ?? ""
  const match = /git version (\d+)\.(\d+)/u.exec(output)
  return match ? [Number(match[1]), Number(match[2])] : null
}
