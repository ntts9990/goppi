import type { Stats } from "node:fs"
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const ownershipOverrides = new Map<string, number>()

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  const overrideUid = (path: unknown, stats: Stats): Stats => {
    const uid = typeof path === "string" ? ownershipOverrides.get(path) : undefined
    if (uid === undefined) return stats
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid })
  }
  return {
    ...actual,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0], options?: never) =>
      overrideUid(path, actual.lstatSync(path, options) as Stats)) as typeof actual.lstatSync,
    statSync: ((path: Parameters<typeof actual.statSync>[0], options?: never) =>
      overrideUid(path, actual.statSync(path, options) as Stats)) as typeof actual.statSync,
  }
})

import { findInstalledEosa } from "../../src/runtime/installed-eosa.js"

let root: string
beforeEach(async () => {
  ownershipOverrides.clear()
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-eosa-owner-")))
  await mkdir(join(root, "home"))
  await mkdir(join(root, "project"))
  await mkdir(join(root, "bin"))
  await writeFile(join(root, "bin", "eosa"), "#!/bin/sh\necho eosa 0.0.7\n")
  await chmod(join(root, "bin", "eosa"), 0o755)
})
afterEach(async () => {
  ownershipOverrides.clear()
  await rm(root, { recursive: true, force: true })
})

describe("findInstalledEosa ownership checks", () => {
  it("refuses an eosa binary owned by another user", () => {
    const executable = join(root, "bin", "eosa")
    const otherUid = (process.getuid?.() ?? 1000) + 12_345
    ownershipOverrides.set(executable, otherUid)
    expect(
      findInstalledEosa({
        path: join(root, "bin"),
        home: join(root, "home"),
        workingDirectory: join(root, "project"),
        accountHome: join(root, "home"),
      }),
    ).toEqual({ kind: "not_trusted", path: executable })
  })

  it("refuses an eosa inside a directory owned by another user", () => {
    const otherUid = (process.getuid?.() ?? 1000) + 12_345
    ownershipOverrides.set(join(root, "bin"), otherUid)
    expect(
      findInstalledEosa({
        path: join(root, "bin"),
        home: join(root, "home"),
        workingDirectory: join(root, "project"),
        accountHome: join(root, "home"),
      }),
    ).toEqual({ kind: "not_trusted", path: join(root, "bin", "eosa") })
  })
})
