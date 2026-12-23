import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it, vi } from "vitest"

const openRace = vi.hoisted(() => ({
  path: undefined as string | undefined,
  sawNonblockingOpen: false,
}))
const shortRead = vi.hoisted(() => ({ path: undefined as string | undefined }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const { execFileSync: execFileSyncForRace } = await import("node:child_process")
  const { constants } = await import("node:fs")
  const open: typeof actual.open = async (path, flags, mode) => {
    if (openRace.path !== undefined && String(path) === openRace.path) {
      const target = openRace.path
      openRace.path = undefined
      if (typeof flags !== "number" || (flags & constants.O_NONBLOCK) === 0) {
        throw Object.assign(new Error("blocking executable open refused by test"), {
          code: "BLOCKING_OPEN_REFUSED_BY_TEST",
        })
      }
      openRace.sawNonblockingOpen = true
      await actual.unlink(target)
      execFileSyncForRace("mkfifo", ["-m", "700", target])
    }
    const handle = await actual.open(path, flags, mode)
    if (shortRead.path === undefined || String(path) !== shortRead.path) return handle
    shortRead.path = undefined
    let firstRead = true
    return new Proxy(handle, {
      get(target, property) {
        if (property === "read")
          return async (
            buffer: Buffer,
            offset: number,
            length: number,
            position: number | null,
          ) => {
            if (firstRead) {
              firstRead = false
              return target.read(buffer, offset, Math.floor(length / 2), position)
            }
            return { bytesRead: 0, buffer }
          }
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }
  return { ...actual, default: { ...actual, open }, open }
})

import {
  type DirectoryProtection,
  inspectNativeExecutable,
  readNativeExecutable,
  readProtectedSystemDirectories,
  resolvesThroughProtectedDirectories,
} from "../../src/runtime/native-material.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

async function probe(path: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/native-material-reader.ts", import.meta.url)),
    [path],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, OMX_ROOT: undefined, OMX_STATE_ROOT: undefined },
    },
  )
  const exited = once(child, "exit")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error("native material reader startup timed out")),
        5000,
      )
      child.on("message", (message: { kind: string }) => {
        if (message.kind === "ready") {
          clearTimeout(timeout)
          timeout = setTimeout(() => resolve({ status: "hung" }), 1500)
        } else if (message.kind === "result") resolve(message)
      })
      child.once("error", reject)
      child.once("exit", () => reject(new Error("native material reader exited without result")))
    })
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
}

