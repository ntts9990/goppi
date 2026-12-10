import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { devNull, tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { inspectTaskWorldWorkspaceGit } from "../../src/application/task-world/workspace-git.js"
import {
  readTaskWorldGitMetadata,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../src/runtime/task-world-workspace-reader.js"
import {
  createTaskWorldInspectionGitDirectory,
  removeTaskWorldInspectionGitDirectory,
} from "../../src/runtime/task-world-workspace-writer.js"

/**
 * One move of a same-user process that races the reader: `change` runs just before the reader's
 * next listing or lstat of `path`, or just after it closes a file it opened there; a move without
 * a change only waits for that call. Moves are taken in order.
 */
type RaceStep = Readonly<{ call: "opendir" | "lstat" | "close"; path: string; change?: () => void }>

const race = vi.hoisted(() => ({ steps: [] as RaceStep[], opened: new Map<number, string>() }))
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  const reach = (call: RaceStep["call"], path: unknown) => {
    const step = race.steps[0]
    if (step?.call !== call || step.path !== path) return
    race.steps.shift()
    step.change?.()
  }
  return {
    ...actual,
    opendirSync: (...input: Parameters<typeof actual.opendirSync>) => {
      reach("opendir", input[0])
      return actual.opendirSync(...input)
    },
    lstatSync: ((...input: Parameters<typeof actual.lstatSync>) => {
      reach("lstat", input[0])
      return actual.lstatSync(...input)
    }) as typeof actual.lstatSync,
    openSync: (...input: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...input)
      race.opened.set(descriptor, String(input[0]))
      return descriptor
    },
    closeSync: (descriptor: number) => {
      actual.closeSync(descriptor)
      const path = race.opened.get(descriptor)
      race.opened.delete(descriptor)
      reach("close", path)
    },
  }
})

const roots: string[] = []
const environment = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Inspection Test",
  GIT_AUTHOR_EMAIL: "inspection@example.invalid",
  GIT_COMMITTER_NAME: "Inspection Test",
  GIT_COMMITTER_EMAIL: "inspection@example.invalid",
}

// Removing the 4,096-ref fixture took 0.2-0.6 s alone and 5.7-8.5 s beside seven more at once.
afterEach(() => {
  race.steps = []
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}, 60_000)

/** A plain repository with one commit, standing in for a task workspace, under its own root. */
function workspaceRepository(rootName = ""): Readonly<{ workspace: string; gitDirectory: string }> {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "goppi-git-inspection-")))
  roots.push(temporary)
  const root = rootName === "" ? temporary : join(temporary, rootName)
  mkdirSync(root, { recursive: true })
  const workspace = join(root, "workspace")
  mkdirSync(join(workspace, "src"), { recursive: true })
  git(workspace, ["init", "-q", "-b", "main"])
  writeFileSync(join(workspace, "src/a.ts"), "export const a = 1\n")
  git(workspace, ["add", "."])
  // A detached auto-maintenance process could still mutate .git/objects during the reader below.
  git(workspace, ["-c", "maintenance.auto=false", "commit", "-qm", "base"])
  return { workspace, gitDirectory: join(workspace, ".git") }
}

// Every inspection scans the work tree first with the reader's own directory checks; only the
// workspace's own .git is left to the Git metadata reader.
describe("workspace scan", () => {
  it("refuses a .git below the workspace's own", () => {
    const { workspace } = workspaceRepository()
    mkdirSync(join(workspace, "src/.git"))
    writeFileSync(join(workspace, "src/.git/config"), "[core]\n")

    expect(() => scanTaskWorldWorkspace(workspace)).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry", failure: "refused" }),
    )
  })

  it.each([".Git", ".GIT", ".gIt"])(
    "refuses a case-variant Git directory below the workspace: %s",
    (name) => {
      const { workspace } = workspaceRepository()
      mkdirSync(join(workspace, "src", name))

      expect(() => scanTaskWorldWorkspace(workspace)).toThrowError(
        expect.objectContaining({ code: "unsupported_tree_entry", failure: "refused" }),
      )
    },
  )

  it("refuses a case-variant root Git directory on either filesystem case mode", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    renameSync(gitDirectory, join(workspace, ".Git"))
    expect(readdirSync(workspace)).toContain(".Git")

    expect(() => scanTaskWorldWorkspace(workspace)).toThrowError(
      expect.objectContaining({
        code: expect.stringMatching(/^(?:workspace_invalid|unsupported_tree_entry)$/u),
      }),
    )
  })

  // The scan reads each file through its directory's path and checks no directory after a file, so
  // only the check after the listing keeps it from reporting files from outside the workspace.
  it("refuses a directory swapped for a link to one outside the workspace as it lists it", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    const source = join(workspace, "src")
    race.steps = [
      {
        call: "opendir",
        path: source,
        change: () => swapForLink(source, secretDirectory(gitDirectory)),
      },
    ]

    expect(() => scanTaskWorldWorkspace(workspace)).toThrowError(
      expect.objectContaining({ code: "workspace_read_failed", failure: "unstable" }),
    )
    expect(race.steps).toEqual([])
  })
})

