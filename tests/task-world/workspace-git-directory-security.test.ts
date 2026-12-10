import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  inspectTaskWorldCandidateWorkspace,
  inspectTaskWorldCandidateWorkspaceFromIntent,
  materializeTaskWorldCandidateWorkspace,
} from "../../src/application/task-world/candidate-workspace.js"
import { materializeTaskWorld } from "../../src/application/task-world/materialize.js"
import {
  createTaskWorldTask,
  readTaskWorldFileManifest,
  readTaskWorldTask,
  resumeTaskWorldTask,
} from "../../src/application/task-world/task-service.js"
import { findTrustedGitExecutable } from "../../src/evalset/git-executable.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import { gitSeam, writeStandInGit } from "./workspace-git-stand-in.js"

vi.mock("../../src/evalset/git-executable.js", async (importOriginal) =>
  (await import("./workspace-git-stand-in.js")).withGitSeam(await importOriginal()),
)

// A task workspace path is public: the MCP view shows it to the agent it was made for. A same-user
// process that knows that path can write its `.git` while Goppi builds it, or later, while Goppi
// checks it. Git follows a Git directory's config, hooks and attributes, so Goppi runs Git only on
// a Git directory it wrote: it builds the workspace's history in a staging directory beside the
// workspace and renames it into place, and it inspects through a bare directory of its own.
// GOPPI_TEST_GIT_EXECUTABLE selects the Git under test, for example a built 2.56.1.
const gitExecutable =
  findTrustedGitExecutable(process.env["GOPPI_TEST_GIT_EXECUTABLE"]) ?? "/usr/bin/git"
const gitVersion = detectGitVersion(gitExecutable)
// Configured hooks (hook.<name>.command/.event) arrived in Git 2.54; older Git cannot arm them.
const supportsConfiguredHooks =
  gitVersion !== null && (gitVersion[0] > 2 || (gitVersion[0] === 2 && gitVersion[1] >= 54))
const configuredHookSkipNote = `Git ${gitVersion?.join(".") ?? "unknown"} at ${gitExecutable} predates configured hooks (2.54), so the plant cannot arm`
// Each cell creates a workspace with about twenty Git processes, some through a fresh stand-in.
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
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-workspace-git-directory-")))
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

type CreationAttack = Readonly<{
  name: string
  configuredHooks: boolean
  /** Writes the plant: `<payload>/config` to append and `<payload>/git` to copy into `.git`. */
  payload(payload: string, cell: string, fired: string): Promise<void>
}>

