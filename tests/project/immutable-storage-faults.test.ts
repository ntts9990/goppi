import { type FileHandle, lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  writeImmutableProjectBatch,
  writeImmutableProjectText,
} from "../../src/project/immutable-artifacts.js"
import * as filesystem from "../../src/project/private-filesystem.js"

const roots: string[] = []
async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-storage-fault-")))
  roots.push(root)
  return root
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("durable immutable storage failures", () => {
  it("retains an exact batch prefix after a later publication fault and completes on retry", async () => {
    const root = await project()
    const entries = [
      { path: ".goppi/objects/a.txt", content: "first" },
      { path: ".goppi/objects/b.txt", content: "second" },
    ]
    const actualPublish = filesystem.publishPrivateFileNoReplace
    const publication = vi
      .spyOn(filesystem, "publishPrivateFileNoReplace")
      .mockImplementation(async (options) => {
        if (options.target.endsWith("/b.txt")) throw new Error("later-publication-fault")
        return actualPublish(options)
      })
    await expect(writeImmutableProjectBatch(root, entries)).rejects.toMatchObject({
      code: "ATOMIC_WRITE_FAILED",
    })
    const first = join(root, ".goppi/objects/a.txt")
    const inode = (await lstat(first)).ino
    expect(await readFile(first, "utf8")).toBe("first")
    await expect(lstat(join(root, ".goppi/objects/b.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    publication.mockRestore()
    await writeImmutableProjectBatch(root, entries)
    expect((await lstat(first)).ino).toBe(inode)
    expect(await readFile(join(root, ".goppi/objects/b.txt"), "utf8")).toBe("second")
  })

  it("syncs namespace edges before publication, including retry after an interrupted sync", async () => {
    const root = await project()
    const actualSync = filesystem.syncDirectory
    const events: string[] = []
    let fail = true
    vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
      events.push(`sync:${path}`)
      if (fail && path === root) throw new Error("private-sync-canary")
      await actualSync(path)
    })
    const actualPublish = filesystem.publishPrivateFileNoReplace
    vi.spyOn(filesystem, "publishPrivateFileNoReplace").mockImplementation(async (options) => {
      events.push(`publish:${options.target}`)
      return actualPublish(options)
    })
    await expect(
      writeImmutableProjectText(root, ".goppi/objects/value.txt", "value"),
    ).rejects.toMatchObject({ code: "ATOMIC_WRITE_FAILED" })
    expect(events.filter((event) => event.startsWith("publish:"))).toEqual([])
    expect((await lstat(join(root, ".goppi"))).isDirectory()).toBe(true)
    fail = false
    events.length = 0
    await writeImmutableProjectText(root, ".goppi/objects/value.txt", "value")
    const ignoreFile = events.indexOf(`publish:${join(root, ".goppi/.gitignore")}`)
    const value = events.indexOf(`publish:${join(root, ".goppi/objects/value.txt")}`)
    expect(ignoreFile).toBeGreaterThan(events.indexOf(`sync:${root}`))
    expect(value).toBeGreaterThan(ignoreFile)
    expect(events.slice(0, value)).toContain(`sync:${join(root, ".goppi")}`)
    expect(events).toContain(`sync:${join(root, ".goppi/objects")}`)
  })

  it("propagates a file fsync failure without publishing the target", async () => {
    const root = await project()
    const probe = await open(join(root, "probe"), "wx", 0o600)
    const prototype = Object.getPrototypeOf(probe) as FileHandle
    const actualSync = prototype.sync
    await probe.close()
    vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
      if ((await this.stat()).isFile()) throw new Error("file-sync-canary")
      return actualSync.call(this)
    })
    await expect(
      writeImmutableProjectText(root, ".goppi/objects/value.txt", "value"),
    ).rejects.toMatchObject({ code: "ATOMIC_WRITE_FAILED" })
    await expect(lstat(join(root, ".goppi/objects/value.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("reports failure after linking while preserving a valid target for exact retry", async () => {
    const root = await project()
    const actualPublish = filesystem.publishPrivateFileNoReplace
    const publication = vi
      .spyOn(filesystem, "publishPrivateFileNoReplace")
      .mockImplementation(async (options) =>
        actualPublish({
          ...options,
          afterTargetLink: () => {
            if (options.target.endsWith("/value.txt")) throw new Error("post-link-canary")
          },
        }),
      )
    await expect(
      writeImmutableProjectText(root, ".goppi/objects/value.txt", "value"),
    ).rejects.toMatchObject({ code: "ATOMIC_WRITE_FAILED" })
    const target = join(root, ".goppi/objects/value.txt")
    const original = await lstat(target)
    expect(original.nlink).toBe(1)
    expect(await readFile(target, "utf8")).toBe("value")
    publication.mockRestore()
    await writeImmutableProjectText(root, ".goppi/objects/value.txt", "value")
    expect((await lstat(target)).ino).toBe(original.ino)
  })
})
