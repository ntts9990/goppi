import { execFileSync } from "node:child_process"
import type { FileHandle } from "node:fs/promises"
import { mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import {
  FileReadLimitError,
  readFileAtMost,
  readStableRegularFile,
} from "../../src/project/file-descriptors.js"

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
    await expect(
      readStableRegularFile(path, 64n, {
        afterRead: async () => {
          await writeFile(path, "change")
          await utimes(path, original.atime, original.mtime)
        },
      }),
    ).rejects.toMatchObject({ code: "STABLE_FILE_CHANGED" })
  })
})

async function file(name: string, content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-stable-file-"))
  roots.push(root)
  const path = join(root, name)
  await writeFile(path, content)
  return path
}