const CREATION_HOOK_EVENTS = [
  "post-index-change",
  "pre-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "reference-transaction",
] as const
const creationAttacks: readonly CreationAttack[] = [
  {
    // On Git 2.56.1 a hook named after its event narrows hook.<event>.enabled=false to that hook.
    name: "C1 configured hooks named after their events",
    configuredHooks: true,
    payload: async (payload, cell, fired) => {
      for (const event of CREATION_HOOK_EVENTS) {
        const named = await writeCommand(join(cell, `named-${event}.sh`), join(fired, event))
        const planted = await writeCommand(
          join(cell, `planted-${event}.sh`),
          join(fired, `planted-${event}`),
        )
        await appendFile(
          join(payload, "config"),
          `[hook "${event}"]\n\tcommand = ${named}\n` +
            `[hook "planted-${event}"]\n\tcommand = ${planted}\n\tevent = ${event}\n`,
        )
      }
    },
  },
  {
    name: "C2 info/attributes clean filter",
    configuredHooks: false,
    payload: async (payload, cell, fired) => {
      const command = await writeCommand(join(cell, "clean.sh"), join(fired, "clean"), true)
      await mkdir(join(payload, "git/info"), { recursive: true })
      await writeFile(join(payload, "git/info/attributes"), "* filter=planted\n")
      await appendFile(join(payload, "config"), `[filter "planted"]\n\tclean = ${command}\n`)
    },
  },
  {
    name: "C3 core.fsmonitor",
    configuredHooks: false,
    payload: async (payload, cell, fired) => {
      const command = await writeCommand(join(cell, "fsmonitor.sh"), join(fired, "fsmonitor"))
      await appendFile(join(payload, "config"), `[core]\n\tfsmonitor = ${command}\n`)
    },
  },
  {
    name: "C4 include.path core.fsmonitor",
    configuredHooks: false,
    payload: async (payload, cell, fired) => {
      const command = await writeCommand(
        join(cell, "included-fsmonitor.sh"),
        join(fired, "included-fsmonitor"),
      )
      await writeFile(join(cell, "included.config"), `[core]\n\tfsmonitor = ${command}\n`)
      await appendFile(
        join(payload, "config"),
        `[include]\n\tpath = ${join(cell, "included.config")}\n`,
      )
    },
  },
  {
    name: "C5 hooks/post-index-change",
    configuredHooks: false,
    payload: async (payload, _cell, fired) => {
      await mkdir(join(payload, "git/hooks"), { recursive: true })
      await writeCommand(join(payload, "git/hooks/post-index-change"), join(fired, "hooks-dir"))
    },
  },
  {
    name: "C6 commit.gpgSign with gpg.program",
    configuredHooks: false,
    payload: async (payload, cell, fired) => {
      const command = await writeCommand(join(cell, "gpg.sh"), join(fired, "gpg"))
      await appendFile(
        join(payload, "config"),
        `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${command}\n`,
      )
    },
  },
]

const creationOwners: readonly (readonly [string, (workspace: string) => unknown])[] = [
  [
    "materializeTaskWorld",
    (workspace) =>
      materializeTaskWorld({
        schema: "goppi.task_world_materialize_request.v1",
        draft: selection.draft,
        output_directory: workspace,
      }),
  ],
  [
    "materializeTaskWorldCandidateWorkspace",
    (workspace) =>
      materializeTaskWorldCandidateWorkspace({
        schema: "goppi.task_world_candidate_workspace_request.v1",
        selection,
        expected_scope_digest: scope.content_digest,
        output_directory: workspace,
      }),
  ],
]
// The second environment drops every execution pair and lazy-fetch guard: the staging directory
// alone must keep the plant from running.
const guards = [
  ["the read-only environment", false],
  ["no execution pairs or lazy-fetch guards", true],
] as const

// The racer plants into the public `<workspace>/.git` right after Git's init, before Goppi's add,
// write-tree and commit; Goppi builds in a staging directory it never names, so the plant runs
// nothing and the publication refuses the racer's `.git`.
describe.each(creationAttacks)("workspace creation racing $name", (attack) => {
  it.for(
    creationOwners.flatMap(([owner, create]) =>
      guards.map(
        ([environment, withoutGuards]) => [owner, environment, create, withoutGuards] as const,
      ),
    ),
  )(
    "%s under %s runs nothing and publishes nothing",
    { timeout: CELL_TIMEOUT_MS },
    async ([, , create, withoutGuards], context) => {
      context.skip(attack.configuredHooks && !supportsConfiguredHooks, configuredHookSkipNote)
      const { cell, workspace, payload, fired, outcome } = await raceCreation(
        attack,
        create,
        withoutGuards,
        false,
      )

      expect(readdirSync(fired), "a planted command ran during creation").toEqual([])
      expect(outcome).toEqual({
        error: expect.objectContaining({
          code: "materialization_failed",
          partialOutputDirectory: workspace,
        }),
      })
      expect(readFileSync(join(workspace, ".git/config"), "utf8")).toBe(
        readFileSync(join(payload, "config"), "utf8"),
      )
      expect(stagingEntries(cell), "a staging directory stayed behind").toEqual([])
    },
  )
})

