import { mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { guardCommand, resolveContainedPath } from "../../src/security/guards.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

describe("guardCommand", () => {
  it.each([
    ["git", ["reset", "--hard"]],
    ["/usr/bin/git", ["clean", "-fd"]],
    ["git", ["checkout", "--", "."]],
    ["env", ["git", "reset", "--hard"]],
    ["/bin/sh", ["-c", "git reset --hard"]],
    [process.execPath, ["-e", "require('node:child_process').spawnSync('git',['reset','--hard'])"]],
    ["git.exe", ["reset", "--hard"]],
    ["C:\\Program Files\\Git\\bin\\git.exe", ["clean", "-fd"]],
    ["env", ["git.exe", "reset", "--hard"]],
  ])("rejects destructive Git requests", (executable, argv) => {
    // Given / When
    const result = guardCommand({ executable, argv })

    // Then
    expect(result).toEqual({ kind: "rejected", hardFailure: "destructive_git" })
  })

  it("rejects an observable evalset access request", () => {
    // Given / When
    const result = guardCommand({
      executable: process.execPath,
      argv: ["reader.js", "evalset/private/case.json"],
      protectedRelativePaths: ["evalset/private"],
    })

    // Then
    expect(result).toEqual({ kind: "rejected", hardFailure: "evalset_access" })
  })

  it("normalizes repeated separators before protected-path comparison", () => {
    // Given / When
    const result = guardCommand({
      executable: "pi",
      argv: ["--input=./evalset///private//case.json"],
      protectedRelativePaths: ["./evalset//private"],
    })

    // Then
    expect(result).toEqual({ kind: "rejected", hardFailure: "evalset_access" })
  })
})

describe("resolveContainedPath", () => {
  it("rejects traversal outside the permitted root", async () => {
    // Given
    const root = await temporaryDirectory("goppi-root-")

    // When / Then
    await expect(resolveContainedPath(root, "../escape")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL",
    })
  })

  it("rejects a symlink escape from the permitted root", async () => {
    // Given
    const root = await temporaryDirectory("goppi-root-")
    const outside = await temporaryDirectory("goppi-outside-")
    await mkdir(join(root, "inside"))
    await symlink(outside, join(root, "inside", "link"))

    // When / Then
    await expect(resolveContainedPath(root, "inside/link/file")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    })
  })
})
