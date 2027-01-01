import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { readProjectFile, readProjectFileBytes } from "../../src/project/artifacts.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

// Bytes that are not UTF-8, as a Git bundle or another binary file holds.
const BYTES = Buffer.from([0x50, 0x41, 0x43, 0x4b, 0x00, 0xff, 0xfe, 0x80])

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-project-file-bytes-"))
  roots.push(root)
  await mkdir(join(root, "in"), { mode: 0o700 })
  return root
}

describe("the bytes of a private project file", () => {
  it("answers the exact bytes of a file that the text reader refuses", async () => {
    const root = await projectRoot()
    await writeFile(join(root, "in/a.bin"), BYTES, { mode: 0o600 })

    const bytes = await readProjectFileBytes(root, "in/a.bin", { maxBytes: BYTES.byteLength })
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array(BYTES))
    await expect(readProjectFile(root, "in/a.bin")).rejects.toMatchObject({
      code: "PATH_INVALID",
      context: { reason: "not_utf8" },
    })
  })

  it("refuses a file above the limit, and a limit that is no byte count", async () => {
    const root = await projectRoot()
    await writeFile(join(root, "in/a.bin"), BYTES, { mode: 0o600 })

    await expect(
      readProjectFileBytes(root, "in/a.bin", { maxBytes: BYTES.byteLength - 1 }),
    ).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" })
    for (const maxBytes of [0, -1, 1.5, Number.NaN, 64 * 1024 * 1024 + 1])
      await expect(readProjectFileBytes(root, "in/a.bin", { maxBytes })).rejects.toThrow(
        "READ_MAX_BYTES_INVALID",
      )
  })

  it("applies the access rule of the text reader", async () => {
    const root = await projectRoot()
    const limit = { maxBytes: 1_024 }
    await writeFile(join(root, "in/open.bin"), BYTES, { mode: 0o644 })
    await writeFile(join(root, "in/first.bin"), BYTES, { mode: 0o600 })
    await link(join(root, "in/first.bin"), join(root, "in/second.bin"))
    await writeFile(join(root, "in/target.bin"), BYTES, { mode: 0o600 })
    await symlink("target.bin", join(root, "in/link.bin"))

    // Another user can read it, it has a second name, and it is a link.
    for (const path of ["in/open.bin", "in/first.bin", "in/link.bin"])
      await expect(readProjectFileBytes(root, path, limit)).rejects.toMatchObject({
        name: "ProjectError",
      })
    await expect(readProjectFileBytes(root, "../outside.bin", limit)).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
    await expect(readProjectFileBytes(root, "in/absent.bin", limit)).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(readProjectFileBytes(root, "in/target.bin", limit)).resolves.toHaveLength(
      BYTES.byteLength,
    )
  })
})
