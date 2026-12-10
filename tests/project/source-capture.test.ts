import { createHash } from "node:crypto"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { captureUtf8FinalMessageSource } from "../../src/project/source-capture.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("UTF-8 final-message source capture", () => {
  it("preserves all bytes including a trailing newline and NUL with distinct identities", async () => {
    const root = await temporaryRoot()
    const text = "final answer\n\0"
    const bytes = Buffer.from(text, "utf8")
    await writeSource(root, "answers/final.txt", bytes, 0o644)

    const captured = await captureUtf8FinalMessageSource({
      projectRoot: root,
      sourcePath: "answers/final.txt",
      maxBytes: bytes.length,
    })

    expect(captured.raw_bytes_base64).toBe(bytes.toString("base64"))
    expect(Buffer.from(captured.raw_bytes_base64, "base64")).toEqual(bytes)
    expect(captured.text).toBe(text)
    expect(captured.decode_profile).toBe("utf8_strict_v1")
    expect(captured.raw_sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`)
    expect(captured.decoded_string_identity).toBe(
      "sha256:2a61b10b80857a04d922b54b3a74617f7a59306c2e287bc2f4df2cbbaa9ae027",
    )
    expect(await readFile(join(root, "answers/final.txt"))).toEqual(bytes)
    expect((await readFileMode(join(root, "answers/final.txt"))) & 0o777).toBe(0o644)
  })

  it("preserves a UTF-8 BOM as decoded answer text", async () => {
    const root = await temporaryRoot()
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61])
    await writeSource(root, "answer.txt", bytes, 0o600)

    await expect(
      captureUtf8FinalMessageSource({
        projectRoot: root,
        sourcePath: "answer.txt",
        maxBytes: bytes.length,
      }),
    ).resolves.toMatchObject({ text: "\uFEFFa", raw_bytes_base64: bytes.toString("base64") })
  })

  it("returns immutable canonical raw bytes that cannot diverge from its identities", async () => {
    const root = await temporaryRoot()
    const bytes = Buffer.from("answer", "utf8")
    await writeSource(root, "answer.txt", bytes, 0o600)
    const captured = await captureUtf8FinalMessageSource({
      projectRoot: root,
      sourcePath: "answer.txt",
      maxBytes: bytes.length,
    })

    const decoded = Buffer.from(captured.raw_bytes_base64, "base64")
    decoded[0] = 0
    expect(Object.isFrozen(captured)).toBe(true)
    expect(Reflect.set(captured, "raw_bytes_base64", "changed")).toBe(false)
    expect(captured.raw_bytes_base64).toBe(bytes.toString("base64"))
    expect(captured.text).toBe("answer")
    expect(captured.raw_sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`)
  })

  it.each([0o600, 0o644])("accepts owner-owned mode %o", async (mode) => {
    const root = await temporaryRoot()
    await writeSource(root, "final.txt", "answer", mode)
    await expect(
      captureUtf8FinalMessageSource({ projectRoot: root, sourcePath: "final.txt", maxBytes: 6 }),
    ).resolves.toMatchObject({ text: "answer" })
  })

  it.each(["../outside.txt", "answers/../../outside.txt", "/tmp/outside.txt", "answers//x"])(
    "rejects non-contained path %s",
    async (sourcePath) => {
      const root = await temporaryRoot()
      await expect(
        captureUtf8FinalMessageSource({ projectRoot: root, sourcePath, maxBytes: 1024 }),
      ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
    },
  )

  it.each([
    {
      label: "total UTF-8 bytes",
      sourcePath: `${"a".repeat(255)}/${"b".repeat(255)}/${"c".repeat(255)}/${"d".repeat(255)}/${"e".repeat(255)}/${"f".repeat(255)}/${"g".repeat(255)}/${"h".repeat(255)}/${"i".repeat(255)}/${"j".repeat(255)}/${"k".repeat(255)}/${"l".repeat(255)}/${"m".repeat(255)}/${"n".repeat(255)}/${"o".repeat(255)}/${"p".repeat(255)}/${"q"}`,
    },
    { label: "segment count", sourcePath: Array.from({ length: 65 }, () => "a").join("/") },
    { label: "component UTF-8 bytes", sourcePath: `${"한".repeat(86)}.txt` },
    { label: "well-formed UTF-8 path text", sourcePath: "bad-\ud800.txt" },
  ])("rejects an over-limit $label before filesystem access", async ({ sourcePath }) => {
    const error = await captureUtf8FinalMessageSource({
      projectRoot: "/definitely/not/a/project/root",
      sourcePath,
      maxBytes: 1024,
    }).catch((cause: unknown) => cause)

    expect(error).toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
    expect((error as Error).cause).toBeUndefined()
  })

  it("rejects adversarial path depth without walking ten thousand segments", async () => {
    const sourcePath = Array.from({ length: 10_000 }, () => "a").join("/")
    const error = await captureUtf8FinalMessageSource({
      projectRoot: "/definitely/not/a/project/root",
      sourcePath,
      maxBytes: 1024,
    }).catch((cause: unknown) => cause)

    expect(error).toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
    expect((error as Error).cause).toBeUndefined()
  })

  it("rejects a leaf symlink and a symlinked directory", async () => {
    const root = await temporaryRoot()
    const outside = await temporaryRoot()
    await writeSource(outside, "answer.txt", "outside", 0o600)
    await symlink(join(outside, "answer.txt"), join(root, "leaf.txt"))
    await symlink(outside, join(root, "linked"))

    await expect(
      captureUtf8FinalMessageSource({ projectRoot: root, sourcePath: "leaf.txt", maxBytes: 1024 }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
    await expect(
      captureUtf8FinalMessageSource({
        projectRoot: root,
        sourcePath: "linked/answer.txt",
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
  })

  it("rejects a symlink used as the project root", async () => {
    const root = await temporaryRoot()
    const holder = await temporaryRoot()
    const linkedRoot = join(holder, "linked-root")
    await writeSource(root, "answer.txt", "answer", 0o600)
    await symlink(root, linkedRoot)

    await expect(
      captureUtf8FinalMessageSource({
        projectRoot: linkedRoot,
        sourcePath: "answer.txt",
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_PATH_INVALID" })
  })

  it("rejects a hard-linked source", async () => {
    const root = await temporaryRoot()
    await writeSource(root, "answer.txt", "answer", 0o600)
    await link(join(root, "answer.txt"), join(root, "second-name.txt"))

    await expect(
      captureUtf8FinalMessageSource({
        projectRoot: root,
        sourcePath: "answer.txt",
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_FILE_INVALID" })
  })

  it("rejects modes outside 0600 and 0644 without changing the source", async () => {
    const root = await temporaryRoot()
    await writeSource(root, "answer.txt", "answer", 0o640)

    await expect(
      captureUtf8FinalMessageSource({
        projectRoot: root,
        sourcePath: "answer.txt",
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_FILE_INVALID" })
    expect((await readFileMode(join(root, "answer.txt"))) & 0o777).toBe(0o640)
  })

  it("rejects a regular file not owned by the effective user", async () => {
    const root = await temporaryRoot()
    await writeSource(root, "answer.txt", "answer", 0o600)
    const actualUser = process.geteuid?.()
    if (actualUser === undefined) return
    const getEffectiveUser = vi.spyOn(process, "geteuid").mockReturnValue(actualUser + 1)

    try {
      await expect(
        captureUtf8FinalMessageSource({
          projectRoot: root,
          sourcePath: "answer.txt",
          maxBytes: 1024,
        }),
      ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_FILE_INVALID" })
    } finally {
      getEffectiveUser.mockRestore()
    }
  })

  it("rejects invalid UTF-8", async () => {
    const root = await temporaryRoot()
    await writeSource(root, "answer.txt", Buffer.from([0xc3, 0x28]), 0o600)

    await expect(
      captureUtf8FinalMessageSource({ projectRoot: root, sourcePath: "answer.txt", maxBytes: 2 }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_UTF8_INVALID" })
  })

  it("rejects a source one byte above the caller's byte limit", async () => {
    const root = await temporaryRoot()
    await writeSource(root, "answer.txt", "12345", 0o600)

    await expect(
      captureUtf8FinalMessageSource({ projectRoot: root, sourcePath: "answer.txt", maxBytes: 4 }),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_TOO_LARGE" })
  })

  it("rejects same-path content drift between its two reads", async () => {
    const root = await temporaryRoot()
    const path = join(root, "answer.txt")
    await writeSource(root, "answer.txt", "first!", 0o600)

    await expect(
      captureUtf8FinalMessageSource(
        { projectRoot: root, sourcePath: "answer.txt", maxBytes: 1024 },
        { afterFirstRead: () => writeFile(path, "second", { mode: 0o600 }) },
      ),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_UNSTABLE" })
  })

  it("rejects leaf replacement after opening instead of accepting either pathname version", async () => {
    const root = await temporaryRoot()
    const path = join(root, "answer.txt")
    const retained = join(root, "retained.txt")
    await writeSource(root, "answer.txt", "first", 0o600)

    await expect(
      captureUtf8FinalMessageSource(
        { projectRoot: root, sourcePath: "answer.txt", maxBytes: 1024 },
        {
          async afterFirstRead() {
            await rename(path, retained)
            await writeFile(path, "other", { mode: 0o600 })
          },
        },
      ),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_UNSTABLE" })
  })

  it("rejects a parent directory replaced by a symlink during capture", async () => {
    const root = await temporaryRoot()
    const outside = await temporaryRoot()
    const directory = join(root, "answers")
    const retained = join(root, "retained")
    await writeSource(root, "answers/final.txt", "first", 0o600)
    await writeSource(outside, "final.txt", "other", 0o600)

    await expect(
      captureUtf8FinalMessageSource(
        { projectRoot: root, sourcePath: "answers/final.txt", maxBytes: 1024 },
        {
          async afterFirstRead() {
            await rename(directory, retained)
            await symlink(outside, directory)
          },
        },
      ),
    ).rejects.toMatchObject({ code: "SOURCE_CAPTURE_UNSTABLE" })
  })
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-source-capture-"))
  roots.add(root)
  return root
}

async function writeSource(
  root: string,
  relative: string,
  content: string | Buffer,
  mode: number,
): Promise<void> {
  const path = join(root, relative)
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, content, { mode })
  await chmod(path, mode)
}

async function readFileMode(path: string): Promise<number> {
  const { stat } = await import("node:fs/promises")
  return (await stat(path)).mode
}
