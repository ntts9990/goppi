import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProjectError } from "../../src/project/errors.js"
import { placeNativeExecutable } from "../../src/runtime/native-cache.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { isNoSpace, saysNoSpace, warnOfFullPlace } from "../../src/runtime/native-full-place.js"
import { inspectNativeExecutable } from "../../src/runtime/native-material.js"
import {
  locateNativeRunRoot,
  NativeRunDirectoryError,
} from "../../src/runtime/native-run-directory.js"
import { shortTemporaryDirectory } from "../support/native-temporary-root.js"

/** What the search for the place of a run throws in place of its result. */
const search = vi.hoisted(() => ({ refusal: undefined as Error | undefined }))
vi.mock("../../src/runtime/native-run-directory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runtime/native-run-directory.js")>()
  return {
    ...actual,
    locateNativeRunRoot: async (...input: Parameters<typeof actual.locateNativeRunRoot>) => {
      if (search.refusal !== undefined) throw search.refusal
      return actual.locateNativeRunRoot(...input)
    },
  }
})
/** The code of the error for a write below a directory of this name, or none. */
const disk = vi.hoisted(() => ({ full: "", code: "ENOSPC" }))
vi.mock("../../src/project/private-filesystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/private-filesystem.js")>()
  return {
    ...actual,
    openExclusiveFile: async (path: string) => {
      const handle = await actual.openExclusiveFile(path)
      if (disk.full !== "" && path.startsWith(disk.full))
        handle.writeFile = async () => {
          throw Object.assign(new Error(disk.code), { code: disk.code })
        }
      return handle
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  disk.full = ""
  search.refusal = undefined
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function place(): Promise<string> {
  const root = await shortTemporaryDirectory()
  roots.push(root)
  return root
}

describe("a place without free space", () => {
  it.each(["ENOSPC", "EDQUOT"])("is known by %s, also as a cause", (code) => {
    const cause = Object.assign(new Error(code), { code })
    expect(isNoSpace(cause)).toBe(true)
    expect(isNoSpace(new ProjectError("PATH_INVALID", { artifact: "x" }, { cause }))).toBe(true)
    expect(isNoSpace(Object.assign(new Error("EACCES"), { code: "EACCES" }))).toBe(false)
  })

  it("is known from what a program wrote", () => {
    expect(saysNoSpace("Error: ENOSPC: no space left on device, write")).toBe(true)
    expect(saysNoSpace("cp: error writing 'x': No space left on device")).toBe(true)
    expect(saysNoSpace("write: Disk quota exceeded")).toBe(true)
    expect(saysNoSpace("too many file watchers\ncp: No space left on device")).toBe(true)
    const watchers = "Error: ENOSPC: System limit for number of file watchers reached, watch '/x'"
    const others = [watchers, `${watchers}\n  code: 'ENOSPC',\n  syscall: 'watch'`]
    others.push("inotify_add_watch(/x) failed: No space left on device")
    for (const other of [null, "", "ENOENT", "no space in the answer", ...others])
      expect(saysNoSpace(other)).toBe(false)
  })

  it("is named when no directory can hold a run", async () => {
    const [project, base] = [await mkdtemp(join(tmpdir(), "goppi-full-")), await place()]
    roots.push(project)
    disk.full = base
    const refused = await locateNativeRunRoot(project, [base]).catch((cause: unknown) => cause)
    expect(refused).toBeInstanceOf(NativeRunDirectoryError)
    expect((refused as NativeRunDirectoryError).context?.remediation).toContain(
      `There is no free space in ${base}.`,
    )
    disk.full = ""
    await expect(locateNativeRunRoot(project, [base])).resolves.toContain(base)
  })

  it("is named once on standard error", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined)
    try {
      for (const directory of ["/a", "/a", "/b"])
        warnOfFullPlace(directory, `${directory} is full.`)
      expect(warn.mock.calls.map(([message]) => String(message).split(" ")[0])).toEqual([
        "/a",
        "/b",
      ])
      expect(warn.mock.calls[0]?.[0]).toContain("If the place is full, make space there.")
      expect(warn.mock.calls[0]?.[0]).toContain("The path must be short.")
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    ["Goppi cannot write in the project", undefined, "STORAGE_FAILED"],
    ["no place can hold the run", ["/full-1", "/full-2"], "RUN_DIRECTORY_UNAVAILABLE"],
  ])("is named by the executor when %s", async (_name, places, code) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-full-")))
    roots.push(root)
    search.refusal =
      places === undefined
        ? Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
        : new NativeRunDirectoryError([], places)
    const executor = createLocalNativeExecutor({
      projectRoot: root,
      snapshotValidator: async () => ({ sourcePath: root }),
    })
    const digest = `sha256:${"0".repeat(64)}`
    const { contentDigest } = await inspectNativeExecutable(process.execPath)
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined)
    try {
      const result = await executor.execute({
        schema: "goppi.native_process_request.v1",
        attempt_id: "attempt",
        operation: "runner",
        profile_identity_digest: digest,
        executable: { path: process.execPath, content_digest: contentDigest },
        argv: ["-e", "0"],
        harness_snapshot: {
          source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
          source_digest: digest,
        },
        working_directory_relative: ".",
        stdin: { content: "", max_bytes: 1024 },
        environment: {},
        private_environment_names: [],
        limits: {
          workload_timeout_ms: 10_000,
          termination_grace_ms: 20,
          stdout_bytes: 1024,
          stderr_bytes: 1024,
        },
      })
      expect(result).toMatchObject({ kind: "unavailable", code })
      const said = warn.mock.calls.map(([message]) => String(message))
      expect(said.length).toBe(places?.length ?? 1)
      for (const [at, place] of (places ?? [join(root, ".goppi")]).entries())
        expect(said[at]).toContain(`${place}: no free space.`)
    } finally {
      warn.mockRestore()
    }
  })

  it("is not named when the place has another fault", async () => {
    const project = await mkdtemp(join(tmpdir(), "goppi-full-"))
    roots.push(project)
    const refused = locateNativeRunRoot(project, [join(project, "absent")])
    await expect(refused).rejects.toMatchObject({ context: undefined })
  })

  it("is named when no directory can hold the copy of the executable", async () => {
    const [project, base] = [await mkdtemp(join(tmpdir(), "goppi-full-")), await place()]
    roots.push(project)
    disk.full = base
    await expect(
      placeNativeExecutable(project, {} as Parameters<typeof placeNativeExecutable>[1], [base]),
    ).rejects.toMatchObject({
      context: { remediation: expect.stringContaining(`no free space in ${base}.`) },
    })
  })
})
