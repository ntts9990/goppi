import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { cacheNativeExecutable } from "../../src/runtime/native-cache.js"
import { inspectNativeExecutable, readNativeExecutable } from "../../src/runtime/native-material.js"
import { machOExecutable } from "../support/mach-o-fixture.js"

describe("native library closure", () => {
  it("terminates absolute library cycles with inherited run paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-library-cycle-"))
    const executable = join(root, "source", "bin", "node")
    const first = join(root, "external", "first.dylib")
    const second = join(root, "external", "second.dylib")
    await mkdir(dirname(executable), { recursive: true })
    await mkdir(dirname(first), { recursive: true })
    try {
      await writeFile(executable, machOExecutable([{ kind: "dylib", path: first }]), {
        mode: 0o700,
      })
      await writeFile(
        first,
        machOExecutable([
          { kind: "dylib", path: second },
          { kind: "rpath", path: "@loader_path" },
        ]),
      )
      await writeFile(
        second,
        machOExecutable([
          { kind: "dylib", path: first },
          { kind: "rpath", path: "@loader_path" },
        ]),
      )
      const inspected = await inspectNativeExecutable(executable)
      const material = await readNativeExecutable({
        executable: { path: executable, content_digest: inspected.contentDigest },
      })
      expect(material.libraries).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("uses one bytewise path order in the digest and cache manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-library-order-"))
    const executable = join(root, "source", "bin", "node")
    await mkdir(dirname(executable), { recursive: true })
    await mkdir(join(root, "source", "lib"), { recursive: true })
    try {
      await writeFile(
        executable,
        machOExecutable([
          { kind: "dylib", path: "@rpath/A.dylib" },
          { kind: "dylib", path: "@rpath/.a.dylib" },
          { kind: "rpath", path: "@loader_path/../lib" },
        ]),
      )
      await chmod(executable, 0o700)
      for (const name of ["A.dylib", ".a.dylib"])
        await writeFile(join(root, "source", "lib", name), machOExecutable([]))
      const inspected = await inspectNativeExecutable(executable)
      const material = await readNativeExecutable({
        executable: { path: executable, content_digest: inspected.contentDigest },
      })
      expect(material.libraries?.map((item) => item.path)).toEqual(["lib/.a.dylib", "lib/A.dylib"])
      await expect(
        cacheNativeExecutable(root, { digest: inspected.contentDigest, name: "node", material }),
      ).resolves.toContain("/bin/node")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("pins a child found through an inherited run path in an absolute library", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-library-transitive-"))
    const executable = join(root, "source", "bin", "node")
    const child = join(root, "source", "lib", "child.dylib")
    const absolute = join(root, "external", "absolute.dylib")
    await mkdir(dirname(executable), { recursive: true })
    await mkdir(dirname(child), { recursive: true })
    await mkdir(dirname(absolute), { recursive: true })
    try {
      await writeFile(
        executable,
        machOExecutable([
          { kind: "dylib", path: absolute },
          { kind: "rpath", path: "@loader_path/../lib" },
        ]),
      )
      await chmod(executable, 0o700)
      await writeFile(absolute, machOExecutable([{ kind: "dylib", path: "@rpath/child.dylib" }]))
      await writeFile(child, machOExecutable([]))
      const inspected = await inspectNativeExecutable(executable)
      const material = await readNativeExecutable({
        executable: { path: executable, content_digest: inspected.contentDigest },
      })
      expect(material.libraries?.map((item) => item.path)).toEqual(["lib/child.dylib"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("uses a new cache entry when a relative library changes behind an unchanged executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-library-closure-"))
    const executable = join(root, "source", "bin", "node")
    const library = join(root, "source", "lib", "libnode.dylib")
    await mkdir(dirname(executable), { recursive: true })
    await mkdir(dirname(library), { recursive: true })
    await writeFile(
      executable,
      machOExecutable([
        { kind: "dylib", path: "@rpath/libnode.dylib" },
        { kind: "rpath", path: "@loader_path/../lib" },
      ]),
    )
    await chmod(executable, 0o700)
    const pin = async () => {
      const inspected = await inspectNativeExecutable(executable)
      const material = await readNativeExecutable({
        executable: { path: executable, content_digest: inspected.contentDigest },
      })
      const cached = await cacheNativeExecutable(root, {
        digest: inspected.contentDigest,
        name: "node",
        material,
      })
      return { inspected, material, cached }
    }
    try {
      await writeFile(library, machOExecutable([]))
      const first = await pin()
      const firstBytes = await readFile(
        join(dirname(dirname(first.cached)), "lib", "libnode.dylib"),
      )
      await writeFile(library, machOExecutable([{ kind: "rpath", path: "@loader_path" }]))
      const second = await pin()
      expect(second.inspected.contentDigest).not.toBe(first.inspected.contentDigest)
      expect(second.cached).not.toBe(first.cached)
      expect(await readFile(join(dirname(dirname(first.cached)), "lib", "libnode.dylib"))).toEqual(
        firstBytes,
      )
      expect(
        await readFile(join(dirname(dirname(second.cached)), "lib", "libnode.dylib")),
      ).not.toEqual(firstBytes)
      const cachedLibrary = join(dirname(dirname(second.cached)), "lib", "libnode.dylib")
      await chmod(cachedLibrary, 0o700)
      await writeFile(cachedLibrary, "changed")
      await chmod(cachedLibrary, 0o500)
      await expect(
        cacheNativeExecutable(root, {
          digest: second.inspected.contentDigest,
          name: "node",
          material: second.material,
        }),
      ).rejects.toMatchObject({ code: "EXECUTABLE_IDENTITY_MISMATCH" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
