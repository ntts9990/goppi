import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

const identityProbe = vi.hoisted(() => ({
  target: undefined as string | undefined,
  temporaryPrefix: undefined as string | undefined,
  field: "ino" as "dev" | "ino",
  original: 2n ** 53n,
  replacement: 2n ** 53n + 1n,
  replaced: false,
  scanCollisionOnce: false,
  onScanCollision: undefined as (() => void) | undefined,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const selected = (path: string): boolean =>
    path === identityProbe.target ||
    (identityProbe.temporaryPrefix !== undefined &&
      path.startsWith(identityProbe.temporaryPrefix) &&
      path.endsWith(".tmp"))
  const identityFor = (path: string): bigint =>
    path === identityProbe.target && identityProbe.replaced
      ? identityProbe.replacement
      : identityProbe.original
  const stamped = <T extends object>(stats: T, value: bigint, exact: boolean): T =>
    new Proxy(stats, {
      get(target, property) {
        if (property === identityProbe.field) return exact ? value : Number(value)
        const result = Reflect.get(target, property, target)
        return typeof result === "function" ? result.bind(target) : result
      },
    })
  const exact = (options: unknown): boolean =>
    typeof options === "object" &&
    options !== null &&
    "bigint" in options &&
    options.bigint === true
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      const stats = await actual.lstat(...args)
      const path = String(args[0])
      if (!selected(path)) return stats
      let identity = identityFor(path)
      if (path !== identityProbe.target && identityProbe.scanCollisionOnce) {
        identityProbe.scanCollisionOnce = false
        identity = identityProbe.replacement
        identityProbe.onScanCollision?.()
      }
      return stamped(stats, identity, exact(args[1]))
    },
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args)
      const path = String(args[0])
      if (!selected(path)) return handle
      const identity = identityFor(path)
      return new Proxy(handle, {
        get(target, property) {
          if (property === "stat")
            return async (options?: { bigint?: boolean }) =>
              stamped(await target.stat(options), identity, exact(options))
          const result = Reflect.get(target, property, target)
          return typeof result === "function" ? result.bind(target) : result
        },
      })
    },
  }
})

import {
  assertNoOrphanPrivateFilePublication,
  atomicReplaceCanonicalJson,
  publishPrivateFileNoReplace,
} from "../../src/project/private-filesystem.js"

