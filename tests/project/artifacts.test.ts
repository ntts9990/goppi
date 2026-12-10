import { lstat, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  atomicWriteCanonicalJson,
  reserveRunDirectory,
  resolveProjectArtifactPath,
} from "../../src/project/artifacts.js"
import { ProjectError } from "../../src/project/errors.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"

describe("project artifacts", () => {
  it("leaves the old complete JSON when interrupted before rename", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-"))
    const target = join(root, "config.json")
    await writeFile(target, '{"state":"old"}', "utf8")

    // When
    await expect(
      atomicWriteCanonicalJson({
        target,
        value: { state: "new" },
        beforeRename: () => {
          throw new ProjectError("ATOMIC_WRITE_INTERRUPTED", { target })
        },
      }),
    ).rejects.toMatchObject({ code: "ATOMIC_WRITE_INTERRUPTED" })

    // Then
    expect(await readFile(target, "utf8")).toBe('{"state":"old"}')
  })

  it("rejects a symlink escape before artifact access", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-path-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-outside-"))
    await symlink(outside, join(root, "escape"))

    // When
    const action = resolveProjectArtifactPath(root, "escape/report.json")

    // Then
    await expect(action).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
  })

  it.each(["", "/", "/."])("rejects a symlink project root with suffix %j", async (suffix) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-root-owner-"))
    const holder = await mkdtemp(join(tmpdir(), "goppi-root-owner-link-"))
    const linkedRoot = join(holder, "project")
    await symlink(root, linkedRoot, "dir")

    await expect(canonicalProjectRoot(`${linkedRoot}${suffix}`)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("rejects an empty project root instead of resolving it to the process cwd", async () => {
    await expect(canonicalProjectRoot("")).rejects.toMatchObject({ code: "PATH_INVALID" })
  })

  it("reserves content-addressed run directories immutably", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-run-"))
    const digest = `sha256:${"c".repeat(64)}`

    // When
    const reserved = await reserveRunDirectory(root, digest)

    // Then
    expect((await lstat(reserved)).isDirectory()).toBe(true)
    await expect(reserveRunDirectory(root, digest)).rejects.toMatchObject({
      code: "RUN_ALREADY_RESERVED",
    })
  })

  it("rejects an invalid run digest with a stable typed code", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-run-invalid-"))

    // When
    const action = reserveRunDirectory(root, "latest")

    // Then
    await expect(action).rejects.toMatchObject({ code: "DIGEST_INVALID" })
  })
})