describe("workspace Git metadata", () => {
  it("reads HEAD, the refs, the index and the config as bytes, and nothing they name", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    git(workspace, ["tag", "t1"])
    git(workspace, ["pack-refs", "--all"])
    git(workspace, ["tag", "t2"])
    writeFileSync(join(gitDirectory, "commondir"), "/elsewhere\n")
    writeFileSync(join(gitDirectory, "config.worktree"), `[remote "wt"]\n\turl = /src\n`)

    const metadata = readTaskWorldGitMetadata(workspace)

    expect(metadata.objects).toBe(join(gitDirectory, "objects"))
    expect(metadata.head).toEqual(readFileSync(join(gitDirectory, "HEAD")))
    expect(metadata.packedRefs).toEqual(readFileSync(join(gitDirectory, "packed-refs")))
    expect(metadata.refs.map((ref) => ref.path)).toEqual(["refs/tags/t2"])
    expect(metadata.index).toEqual(readFileSync(join(gitDirectory, "index")))
    expect(metadata.config).toEqual(readFileSync(join(gitDirectory, "config")))
  })

  it("reads a missing packed-refs, index or config as absent", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    rmSync(join(gitDirectory, "index"))
    rmSync(join(gitDirectory, "config"))
    expect(readTaskWorldGitMetadata(workspace)).toMatchObject({
      packedRefs: null,
      index: null,
      config: null,
    })
  })

  it.each([
    [
      "a symbolic-link HEAD",
      (git: string) => replaceWithLink(join(git, "HEAD"), "refs/heads/main"),
    ],
    [
      "a symbolic-link ref",
      (git: string) => replaceWithLink(join(git, "refs/heads/main"), join(git, "ORIG")),
    ],
    ["a hard-linked index", (git: string) => linkSync(join(git, "index"), join(git, "index.link"))],
    ["a FIFO among the refs", (git: string) => execFileSync("mkfifo", [join(git, "refs/fifo")])],
    [
      "a symbolic-link object store",
      (git: string) => {
        renameSync(join(git, "objects"), join(git, "moved-objects"))
        symlinkSync(join(git, "moved-objects"), join(git, "objects"))
      },
    ],
    [
      "a symbolic-link refs directory",
      (git: string) => {
        renameSync(join(git, "refs/heads"), join(git, "heads-real"))
        symlinkSync(secretDirectory(git), join(git, "refs/heads"))
      },
    ],
    [
      "a symbolic-link .git",
      (git: string) => {
        renameSync(git, `${git}-real`)
        symlinkSync(secretDirectory(git), git)
      },
    ],
    ["a missing HEAD", (git: string) => rmSync(join(git, "HEAD"))],
    [
      "a config over 1 MiB",
      (git: string) => appendFileSync(join(git, "config"), `#${"x".repeat(1 << 20)}\n`),
    ],
    ["an index over 32 MiB", (git: string) => truncateSync(join(git, "index"), 32 * (1 << 20) + 1)],
    [
      "more than 4,096 entries under refs",
      (git: string) => {
        for (let tag = 0; tag < 4_096; tag += 1)
          writeFileSync(join(git, "refs/tags", `t${tag}`), `${"0".repeat(40)}\n`)
      },
    ],
  ])(
    "refuses %s",
    (_name, change) => {
      const { workspace, gitDirectory } = workspaceRepository()
      writeFileSync(join(gitDirectory, "ORIG"), readFileSync(join(gitDirectory, "refs/heads/main")))
      change(gitDirectory)
      expect(() => readTaskWorldGitMetadata(workspace)).toThrow(TaskWorldWorkspaceReadError)
    },
    // The 4,096-entry row writes as many files as the cleanup above removes, at about the same cost.
    60_000,
  )

  // Node has no openat, so a directory can turn into a link between two of the reader's checks. A
  // directory then named through a link fails its own check; one that changed fails the check after
  // its listing or after a file read under it, and the object store's after the last file.
  it.each([
    [
      "refs/heads for a link to a directory outside the workspace as it lists refs/heads",
      (git: string): RaceStep[] => [
        {
          call: "opendir",
          path: join(git, "refs/heads"),
          change: () => swapForLink(join(git, "refs/heads"), secretDirectory(git)),
        },
      ],
      { code: "workspace_read_failed", failure: "unstable" },
    ],
    [
      ".git for a link to another repository as it lists refs",
      (git: string): RaceStep[] => [
        {
          call: "opendir",
          path: join(git, "refs"),
          change: () => swapForLink(git, secretRepository(git)),
        },
      ],
      { code: "workspace_read_failed", failure: "unstable" },
    ],
    [
      ".git for a link to another repository right after its check",
      (git: string): RaceStep[] => [
        {
          call: "lstat",
          path: join(git, "objects"),
          change: () => swapForLink(git, secretRepository(git)),
        },
      ],
      { code: "unsupported_tree_entry", failure: "refused" },
    ],
    [
      "the object store for another repository's once it has read the last file",
      (git: string): RaceStep[] => [
        { call: "close", path: join(git, "config") },
        {
          call: "lstat",
          path: join(git, "objects"),
          change: () => swapForLink(join(git, "objects"), join(secretRepository(git), "objects")),
        },
      ],
      { code: "workspace_read_failed", failure: "unstable" },
    ],
  ])("refuses a read once it swaps %s", (_name, steps, refusal) => {
    const { workspace, gitDirectory } = workspaceRepository()
    race.steps = steps(gitDirectory)

    expect(() => readTaskWorldGitMetadata(workspace)).toThrowError(expect.objectContaining(refusal))
    expect(race.steps).toEqual([])
  })

  it("copies nothing beside the workspace when such a swap stops the read", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    const heads = join(gitDirectory, "refs/heads")
    race.steps = [
      {
        call: "opendir",
        path: heads,
        change: () => swapForLink(heads, secretDirectory(gitDirectory)),
      },
    ]

    expect(() =>
      inspectTaskWorldWorkspaceGit("/usr/bin/git", workspace, "sha1", () => "inspected"),
    ).toThrowError(expect.objectContaining({ failure: "unstable" }))
    expect(readdirSync(join(workspace, "..")).sort()).toEqual(["secret", "workspace"])
  })

  // The swap starts after every listing and its checks and would end before the object store's
  // check, so only the check of .git after each file read sees it.
  it("copies nothing beside the workspace when .git changes across two file reads", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    race.steps = [
      {
        call: "lstat",
        path: join(gitDirectory, "index"),
        change: () => swapForLink(gitDirectory, secretRepository(gitDirectory)),
      },
      { call: "close", path: join(gitDirectory, "config"), change: () => swapBack(gitDirectory) },
    ]

    expect(() =>
      inspectTaskWorldWorkspaceGit("/usr/bin/git", workspace, "sha1", () => "inspected"),
    ).toThrowError(expect.objectContaining({ code: "workspace_read_failed", failure: "unstable" }))
    // The read stopped at the index it read through the link, before the swap back.
    expect(race.steps.map((step) => step.call)).toEqual(["close"])
    expect(readdirSync(join(workspace, "..")).sort()).toEqual(["secret", "workspace"])
  })
})

