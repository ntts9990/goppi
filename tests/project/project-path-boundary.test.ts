import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { basename, join, relative } from "node:path"

import { describe, expect, it } from "vitest"

import {
  type PathBoundaryFilesystem,
  type PathBoundaryIdentity,
  pathBoundaryIdentityForProcess,
  processCanModifyDirectoryForIdentity,
  rejectMutableAncestorSymlinks,
  walkProjectPathBoundary,
} from "../../src/project/project-path-boundary.js"

type Kind = "directory" | "file" | "symlink"

type ScriptedNode = Readonly<{
  kind: Kind
  target?: string
  dev?: bigint
  ino?: bigint
  mode?: bigint
  uid?: bigint
  gid?: bigint
}>

const identity: PathBoundaryIdentity = { uid: 1000n, gids: new Set([1000n, 2000n]) }

function nodeStats(path: string, node: ScriptedNode) {
  return {
    dev: node.dev ?? 1n,
    ino: node.ino ?? BigInt(path.length + 1),
    mode: node.mode ?? 0o755n,
    uid: node.uid ?? 0n,
    gid: node.gid ?? 0n,
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => node.kind === "symlink",
  }
}

function scriptedFilesystem(
  entries: Readonly<Record<string, ScriptedNode>>,
  hooks: Readonly<{
    readlink?: (path: string, node: ScriptedNode) => Promise<string>
    lstat?: (
      path: string,
      node: ScriptedNode,
      count: number,
    ) => Promise<ReturnType<typeof nodeStats>>
  }> = {},
): PathBoundaryFilesystem & { visited: string[] } {
  const visited: string[] = []
  const counts = new Map<string, number>()
  return {
    visited,
    async lstat(path) {
      visited.push(path)
      const node = entries[path]
      if (node === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
      const count = (counts.get(path) ?? 0) + 1
      counts.set(path, count)
      return hooks.lstat?.(path, node, count) ?? nodeStats(path, node)
    },
    async readlink(path) {
      const node = entries[path]
      if (node?.kind !== "symlink" || node.target === undefined) {
        throw Object.assign(new Error("invalid link"), { code: "EINVAL" })
      }
      return hooks.readlink?.(path, node) ?? node.target
    },
  }
}

const baseTree = {
  "/": { kind: "directory" },
  "/safe": { kind: "directory" },
  "/tmp": { kind: "directory", mode: 0o777n },
} as const satisfies Readonly<Record<string, ScriptedNode>>

describe("project path component boundary", () => {
  it.each(["/tmp", "/var/tmp"])(
    "gives an OS alias and its physical spelling the same mutable-link verdict: %s",
    async (aliasRoot) => {
      const physicalRoot = await realpath(aliasRoot)
      const holder = await mkdtemp(join(physicalRoot, "goppi-boundary-alias-"))
      try {
        const target = join(holder, "target")
        await mkdir(join(target, "project"), { recursive: true })
        await symlink(target, join(holder, "mutable-link"), "dir")
        const physicalProject = join(holder, "mutable-link", "project")
        const aliasProject = join(aliasRoot, basename(holder), "mutable-link", "project")

        await expect(rejectMutableAncestorSymlinks(physicalProject)).rejects.toMatchObject({
          code: "PATH_SYMLINK_REJECTED",
        })
        if (relative(physicalRoot, aliasRoot) !== "") {
          await expect(rejectMutableAncestorSymlinks(aliasProject)).rejects.toMatchObject({
            code: "PATH_SYMLINK_REJECTED",
          })
        }
        await expect(rejectMutableAncestorSymlinks(join(target, "project"))).resolves.toBe(
          join(target, "project"),
        )
      } finally {
        await rm(holder, { recursive: true, force: true })
      }
    },
  )

  it("walks a nested raw target before applying its following .. component", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": { kind: "symlink", target: "/safe/B/../project", ino: 10n },
      "/safe/B": { kind: "symlink", target: "/tmp/x", ino: 11n },
      "/tmp/project": { kind: "symlink", target: "/safe", ino: 12n },
    })

    await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    expect(fs.visited).toContain("/safe/B")
    expect(fs.visited).toContain("/tmp")
    expect(fs.visited).toContain("/tmp/project")
  })

  it("resumes existing-path inspection when raw target missing depth returns to zero", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": {
        kind: "symlink",
        target: "/tmp/missing/../mutable-link/project",
        ino: 20n,
      },
      "/tmp/mutable-link": { kind: "symlink", target: "/safe", ino: 21n },
    })

    await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    expect(fs.visited).toContain("/tmp/mutable-link")
  })

  it("reprocesses a relative target and the unconsumed suffix after it", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": { kind: "symlink", target: "relative", ino: 22n },
      "/safe/relative": { kind: "directory" },
      "/safe/relative/project": { kind: "directory" },
      "/safe/relative/project/subdir": {
        kind: "symlink",
        target: "/tmp/mutable-link",
        ino: 23n,
      },
      "/tmp/mutable-link": { kind: "symlink", target: "/safe", ino: 24n },
    })

    await expect(
      walkProjectPathBoundary("/safe/A/project/subdir", fs, identity, "/"),
    ).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
    expect(fs.visited).toContain("/safe/relative/project/subdir")
    expect(fs.visited).toContain("/tmp/mutable-link")
  })

  it("restores the existing stack after multiple missing components and .. entries", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": {
        kind: "symlink",
        target: "/tmp/missing-1/missing-2/../../mutable-link/project",
        ino: 25n,
      },
      "/tmp/mutable-link": { kind: "symlink", target: "/safe", ino: 26n },
    })

    await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    expect(fs.visited).toContain("/tmp/mutable-link")
  })

  it("allows only terminal missing suffixes for creation", async () => {
    const fs = scriptedFilesystem(baseTree)
    await expect(walkProjectPathBoundary("/safe/missing/child", fs, identity, "/")).resolves.toBe(
      "/safe/missing/child",
    )
  })

  it("rejects an existing non-directory path component", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/file": { kind: "file" },
    })
    await expect(
      walkProjectPathBoundary("/safe/file/child", fs, identity, "/"),
    ).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
  })

  it.each(["EACCES", "EIO", "ENOTDIR"])(
    "maps a component lstat %s failure to PATH_INVALID with its cause",
    async (code) => {
      const fs = scriptedFilesystem(
        { ...baseTree, "/safe/failure": { kind: "directory" } },
        {
          lstat: async (path, node) => {
            if (path === "/safe/failure") throw Object.assign(new Error(code), { code })
            return nodeStats(path, node)
          },
        },
      )

      const rejected = await walkProjectPathBoundary("/safe/failure", fs, identity, "/").catch(
        (cause: unknown) => cause,
      )
      expect(rejected).toMatchObject({ code: "PATH_INVALID", cause: { code } })
    },
  )

  it("maps an empty raw symlink target to PATH_INVALID", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": { kind: "symlink", target: "", ino: 27n },
    })
    await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
  })

  it.each(["readlink", "verification lstat"] as const)(
    "maps a symlink %s EIO failure to PATH_INVALID with its cause",
    async (phase) => {
      const fs = scriptedFilesystem(
        {
          ...baseTree,
          "/safe/A": { kind: "symlink", target: "/safe", ino: 28n },
        },
        {
          readlink: async (path, node) => {
            if (phase === "readlink") throw Object.assign(new Error("EIO"), { code: "EIO" })
            return node.target ?? path
          },
          lstat: async (path, node, count) => {
            if (phase === "verification lstat" && path === "/safe/A" && count === 2) {
              throw Object.assign(new Error("EIO"), { code: "EIO" })
            }
            return nodeStats(path, node)
          },
        },
      )

      const rejected = await walkProjectPathBoundary("/safe/A", fs, identity, "/").catch(
        (cause: unknown) => cause,
      )
      expect(rejected).toMatchObject({ code: "PATH_INVALID", cause: { code: "EIO" } })
    },
  )

  it("falls back to real uid/gid and retains supplementary groups without effective IDs", () => {
    expect(
      pathBoundaryIdentityForProcess({
        getuid: () => 1001,
        getgid: () => 2001,
        getgroups: () => [3001, 4001],
      }),
    ).toEqual({ uid: 1001n, gids: new Set([2001n, 3001n, 4001n]) })
    expect(
      pathBoundaryIdentityForProcess({
        geteuid: () => 1002,
        getuid: () => 1001,
        getegid: () => 2002,
        getgid: () => 2001,
        getgroups: () => [3002],
      }),
    ).toEqual({ uid: 1002n, gids: new Set([2002n, 3002n]) })
  })

  it("normalizes the caller path once before walking", async () => {
    const fs = scriptedFilesystem({
      ...baseTree,
      "/safe/project": { kind: "directory" },
      "/safe/link": { kind: "symlink", target: "/tmp", ino: 30n },
    })
    await expect(walkProjectPathBoundary("/safe/link/../project", fs, identity, "/")).resolves.toBe(
      "/safe/project",
    )
    expect(fs.visited).not.toContain("/safe/link")
  })

  it.each([
    ["owner wx", { uid: 1000n, gid: 999n, mode: 0o300n }, true],
    ["owner write only", { uid: 1000n, gid: 2000n, mode: 0o200n }, false],
    ["owner execute only", { uid: 1000n, gid: 2000n, mode: 0o100n }, false],
    ["owner class wins over group wx", { uid: 1000n, gid: 2000n, mode: 0o030n }, false],
    ["primary group wx", { uid: 999n, gid: 1000n, mode: 0o030n }, true],
    ["supplementary group wx", { uid: 999n, gid: 2000n, mode: 0o030n }, true],
    ["group write only", { uid: 999n, gid: 2000n, mode: 0o020n }, false],
    ["group execute only", { uid: 999n, gid: 2000n, mode: 0o010n }, false],
    ["group class wins over other wx", { uid: 999n, gid: 2000n, mode: 0o003n }, false],
    ["other wx", { uid: 999n, gid: 999n, mode: 0o003n }, true],
    ["other write only", { uid: 999n, gid: 999n, mode: 0o002n }, false],
    ["other execute only", { uid: 999n, gid: 999n, mode: 0o001n }, false],
  ] as const)("selects exactly one POSIX class: %s", (_label, fields, expected) => {
    expect(
      processCanModifyDirectoryForIdentity(
        nodeStats("/class", { kind: "directory", ...fields }),
        identity,
      ),
    ).toBe(expected)
  })

  it("rejects an active symlink identity loop and a chain beyond the hop limit", async () => {
    const loopFs = scriptedFilesystem({
      ...baseTree,
      "/safe/A": { kind: "symlink", target: "A", dev: 7n, ino: 40n },
    })
    await expect(walkProjectPathBoundary("/safe/A", loopFs, identity, "/")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })

    const chain: Record<string, ScriptedNode> = { ...baseTree }
    for (let index = 0; index <= 40; index += 1) {
      chain[`/safe/L${index}`] = {
        kind: "symlink",
        target: index === 40 ? "/safe" : `/safe/L${index + 1}`,
        ino: BigInt(100 + index),
      }
    }
    const chainFs = scriptedFilesystem(chain)
    await expect(walkProjectPathBoundary("/safe/L0", chainFs, identity, "/")).rejects.toMatchObject(
      { code: "PATH_SYMLINK_REJECTED" },
    )
  })

  it.each(["readlink", "verification"] as const)(
    "rejects an observed symlink that disappears during %s",
    async (phase) => {
      const fs = scriptedFilesystem(
        {
          ...baseTree,
          "/safe/A": { kind: "symlink", target: "/safe", dev: 9n, ino: 50n },
        },
        {
          ...(phase === "readlink"
            ? {
                readlink: async () => {
                  throw Object.assign(new Error("gone"), { code: "ENOENT" })
                },
              }
            : {
                lstat: async (path, node, count) => {
                  if (path === "/safe/A" && count === 2) {
                    throw Object.assign(new Error("gone"), { code: "ENOENT" })
                  }
                  return nodeStats(path, node)
                },
              }),
        },
      )
      await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
        code: "PATH_SYMLINK_REJECTED",
      })
    },
  )

  it.each(["dev", "ino", "type"] as const)(
    "rejects a link whose %s changes between lstat calls",
    async (changed) => {
      const fs = scriptedFilesystem(
        {
          ...baseTree,
          "/safe/A": { kind: "symlink", target: "/safe", dev: 9n, ino: 60n },
        },
        {
          lstat: async (path, node, count) => {
            const stats = nodeStats(path, node)
            if (path !== "/safe/A" || count !== 2) return stats
            if (changed === "dev") return { ...stats, dev: 10n }
            if (changed === "ino") return { ...stats, ino: 61n }
            return { ...stats, isDirectory: () => true, isSymbolicLink: () => false }
          },
        },
      )
      await expect(walkProjectPathBoundary("/safe/A", fs, identity, "/")).rejects.toMatchObject({
        code: "PATH_SYMLINK_REJECTED",
      })
    },
  )
})
