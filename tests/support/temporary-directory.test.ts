import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { ownTemporaryRoot, temporaryDirectory } from "./temporary-directory.js"

const PREFIX = "goppi-temporary-directory-"

// A test cannot see its own end, so each case creates a directory and the next one looks for it.
describe("temporaryDirectory", () => {
  let neighbour = ""
  let created = ""
  let presentInAfterEach = false

  beforeAll(async () => {
    neighbour = await mkdtemp(join(tmpdir(), PREFIX))
    await writeFile(join(neighbour, "kept"), "not this test's\n")
  })
  afterEach(() => {
    presentInAfterEach = existsSync(created)
  })
  afterAll(() => rm(neighbour, { recursive: true, force: true }))

  it("creates a directory with the prefix under the temporary root", async () => {
    created = await temporaryDirectory(PREFIX)
    expect(created.startsWith(join(tmpdir(), PREFIX))).toBe(true)
    expect(basename(created)).not.toBe(basename(neighbour))
    await writeFile(join(created, "file"), "content\n")
    await symlink(neighbour, join(created, "link"))
  })

  it("removed it after the test had passed and its afterEach hooks had run", () => {
    expect(presentInAfterEach).toBe(true)
    expect(existsSync(created)).toBe(false)
  })

  it.fails("creates a directory in a test that fails with part of it closed", async () => {
    created = await temporaryDirectory(PREFIX)
    await mkdir(join(created, "closed"))
    await writeFile(join(created, "closed", "file"), "content\n")
    await chmod(join(created, "closed"), 0o000)
    throw new Error("the failure this case needs")
  })

  it("removed it although the test had failed", () => {
    expect(presentInAfterEach).toBe(true)
    expect(existsSync(created)).toBe(false)
  })

  it("creates a directory whose place a link to another one takes", async () => {
    created = await temporaryDirectory(PREFIX)
    await rm(created, { recursive: true })
    await symlink(neighbour, created)
  })

  it("removed that link and did not follow it", async () => {
    expect(await lstat(created).catch((cause) => cause.code)).toBe("ENOENT")
    expect(await readFile(join(neighbour, "kept"), "utf8")).toBe("not this test's\n")
  })

  it("left a directory it had not created, with the same prefix and behind a link", async () => {
    expect(await readFile(join(neighbour, "kept"), "utf8")).toBe("not this test's\n")
  })
})

describe("ownTemporaryRoot", () => {
  const shared = tmpdir()
  let own = ""

  it("gives the test a temporary root of its own under the shared one", async () => {
    await ownTemporaryRoot()
    own = tmpdir()
    expect(own.startsWith(join(shared, "goppi-tmp-"))).toBe(true)
    await writeFile(join(await mkdtemp(join(own, PREFIX)), "record.json"), "{}\n")
  })

  it("removed it with all it held and restored the shared one", () => {
    expect(tmpdir()).toBe(shared)
    expect(own).not.toBe("")
    expect(existsSync(own)).toBe(false)
  })

  it("keeps it when the test removes its own environment stubs", async () => {
    await ownTemporaryRoot()
    own = tmpdir()
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
    vi.unstubAllEnvs()
    expect(own).not.toBe(shared)
    expect(tmpdir()).toBe(own)
  })

  it("removed that one and restored the shared one too", () => {
    expect(tmpdir()).toBe(shared)
    expect(own).not.toBe("")
    expect(existsSync(own)).toBe(false)
  })
})
