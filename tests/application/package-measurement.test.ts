import { execFileSync } from "node:child_process"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, describe, expect, it, vi } from "vitest"

import { createPackageMeasurement } from "../../src/application/package-measurement.js"
import { laterFileTime } from "../support/file-time.js"

const retryDelay = vi.hoisted(() => ({ started: undefined as (() => void) | undefined }))

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>()
  return {
    ...actual,
    setTimeout: (...args: Parameters<typeof actual.setTimeout>) => {
      const pending = actual.setTimeout(...args)
      retryDelay.started?.()
      return pending
    },
  }
})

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
const VECTOR_BYTES = vector.files.reduce(
  (total, { content }) => total + Buffer.byteLength(content),
  0,
)
const roots: string[] = []
const AGED = new Date(1_000_000_000_000)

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
    await expect(measure(moduleUrl, { maxFiles: files }).start()).resolves.toEqual(
      recorded(vector.dir_hash),
    )
    await expect(measure(moduleUrl, { maxFiles: files - 1 }).start()).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
    await expect(measure(moduleUrl, { maxBytes: VECTOR_BYTES }).start()).resolves.toEqual(
      recorded(vector.dir_hash),
    )
    await expect(measure(moduleUrl, { maxBytes: VECTOR_BYTES - 1 }).start()).resolves.toEqual(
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
  it.each([
    [4_999, recorded(vector.dir_hash)],
    [5_000, unavailable("package_unverifiable")],
    [5_001, unavailable("package_unverifiable")],
  ] as const)(
    "applies a fresh five-second budget to each scan at %i ms",
    async (elapsed, expected) => {
      const { moduleUrl } = await installedVector()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      let now = 0
      let sealing = false
      let sealingReads = 0
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
      try {
        const measurement = createPackageMeasurement(source(moduleUrl), {
          afterFileRead: () => {
            if (sealing) sealingReads += 1
            now = sealing ? 60_000 + elapsed : 4_999
          },
        })
        await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
        expect(vi.getTimerCount()).toBe(0)
        sealing = true
        now = 60_000
        await expect(measurement.confirm()).resolves.toEqual(expected)
        expect(sealingReads).toBe(elapsed < 5_000 ? vector.files.length : 1)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        clock.mockRestore()
        vi.useRealTimers()
      }
    },
  )

  it("refuses a same-size rewrite with restored mtime just before the deadline", async () => {
    const { root, moduleUrl } = await agedVector()
    let now = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: async (name) => {
        if (name !== "README.md" || now !== 0) return
        const path = join(root, name)
        await laterFileTime(dirname(root))
        await writeFile(path, "x".repeat((await stat(path)).size))
        await utimes(path, AGED, AGED)
        now = 4_999
      },
    })
    try {
      await expect(measurement.start()).resolves.toEqual(unavailable("package_unverifiable"))
    } finally {
      clock.mockRestore()
    }
  })

  it("wakes a pending hard-link retry when the scan deadline expires", async () => {
    const { root, moduleUrl } = await agedVector()
    const waiting = Promise.withResolvers<void>()
    retryDelay.started = waiting.resolve
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let attempts = 0
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: async (name) => {
        if (name !== "README.md") return
        attempts += 1
        if (attempts !== 1) return
        await laterFileTime(dirname(root))
        await link(join(root, name), join(root, "../retry-link"))
      },
    })
    const pending = measurement.start()
    try {
      const reachedDelay = await Promise.race([
        waiting.promise.then(() => true),
        pending.then(() => false),
      ])
      expect(reachedDelay).toBe(true)
      vi.advanceTimersByTime(5_000)
      await expect(pending).resolves.toEqual(unavailable("package_unverifiable"))
      expect(attempts).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      retryDelay.started = undefined
      await pending
      vi.useRealTimers()
    }
  })

  it("cancels a caller's wait while the initial scan continues for its owner", async () => {
    const { moduleUrl } = await installedVector()
    const owner = new AbortController()
    const joiner = new AbortController()
    const reading = Promise.withResolvers<void>()
    const continueReading = Promise.withResolvers<void>()
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: async () => {
        reading.resolve()
        await continueReading.promise
      },
    })
    const initial = measurement.start(owner.signal)
    try {
      await reading.promise
      const joined = Promise.all([
        measurement.start(joiner.signal),
        measurement.confirm(joiner.signal),
      ])
      joiner.abort()
      const nextTurn = new Promise((resolve) => setImmediate(() => resolve("scan still pending")))
      await expect(Promise.race([joined, nextTurn])).resolves.toEqual([
        unavailable("package_unverifiable"),
        unavailable("package_unverifiable"),
      ])
    } finally {
      continueReading.resolve()
      await initial
    }
    await expect(initial).resolves.toEqual(recorded(vector.dir_hash))
  })

  it.each(["start", "confirm"] as const)("abandons %s after a repeated abort", async (step) => {
    const { moduleUrl } = await installedVector()
    const controller = new AbortController()
    let scanning = step === "start"
    let reads = 0
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: () => {
        if (!scanning) return
        reads += 1
        controller.abort()
        controller.abort()
      },
    })
    if (step === "confirm") {
      await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
      scanning = true
    }
    await expect(measurement[step](controller.signal)).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
    expect(reads).toBe(1)
    await expect(measurement.start(controller.signal)).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
    await expect(measurement.confirm(controller.signal)).resolves.toEqual(
      unavailable("package_unverifiable"),
    )
    expect(reads).toBe(1)
    if (step === "start")
      await expect(measurement.confirm()).resolves.toEqual(unavailable("package_unverifiable"))
  })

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

