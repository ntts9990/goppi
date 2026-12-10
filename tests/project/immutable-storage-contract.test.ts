import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { readProjectFile } from "../../src/project/artifacts.js"
import {
  preflightImmutableProjectText,
  writeImmutableProjectBatch,
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../../src/project/immutable-artifacts.js"

const roots: string[] = []
async function project() {
  const root = await mkdtemp(join(tmpdir(), "goppi-storage-contract-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("private immutable text", () => {
  it.each(["", "no newline", "one\n", "\uFEFFBOM\r\n한글 😀\n", "replacement �"])(
    "preserves exact UTF-8 and the original inode on retry: %j",
    async (content) => {
      const root = await project()
      const path = ".goppi/objects/text.diff"
      await writeImmutableProjectText(root, path, content)
      const original = await lstat(join(root, path))
      await writeImmutableProjectText(root, path, content)
      expect(await readFile(join(root, path))).toEqual(Buffer.from(content))
      expect(await readProjectFile(root, path)).toBe(content)
      expect(await lstat(join(root, path))).toMatchObject({
        ino: original.ino,
        nlink: 1,
        uid: process.geteuid?.(),
      })
      expect(original.mode & 0o777).toBe(0o600)
      expect((await lstat(join(root, ".goppi/objects"))).mode & 0o777).toBe(0o700)
    },
  )

  it("leaves JSON canonicalization and real trailing newline unchanged", async () => {
    const root = await project()
    const value = { z: "\uD800", a: ["한글", 0, true] }
    await writeImmutableProjectJson(root, ".goppi/objects/value.json", value)
    expect(await readFile(join(root, ".goppi/objects/value.json"), "utf8")).toBe(
      `${canonicalJson(value)}\n`,
    )
  })

  it("refuses different bytes without replacing the original file", async () => {
    const root = await project()
    const path = ".goppi/objects/text.diff"
    await writeImmutableProjectText(root, path, "original\n")
    await expect(writeImmutableProjectText(root, path, "original")).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })
    expect(await readProjectFile(root, path)).toBe("original\n")
  })

  it("uses the expected UTF-8 byte length when refusing longer existing content", async () => {
    const root = await project()
    const path = ".goppi/objects/text.diff"
    await writeImmutableProjectText(root, path, "한😀")
    await expect(preflightImmutableProjectText(root, path, "한")).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })
    expect(await readFile(join(root, path))).toEqual(Buffer.from("한😀"))
  })

  it("reuses identical immutable content beyond the generic 64 MiB read ceiling", {
    timeout: 30_000,
  }, async () => {
    const root = await project()
    const path = ".goppi/objects/large.txt"
    const content = "x".repeat(64 * 1024 * 1024 + 1)
    await writeImmutableProjectText(root, path, content)
    const original = await lstat(join(root, path))

    await expect(writeImmutableProjectText(root, path, content)).resolves.toBe("existing")
    expect((await lstat(join(root, path))).ino).toBe(original.ino)
  })

  it("rejects malformed UTF-8 rather than equating it to a replacement character", async () => {
    const root = await project()
    const path = ".goppi/objects/text.diff"
    await writeImmutableProjectText(root, path, "�")
    await writeFile(join(root, path), Buffer.from([0xff]))
    await expect(preflightImmutableProjectText(root, path, "�")).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
    await expect(writeImmutableProjectText(root, path, "�")).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
    expect(await readFile(join(root, path))).toEqual(Buffer.from([0xff]))
  })

  it("treats a longer file as conflicting without reading later malformed bytes", async () => {
    const root = await project()
    const path = ".goppi/objects/text.diff"
    const existing = Buffer.from([0x61, 0x62, 0xff])
    await writeImmutableProjectText(root, path, "a")
    await writeFile(join(root, path), existing)

    await expect(preflightImmutableProjectText(root, path, "a")).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })
    expect(await readFile(join(root, path))).toEqual(existing)
  })

  it("rejects lone surrogates before creating a private namespace", async () => {
    const root = await project()
    await expect(
      writeImmutableProjectText(root, ".goppi/objects/text.diff", "\uD800"),
    ).rejects.toMatchObject({ code: "PATH_INVALID" })
    await expect(lstat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects public-mode existing files without repairing permissions", async () => {
    const root = await project()
    const path = ".goppi/objects/text.diff"
    await writeImmutableProjectText(root, path, "same")
    await chmod(join(root, path), 0o644)
    await expect(writeImmutableProjectText(root, path, "same")).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
    expect((await lstat(join(root, path))).mode & 0o777).toBe(0o644)
  })
})

describe("preflight then ordered immutable publication", () => {
  const path = (name: string) => `.goppi/objects/${name}.txt`

  it("finds a known later conflict before publishing any earlier member", async () => {
    const root = await project()
    await writeImmutableProjectText(root, path("c"), "conflict")
    await expect(
      writeImmutableProjectBatch(root, [
        { path: path("a"), content: "a" },
        { path: path("b"), content: "b" },
        { path: path("c"), content: "c" },
      ]),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    for (const name of ["a", "b"])
      await expect(lstat(join(root, path(name)))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("completes an exact prefix and refuses a changed prefix on retry", async () => {
    const root = await project()
    await writeImmutableProjectText(root, path("a"), "a")
    await expect(
      writeImmutableProjectBatch(root, [
        { path: path("a"), content: "changed" },
        { path: path("b"), content: "b" },
      ]),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    await expect(lstat(join(root, path("b")))).rejects.toMatchObject({ code: "ENOENT" })
    await writeImmutableProjectBatch(root, [
      { path: path("a"), content: "a" },
      { path: path("b"), content: "b" },
    ])
    expect(await readProjectFile(root, path("b"))).toBe("b")
  })

  it("rejects duplicate and invalid paths before any namespace mutation", async () => {
    const root = await project()
    for (const second of [
      path("a"),
      ".goppi//objects/a.txt",
      "../outside",
      ".goppi/../outside",
      ".goppi/objects/\uD800.txt",
      ".goppi/objects/\0.txt",
    ]) {
      await expect(
        writeImmutableProjectBatch(root, [
          { path: path("a"), content: "a" },
          { path: second, content: "b" },
        ]),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })
      await expect(lstat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("publishes the validated snapshot even if the caller mutates its input while awaiting", async () => {
    const root = await project()
    const entry = { path: path("a"), content: "original" }
    const entries = [entry]
    const pending = writeImmutableProjectBatch(root, entries)
    entry.content = "substituted"
    entry.path = path("other")
    entries.push({ path: path("injected"), content: "injected" })
    await pending
    expect(await readProjectFile(root, path("a"))).toBe("original")
    for (const name of ["other", "injected"])
      await expect(lstat(join(root, path(name)))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("allows concurrent identical batches", async () => {
    const root = await project()
    const entries = [
      { path: path("a"), content: "a" },
      { path: path("b"), content: "b" },
    ]
    await Promise.all([
      writeImmutableProjectBatch(root, entries),
      writeImmutableProjectBatch(root, entries),
    ])
    expect(await readProjectFile(root, path("a"))).toBe("a")
    expect(await readProjectFile(root, path("b"))).toBe("b")
  })
})
