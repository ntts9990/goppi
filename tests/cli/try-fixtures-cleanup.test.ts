import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import { directory, dockerFor, fakeDocker } from "./try-fixtures.js"

let ownedDirectory: string | undefined
let unownedDirectory: string | undefined

afterAll(async () => {
  const removals: Promise<void>[] = []
  if (ownedDirectory !== undefined) {
    removals.push(rm(ownedDirectory, { recursive: true, force: true }))
    removals.push(rm(dockerFor(ownedDirectory), { force: true }))
  }
  if (unownedDirectory !== undefined) {
    removals.push(rm(unownedDirectory, { recursive: true, force: true }))
  }
  const results = await Promise.allSettled(removals)
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  )
  if (failures.length > 0) throw new AggregateError(failures, "cleanup test teardown failed")
})

describe.sequential("try fixture temporary path ownership", () => {
  it("creates an owned project and Docker sibling next to an unrelated directory", async () => {
    ownedDirectory = await directory()
    unownedDirectory = await mkdtemp(join(tmpdir(), "goppi-try-unowned-"))
    await mkdir(join(ownedDirectory, "nested"))
    await writeFile(join(ownedDirectory, "nested", "result"), "fixture")
    await fakeDocker(ownedDirectory).inspectDocker?.([], dockerFor(ownedDirectory))

    expect(existsSync(ownedDirectory)).toBe(true)
    expect(existsSync(dockerFor(ownedDirectory))).toBe(true)
    expect(existsSync(unownedDirectory)).toBe(true)
  })

  it("removes only the prior test's owned paths", () => {
    expect(existsSync(ownedDirectory ?? "")).toBe(false)
    expect(existsSync(ownedDirectory === undefined ? "" : dockerFor(ownedDirectory))).toBe(false)
    expect(existsSync(unownedDirectory ?? "")).toBe(true)
  })
})
