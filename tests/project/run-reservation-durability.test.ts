import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, vi } from "vitest"

import { reserveRunDirectory } from "../../src/project/artifacts.js"
import * as filesystem from "../../src/project/private-filesystem.js"

it("synchronizes a run reservation's parent on creation and an interrupted retry", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-reservation-sync-")))
  const runsRoot = join(root, "runs")
  const digest = `sha256:${"b".repeat(64)}`
  const actualSync = filesystem.syncDirectory
  let fail = true
  let attempts = 0
  const sync = vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
    if (path === runsRoot) {
      attempts += 1
      if (fail) throw new Error("reservation parent sync fault")
    }
    await actualSync(path)
  })
  try {
    await expect(reserveRunDirectory(runsRoot, digest)).rejects.toMatchObject({
      code: "ATOMIC_WRITE_FAILED",
    })
    const reservation = join(runsRoot, digest.slice(7))
    const original = await lstat(reservation)
    await expect(reserveRunDirectory(runsRoot, digest)).rejects.toMatchObject({
      code: "ATOMIC_WRITE_FAILED",
    })
    fail = false
    await expect(reserveRunDirectory(runsRoot, digest)).rejects.toMatchObject({
      code: "RUN_ALREADY_RESERVED",
    })
    expect(attempts).toBe(3)
    expect((await lstat(reservation)).ino).toBe(original.ino)
  } finally {
    sync.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it("requires an existing parent without recreating it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-reservation-parent-")))
  const runsRoot = join(root, "runs")
  const digest = `sha256:${"c".repeat(64)}`
  try {
    await expect(
      reserveRunDirectory(runsRoot, digest, { parent: "require_existing" }),
    ).rejects.toBeDefined()
    await expect(lstat(runsRoot)).rejects.toMatchObject({ code: "ENOENT" })

    await mkdir(runsRoot, { mode: 0o700 })
    await expect(
      reserveRunDirectory(runsRoot, digest, { parent: "require_existing" }),
    ).resolves.toBe(join(runsRoot, digest.slice(7)))
    await expect(
      reserveRunDirectory(runsRoot, digest, { parent: "require_existing" }),
    ).rejects.toMatchObject({ code: "RUN_ALREADY_RESERVED" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
