import { execFileSync } from "node:child_process"
import type { FileHandle } from "node:fs/promises"
import {
  chmod,
  chown,
  link,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, describe, expect, it, vi } from "vitest"

import {
  FileReadLimitError,
  readFileAtMost,
  readStableRegularFile,
} from "../../src/project/file-descriptors.js"
import { laterFileTime } from "../support/file-time.js"

const pauses = vi.hoisted(() => [] as (number | undefined)[])
const onPause = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }))
const onOpen = vi.hoisted(() => ({ run: undefined as ((handle: FileHandle) => void) | undefined }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      onOpen.run?.(handle)
      return handle
    },
  }
})

// Every pause still takes its time; the list shows those that have ended, by the time asked for.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>()
  return {
    ...actual,
    setTimeout: (async (...args: Parameters<typeof actual.setTimeout>) => {
      const pending = actual.setTimeout(...args)
      onPause.run?.()
      const value = await pending
      pauses.push(args[0])
      return value
    }) as typeof actual.setTimeout,
  }
})

const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function growingHandle(initial: Buffer, appended: Buffer = Buffer.alloc(0)) {
  let source = initial
  let reads = 0
  const requested: number[] = []
  const handle = {
    async read(buffer: Buffer, offset: number, length: number, position: number | null) {
      requested.push(length)
      const start = position ?? 0
      const available = Math.max(0, source.length - start)
      const bytesRead = Math.min(length, available, reads === 0 ? initial.length : available)
      source.copy(buffer, offset, start, start + bytesRead)
      reads += 1
      if (reads === 1) source = Buffer.concat([source, appended])
      return { bytesRead, buffer }
    },
  } as unknown as FileHandle
  return { handle, requested }
}

describe("readFileAtMost", () => {
  it("supports an exact zero-byte limit and refuses its first evidence byte", async () => {
    await expect(readFileAtMost(growingHandle(Buffer.alloc(0)).handle, 0)).resolves.toEqual(
      Buffer.alloc(0),
    )
    await expect(readFileAtMost(growingHandle(Buffer.from("x")).handle, 0)).rejects.toBeInstanceOf(
      FileReadLimitError,
    )
  })

  it("returns exact-limit bytes and rejects a limit-plus-one file", async () => {
    await expect(readFileAtMost(growingHandle(Buffer.from("abcd")).handle, 4)).resolves.toEqual(
      Buffer.from("abcd"),
    )
    await expect(
      readFileAtMost(growingHandle(Buffer.from("abcde")).handle, 4),
    ).rejects.toMatchObject({ code: "FILE_READ_LIMIT" })
  })

  it("counts UTF-8 bytes rather than JavaScript characters", async () => {
    const bytes = Buffer.from("한😀", "utf8")
    expect(bytes).toHaveLength(7)
    await expect(readFileAtMost(growingHandle(bytes).handle, 6)).rejects.toBeInstanceOf(
      FileReadLimitError,
    )
  })

  it("observes growth through the single evidence byte after the initial read", async () => {
    const { handle } = growingHandle(Buffer.from("abcd"), Buffer.from("e"))
    await expect(readFileAtMost(handle, 4)).rejects.toBeInstanceOf(FileReadLimitError)
  })

  it("keeps each allocation bounded while reading a large allowance", async () => {
    const { handle, requested } = growingHandle(Buffer.alloc(128 * 1024, 0x61))
    await expect(readFileAtMost(handle, 128 * 1024)).resolves.toHaveLength(128 * 1024)
    expect(Math.max(...requested)).toBeLessThanOrEqual(64 * 1024)
  })
})