describe("inspection Git directory", () => {
  it("holds Goppi's config, the copied data and the borrowed objects, and nothing else", () => {
    const { workspace, gitDirectory } = workspaceRepository()
    mkdirSync(join(gitDirectory, "hooks"), { recursive: true })
    writeFileSync(join(gitDirectory, "hooks/post-index-change"), "#!/bin/sh\n", { mode: 0o700 })
    mkdirSync(join(gitDirectory, "info"), { recursive: true })
    writeFileSync(join(gitDirectory, "info/attributes"), "* filter=planted\n")
    writeFileSync(join(gitDirectory, "commondir"), `${gitDirectory}\n`)
    const metadata = readTaskWorldGitMetadata(workspace)

    const inspection = createTaskWorldInspectionGitDirectory(metadata, "sha1")
    try {
      const directory = inspection.gitDirectory
      expect(inspection.workspaceConfig).toBe(join(directory, "workspace-config"))
      expect(dirname(directory)).toBe(dirname(workspace))
      expect(basename(directory)).toMatch(
        /^\.[0-9a-f]{16}\.[1-9][0-9]*\.[0-9a-f-]{36}\.git-inspect\.tmp$/u,
      )
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(listing(directory)).toEqual([
        "HEAD",
        "config",
        "index",
        "objects",
        "objects/info",
        "objects/info/alternates",
        "refs",
        "refs/heads",
        "refs/heads/main",
        "workspace-config",
      ])
      expect(readFileSync(join(directory, "config"), "utf8")).toBe(
        "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
      )
      expect(readFileSync(join(directory, "objects/info/alternates"), "utf8")).toBe(
        `"${gitDirectory}/objects"\n`,
      )
      expect(readFileSync(inspection.workspaceConfig)).toEqual(
        readFileSync(join(gitDirectory, "config")),
      )
      expect(git(directory, ["rev-parse", "HEAD^{tree}"], directory)).toBe(
        git(workspace, ["rev-parse", "HEAD^{tree}"]),
      )
      expect(git(directory, ["rev-parse", "--is-bare-repository"], directory)).toBe("true")
      for (const other of [workspace, dirname(workspace), join(tmpdir(), basename(directory))])
        expect(() => removeTaskWorldInspectionGitDirectory(workspace, other)).toThrow(
          "TASK_WORLD_GIT_INSPECTION_PATH_INVALID",
        )
      expect(existsSync(workspace)).toBe(true)
    } finally {
      removeTaskWorldInspectionGitDirectory(workspace, inspection.gitDirectory)
    }
    expect(existsSync(inspection.gitDirectory)).toBe(false)
  })

  it("writes a SHA-256 repository's format and refuses a ref outside refs", () => {
    const { workspace } = workspaceRepository()
    const metadata = readTaskWorldGitMetadata(workspace)
    const inspection = createTaskWorldInspectionGitDirectory(metadata, "sha256")
    try {
      expect(readFileSync(join(inspection.gitDirectory, "config"), "utf8")).toBe(
        "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n",
      )
    } finally {
      removeTaskWorldInspectionGitDirectory(workspace, inspection.gitDirectory)
    }
    for (const path of ["hooks/post-index-change", "refs/../config", "refs//main"])
      expect(() =>
        createTaskWorldInspectionGitDirectory(
          { ...metadata, refs: [{ path, bytes: Buffer.from("x\n") }] },
          "sha1",
        ),
      ).toThrow("TASK_WORLD_GIT_REF_PATH_INVALID")
    expect(readdirSync(dirname(workspace))).toEqual(["workspace"])
  })

  // Git reads an alternates line in C quotes as that path (odb.c parse_alternates), so any path works.
  it("borrows the objects of a workspace whose path holds a line feed, a quote or a backslash", () => {
    const { workspace } = workspaceRepository('work\nspace "quoted" \\ root')
    const metadata = readTaskWorldGitMetadata(workspace)
    const inspection = createTaskWorldInspectionGitDirectory(metadata, "sha1")
    try {
      expect(readFileSync(join(inspection.gitDirectory, "objects/info/alternates"), "utf8")).toBe(
        `"${metadata.objects.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\012")}"\n`,
      )
      const directory = inspection.gitDirectory
      expect(git(directory, ["rev-parse", "HEAD^{tree}"], directory)).toBe(
        git(workspace, ["rev-parse", "HEAD^{tree}"]),
      )
    } finally {
      removeTaskWorldInspectionGitDirectory(workspace, inspection.gitDirectory)
    }
  })
})