const FILE_CHANGES: Change[] = [
  [
    "its content at the same size, with the modification time set back",
    async (path) => {
      await writeFile(path, "x".repeat((await stat(path)).size))
      await utimes(path, AGED, AGED)
    },
  ],
  [
    "the file for another one with the same content and modification time",
    async (path, root) => {
      const replacement = join(root, "../replacement")
      await writeFile(replacement, await readFile(path))
      await utimes(replacement, AGED, AGED)
      await rename(replacement, path)
    },
  ],
  ["its mode", (path) => chmod(path, 0o755)],
  ["its modification time", (path) => utimes(path, new Date(0), new Date(0))],
]

describe("files that a package store hard-links into other projects", () => {
  it.each(["start", "confirm"] as const)(
    "records the digest although installations in another project meet two readings of each file in %s",
    async (step) => {
      const { root, moduleUrl } = await installedVector()
      const elsewhere = join(await temporary("gp-elsewhere-"), "node_modules/goppi")
      const reads = new Map<string, number>()
      let installing = step === "start"
      const measurement = createPackageMeasurement(source(moduleUrl), {
        // Each file counts once towards the limit, however often it is read.
        maxBytes: VECTOR_BYTES,
        afterFileRead: async (name) => {
          const read = (reads.get(name) ?? 0) + 1
          reads.set(name, read)
          // A reading ends at a read that nothing meets: the second, the fourth and the fifth.
          if (!installing || (read !== 1 && read !== 3)) return
          await laterFileTime(dirname(root))
          // As pnpm does it: remove the other project's package and link all files again.
          await rm(elsewhere, { recursive: true, force: true })
          for (const file of vector.files) {
            await mkdir(dirname(join(elsewhere, file.name)), { recursive: true })
            await link(join(root, file.name), join(elsewhere, file.name))
          }
        },
      })
      await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
      if (step === "confirm") {
        reads.clear()
        installing = true
        await expect(measurement.confirm()).resolves.toEqual(recorded(vector.dir_hash))
      }
      expect([...reads.values()]).toEqual(vector.files.map(() => 5))
    },
  )

  describe.each<[string, Moment]>([
    ["while a file is read", 1],
    ["after a file was read", "between"],
    ["while a file is read again", 2],
  ])("%s", (_name, moment) => {
    it.each<Change>([
      ...FILE_CHANGES,
      // In the package root, which is listed before any file is read.
      [
        "the package by one more file, with the modification time of its directory set back",
        async (_path, root) => {
          await writeFile(join(root, "new.md"), "")
          await utimes(root, AGED, AGED)
        },
      ],
      ["the package by one file less", (_path, root) => unlink(join(root, "a.b"))],
    ])("records package_unverifiable for a change of %s", async (_change, change) => {
      const { root, moduleUrl } = await agedVector()
      const measurement = createPackageMeasurement(source(moduleUrl), {
        afterFileRead: followOneFile(root, async (at, path) => {
          if (at === moment) await change(path, root)
          else if (at === "between") await link(path, join(root, "../linked"))
        }),
      })
      await expect(measurement.start()).resolves.toEqual(unavailable("package_unverifiable"))
    })
  })

  describe("after a file was compared, while a later one is read again", () => {
    it.each(FILE_CHANGES)(
      "records package_unverifiable for a change of %s",
      async (_name, change) => {
        const { root, moduleUrl } = await agedVector()
        const names: string[] = []
        const measurement = createPackageMeasurement(source(moduleUrl), {
          afterFileRead: async (name) => {
            names.push(name)
            const compared = names.find(hasContent) ?? ""
            await laterFileTime(dirname(root))
            // A link that meets the last file's first read: it is read again at once, and once more
            // after all other files were compared.
            if (names.length === vector.files.length)
              await link(join(root, name), join(root, "../linked"))
            if (names.length === vector.files.length + 2) await change(join(root, compared), root)
          },
        })
        await expect(measurement.start()).resolves.toEqual(unavailable("package_unverifiable"))
        expect(names.length).toBeGreaterThanOrEqual(vector.files.length + 2)
      },
    )
  })

  it("reads a file that changes again and again a limited number of times", async () => {
    const measured = async (
      changes: (read: number) => boolean,
      limits: Readonly<{ maxPasses?: number }> = {},
    ) => {
      const { root, moduleUrl } = await installedVector()
      let reads = 0
      const measurement = createPackageMeasurement(source(moduleUrl), {
        ...limits,
        afterFileRead: followOneFile(root, async (at, path) => {
          if (at !== "between") reads = at
          if (at === "between" || changes(at)) await link(path, join(root, `../linked-${at}`))
        }),
      })
      const build = await measurement.start()
      return [build.build_digest_unavailable_reason, reads]
    }
    await expect(
      Promise.all([
        // The first reading does not end, then the second one.
        measured(() => true),
        measured((read) => read > 1),
        // Every reading ends, after two reads, but the file has changed again before the next pass.
        measured((read) => read % 2 === 0, { maxPasses: 3 }),
        // The same for 20 passes, and then the file rests.
        measured((read) => read % 2 === 0 && read <= 40),
      ]),
    ).resolves.toEqual([
      ["package_unverifiable", 10],
      ["package_unverifiable", 11],
      ["package_unverifiable", 7],
      [null, 42],
    ])
  })

  it("does not see content that was changed and restored between two readings, with its time set back", async () => {
    // Nothing that the file shows separates this from a hard link. Both readings saw the same bytes.
    const { root, moduleUrl } = await agedVector()
    const moments: Moment[] = []
    const measurement = createPackageMeasurement(source(moduleUrl), {
      afterFileRead: followOneFile(root, async (at, path) => {
        moments.push(at)
        if (at !== "between") return
        const content = await readFile(path)
        await writeFile(path, "changed")
        await writeFile(path, content)
        await utimes(path, AGED, AGED)
      }),
    })
    await expect(measurement.start()).resolves.toEqual(recorded(vector.dir_hash))
    expect(moments).toEqual([1, "between", 2])
  })
})

