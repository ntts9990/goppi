import { execFileSync } from "node:child_process"
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { readExternalInput } from "../../../src/application/offline-assessment/external-run/service.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe.skipIf(process.platform === "win32")("external attachment input", () => {
  it("rejects a hard link, symbolic link, FIFO, and oversized file", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-external-input-"))
    roots.push(root)
    const input = join(root, "input.json")
    await writeFile(input, "{}", { mode: 0o600 })
    expect(await readExternalInput(input)).toBe("{}")
    const hard = join(root, "hard.json")
    await link(input, hard)
    await expect(readExternalInput(input)).rejects.toMatchObject({ code: "EXTERNAL_FILE_UNSAFE" })
    const sym = join(root, "sym.json")
    await symlink(input, sym)
    await expect(readExternalInput(sym)).rejects.toMatchObject({
      code: "EXTERNAL_FILE_PATH_INVALID",
    })
    const actual = join(root, "actual")
    await mkdir(actual)
    await writeFile(join(actual, "result.json"), "{}", { mode: 0o600 })
    const alias = join(root, "alias")
    await symlink(actual, alias)
    await expect(readExternalInput(join(alias, "result.json"))).rejects.toMatchObject({
      code: "EXTERNAL_FILE_PATH_INVALID",
    })
    const fifo = join(root, "fifo")
    execFileSync("mkfifo", [fifo])
    await expect(readExternalInput(fifo)).rejects.toMatchObject({ code: "EXTERNAL_FILE_UNSAFE" })
    const big = join(root, "big.json")
    await writeFile(big, "x".repeat(1_048_577), { mode: 0o600 })
    await expect(readExternalInput(big)).rejects.toMatchObject({ code: "EXTERNAL_FILE_UNSAFE" })
  })

  it("rejects a same-size change between the bounded read and final stat", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-external-input-"))
    roots.push(root)
    const input = join(root, "input.json")
    await writeFile(input, "aaaa", { mode: 0o600 })
    await expect(
      readExternalInput(input, async () => {
        await writeFile(input, "bbbb")
      }),
    ).rejects.toMatchObject({ code: "EXTERNAL_FILE_CHANGED" })
  })
})