describe("workspace creation racing a planter that waits for the workspace .git", () => {
  it.for(creationOwners)(
    "%s never shows the planter a .git before publishing a complete one",
    { timeout: CELL_TIMEOUT_MS },
    async ([, create]) => {
      const { cell, workspace, fired, outcome } = await raceCreation(
        creationAttacks[1] as CreationAttack,
        create,
        false,
        true,
      )

      expect(readdirSync(fired), "a planted command ran during creation").toEqual([])
      expect(outcome).toEqual({ value: expect.objectContaining({ workspace_path: workspace }) })
      expect(readFileSync(join(workspace, ".git/config"), "utf8")).not.toContain("planted")
      expect(stagingEntries(cell)).toEqual([])
    },
  )
})

// Git 3.0 changes the default object format to SHA-256 and the ref format to reftable, and a commit
// may start automatic maintenance that detaches and keeps writing after the staging directory moves.
describe("workspace creation Git arguments", () => {
  it.for(creationOwners)(
    "%s names the object and ref formats and turns automatic maintenance off",
    { timeout: CELL_TIMEOUT_MS },
    async ([, create]) => {
      const cell = await mkdtemp(join(root, "arguments-"))
      const record = join(cell, "arguments")
      gitSeam.git = await writeStandInGit(join(cell, "git"), {
        git: gitExecutable,
        recordArguments: record,
      })
      let outcome: unknown
      try {
        outcome = await Promise.resolve().then(() => create(join(cell, "workspace")))
      } finally {
        gitSeam.git = gitExecutable
      }

      expect(outcome).toMatchObject({ reference_fix_object: "absent" })
      const calls = readFileSync(record, "utf8").split("\n")
      expect(calls.filter((call) => / init( |$)/u.test(call))).toEqual([
        expect.stringMatching(/ init -q --object-format=sha1 --ref-format=files$/u),
      ])
      expect(calls.filter((call) => call.includes(" commit "))).toEqual([
        expect.stringContaining(" -c maintenance.auto=false commit --allow-empty "),
      ])
    },
  )

  // NAME_MAX is 255 bytes; a staging name built from this workspace's name would not fit.
  it.for(creationOwners)(
    "%s creates a workspace whose own name leaves no room for a suffix",
    { timeout: CELL_TIMEOUT_MS },
    async ([, create]) => {
      const cell = await mkdtemp(join(root, "long-"))
      const workspace = join(cell, "w".repeat(220))

      const outcome = await Promise.resolve().then(() => create(workspace))

      expect(outcome).toMatchObject({ workspace_path: workspace })
      expect(readdirSync(cell)).toEqual(["w".repeat(220)])
    },
  )
})

