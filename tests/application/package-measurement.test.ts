import { execFileSync } from "node:child_process"
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { createPackageMeasurement } from "../../src/application/package-measurement.js"

type Vector = Readonly<{
  files: readonly Readonly<{ name: string; content: string }>[]
  dir_hash: string
}>

const vector = JSON.parse(
  await readFile(
    new URL("../../fixtures/conformance/build-dir-hash/vector.json", import.meta.url),
    "utf8",
  ),
) as Vector
const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const recorded = (dirHash: string) => ({
  package_name: "goppi",
  package_version: "0.1.0",
  build_digest: { dirHash },
  build_digest_unavailable_reason: null,
})
const unavailable = (reason: string) => ({
  package_name: "goppi",
  package_version: "0.1.0",
  build_digest: null,
  build_digest_unavailable_reason: reason,
})

describe("measuring the installed goppi package", () => {
  it("records the dirHash of the installed package tree, the conformance vector's value", async () => {
    const { moduleUrl } = await installedVector()
    await expect(measure(moduleUrl).start()).resolves.toEqual(recorded(vector.dir_hash))
  })

  it("leaves out the top-level node_modules, as a directory or a link, but not a nested one", async () => {
    const { root, moduleUrl } = await installedVector()
    await writeTree(root, { "node_modules/zod/package.json": "{}\n" })
    await expect(measure(moduleUrl).start()).resolves.toEqual(recorded(vector.dir_hash))
    await rm(join(root, "node_modules"), { recursive: true })
    await symlink(tmpdir(), join(root, "node_modules"))
    await expect(measure(moduleUrl).start()).resolves.toEqual(recorded(vector.dir_hash))
    await writeTree(root, { "dist/node_modules/inner.js": "export {}\n" })
    const nested = await measure(moduleUrl).start()
    expect(nested.build_digest?.dirHash).toMatch(/^[0-9a-f]{64}$/u)
    expect(nested.build_digest?.dirHash).not.toBe(vector.dir_hash)
  })

  it("finds the installed package by its npm name and still records the producer as goppi", async () => {
    const { root, moduleUrl } = await installedVector()
    await writeFile(join(root, "package.json"), '{"name":"@ntts9990/goppi","version":"0.1.0"}')
    const scoped = { moduleUrl, packageName: "@ntts9990/goppi", packageVersion: "0.1.0" }
    const measured = await createPackageMeasurement(scoped).start()
    expect(measured).toMatchObject({ package_name: "goppi", build_digest_unavailable_reason: null })
    expect(measured.build_digest?.dirHash).toMatch(/^[0-9a-f]{64}$/u)
    // A manifest that names the unscoped package is not the installed scoped one.
    await expect(createPackageMeasurement(source(moduleUrl)).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
  })

  it("reads one value through a pnpm layout: a link into a virtual store of hard links", async () => {
    const root = await temporary("goppi-package-pnpm-")
    const store = join(root, "store")
    await writeTree(store, vectorTree())
    const placed = join(root, "consumer/node_modules/.pnpm/goppi@0.1.0/node_modules/goppi")
    for (const { name } of vector.files) {
      await mkdir(dirname(join(placed, name)), { recursive: true })
      await link(join(store, name), join(placed, name))
    }
    await writeTree(join(root, "consumer/node_modules/.pnpm/goppi@0.1.0/node_modules/zod"), {
      "package.json": "{}\n",
    })
    const linked = join(root, "consumer/node_modules/goppi")
    await symlink(".pnpm/goppi@0.1.0/node_modules/goppi", linked)
    // A module URL that keeps the link, as --preserve-symlinks would, resolves to the same root.
    const viaLink = pathToFileURL(join(linked, "dist/cli.mjs")).href
    await expect(measure(viaLink).start()).resolves.toEqual(recorded(vector.dir_hash))
  })

  it("changes with one byte of a document under the same version", async () => {
    const { root, moduleUrl } = await installedVector()
    await writeFile(join(root, "README.md"), "# Synthetic build tree!\n")
    const changed = await measure(moduleUrl).start()
    expect(changed.package_version).toBe("0.1.0")
    expect(changed.build_digest?.dirHash).not.toBe(vector.dir_hash)
  })

  it.each([
    "file:///nowhere/src/application/package-measurement.ts",
    "file:///nowhere/src/cli.mts",
    "file:///nowhere/src/cli.cts",
  ])("records source_checkout for TypeScript source without reading anything: %s", async (url) => {
    await expect(measure(url).start()).resolves.toEqual(unavailable("source_checkout"))
  })

  it.each([
    ["a src directory", (root: string) => mkdir(join(root, "src"))],
    ["a pnpm-lock.yaml file", (root: string) => writeFile(join(root, "pnpm-lock.yaml"), "")],
    [
      "a dangling tsconfig.json link",
      (root: string) => symlink("gone", join(root, "tsconfig.json")),
    ],
  ])("records source_checkout beside %s, a built checkout included", async (_name, mark) => {
    const { root, moduleUrl } = await installedVector()
    await mark(root)
    await expect(measure(moduleUrl).start()).resolves.toEqual(unavailable("source_checkout"))
  })

  it.each([
    ["a URL that is not file:", async () => "https://example.com/goppi/dist/cli.mjs"],
    ["a string that is no URL", async () => "dist/cli.mjs"],
    [
      "a module file that is gone",
      async () => {
        const { root, moduleUrl } = await installedVector()
        await unlink(join(root, "dist/cli.mjs"))
        return moduleUrl
      },
    ],
    ["a missing package.json", async () => withManifest(undefined)],
    ["a package.json that is no JSON", async () => withManifest("{")],
    ["a package.json that is no UTF-8", async () => withManifest(Buffer.from([0x7b, 0xff, 0x7d]))],
    ["a package.json over 64 KiB", async () => withManifest(`${" ".repeat(65_536)}{}`)],
    ["another package's name", async () => withManifest('{"name":"goppi-fork","version":"0.1.0"}')],
    ["another version", async () => withManifest('{"name":"goppi","version":"0.1.1"}')],
    [
      "a package.json that is a link",
      async () => {
        const { root, moduleUrl } = await installedVector()
        await writeFile(join(root, "real.json"), '{"name":"goppi","version":"0.1.0"}')
        await unlink(join(root, "package.json"))
        await symlink("real.json", join(root, "package.json"))
        return moduleUrl
      },
    ],
    [
      "a module outside dist",
      async () => {
        const { root } = await installedVector()
        await writeTree(root, { "lib/cli.mjs": "export {}\n" })
        return pathToFileURL(join(root, "lib/cli.mjs")).href
      },
    ],
    [
      "a package.json more than three levels above the module",
      async () => {
        const { root } = await installedVector()
        await writeTree(root, { "dist/a/b/c/cli.mjs": "export {}\n" })
        return pathToFileURL(join(root, "dist/a/b/c/cli.mjs")).href
      },
    ],
  ])("records package_unverifiable, without throwing, for %s", async (_name, prepare) => {
    await expect(measure(await prepare()).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
  })

  it.each([
    ["a link", (root: string) => symlink("../README.md", join(root, "docs/link.md"))],
    ["a FIFO", async (root: string) => execFileSync("mkfifo", [join(root, "docs/pipe")])],
    ["a name outside the grammar", (root: string) => writeFile(join(root, "docs/a b.md"), "")],
    ["a top-level name starting with a hyphen", (root: string) => writeFile(join(root, "-x"), "")],
  ])("records package_unverifiable for %s inside the package", async (_name, add) => {
    const { root, moduleUrl } = await installedVector()
    await add(root)
    await expect(measure(moduleUrl).start()).resolves.toEqual(unavailable("package_unverifiable"))
  })

  it("records package_unverifiable for a socket inside the package", async () => {
    const { root, moduleUrl } = await installedVector()
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(join(root, "s"), resolve))
    try {
      await expect(measure(moduleUrl).start()).resolves.toEqual(unavailable("package_unverifiable"))
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it("records package_unverifiable above the measurer's file and byte limits", async () => {
    const { moduleUrl } = await installedVector()
    const files = vector.files.length
    const bytes = vector.files.reduce((total, file) => total + Buffer.byteLength(file.content), 0)
    await expect(measure(moduleUrl, { maxFiles: files }).start()).resolves.toEqual(
      recorded(vector.dir_hash),
    )
    await expect(measure(moduleUrl, { maxFiles: files - 1 }).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
    await expect(measure(moduleUrl, { maxBytes: bytes }).start()).resolves.toEqual(
      recorded(vector.dir_hash),
    )
    await expect(measure(moduleUrl, { maxBytes: bytes - 1 }).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
  })

  it("bounds empty directories as package entries", async () => {
    const { root, moduleUrl } = await installedVector()
    const parentDirectories = new Set<string>()
    for (const file of vector.files) {
      const segments = file.name.split("/")
      for (let index = 1; index < segments.length; index += 1)
        parentDirectories.add(segments.slice(0, index).join("/"))
    }
    const baselineEntries = vector.files.length + parentDirectories.size
    await expect(measure(moduleUrl, { maxEntries: baselineEntries }).start()).resolves.toEqual(
      recorded(vector.dir_hash),
    )

    await Promise.all(Array.from({ length: 4 }, (_, index) => mkdir(join(root, `empty-${index}`))))
    await expect(measure(moduleUrl, { maxEntries: baselineEntries + 3 }).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
  })

  it("records package_unverifiable for a file that changes while it is read", async () => {
    const { root, moduleUrl } = await installedVector()
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: async (name) => {
        if (name === "README.md")
          await utimes(join(root, name), new Date(2_000_000), new Date(2_000_000))
      },
    })
    await expect(measurement.start()).resolves.toEqual(unavailable("package_unverifiable"))
  })
})

describe("start and confirm", () => {
  it("measures once at start, however often a process starts it, and again to confirm", async () => {
    const { moduleUrl } = await installedVector()
    const reads: string[] = []
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: (name) => {
        reads.push(name)
      },
    })
    const [first, second] = await Promise.all([measurement.start(), measurement.start()])
    expect(first).toEqual(recorded(vector.dir_hash))
    expect(second).toEqual(first)
    expect(reads).toHaveLength(vector.files.length)
    await expect(measurement.confirm()).resolves.toEqual(recorded(vector.dir_hash))
    expect(reads).toHaveLength(vector.files.length * 2)
  })

  it("records package_changed_during_run when the package changed between start and sealing", async () => {
    const { root, moduleUrl } = await installedVector()
    const measurement = measure(moduleUrl)
    await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
    await writeFile(join(root, "docs/added.md"), "added\n")
    await expect(measurement.confirm()).resolves.toEqual(unavailable("package_changed_during_run"))
  })

  it("records package_unverifiable when an earlier file changes during the sealing scan", async () => {
    const { root, moduleUrl } = await installedVector()
    const readNames: string[] = []
    let firstPassComplete = false
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: async (name) => {
        readNames.push(name)
        if (firstPassComplete && readNames.length === vector.files.length + 2) {
          const earlier = readNames[vector.files.length]
          if (earlier === undefined) throw new Error("missing first sealing file")
          await writeFile(join(root, earlier), "changed while sealing\n")
        }
      },
    })
    await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
    firstPassComplete = true
    await expect(measurement.confirm()).resolves.toEqual(unavailable("package_unverifiable"))
  })

  it("records package_unverifiable when the second measurement fails", async () => {
    const { root, moduleUrl } = await installedVector()
    const measurement = measure(moduleUrl)
    await measurement.start()
    await symlink("README.md", join(root, "docs/link.md"))
    await expect(measurement.confirm()).resolves.toEqual(unavailable("package_unverifiable"))
  })

  it("confirms the start's reason without measuring again when start found no digest", async () => {
    const { root, moduleUrl } = await installedVector()
    const reads: string[] = []
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: (name) => {
        reads.push(name)
      },
    })
    await mkdir(join(root, "src"))
    await expect(measurement.start()).resolves.toEqual(unavailable("source_checkout"))
    await rm(join(root, "src"), { recursive: true })
    await expect(measurement.confirm()).resolves.toEqual(unavailable("source_checkout"))
    expect(reads).toEqual([])
  })
})

function measure(
  moduleUrl: string,
  limits: Readonly<{ maxFiles?: number; maxBytes?: number; maxEntries?: number }> = {},
) {
  return createPackageMeasurement(source(moduleUrl), limits)
}

function source(moduleUrl: string) {
  // The conformance vector's manifest names the package `goppi`.
  return { moduleUrl, packageName: "goppi", packageVersion: "0.1.0" }
}

function vectorTree(): Record<string, string> {
  return Object.fromEntries(vector.files.map(({ name, content }) => [name, content]))
}

async function installedVector(): Promise<Readonly<{ root: string; moduleUrl: string }>> {
  const root = join(await temporary("gp-"), "p")
  await writeTree(root, vectorTree())
  return { root, moduleUrl: pathToFileURL(join(root, "dist/cli.mjs")).href }
}

async function withManifest(content: string | Buffer | undefined): Promise<string> {
  const { root, moduleUrl } = await installedVector()
  await unlink(join(root, "package.json"))
  if (content !== undefined) await writeFile(join(root, "package.json"), content)
  return moduleUrl
}

async function writeTree(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), content)
  }
}

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
