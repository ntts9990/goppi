import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, link, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { cacheNativeExecutable } from "../../src/runtime/native-cache.js"
import { readNativeExecutable } from "../../src/runtime/native-material.js"

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-cache-"))
  const content = "#!/bin/sh\nprintf cached\n"
  const source = join(root, "source")
  await writeFile(source, content, { mode: 0o700 })
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`
  const material = await readNativeExecutable({
    executable: { path: source, content_digest: digest },
  })
  return { root, source, digest, name: "source", material }
}
describe("private executable snapshot cache", () => {
  it("publishes one exact snapshot under concurrent callers and reuses its inode", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      // When
      const paths = await Promise.all(
        Array.from({ length: 8 }, () => cacheNativeExecutable(root, { digest, name, material })),
      )
      // Then
      expect(new Set(paths).size).toBe(1)
      const path = paths[0]
      if (path === undefined) throw new Error("cache path missing")
      const before = await lstat(path)
      expect(before.nlink).toBe(1)
      expect(before.mode & 0o777).toBe(0o500)
      expect(await readFile(path, "utf8")).toBe("#!/bin/sh\nprintf cached\n")
      const again = await cacheNativeExecutable(root, { digest, name, material })
      expect((await lstat(again)).ino).toBe(before.ino)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("keeps one snapshot per requested name of the same bytes", async () => {
    // Given: one multi-call executable requested as two commands
    const { root, digest, material } = await fixture()
    try {
      // When
      const echo = await cacheNativeExecutable(root, { digest, name: "echo", material })
      const cat = await cacheNativeExecutable(root, { digest, name: "cat", material })
      // Then
      expect(basename(echo)).toBe("echo")
      expect(basename(cat)).toBe("cat")
      const [echoStats, catStats] = await Promise.all([lstat(echo), lstat(cat)])
      expect(echoStats.ino).not.toBe(catStats.ino)
      expect([echoStats.nlink, catStats.nlink]).toEqual([1, 1])
      expect(await cacheNativeExecutable(root, { digest, name: "echo", material })).toBe(echo)
      expect(await cacheNativeExecutable(root, { digest, name: "cat", material })).toBe(cat)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    "manifest.json",
    "publication.json",
    "staging-00000000-0000-4000-8000-000000000000",
    "bin",
  ])("keeps a snapshot named %s apart from the cache's own files", async (name) => {
    // Given
    const { root, digest, material } = await fixture()
    try {
      // When
      const path = await cacheNativeExecutable(root, { digest, name, material })
      // Then
      expect(basename(path)).toBe(name)
      expect(await readFile(path, "utf8")).toBe("#!/bin/sh\nprintf cached\n")
      const manifest = JSON.parse(
        await readFile(join(dirname(dirname(path)), "manifest.json"), "utf8"),
      )
      expect(manifest).toEqual({
        schema: "goppi.native_executable_snapshot.v2",
        digest,
        name,
        size_bytes: material.bytes.byteLength,
      })
      expect(await cacheNativeExecutable(root, { digest, name, material })).toBe(path)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("accepts a name of NAME_MAX UTF-8 bytes", async () => {
    // Given: 85 three-byte characters are 255 bytes
    const { root, digest, material } = await fixture()
    const name = "가".repeat(85)
    try {
      // When
      const path = await cacheNativeExecutable(root, { digest, name, material })
      // Then
      expect(basename(path)).toBe(name)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    ["empty", ""],
    ["dot", "."],
    ["dot-dot", ".."],
    ["two components", "bin/echo"],
    ["a slash", "/"],
    ["NUL-terminated", "echo\0"],
    ["256 bytes", "x".repeat(256)],
    ["258 UTF-8 bytes in 86 characters", "가".repeat(86)],
    ["a lone surrogate", "\uD800"],
  ])("refuses a snapshot name that is %s before writing anything", async (_label, name) => {
    // Given
    const { root, digest, material } = await fixture()
    try {
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      })
      await expect(lstat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("rejects modified cache bytes even when manifest identity is unchanged", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      await chmod(path, 0o700)
      await writeFile(path, "#!/bin/sh\nprintf forged\n")
      await chmod(path, 0o500)
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("rejects a hardlinked cached executable instead of reusing it", async () => {
    // Given
    const { root, digest, name, material } = await fixture()
    try {
      const path = await cacheNativeExecutable(root, { digest, name, material })
      await link(path, join(root, "alias"))
      // When / Then
      await expect(cacheNativeExecutable(root, { digest, name, material })).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")(
    "rejects a cached executable replaced by a FIFO without waiting for a writer",
    async () => {
      const { root, digest, name, material } = await fixture()
      try {
        const path = await cacheNativeExecutable(root, { digest, name, material })
        await rm(path)
        execFileSync("mkfifo", ["-m", "500", path])
        const cacheModule = new URL("../../src/runtime/native-cache.ts", import.meta.url).href
        const code = `const {cacheNativeExecutable}=await import(${JSON.stringify(cacheModule)});try{await cacheNativeExecutable(${JSON.stringify(root)},{digest:${JSON.stringify(digest)},name:${JSON.stringify(name)},material:{bytes:Buffer.from(${JSON.stringify(Buffer.from(material.bytes).toString("base64"))},"base64")}});process.stdout.write("accepted")}catch(error){process.stdout.write(error.code??"rejected")}`
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", code],
          { timeout: 5000, killSignal: "SIGKILL" },
        )
        expect(stdout).toBe("EXECUTABLE_IDENTITY_MISMATCH")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    10_000,
  )
  it("converges across competing OS processes without replacing a published snapshot", async () => {
    // Given
    const { root, source, digest, name } = await fixture()
    const cacheModule = new URL("../../src/runtime/native-cache.ts", import.meta.url).href
    const materialModule = new URL("../../src/runtime/native-material.ts", import.meta.url).href
    const code = `const {cacheNativeExecutable}=await import(${JSON.stringify(cacheModule)});const {readNativeExecutable}=await import(${JSON.stringify(materialModule)});const material=await readNativeExecutable({executable:{path:${JSON.stringify(source)},content_digest:${JSON.stringify(digest)}}});process.stdout.write(await cacheNativeExecutable(${JSON.stringify(root)},{digest:${JSON.stringify(digest)},name:${JSON.stringify(name)},material}));`
    const exec = promisify(execFile)
    try {
      // When
      const processes = await Promise.all(
        Array.from({ length: 2 }, () =>
          exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code]),
        ),
      )
      // Then
      expect(new Set(processes.map((result) => result.stdout)).size).toBe(1)
      const path = processes[0]?.stdout
      if (path === undefined) throw new Error("cache result missing")
      expect((await lstat(path)).nlink).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