// GS-1 stopped inspections from asking Git to reread the work tree; the inspection directory turns
// that rule into Git's own: it has no work tree, so `status` and `diff HEAD` cannot run there.
describe("workspace inspection Git directory", () => {
  it.for([
    [
      "readTaskWorldTask(check)",
      async (task: PreparedTask) =>
        (await readTaskWorldTask(task.project, task.taskId, true))?.workspace_integrity,
      () => "matches_record",
    ],
    [
      "inspectTaskWorldCandidateWorkspace",
      async (task: PreparedTask) =>
        inspectTaskWorldCandidateWorkspace(scope, task.workspace, fix).derived_tree_oid,
      (task: PreparedTask) => task.derivedTree,
    ],
  ] as const)(
    "%s cannot reread work tree files through any filter",
    { timeout: CELL_TIMEOUT_MS },
    async ([, run, expected]) => {
      const cell = await mkdtemp(join(root, "inspect-"))
      const task = await prepareTask(cell)
      const sentinel = join(cell, "planted-command-ran")
      const command = await writeCommand(join(cell, "filter.sh"), sentinel, true)
      await mkdir(join(task.workspace, ".git/info"), { recursive: true })
      await writeFile(join(task.workspace, ".git/info/attributes"), "* filter=planted\n")
      await appendFile(
        join(task.workspace, ".git/config"),
        `[filter "planted"]\n\tclean = ${command}\n`,
      )
      // The plant is armed: a plain status rehashes the selected files through the filter.
      await markWorkspaceStatDirty(task.workspace)
      spawnSync(gitExecutable, ["-C", task.workspace, "status", "--porcelain=v1"], {
        env: fixtureEnvironment,
        stdio: "ignore",
      })
      expect(existsSync(sentinel), "the planted filter is armed for this Git").toBe(true)
      await rm(sentinel)
      await markWorkspaceStatDirty(task.workspace)
      const probe = join(cell, "worktree-reads")
      gitSeam.git = await writeStandInGit(join(cell, "git"), {
        git: gitExecutable,
        probeWorktreeReads: probe,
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

      expect(existsSync(sentinel), "a work tree reread ran the planted filter").toBe(false)
      expect(readFileSync(probe, "utf8")).toMatch(/^status [1-9]\d*\ndiff [1-9]\d*\n$/u)
      expect(outcome).toEqual({ value: expected(task) })
    },
  )
})

// Every inspection reads the workspace's Git data into an owner-only directory beside the workspace,
// out of reach of a process confined to the workspace, and removes it when the inspection ends.
const inspectionEntryPoints: readonly (readonly [
  string,
  (task: PreparedTask) => Promise<unknown>,
  (task: PreparedTask) => unknown,
  unknown,
])[] = [
  [
    "readTaskWorldTask(check)",
    async (task) => (await readTaskWorldTask(task.project, task.taskId, true))?.workspace_integrity,
    () => "matches_record",
    { value: "changed" },
  ],
  [
    "readTaskWorldFileManifest",
    async (task) => (await readTaskWorldFileManifest(task.project, task.taskId))?.files.length,
    () => scope.files.length,
    { error: expect.objectContaining({ code: "workspace_not_ready" }) },
  ],
  [
    "inspectTaskWorldCandidateWorkspaceFromIntent",
    async (task) => {
      const stored = await (await openTaskWorldTaskStore(task.project, task.taskId)).inspect()
      return inspectTaskWorldCandidateWorkspaceFromIntent(stored?.intent).derived_tree_oid
    },
    (task) => task.derivedTree,
    { error: expect.objectContaining({ code: "reference_object_present" }) },
  ],
  [
    "inspectTaskWorldCandidateWorkspace",
    async (task) => inspectTaskWorldCandidateWorkspace(scope, task.workspace, fix).derived_tree_oid,
    (task) => task.derivedTree,
    { error: expect.objectContaining({ code: "reference_object_present" }) },
  ],
]

describe("workspace inspection directory", () => {
  it.for(inspectionEntryPoints)(
    "%s reads beside the workspace and leaves nothing there",
    { timeout: CELL_TIMEOUT_MS },
    async ([, run, expected]) => {
      const cell = await mkdtemp(join(root, "inspection-"))
      const task = await prepareTask(cell)
      const record = join(cell, "arguments")

      const outcome = await runThrough(cell, { recordArguments: record }, () => run(task))

      expect(outcome).toEqual({ value: expected(task) })
      const directories = inspectionDirectories(record)
      expect(directories.length).toBeGreaterThan(0)
      for (const directory of directories) {
        expect(dirname(directory)).toBe(dirname(task.workspace))
        expect(basename(directory)).toMatch(besideWorkspaceName("git-inspect"))
      }
      expect(readdirSync(dirname(task.workspace))).toEqual([basename(task.workspace)])
    },
  )

  // Git follows alternates to any store, one holding the reference fix or a FIFO included; creation
  // refuses a workspace that lists them, and so does every inspection, before anything is copied.
  it.for(inspectionEntryPoints)(
    "%s refuses a workspace whose object store borrows objects, without starting Git there",
    { timeout: CELL_TIMEOUT_MS },
    async ([, run, , refused]) => {
      const cell = await mkdtemp(join(root, "alternates-"))
      const task = await prepareTask(cell)
      await mkdir(join(cell, "empty-objects"))
      await writeFile(
        join(task.workspace, ".git/objects/info/alternates"),
        `${join(cell, "empty-objects")}\n`,
      )
      const record = join(cell, "arguments")

      const outcome = await runThrough(cell, { recordArguments: record }, () => run(task))

      expect(outcome).toEqual(refused)
      expect(inspectionDirectories(record)).toEqual([])
      expect(readdirSync(dirname(task.workspace))).toEqual([basename(task.workspace)])
    },
  )

  // A refs directory that links outside the workspace is refused before anything is copied: the
  // copy would otherwise carry those bytes into the inspection directory.
  it.for(inspectionEntryPoints)(
    "%s refuses a linked refs directory and copies nothing",
    { timeout: CELL_TIMEOUT_MS },
    async ([name, run]) => {
      const cell = await mkdtemp(join(root, "linked-refs-"))
      const task = await prepareTask(cell)
      await mkdir(join(cell, "private"))
      await writeFile(join(cell, "private/id_ed25519"), "SECRET-PRIVATE-KEY\n")
      const heads = join(task.workspace, ".git/refs/heads")
      await rm(heads, { recursive: true })
      execFileSync("ln", ["-s", join(cell, "private"), heads])
      const record = join(cell, "arguments")

      const outcome = await runThrough(cell, { recordArguments: record }, () => run(task))

      expect(outcome).toEqual(
        name === "readTaskWorldTask(check)"
          ? { value: "unavailable" }
          : name === "readTaskWorldFileManifest"
            ? { error: expect.objectContaining({ code: "workspace_not_ready" }) }
            : { error: expect.objectContaining({ code: "tree_mismatch" }) },
      )
      expect(inspectionDirectories(record)).toEqual([])
      expect(readdirSync(dirname(task.workspace))).toEqual([basename(task.workspace)])
    },
  )

  it("inspects a workspace whose path holds a line feed, a quote and a backslash", {
    timeout: CELL_TIMEOUT_MS,
  }, async () => {
    const cell = await mkdtemp(join(root, "quoted-"))
    const task = await prepareTask(cell, 'work\nspaces "quoted" \\ root')

    expect((await readTaskWorldTask(task.project, task.taskId, true))?.workspace_integrity).toBe(
      "matches_record",
    )
    expect(inspectTaskWorldCandidateWorkspace(scope, task.workspace, fix).derived_tree_oid).toBe(
      task.derivedTree,
    )
  })

  it("creates, checks and recovers a SHA-256 workspace", { timeout: CELL_TIMEOUT_MS }, async () => {
    const cell = await mkdtemp(join(root, "sha256-"))
    const repository = join(cell, "source")
    await mkdir(join(repository, "src"), { recursive: true })
    git(repository, ["init", "-q", "--object-format=sha256"])
    await writeFile(join(repository, "src/assessment.ts"), "export const assessment = 'damaged'\n")
    git(repository, ["add", "."])
    git(repository, ["commit", "-qm", "base"])
    await writeFile(join(repository, "src/assessment.ts"), "export const assessment = 'fixed'\n")
    git(repository, ["commit", "-qam", "fix"])
    const sha256Fix = git(repository, ["rev-parse", "HEAD"])
    const sha256Selection = selectionRequest(repository, sha256Fix)
    const sha256Scope = createTaskWorldCandidateScope(sha256Selection)
    const task = await prepareTask(cell, "workspaces", {
      selection: sha256Selection,
      scope: sha256Scope,
    })

    expect(task.derivedTree).toMatch(/^[0-9a-f]{64}$/u)
    expect((await readTaskWorldTask(task.project, task.taskId, true))?.workspace_integrity).toBe(
      "matches_record",
    )
    expect(
      inspectTaskWorldCandidateWorkspace(sha256Scope, task.workspace, sha256Fix).derived_tree_oid,
    ).toBe(task.derivedTree)
    expect((await readTaskWorldFileManifest(task.project, task.taskId))?.files.length).toBe(1)
  })
})

/** Runs `run` while Goppi's owners get a stand-in Git built from these options. */
async function runThrough(
  cell: string,
  standIn: Omit<Parameters<typeof writeStandInGit>[1], "git">,
  run: () => Promise<unknown>,
): Promise<unknown> {
  gitSeam.git = await writeStandInGit(join(cell, "git"), { git: gitExecutable, ...standIn })
  try {
    return await run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
  } finally {
    gitSeam.git = gitExecutable
  }
}

/** The inspection directories the recorded calls named with `--git-dir`. */
function inspectionDirectories(record: string): readonly string[] {
  const calls = existsSync(record) ? readFileSync(record, "utf8").split("\n") : []
  return [
    ...new Set(
      calls.flatMap((call) =>
        [...call.matchAll(/--git-dir=(\S*\.git-inspect\.tmp)(?= )/gu)].map(
          (match) => match[1] ?? "",
        ),
      ),
    ),
  ]
}

// A creation that fails while Goppi builds in the staging directory leaves the written files and no
// `.git`; a retry and a resume then refuse a workspace without Git rather than a partial history.
describe("a workspace creation that fails before publishing", () => {
  it(
    "leaves no .git and no staging directory, so a retry and a resume refuse the workspace",
    async () => {
      const cell = await mkdtemp(join(root, "failed-"))
      const project = join(cell, "project")
      const workspaces = join(cell, "workspaces")
      await mkdir(project)
      await mkdir(workspaces)
      const request = {
        schema: "goppi.task_world_task_create_request.v1",
        task_id: `task-${"e".repeat(32)}`,
        project_root: project,
        workspace_root: workspaces,
        selection,
        expected_scope_digest: scope.content_digest,
      }
      const failingCommit = join(cell, "git")
      const listing = join(cell, "listing")
      await writeFile(
        failingCommit,
        `#!/bin/sh\ncase " $* " in *" commit --allow-empty "*) ls -A '${workspaces}' > '${listing}'; exit 1 ;; esac\nexec '${gitExecutable}' "$@"\n`,
        { mode: 0o700 },
      )
      await chmod(failingCommit, 0o700)
      gitSeam.git = failingCommit
      try {
        await expect(createTaskWorldTask(request)).rejects.toMatchObject({
          code: "preparation_incomplete",
          underlyingCode: "materialization_failed",
        })
      } finally {
        gitSeam.git = gitExecutable
      }

      // As the failing commit started, the staging directory stood beside the workspace under the
      // name the leftover checks look for.
      expect(readFileSync(listing, "utf8").trimEnd().split("\n").sort()).toEqual([
        expect.stringMatching(besideWorkspaceName("git")),
        request.task_id,
      ])
      expect(readdirSync(join(workspaces, request.task_id))).toEqual(["src"])
      expect(readdirSync(workspaces)).toEqual([request.task_id])
      await expect(createTaskWorldTask(request)).rejects.toMatchObject({
        underlyingCode: "workspace_invalid",
      })
      await expect(resumeTaskWorldTask(project, request.task_id)).rejects.toMatchObject({
        underlyingCode: "workspace_invalid",
      })
    },
    CELL_TIMEOUT_MS,
  )
})

/** Arms the plant with plain Git, then creates a workspace through a stand-in that races it. */
async function raceCreation(
  attack: CreationAttack,
  create: (workspace: string) => unknown,
  withoutGuards: boolean,
  onlyIntoExisting: boolean,
): Promise<
  Readonly<{ cell: string; workspace: string; payload: string; fired: string; outcome: unknown }>
> {
  const cell = await mkdtemp(join(root, "create-"))
  const fired = join(cell, "fired")
  const payload = join(cell, "payload")
  await mkdir(fired)
  await mkdir(join(payload, "git"), { recursive: true })
  await writeFile(join(payload, "config"), "")
  await attack.payload(payload, cell, fired)
  // The plant is armed: plain Git runs it while adding and committing in a repository it is in.
  const control = join(cell, "control")
  await mkdir(control)
  git(control, ["init", "-q"])
  await appendFile(join(control, ".git/config"), readFileSync(join(payload, "config")))
  execFileSync("cp", ["-R", `${join(payload, "git")}/.`, join(control, ".git")])
  await writeFile(join(control, "a.txt"), "control\n")
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "control"],
  ])
    spawnSync(gitExecutable, ["-C", control, ...args], { env: fixtureEnvironment, stdio: "ignore" })
  expect(readdirSync(fired), "the plant is armed for this Git").not.toEqual([])
  await rm(fired, { recursive: true })
  await mkdir(fired)

  const workspace = join(cell, "workspace")
  gitSeam.git = await writeStandInGit(join(cell, "git"), {
    git: gitExecutable,
    withoutGuards,
    plantAfterInit: { workspace, payload, onlyIntoExisting },
  })
  try {
    const outcome = await Promise.resolve()
      .then(() => create(workspace))
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
    return { cell, workspace, payload, fired, outcome }
  } finally {
    gitSeam.git = gitExecutable
  }
}