const roots = new Set<string>()
afterEach(async () => {
  identityProbe.target = undefined
  identityProbe.temporaryPrefix = undefined
  identityProbe.field = "ino"
  identityProbe.replaced = false
  identityProbe.scanCollisionOnce = false
  identityProbe.onScanCollision = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it.each(["dev", "ino"] as const)(
  "keeps a replacement with colliding numeric %s identity out of an atomic write",
  async (field) => {
    const { target, displaced } = await fixture()
    identityProbe.field = field
    expect(identityProbe.original).not.toBe(identityProbe.replacement)
    expect(Number(identityProbe.original)).toBe(Number(identityProbe.replacement))

    await expect(
      atomicReplaceCanonicalJson({
        target,
        value: { state: "new" },
        parent: "require_existing",
        beforeRename: async () => {
          await rename(target, displaced)
          await writeFile(target, "replacement\n", { mode: 0o600 })
          identityProbe.replaced = true
        },
      }),
    ).rejects.toMatchObject({ code: "PATH_INVALID" })
    expect(await readFile(target, "utf8")).toBe("replacement\n")
    expect(await readFile(displaced, "utf8")).toBe('{"state":"old"}\n')
  },
)

it.each(["ensure", "require_existing"] as const)(
  "uses the same once-normalized parent for %s atomic publication",
  async (parent) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-normalized-parent-"))
    roots.add(root)
    const safe = join(root, "safe")
    const elsewhere = join(root, "elsewhere")
    const safeTarget = join(safe, "project", "item.json")
    const elsewhereTarget = join(elsewhere, "project", "item.json")
    await mkdir(join(safe, "project"), { recursive: true, mode: 0o700 })
    await mkdir(join(elsewhere, "deep"), { recursive: true, mode: 0o700 })
    await mkdir(join(elsewhere, "project"), { mode: 0o700 })
    await writeFile(elsewhereTarget, '{"state":"elsewhere"}\n', { mode: 0o600 })
    if (parent === "require_existing") {
      await writeFile(safeTarget, '{"state":"safe-old"}\n', { mode: 0o600 })
    }
    await symlink(join(elsewhere, "deep"), join(safe, "link"), "dir")

    await atomicReplaceCanonicalJson({
      target: `${safe}${sep}link${sep}..${sep}project${sep}item.json`,
      value: { state: "normalized" },
      parent,
    })

    expect(await readFile(safeTarget, "utf8")).toBe('{"state":"normalized"}\n')
    expect(await readFile(elsewhereTarget, "utf8")).toBe('{"state":"elsewhere"}\n')
  },
)

it("refuses a same-byte target replacement after no-replace publication links", async () => {
  const { target, displaced } = await publicationFixture()
  const content = '{"published":true}\n'

  await expect(
    publishPrivateFileNoReplace({
      target,
      artifact: "item.json",
      content,
      afterTargetLink: async () => {
        await rename(target, displaced)
        await writeFile(target, content, { mode: 0o600 })
        identityProbe.replaced = true
      },
    }),
  ).rejects.toMatchObject({ code: "PATH_INVALID" })
  expect(await readFile(target, "utf8")).toBe(content)
  expect(await readFile(displaced, "utf8")).toBe(content)
})

it("accepts a stable large inode through no-replace publication", async () => {
  const { target } = await publicationFixture()
  const content = '{"published":true}\n'

  await expect(
    publishPrivateFileNoReplace({ target, artifact: "item.json", content }),
  ).resolves.toBe("created")
  expect(await readFile(target, "utf8")).toBe(content)
})

it("does not treat a colliding temporary identity as its active publisher", async () => {
  const { target } = await publicationFixture()
  let observed!: () => void
  const scanObserved = new Promise<void>((resolve) => {
    observed = resolve
  })
  identityProbe.onScanCollision = observed
  let scanResult:
    | Promise<{ status: "resolved" | "rejected"; code?: string | undefined }>
    | undefined

  await expect(
    publishPrivateFileNoReplace({
      target,
      artifact: "item.json",
      content: '{"published":true}\n',
      afterTargetLink: async () => {
        identityProbe.scanCollisionOnce = true
        scanResult = assertNoOrphanPrivateFilePublication(target, "item.json").then(
          () => ({ status: "resolved" as const }),
          (cause: unknown) => ({
            status: "rejected" as const,
            code: cause instanceof Error && "code" in cause ? String(cause.code) : undefined,
          }),
        )
        await scanObserved
      },
    }),
  ).resolves.toBe("created")
  await expect(scanResult).resolves.toEqual({ status: "rejected", code: "PATH_INVALID" })
})

it.each(["dev", "ino"] as const)(
  "accepts a stable large %s identity during an atomic write",
  async (field) => {
    const { target } = await fixture()
    identityProbe.field = field
    identityProbe.replacement = identityProbe.original

    await expect(
      atomicReplaceCanonicalJson({
        target,
        value: { state: "new" },
        parent: "require_existing",
      }),
    ).resolves.toBeUndefined()
    expect(await readFile(target, "utf8")).toBe('{"state":"new"}\n')
  },
)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-exact-atomic-"))
  roots.add(root)
  const directory = join(root, "records")
  await mkdir(directory, { mode: 0o700 })
  const target = join(await realpath(directory), "item.json")
  await writeFile(target, '{"state":"old"}\n', { mode: 0o600 })
  identityProbe.target = target
  identityProbe.replacement = identityProbe.original + 1n
  return { target, displaced: join(directory, "original.json") }
}

async function publicationFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-exact-publication-"))
  roots.add(root)
  const directory = join(root, "records")
  await mkdir(directory, { mode: 0o700 })
  const target = join(await realpath(directory), "item.json")
  identityProbe.target = target
  identityProbe.temporaryPrefix = join(await realpath(directory), ".item.json.")
  identityProbe.replacement = identityProbe.original + 1n
  return { target, displaced: join(directory, "original.json") }
}