describe("readStableRegularFile", () => {
  it("reads a whole regular file up to its limit", async () => {
    const path = await file("stable", "abcd")
    await expect(readStableRegularFile(path, 4n)).resolves.toEqual(Buffer.from("abcd"))
    await expect(readStableRegularFile(path, 3n)).rejects.toMatchObject({
      code: "STABLE_FILE_INVALID",
    })
  })

  it("aborts a pending retry delay after a hard-link change and closes the file", async () => {
    const path = await file("interrupted", "abcd")
    const controller = new AbortController()
    const completedDelays = pauses.length
    let reads = 0
    let opened: FileHandle | undefined
    onOpen.run = (handle) => {
      opened = handle
    }
    onPause.run = () => controller.abort()
    try {
      await expect(
        readStableRegularFile(path, 4n, {
          signal: controller.signal,
          afterRead: async () => {
            reads += 1
            if (reads !== 1) return
            await laterFileTime(dirname(path))
            await link(path, `${path}.linked`)
          },
        }),
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(pauses).toHaveLength(completedDelays)
      expect(reads).toBe(1)
      expect(opened?.fd).toBe(-1)
    } finally {
      onPause.run = undefined
      onOpen.run = undefined
    }
  })

  it("refuses a link and a FIFO without following or waiting", async () => {
    const path = await file("target", "x")
    const linked = join(path, "..", "linked")
    await symlink(path, linked)
    await expect(readStableRegularFile(linked, 64n)).rejects.toMatchObject({ code: "ELOOP" })
    const fifo = join(path, "..", "fifo")
    execFileSync("mkfifo", [fifo])
    await expect(readStableRegularFile(fifo, 64n)).rejects.toMatchObject({
      code: "STABLE_FILE_INVALID",
    })
  })

  it("refuses a file whose modification time or path changed while it was read", async () => {
    const touched = await file("touched", "abcd")
    await expect(
      readStableRegularFile(touched, 64n, {
        afterRead: () => utimes(touched, new Date(1_000_000), new Date(1_000_000)),
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
    const replaced = await file("replaced", "abcd")
    const replacement = await file("replacement", "abcd")
    await expect(
      readStableRegularFile(replaced, 64n, { afterRead: () => rename(replacement, replaced) }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
  })

  it("detects a same-size rewrite even when the modification time is restored", async () => {
    const path = await file("restored-time", "before")
    const original = await stat(path)
    await laterFileTime(dirname(path))
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: async () => {
          await writeFile(path, "change")
          await utimes(path, original.atime, original.mtime)
        },
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
  })

  it.each([
    ["attached", (path: string) => link(path, `${path}.linked`)],
    [
      "attached and removed",
      async (path: string) => {
        await link(path, `${path}.linked`)
        await unlink(`${path}.linked`)
      },
    ],
    ["removed", (path: string) => unlink(`${path}.earlier`)],
  ])("reads the file again when a hard link is %s while it is read", async (_label, relink) => {
    const path = await file("package.js", "abcd")
    await link(path, `${path}.earlier`)
    await laterFileTime(dirname(path))
    let reads = 0
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: () => (reads++ === 0 ? relink(path) : undefined),
      }),
    ).resolves.toEqual(Buffer.from("abcd"))
    expect(reads).toBe(2)
  })

  it("refuses content that one read saw and a later read did not, with all times restored", async () => {
    const path = await file("restored-content", "before")
    const original = await stat(path)
    const rewrite = async (content: string) => {
      await writeFile(path, content)
      await utimes(path, original.atime, original.mtime)
    }
    await rewrite("change")
    await laterFileTime(dirname(path))
    let reads = 0
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: () => (reads++ === 0 ? rewrite("before") : undefined),
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
    expect(reads).toBe(2)
  })

  it("accepts the same content again only when every read saw it and all times are restored", async () => {
    // Nothing a file shows separates this from a hard link that was added and removed.
    const path = await file("same-content", "before")
    const time = new Date(1_000_000)
    await utimes(path, time, time)
    await laterFileTime(dirname(path))
    let reads = 0
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: async () => {
          if (reads++ > 0) return
          await writeFile(path, "change")
          await writeFile(path, "before")
          await utimes(path, time, time)
        },
      }),
    ).resolves.toEqual(Buffer.from("before"))
    expect(reads).toBe(2)
  })

  // An access control list, an extended attribute and a file flag need a tool of one platform. They
  // leave the same trace as these changes: a new change time, and nothing else that a stat shows.
  it.each([
    ["setting the mode it already has", (path: string) => chmod(path, 0o644)],
    [
      "a mode that was changed and set back",
      async (path: string) => {
        await chmod(path, 0o777)
        await chmod(path, 0o644)
      },
    ],
    [
      "a name that was changed and set back",
      async (path: string) => {
        await rename(path, `${path}.renamed`)
        await rename(`${path}.renamed`, path)
      },
    ],
  ])(
    "accepts %s, because only the change time shows it, as with a hard link",
    async (_label, change) => {
      const path = await file("change-time-only", "abcd")
      await chmod(path, 0o644)
      await laterFileTime(dirname(path))
      let reads = 0
      await expect(
        readStableRegularFile(path, 64n, {
          afterRead: () => (reads++ === 0 ? change(path) : undefined),
        }),
      ).resolves.toEqual(Buffer.from("abcd"))
      expect(reads).toBe(2)
    },
  )

  // Only a user in a second group can change a file's group without being root.
  it.skipIf(new Set(process.getgroups?.()).size < 2)(
    "refuses a changed owner group together with a new hard link",
    async () => {
      const path = await file("changed-group", "abcd")
      const { uid, gid } = await stat(path)
      const other = process.getgroups?.().find((group) => group !== gid)
      if (other === undefined) throw new Error("the user has no second group")
      let reads = 0
      await expect(
        readStableRegularFile(path, 64n, {
          afterRead: async () => {
            if (reads++ > 0) return
            await link(path, `${path}.linked`)
            await chown(path, uid, other)
          },
        }),
      ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
      expect(reads).toBe(1)
    },
  )

  it.each([
    ["mode", (path: string) => chmod(path, 0o755)],
    [
      "modification time, although the content is the same again",
      async (path: string) => {
        await writeFile(path, "change")
        await writeFile(path, "before")
      },
    ],
    ["path", (path: string) => unlink(path)],
  ])("refuses a changed %s together with a new hard link", async (_label, change) => {
    const path = await file("changed", "before")
    await chmod(path, 0o644)
    await laterFileTime(dirname(path))
    let reads = 0
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: async () => {
          if (reads++ > 0) return
          await link(path, `${path}.linked`)
          await change(path)
        },
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
    expect(reads).toBe(1)
  })

  it("refuses a file that changes during every read, after a limited number of reads", async () => {
    const path = await file("busy", "abcd")
    let reads = 0
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: async () => {
          await laterFileTime(dirname(path))
          await link(path, `${path}.${reads++}`)
        },
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
    expect(reads).toBe(10)
  })

  it("pauses longer before each further read, about a second in all", async () => {
    // Without the pauses, a busy `pnpm install` uses up every read at once. This looks at the pauses
    // asked for, not at the time they took, so a busy computer does not change the result.
    const path = await file("paused", "abcd")
    await laterFileTime(dirname(path))
    pauses.length = 0
    const pausesAtRead: number[] = []
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: () => {
          pausesAtRead.push(pauses.length)
          return link(path, `${path}.${pausesAtRead.length}`)
        },
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
    // One pause has ended before every read but the first.
    expect(pausesAtRead).toEqual(pausesAtRead.map((_, index) => index))
    const asked = pauses.map(Number)
    expect(asked).toHaveLength(pausesAtRead.length - 1)
    for (const [index, ms] of asked.entries()) expect(ms).toBeGreaterThan(asked[index - 1] ?? 0)
    expect(asked.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(1_000)
  })
})

async function file(name: string, content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-stable-file-"))
  roots.push(root)
  const path = join(root, name)
  await writeFile(path, content)
  return path
}