/** A directory beside the workspace's root holding a private key the workspace must not reach. */
function secretDirectory(git: string): string {
  const secret = join(git, "../../secret/keys")
  mkdirSync(secret, { recursive: true })
  writeFileSync(join(secret, "id_ed25519"), "SECRET-PRIVATE-KEY\n")
  return secret
}

/**
 * Another repository whose index and config hold what a source repository's might, a credential
 * included, with one file directly under its refs, so a read through the link reaches a file before
 * any directory.
 */
function secretRepository(git: string): string {
  const repository = join(git, "../../secret/source")
  mkdirSync(repository, { recursive: true })
  execFileSync("git", ["-C", repository, "init", "-q"], { env: environment })
  rmSync(join(repository, ".git/refs"), { recursive: true })
  mkdirSync(join(repository, ".git/refs"))
  writeFileSync(join(repository, ".git/refs/SECRET"), "SECRET-REF\n")
  writeFileSync(join(repository, ".git/index"), "SECRET-INDEX\n")
  appendFileSync(
    join(repository, ".git/config"),
    '[remote "origin"]\n\turl = https://SECRET@x.invalid\n',
  )
  return join(repository, ".git")
}

function replaceWithLink(path: string, target: string): void {
  rmSync(path)
  symlinkSync(target, path)
}

/** Moves `path` aside to `<path>-real` and puts a link to `target` in its place. */
function swapForLink(path: string, target: string): void {
  renameSync(path, `${path}-real`)
  symlinkSync(target, path)
}

/** Puts back what `swapForLink` moved aside. */
function swapBack(path: string): void {
  rmSync(path)
  renameSync(`${path}-real`, path)
}

function listing(directory: string): readonly string[] {
  const entries: string[] = []
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name)
      entries.push(relative(directory, child))
      if (lstatSync(child).isDirectory()) walk(child)
    }
  }
  walk(directory)
  return entries
}

function git(cwd: string, args: readonly string[], gitDirectory?: string): string {
  return execFileSync(
    "git",
    gitDirectory === undefined ? ["-C", cwd, ...args] : [`--git-dir=${gitDirectory}`, ...args],
    { cwd, encoding: "utf8", env: environment },
  ).trim()
}