describe("native executable material", () => {
  it("reads one ordinary executable identity and describes the file for a copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-material-"))
    const path = join(root, "executable")
    const bytes = Buffer.from("#!/bin/sh\nprintf ordinary\\n\n")
    try {
      await writeFile(path, bytes, { mode: 0o700 })
      await chmod(path, 0o700)
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`

      const identity = await inspectNativeExecutable(path)
      const material = await readNativeExecutable({
        executable: { path, content_digest: digest },
      })

      const canonicalPath = await realpath(path)
      expect(identity).toEqual({ realPath: canonicalPath, contentDigest: digest })
      expect(material.executionSource).toBe("private_content_snapshot")
      expect(material.file).toEqual({
        sourcePath: canonicalPath,
        digest,
        sizeBytes: bytes.byteLength,
      })
      expect(await readFile(path)).toEqual(bytes)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses a larger executable by its size, unless the caller allows that size", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-material-limit-"))
    const path = join(root, "executable")
    const size = 256 * 1024 * 1024 + 1
    try {
      await writeFile(path, "#!/bin/sh\n", { mode: 0o700 })
      await chmod(path, 0o700)
      await truncate(path, size)

      await expect(inspectNativeExecutable(path)).rejects.toMatchObject({
        code: "EXECUTABLE_TOO_LARGE",
        message:
          "The file executable has 268435457 bytes. Goppi runs an executable of at most 268435456 bytes here.",
      })
      const { contentDigest } = await inspectNativeExecutable(path, size)
      const executable = { path, content_digest: contentDigest }
      expect((await readNativeExecutable({ executable }, size)).file.sizeBytes).toBe(size)
      await expect(readNativeExecutable({ executable }, size - 1)).rejects.toMatchObject({
        code: "EXECUTABLE_TOO_LARGE",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(["inspect", "read"] as const)(
    "refuses a short descriptor read during %s",
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-native-material-short-read-"))
      const path = join(root, "executable")
      const bytes = Buffer.from("#!/bin/sh\nprintf short-read\\n\n")
      try {
        await writeFile(path, bytes, { mode: 0o700 })
        await chmod(path, 0o700)
        shortRead.path = await realpath(path)
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`

        const capture =
          operation === "inspect"
            ? inspectNativeExecutable(path)
            : readNativeExecutable({ executable: { path, content_digest: digest } })
        await expect(capture).rejects.toMatchObject({
          code: "EXECUTABLE_IDENTITY_MISMATCH",
        })
      } finally {
        shortRead.path = undefined
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === "win32")(
    "refuses a preexisting executable FIFO without waiting for a writer",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-native-material-fifo-"))
      const path = join(root, "executable")
      try {
        execFileSync("mkfifo", ["-m", "700", path])
        const before = await lstat(path)

        expect(await probe(path)).toMatchObject({
          status: "rejected",
          code: "EXECUTABLE_IDENTITY_MISMATCH",
        })
        const after = await lstat(path)
        expect(after.isFIFO()).toBe(true)
        expect(after.ino).toBe(before.ino)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === "win32")(
    "refuses an executable exchanged for a FIFO immediately before open",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-native-material-swap-"))
      const path = join(root, "executable")
      try {
        await writeFile(path, "#!/bin/sh\n", { mode: 0o700 })
        await chmod(path, 0o700)
        openRace.path = await realpath(path)
        openRace.sawNonblockingOpen = false

        await expect(inspectNativeExecutable(path)).rejects.toMatchObject({
          code: "EXECUTABLE_IDENTITY_MISMATCH",
        })
        expect(openRace.sawNonblockingOpen).toBe(true)
        expect((await lstat(path)).isFIFO()).toBe(true)
      } finally {
        openRace.path = undefined
        await unlink(path).catch(() => undefined)
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})

// A temporary tree stands in for the system volume: protected/ and via/protected/ are protected,
// as /System and /usr/bin are, and their ancestors, such as via/ for /usr, may only be passed
// through. The real system directories are covered on macOS below.
async function resolutionTree() {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-resolution-"))
  const protectedRoot = join(root, "protected")
  const protectedRoots = [protectedRoot, join(root, "via", "protected")]
  for (const directory of ["protected/bin", "protected/lib", "via/protected/bin", "outside"])
    await mkdir(join(root, directory), { recursive: true })
  const tool = join(protectedRoot, "lib", "tool")
  for (const file of [tool, join(root, "loose"), join(root, "outside", "tool")])
    await writeFile(file, "#!/bin/sh\n", { mode: 0o700 })
  const protection: DirectoryProtection = (directory) => {
    if (protectedRoots.some((protectedPath) => isWithin(directory, protectedPath)))
      return "protected"
    return protectedRoots.some((protectedPath) => protectedPath.startsWith(`${directory}/`))
      ? "ancestor"
      : "unprotected"
  }
  return { root, protectedRoot, tool, protection }
}
function isWithin(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`)
}
type ResolutionTree = Awaited<ReturnType<typeof resolutionTree>>
type Resolution = Readonly<{ requested: string; realPath?: string }>

async function linkChain(tree: ResolutionTree, links: number): Promise<Resolution> {
  for (let index = 1; index <= links; index += 1)
    await symlink(
      index === links ? "../lib/tool" : `chain-${index + 1}`,
      join(tree.protectedRoot, "bin", `chain-${index}`),
    )
  return { requested: join(tree.protectedRoot, "bin", "chain-1") }
}

describe("exec resolution through protected directories", () => {
  it.each<readonly [string, boolean, (tree: ResolutionTree) => Promise<Resolution>]>([
    ["a file in a protected directory", true, async (tree) => ({ requested: tree.tool })],
    [
      "a relative link",
      true,
      async (tree) => {
        await symlink("../lib/tool", join(tree.protectedRoot, "bin", "relative"))
        return { requested: join(tree.protectedRoot, "bin", "relative") }
      },
    ],
    [
      "an absolute link, resolved again from /",
      true,
      async (tree) => {
        await symlink(tree.tool, join(tree.protectedRoot, "bin", "absolute"))
        return { requested: join(tree.protectedRoot, "bin", "absolute") }
      },
    ],
    [
      "a link reached through an ancestor into another protected directory",
      true,
      async (tree) => {
        await symlink(
          "../../../protected/lib/tool",
          join(tree.root, "via", "protected", "bin", "tool"),
        )
        return { requested: join(tree.root, "via", "protected", "bin", "tool") }
      },
    ],
    [
      "a .. that stays protected",
      true,
      async (tree) => ({ requested: `${tree.protectedRoot}/bin/../lib/tool` }),
    ],
    ["32 links, MAXSYMLINKS", true, (tree) => linkChain(tree, 32)],
    ["a 33rd link", false, (tree) => linkChain(tree, 33)],
    [
      "a link in a directory on the way",
      false,
      async (tree) => {
        await symlink(tree.tool, join(tree.root, "link"))
        return { requested: join(tree.root, "link") }
      },
    ],
    [
      "a file in a directory on the way",
      false,
      async (tree) => ({ requested: join(tree.root, "loose"), realPath: join(tree.root, "loose") }),
    ],
    [
      "a .. back out of an unprotected directory",
      false,
      async (tree) => ({ requested: `${tree.root}/outside/../protected/lib/tool` }),
    ],
    [
      "a .. out of the protected tree",
      false,
      async (tree) => ({
        requested: `${tree.protectedRoot}/../outside/tool`,
        realPath: join(tree.root, "outside", "tool"),
      }),
    ],
    ["a trailing slash", false, async (tree) => ({ requested: `${tree.tool}/` })],
    ["a trailing dot", false, async (tree) => ({ requested: `${tree.tool}/.` })],
    [
      "another file than the one read",
      false,
      async (tree) => ({
        requested: tree.tool,
        realPath: join(tree.protectedRoot, "lib", "other"),
      }),
    ],
  ])("resolves %s: %s", async (_case, expected, resolution) => {
    // Given
    const tree = await resolutionTree()
    try {
      const { requested, realPath = tree.tool } = await resolution(tree)
      // When / Then
      expect(await resolvesThroughProtectedDirectories(requested, realPath, tree.protection)).toBe(
        expected,
      )
    } finally {
      await rm(tree.root, { recursive: true, force: true })
    }
  })
  // Linux symlink(2) refuses an empty link with ENOENT; macOS creates it and resolves it to nothing.
  it.skipIf(process.platform !== "darwin")("resolves an empty link to nothing", async () => {
    // Given
    const tree = await resolutionTree()
    try {
      await symlink("", join(tree.protectedRoot, "lib", "empty"))
      // When / Then
      expect(
        await resolvesThroughProtectedDirectories(
          join(tree.protectedRoot, "lib", "empty", "tool"),
          tree.tool,
          tree.protection,
        ),
      ).toBe(false)
    } finally {
      await rm(tree.root, { recursive: true, force: true })
    }
  })
})

describe("protected system directories", () => {
  // A firmlinks file names each tree as realpath(3) spells it. /usr/sbin has that spelling on macOS
  // and on Linux alike, so it stands in for a firmlinked tree; macOS's own file is read below.
  it("leaves the volume mount points and every firmlinked tree out of the system roots", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-firmlinks-"))
    try {
      const firmlinks = join(root, "firmlinks")
      await writeFile(
        firmlinks,
        "/usr/sbin\tusr/sbin\n/goppi-absent-firmlink\tgoppi-absent-firmlink\n",
      )
      // When
      const protection = await readProtectedSystemDirectories(firmlinks)
      // Then
      const expected = {
        "/bin": "protected",
        "/usr/bin": "protected",
        "/usr/binx": "unprotected",
        "/usr/sbin": "unprotected",
        "/usr/sbin/tools": "unprotected",
        "/System": "protected",
        "/System/Library/Frameworks": "protected",
        "/Systemx": "unprotected",
        "/System/Volumes": "unprotected",
        "/System/Volumes/Data/usr/local/bin": "unprotected",
        "/System/VolumesX": "protected",
        "/usr": "ancestor",
        "/usr/local/bin": "unprotected",
      }
      expect(
        Object.fromEntries(
          Object.keys(expected).map((directory) => [directory, protection(directory)]),
        ),
      ).toEqual(expected)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    ["a missing file", undefined],
    ["an empty file", ""],
    ["a line without a tab", "/System/Library/Speech System/Library/Speech\n"],
    ["a relative system path", "System/Library/Speech\tSystem/Library/Speech\n"],
    ["an absolute Data volume path", "/System/Library/Speech\t/System/Library/Speech\n"],
    // Trees that realpath(3) spells otherwise, or that do not exist inside a protected root.
    ["a tree with a trailing slash", "/System/Library/Speech/\tSystem/Library/Speech\n"],
    ["a tree with a double slash", "/System//Library/Speech\tSystem/Library/Speech\n"],
    ["a tree with a dot segment", "/System/./Library/Speech\tSystem/Library/Speech\n"],
    ["a tree with a trailing space", "/System/Library/Speech \tSystem/Library/Speech\n"],
    ["an existing tree with a trailing slash", "/usr/sbin/\tusr/sbin\n"],
    ["an existing tree with a double slash", "/usr//sbin\tusr/sbin\n"],
    ["an existing tree with a dot segment", "/usr/./sbin\tusr/sbin\n"],
  ])("protects nothing when the firmlinks file is %s", async (_case, content) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-firmlinks-"))
    try {
      const firmlinks = join(root, "firmlinks")
      if (content !== undefined) await writeFile(firmlinks, content)
      // When
      const protection = await readProtectedSystemDirectories(firmlinks)
      // Then
      expect(["/bin", "/usr", "/usr/bin", "/System/Library/Frameworks"].map(protection)).toEqual([
        "unprotected",
        "unprotected",
        "unprotected",
        "unprotected",
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  // On Linux /system/library/speech is another, absent path outside the roots, so it is skipped.
  it.skipIf(process.platform !== "darwin")(
    "protects nothing when a tree is written in another letter case, as APFS still resolves it",
    async () => {
      // Given
      const root = await mkdtemp(join(tmpdir(), "goppi-native-firmlinks-"))
      try {
        const firmlinks = join(root, "firmlinks")
        await writeFile(firmlinks, "/system/library/speech\tSystem/Library/Speech\n")
        // When
        const protection = await readProtectedSystemDirectories(firmlinks)
        // Then
        expect(protection("/bin")).toBe("unprotected")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it.skipIf(process.platform !== "darwin")(
    "reads this Mac's firmlinks, leaving its Data volume trees out",
    async () => {
      // When
      const protection = await readProtectedSystemDirectories("/usr/share/firmlinks")
      // Then
      expect(
        [
          "/bin",
          "/usr",
          "/usr/bin",
          "/System/Library/Frameworks",
          "/System/Library/Caches",
          "/System/Library/Speech",
        ].map(protection),
      ).toEqual(["protected", "ancestor", "protected", "protected", "unprotected", "unprotected"])
    },
  )
})

// Only macOS runs a protected system command in place; these are macOS system files.
describe.skipIf(process.platform !== "darwin")("macOS system commands", () => {
  it.each([
    // An absolute link that stays in /System.
    ["/sbin/mount_hfs", "verified_host_system_path"],
    // A relative link from /usr/bin, past /usr, into a framework through its Resources link.
    ["/usr/bin/qlmanage", "verified_host_system_path"],
    // A link through /System/Cryptexes/App to Safari's cryptex under /System/Volumes/Preboot.
    ["/usr/bin/safaridriver", "private_content_snapshot"],
    // /System/Library/Speech is a firmlink to the Data volume.
    [
      "/System/Library/Speech/Synthesizers/MacinTalk.SpeechSynthesizer/Contents/MacOS/MacinTalk",
      "private_content_snapshot",
    ],
  ])("runs %s as %s", async (path, source) => {
    // Given
    const { contentDigest } = await inspectNativeExecutable(path)
    // When
    const material = await readNativeExecutable({
      executable: { path, content_digest: contentDigest },
    })
    // Then
    expect(material.executionSource).toBe(source)
  })
})
