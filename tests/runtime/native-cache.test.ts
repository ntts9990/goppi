import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  assertNativeRunPlaces,
  cacheNativeExecutable,
  nativeExecutableBases,
  placeNativeExecutable,
  reuseNativeExecutable,
} from "../../src/runtime/native-cache.js"
import {
  calculateNativeExecutableClosureDigest,
  type NativeExecutableMaterial,
  readNativeExecutable,
} from "../../src/runtime/native-material.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { shortTemporaryDirectory } from "../support/native-temporary-root.js"

const CONTENT = "#!/bin/sh\nprintf cached\n"

function sha256(content: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`
}

async function fixture() {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-cache-"))
  const source = join(root, "source")
  await writeFile(source, CONTENT, { mode: 0o700 })
  const digest = sha256(CONTENT)
  const material = await readNativeExecutable({
    executable: { path: source, content_digest: digest },
  })
  return { root, source, digest, name: "source", material }
}

/** The executable with one pinned library, so that its snapshot holds two files. */
async function withLibrary(root: string, material: NativeExecutableMaterial) {
  const bytes = Buffer.from("library")
  const sourcePath = join(root, "pinned.dylib")
  await writeFile(sourcePath, bytes)
  const libraries = [
    { path: "lib/pinned.dylib", sourcePath, sizeBytes: bytes.byteLength, digest: sha256(bytes) },
  ]
  const digest = calculateNativeExecutableClosureDigest(material.file.digest, libraries)
  return { digest, material: { ...material, contentDigest: digest, libraries } }
}

describe("private executable snapshot cache", () => {
  it("publishes one exact snapshot under concurrent callers and reuses its inode", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      // When
      const paths = await Promise.all(
        Array.from({ length: 8 }, () => cacheNativeExecutable(root, { digest, name, material })),
      )
      // Then
      expect(new Set(paths).size).toBe(1)
      const path = paths[0]
      if (path === undefined) throw new Error("cache path missing")
      const before = await lstat(path)
      expect(before.nlink).toBe(1)
      expect(before.mode & 0o777).toBe(0o500)
      expect(await readFile(path, "utf8")).toBe(CONTENT)
      const again = await cacheNativeExecutable(root, { digest, name, material })
      expect((await lstat(again)).ino).toBe(before.ino)
      // Nothing but the one snapshot is left where the callers wrote.
      expect(await readdir(dirname(dirname(dirname(path))))).toEqual(["0"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("keeps one snapshot per requested name of the same bytes", async () => {
    // Given: one multi-call executable requested as two commands
    const { root, digest, material } = await fixture()
    try {
      // When
      const echo = await cacheNativeExecutable(root, { digest, name: "echo", material })
      const cat = await cacheNativeExecutable(root, { digest, name: "cat", material })
      // Then
      expect(basename(echo)).toBe("echo")
      expect(basename(cat)).toBe("cat")
      const [echoStats, catStats] = await Promise.all([lstat(echo), lstat(cat)])
      expect(echoStats.ino).not.toBe(catStats.ino)
      expect([echoStats.nlink, catStats.nlink]).toEqual([1, 1])
      expect(await cacheNativeExecutable(root, { digest, name: "echo", material })).toBe(echo)
      expect(await cacheNativeExecutable(root, { digest, name: "cat", material })).toBe(cat)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each(["0", "new-00000000-0000-4000-8000-000000000000", "bin", "lib"])(
    "keeps a snapshot named %s apart from the cache's own names",
    async (name) => {
      // Given
      const { root, digest, material } = await fixture()
      try {
        // When
        const path = await cacheNativeExecutable(root, { digest, name, material })
        // Then
        expect(basename(path)).toBe(name)
        expect(await readFile(path, "utf8")).toBe(CONTENT)
        expect(await readdir(dirname(path))).toEqual([name])
        expect(await cacheNativeExecutable(root, { digest, name, material })).toBe(path)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it("accepts a name of NAME_MAX UTF-8 bytes", async () => {
    // Given: 85 three-byte characters are 255 bytes
    const { root, digest, material } = await fixture()
    const name = "가".repeat(85)
    try {
      // When
      const path = await cacheNativeExecutable(root, { digest, name, material })
      // Then
      expect(basename(path)).toBe(name)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    ["empty", ""],
    ["dot", "."],
    ["dot-dot", ".."],
    ["two components", "bin/echo"],
    ["a slash", "/"],
    ["NUL-terminated", "echo\0"],
    ["256 bytes", "x".repeat(256)],
    ["258 UTF-8 bytes in 86 characters", "가".repeat(86)],
    ["a lone surrogate", "\uD800"],
  ])("refuses a snapshot name that is %s before writing anything", async (_label, name) => {
    // Given
    const { root, digest, material } = await fixture()
    try {
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      })
      await expect(readdir(root)).resolves.toEqual(["source"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("refuses a directory that other users can use", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      await chmod(root, 0o755)
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toThrow(
        "NATIVE_USER_ROOT_INVALID",
      )
      await expect(readdir(root)).resolves.toEqual(["source"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("rejects modified cache bytes and does not replace them", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      await chmod(path, 0o700)
      await writeFile(path, "#!/bin/sh\nprintf forged\n")
      await chmod(path, 0o500)
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject({
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
      expect(await readFile(path, "utf8")).toBe("#!/bin/sh\nprintf forged\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    ["the same size", "#!/bin/sh\nprintf forged\n"],
    ["fewer bytes", "#!/bin/sh\n"],
    ["more bytes", "#!/bin/sh\nprintf cached\nprintf more\n"],
  ])(
    "refuses a source that changed to %s before the copy, and can publish the original later",
    async (_label, changed) => {
      // Given: the source changes between the first check and the copy
      const { root, source, digest, name, material } = await fixture()
      const original = await readFile(source)
      try {
        await writeFile(source, changed)
        // When
        await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject(
          {
            code: "EXECUTABLE_IDENTITY_MISMATCH",
          },
        )
        // Then: no part of a copy stays
        const [entry] = (await readdir(root)).filter((entryName) => entryName !== "source")
        if (entry === undefined) throw new Error("cache entry missing")
        expect(await readdir(join(root, entry))).toEqual([])
        await writeFile(source, original)
        const path = await cacheNativeExecutable(root, { digest, name, material })
        expect(await readFile(path)).toEqual(original)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it("rejects a hardlinked cached executable instead of reusing it", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      await link(path, join(root, "alias"))
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject({
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("writes a snapshot again after the system removed its file", async () => {
    // Given: a temporary directory loses files that nothing used for some days
    const { root, digest, name, material } = await fixture()
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      await rm(path)
      // When
      const again = await cacheNativeExecutable(root, { digest, name, material })
      // Then
      expect(again).toBe(path)
      expect(await readFile(again, "utf8")).toBe(CONTENT)
      expect((await lstat(again)).mode & 0o777).toBe(0o500)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("uses a new copy while a snapshot that lost a file still holds another", async () => {
    // Given: a snapshot of two files, of which the system removed the executable only
    const { root, name, material: executable } = await fixture()
    const { digest, material } = await withLibrary(root, executable)
    try {
      const first = await cacheNativeExecutable(root, { digest, name, material })
      const kept = join(dirname(dirname(first)), "lib/pinned.dylib")
      await rm(first)
      // When
      const second = await cacheNativeExecutable(root, { digest, name, material })
      // Then: the files that are left are not removed and not completed in place
      expect(second).not.toBe(first)
      expect(basename(dirname(dirname(second)))).toBe("1")
      expect(await readFile(second, "utf8")).toBe(CONTENT)
      expect(await readFile(join(dirname(dirname(second)), "lib/pinned.dylib"), "utf8")).toBe(
        "library",
      )
      expect(await readFile(kept, "utf8")).toBe("library")
      await expect(lstat(first)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await cacheNativeExecutable(root, { digest, name, material })).toBe(second)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("rejects a modified library of a snapshot", async () => {
    // Given
    const { root, name, material: executable } = await fixture()
    const { digest, material } = await withLibrary(root, executable)
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      const library = join(dirname(dirname(path)), "lib/pinned.dylib")
      await chmod(library, 0o700)
      await writeFile(library, "changed")
      await chmod(library, 0o500)
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject({
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")(
    "rejects a cached executable replaced by a FIFO without waiting for a writer",
    async () => {
      const { root, source, digest, name, material } = await fixture()
      try {
        const path = await cacheNativeExecutable(root, { digest, name, material })
        await rm(path)
        execFileSync("mkfifo", ["-m", "500", path])
        const cacheModule = new URL("../../src/runtime/native-cache.ts", import.meta.url).href
        const materialModule = new URL("../../src/runtime/native-material.ts", import.meta.url).href
        const code = `const {cacheNativeExecutable}=await import(${JSON.stringify(cacheModule)});const {readNativeExecutable}=await import(${JSON.stringify(materialModule)});const material=await readNativeExecutable({executable:{path:${JSON.stringify(source)},content_digest:${JSON.stringify(digest)}}});try{await cacheNativeExecutable(${JSON.stringify(root)},{digest:${JSON.stringify(digest)},name:${JSON.stringify(name)},material});process.stdout.write("accepted")}catch(error){process.stdout.write(error.code??"rejected")}`
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", code],
          { timeout: 5000, killSignal: "SIGKILL" },
        )
        expect(stdout).toBe("EXECUTABLE_IDENTITY_MISMATCH")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    10_000,
  )
  it("converges across competing OS processes without replacing a published snapshot", async () => {
    // Given
    const { root, source, digest, name } = await fixture()
    const cacheModule = new URL("../../src/runtime/native-cache.ts", import.meta.url).href
    const materialModule = new URL("../../src/runtime/native-material.ts", import.meta.url).href
    const code = `const {cacheNativeExecutable}=await import(${JSON.stringify(cacheModule)});const {readNativeExecutable}=await import(${JSON.stringify(materialModule)});const material=await readNativeExecutable({executable:{path:${JSON.stringify(source)},content_digest:${JSON.stringify(digest)}}});process.stdout.write(await cacheNativeExecutable(${JSON.stringify(root)},{digest:${JSON.stringify(digest)},name:${JSON.stringify(name)},material}));`
    const exec = promisify(execFile)
    try {
      // When
      const processes = await Promise.all(
        Array.from({ length: 2 }, () =>
          exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code]),
        ),
      )
      // Then
      expect(new Set(processes.map((result) => result.stdout)).size).toBe(1)
      const path = processes[0]?.stdout
      if (path === undefined) throw new Error("cache result missing")
      expect((await lstat(path)).nlink).toBe(1)
      expect(basename(dirname(dirname(path)))).toBe("0")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("place of the executable copies", () => {
  const directoryName = `goppi-${process.geteuid?.()}-executables`
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock("node:fs/promises")
    vi.resetModules()
  })
  async function places() {
    const source = await fixture()
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-places-"))
    const [project, first, second] = ["project", "first", "second"].map((name) => join(root, name))
    if (project === undefined || first === undefined || second === undefined) throw new Error()
    for (const directory of [project, first, second]) await mkdir(directory)
    return {
      project,
      first,
      second,
      input: { digest: source.digest, name: source.name, material: source.material },
      remove: async () => {
        for (const path of [source.root, root]) await rm(path, { recursive: true, force: true })
      },
    }
  }

  it.each(["source", "snapshot", "both"] as const)(
    "refuses a same-size rewrite of %s even with restored timestamps on reuse",
    async (changed) => {
      const { project, first, second, input, remove } = await places()
      try {
        const source = input.material.file.sourcePath
        const target = await placeNativeExecutable(project, input, [first])
        const request = { executable: { path: source, content_digest: input.digest } }
        const reuse = () =>
          reuseNativeExecutable(project, request, undefined, false, [first, second])
        for (const path of [source, target]) await utimes(path, 2_100_000_000, 2_000_000_000)
        await expect(reuse()).resolves.toEqual({ executable: target, material: input.material })
        for (const path of [source, target]) {
          if (
            (path === source && changed === "snapshot") ||
            (path === target && changed === "source")
          )
            continue
          // The successful read can itself advance atime. Restore the original times first.
          await utimes(path, 2_100_000_000, 2_000_000_000)
          const before = await lstat(path, { bigint: true })
          await chmod(path, 0o700)
          await writeFile(path, CONTENT.replace("cached", "forged"))
          await chmod(path, Number(before.mode & 0o777n))
          await utimes(path, 2_100_000_000, 2_000_000_000)
          expect(await lstat(path, { bigint: true })).toMatchObject({
            ino: before.ino,
            size: before.size,
            atimeNs: before.atimeNs,
            mtimeNs: before.mtimeNs,
          })
        }
        const snapshotBytes = await readFile(target)
        // Even when the two files agree, the digest must still match the sealed request.
        await expect(reuse()).rejects.toMatchObject({ code: "EXECUTABLE_IDENTITY_MISMATCH" })
        expect(await readFile(target)).toEqual(snapshotBytes)
        expect(await readdir(second)).toEqual([])
      } finally {
        await remove()
      }
    },
  )

  it("preserves source errors even when no snapshot base can be examined", async () => {
    const { project, input, remove } = await places()
    try {
      const path = input.material.file.sourcePath
      const request = { executable: { path, content_digest: input.digest } }
      const reuse = () => reuseNativeExecutable(project, request, undefined, false, [])
      await expect(reuse()).rejects.toMatchObject({ name: "NativeRunDirectoryError" })
      await writeFile(path, CONTENT.replace("cached", "forged"))
      await expect(reuse()).rejects.toMatchObject({ code: "EXECUTABLE_IDENTITY_MISMATCH" })
      await rm(path)
      await expect(reuse()).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await remove()
    }
  })

  it("propagates a missing source without trying another snapshot base", async () => {
    const { project, first, second, input, remove } = await places()
    try {
      const path = input.material.file.sourcePath
      const target = await placeNativeExecutable(project, input, [first])
      const request = { executable: { path, content_digest: input.digest } }
      await rm(path)
      await expect(
        reuseNativeExecutable(project, request, undefined, false, [first, second]),
      ).rejects.toMatchObject({ code: "ENOENT", path })
      expect(await readFile(target, "utf8")).toBe(CONTENT)
      expect(await readdir(second)).toEqual([])
    } finally {
      await remove()
    }
  })

  it.each<readonly [string, (source: string, target: string) => Promise<void>]>([
    ["a non-executable source", (source) => chmod(source, 0o600)],
    ["a writable snapshot", (_, target) => chmod(target, 0o700)],
    ["a hard link", (source, target) => link(target, `${source}.other`)],
    [
      "a snapshot symlink",
      async (source, target) => {
        await rm(target)
        await symlink(source, target)
      },
    ],
    [
      "a dangling symlink",
      async (source, target) => {
        await rm(target)
        await symlink(`${source}.missing`, target)
      },
    ],
  ])("refuses %s when checking a repeated launch", async (_label, change) => {
    const { project, first, second, input, remove } = await places()
    try {
      const path = input.material.file.sourcePath
      const target = await placeNativeExecutable(project, input, [first])
      const request = { executable: { path, content_digest: input.digest } }
      await change(path, target)
      await expect(
        reuseNativeExecutable(project, request, undefined, false, [first, second]),
      ).rejects.toMatchObject({ code: "EXECUTABLE_IDENTITY_MISMATCH" })
      expect(await readdir(second)).toEqual([])
    } finally {
      await remove()
    }
  })

  it.each(["source", "snapshot"] as const)(
    "refuses replacement of the %s path while both files are open",
    async (replace) => {
      const { project, first, input, remove } = await places()
      try {
        const source = input.material.file.sourcePath
        const target = await placeNativeExecutable(project, input, [first])
        const path = replace === "source" ? source : target
        let replaced = false
        vi.resetModules()
        vi.doMock("node:fs/promises", async (importOriginal) => {
          const actual = await importOriginal<typeof import("node:fs/promises")>()
          return {
            ...actual,
            open: async (...args: Parameters<typeof actual.open>) => {
              const handle = await actual.open(...args)
              if (!replaced && String(args[0]) === source) {
                replaced = true
                await actual.rename(path, `${path}.original`)
                await actual.writeFile(path, CONTENT.replace("cached", "forged"), { mode: 0o500 })
              }
              return handle
            },
          }
        })
        const { reuseNativeExecutable: reuse } = await import("../../src/runtime/native-cache.js")
        const request = { executable: { path: source, content_digest: input.digest } }
        await expect(reuse(project, request, undefined, false, [first])).rejects.toMatchObject({
          code: "EXECUTABLE_IDENTITY_MISMATCH",
        })
        expect(replaced).toBe(true)
      } finally {
        await remove()
      }
    },
  )

  it("checks the current size limit and leaves a missing snapshot for normal publication", async () => {
    const { project, first, input, remove } = await places()
    try {
      const target = await placeNativeExecutable(project, input, [first])
      const request = {
        executable: { path: input.material.file.sourcePath, content_digest: input.digest },
      }
      const reuse = (limit: number) =>
        reuseNativeExecutable(project, request, limit, false, [first])
      await expect(reuse(CONTENT.length)).resolves.toMatchObject({ executable: target })
      await expect(reuse(CONTENT.length - 1)).rejects.toMatchObject({
        code: "EXECUTABLE_TOO_LARGE",
      })
      await rm(target)
      await expect(reuse(CONTENT.length)).resolves.toBeUndefined()
      expect(await placeNativeExecutable(project, input, [first])).toBe(target)
    } finally {
      await remove()
    }
  })

  it("is the caller's TMPDIR, then the temporary directory that a restart keeps, then /tmp", () => {
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, undefined)
    expect(nativeExecutableBases()).toEqual(["/var/tmp", "/tmp"])
    vi.stubEnv("TMPDIR", "/chosen")
    expect(nativeExecutableBases()).toEqual(["/chosen", "/var/tmp", "/tmp"])
  })

  it("is the first base, by a path of any length, and leaves only the copy there", async () => {
    const { project, first, second, input, remove } = await places()
    try {
      const long = join(first, "a".repeat(200))
      await mkdir(long)
      const path = await placeNativeExecutable(project, input, [long, second])
      expect(path.startsWith(join(long, directoryName, "/"))).toBe(true)
      expect(await readFile(path, "utf8")).toBe(CONTENT)
      expect(await readdir(join(long, directoryName))).toHaveLength(1)
      expect((await lstat(join(long, directoryName))).mode & 0o777).toBe(0o700)
      expect(await readdir(second)).toEqual([])
    } finally {
      await remove()
    }
  })

  it.each<readonly [string, (first: string, project: string) => Promise<string>]>([
    ["is missing", async (first) => join(first, "missing")],
    ["is the project", async (_first, project) => project],
    [
      "leads into the project",
      async (first, project) => {
        await mkdir(join(project, "tmp"))
        await symlink(join(project, "tmp"), join(first, "link"))
        return join(first, "link")
      },
    ],
    [
      "has a link in the place of the copies",
      async (first) => {
        await mkdir(join(first, "elsewhere"), { mode: 0o700 })
        await symlink(join(first, "elsewhere"), join(first, directoryName))
        return first
      },
    ],
    [
      "has a directory that other users can use in the place of the copies",
      async (first) => {
        await mkdir(join(first, directoryName))
        await chmod(join(first, directoryName), 0o755)
        return first
      },
    ],
  ])("is the next base when one %s", async (_label, prepare) => {
    const { project, first, second, input, remove } = await places()
    try {
      const base = await prepare(first, project)
      const path = await placeNativeExecutable(project, input, [base, second])
      expect(path.startsWith(join(second, directoryName, "/"))).toBe(true)
      await expect(placeNativeExecutable(project, input, [base])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
      })
    } finally {
      await remove()
    }
  })

  it.each([
    ["in the base", "node_modules", () => "."],
    ["beside the copies", "package.json", () => directoryName],
    ["beside one copy", "node_modules", (copy: string) => dirname(dirname(copy))],
    ["in the copy", "package.json", (copy: string) => dirname(copy)],
  ])("is the next base when a process would read modules %s", async (_label, name, place) => {
    // Given: the copy is there and complete
    const { project, first, second, input, remove } = await places()
    try {
      const copy = await placeNativeExecutable(project, input, [first])
      const planted = join(resolve(first, place(dirname(copy))), name)
      await mkdir(planted)
      // When / Then
      await expect(placeNativeExecutable(project, input, [first])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
        context: { remediation: expect.stringContaining(planted) },
      })
      const other = await placeNativeExecutable(project, input, [first, second])
      expect(other.startsWith(join(second, directoryName, "/"))).toBe(true)
      await rm(planted, { recursive: true })
      expect(await placeNativeExecutable(project, input, [first])).toBe(copy)
    } finally {
      await remove()
    }
  })

  /** Loads the module with one file operation that fails with `code` below `first`. */
  async function failing(operation: "access" | "rename", code: string, first: string) {
    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      const original = actual[operation] as (...args: unknown[]) => Promise<void>
      return {
        ...actual,
        [operation]: async (...args: unknown[]) => {
          if (String(args[0]).startsWith(first)) throw Object.assign(new Error(code), { code })
          return original(...args)
        },
      }
    })
    return import("../../src/runtime/native-cache.js")
  }

  it("is the next base when one does not permit execution, and copies nothing to that one", async () => {
    // Given: access(2) answers so for a file system that is mounted noexec
    const { project, first, second, input, remove } = await places()
    try {
      const { placeNativeExecutable: place } = await failing("access", "EACCES", first)
      // When / Then
      expect((await place(project, input, [first, second])).startsWith(second)).toBe(true)
      expect(await readdir(join(first, directoryName))).toEqual([])
      await expect(place(project, input, [first])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
      })
    } finally {
      await remove()
    }
  })

  it("is the next base when one is full, and a part of a copy is not left as a copy", async () => {
    // Given
    const { project, first, second, input, remove } = await places()
    try {
      const { placeNativeExecutable: place } = await failing("rename", "ENOSPC", first)
      // When / Then
      expect((await place(project, input, [first, second])).startsWith(second)).toBe(true)
      const [key] = await readdir(join(first, directoryName))
      expect(await readdir(join(first, directoryName, key ?? ""))).toEqual([])
    } finally {
      await remove()
    }
  })

  it("is the next base when one refuses the bytes of a copy", async () => {
    // Given: write(2) fails in the first base only
    const { project, first, second, input, remove } = await places()
    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
          const handle = await actual.open(...args)
          if (String(args[0]).startsWith(first))
            handle.appendFile = async () => {
              throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
            }
          return handle
        },
      }
    })
    try {
      const { placeNativeExecutable: place } = await import("../../src/runtime/native-cache.js")
      // When / Then
      expect((await place(project, input, [first, second])).startsWith(second)).toBe(true)
    } finally {
      await remove()
    }
  })

  it.each<readonly [string, (source: string) => Promise<void>]>([
    ["is gone", (source) => rm(source)],
    [
      "became a directory",
      async (source) => {
        await rm(source)
        await mkdir(source)
      },
    ],
  ])("is not the cause when the source %s before the copy", async (_label, change) => {
    // Given: the source changes between the first check and the copy
    const { project, first, second, input, remove } = await places()
    try {
      await change(input.material.file.sourcePath)
      // When / Then
      await expect(placeNativeExecutable(project, input, [first, second])).rejects.toMatchObject({
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
      expect(await readdir(second)).toEqual([])
    } finally {
      await remove()
    }
  })

  it("is a directory that cannot be listed for a copy that can hold grading code", async () => {
    const { project, first, input, remove } = await places()
    const root = join(first, directoryName)
    try {
      const shared = await placeNativeExecutable(project, input, [first])
      const path = await placeNativeExecutable(project, { ...input, unlisted: true }, [first])
      expect(path.startsWith(join(root, "verifiers", "/"))).toBe(true)
      expect(path).not.toBe(shared)
      expect(await readFile(path, "utf8")).toBe(CONTENT)
      expect((await lstat(join(root, "verifiers"))).mode & 0o777).toBe(0o300)
      expect(await placeNativeExecutable(project, { ...input, unlisted: true }, [first])).toBe(path)
    } finally {
      await chmod(join(root, "verifiers"), 0o700).catch(() => undefined)
      await remove()
    }
  })

  it("is checked without a copy before a command uses up a grant", async () => {
    const { project, first, second, remove } = await places()
    const runBase = await shortTemporaryDirectory()
    vi.stubEnv("TMPDIR", runBase)
    try {
      await expect(assertNativeRunPlaces(project, [first])).resolves.toBeUndefined()
      expect(await readdir(join(first, directoryName))).toEqual([])
      await expect(assertNativeRunPlaces(project, [project])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
      })
      const { assertNativeRunPlaces: check } = await failing("access", "EACCES", first)
      await expect(check(project, [first])).rejects.toMatchObject({
        code: "RUN_DIRECTORY_UNAVAILABLE",
      })
      await expect(check(project, [first, second])).resolves.toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      await rm(runBase, { recursive: true, force: true })
      await remove()
    }
  })

  it("is not avoided when its copy was changed", async () => {
    const { project, first, second, input, remove } = await places()
    try {
      const path = await placeNativeExecutable(project, input, [first, second])
      await chmod(path, 0o700)
      await writeFile(path, "changed")
      await chmod(path, 0o500)
      await expect(placeNativeExecutable(project, input, [first, second])).rejects.toMatchObject({
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
      expect(await readdir(second)).toEqual([])
    } finally {
      await remove()
    }
  })
})