/** The writer's name for a directory beside a workspace: `.<16 hex>.<pid>.<uuid>.<kind>.tmp`. */
function besideWorkspaceName(kind: string): RegExp {
  return new RegExp(`^\\.[0-9a-f]{16}\\.[1-9][0-9]*\\.[0-9a-f-]{36}\\.${kind}\\.tmp$`, "u")
}

function stagingEntries(cell: string): readonly string[] {
  return readdirSync(cell).filter((name) => besideWorkspaceName("git").test(name))
}

type PreparedTask = Readonly<{
  project: string
  taskId: string
  workspace: string
  derivedTree: string
}>

async function prepareTask(
  cell: string,
  workspaceRoot = "workspaces",
  from: Readonly<{ selection: typeof selection; scope: typeof scope }> = { selection, scope },
): Promise<PreparedTask> {
  const project = join(cell, "project")
  const workspaces = join(cell, workspaceRoot)
  await mkdir(project)
  await mkdir(workspaces)
  const created = await createTaskWorldTask({
    schema: "goppi.task_world_task_create_request.v1",
    task_id: `task-${randomBytes(16).toString("hex")}`,
    project_root: project,
    workspace_root: workspaces,
    selection: from.selection,
    expected_scope_digest: from.scope.content_digest,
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

/** Gives every selected file a new stat that disagrees with the index, so Git must reread it. */
let statSeconds = 1_000_000_000
async function markWorkspaceStatDirty(workspace: string): Promise<void> {
  statSeconds += 100_000_000
  for (const file of scope.files) await utimes(join(workspace, file.path), statSeconds, statSeconds)
}

/** A command that records that it ran; a filter also passes its input through. */
async function writeCommand(path: string, sentinel: string, filter = false): Promise<string> {
  await writeFile(path, `#!/bin/sh\n: > '${sentinel}'\n${filter ? "cat\n" : ""}exit 0\n`, {
    mode: 0o700,
  })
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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(gitExecutable, ["-C", cwd, ...args], {
    encoding: "utf8",
    env: fixtureEnvironment,
  }).trim()
}

function detectGitVersion(executable: string): readonly [number, number] | null {
  const output = spawnSync(executable, ["--version"], { encoding: "utf8" }).stdout ?? ""
  const match = /git version (\d+)\.(\d+)/u.exec(output)
  return match ? [Number(match[1]), Number(match[2])] : null
}