type Change = [name: string, change: (path: string, root: string) => Promise<void>]

/** The number of a read of the followed file, or the time after its first read. */
type Moment = number | "between"

/**
 * Follows the first file read that has content: calls `step` after each of its reads, and once
 * between them, after the first read of the file that comes next. What `step` changes gets a later
 * time than everything before it.
 */
function followOneFile(
  root: string,
  step: (at: Moment, path: string) => Promise<void>,
): (name: string) => Promise<void> {
  let followed: string | undefined
  let reads = 0
  let between = false
  return async (name) => {
    if (followed === undefined && hasContent(name)) followed = name
    if (followed === undefined) return
    let at: Moment = "between"
    if (name === followed) {
      reads += 1
      at = reads
    } else if (between) return
    else between = true
    await laterFileTime(dirname(root))
    await step(at, join(root, followed))
  }
}

function hasContent(name: string): boolean {
  return name !== "docs/.keep"
}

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

/** The installed vector, with modification times that `utimes` can set back exactly. */
async function agedVector(): Promise<Readonly<{ root: string; moduleUrl: string }>> {
  const installed = await installedVector()
  await Promise.all(
    ["", ...vector.files.map(({ name }) => name)].map((name) =>
      utimes(join(installed.root, name), AGED, AGED),
    ),
  )
  return installed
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
