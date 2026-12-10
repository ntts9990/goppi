import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"
import {
  parsePrivateFilePublicationTemporary,
  publishPrivateFileNoReplace,
} from "../../src/project/private-filesystem.js"

const roots: string[] = []
const forcedEnumeration = vi.hoisted(() => ({
  directory: undefined as string | undefined,
  order: undefined as string[] | undefined,
  observed: [] as string[],
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: async (...args: unknown[]) => {
      const handle = await (
        actual.opendir as (...values: unknown[]) => ReturnType<typeof actual.opendir>
      )(...args)
      if (
        String(args[0]) !== forcedEnumeration.directory ||
        forcedEnumeration.order === undefined
      ) {
        return handle
      }
      const entries = []
      for await (const entry of handle) entries.push(entry)
      const byName = new Map(entries.map((entry) => [entry.name, entry]))
      const ordered = forcedEnumeration.order.map((name) => byName.get(name))
      if (ordered.some((entry) => entry === undefined) || ordered.length !== entries.length) {
        throw new Error("FORCED_ENUMERATION_MISMATCH")
      }
      forcedEnumeration.observed = ordered.map((entry) => entry?.name as string)
      return {
        close: async () => {},
        async *[Symbol.asyncIterator]() {
          for (const entry of ordered) yield entry
        },
      }
    },
  }
})

afterEach(async () => {
  forcedEnumeration.directory = undefined
  forcedEnumeration.order = undefined
  forcedEnumeration.observed = []
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("baseline activity publication enumeration", () => {
  it("rescans after a real linked publication settles", async () => {
    const root = await ownedRoot()
    const directory = await reconciliationDirectory(root)
    const targetName = "0000-attestation.json"
    const target = join(directory, targetName)
    const publisherLinked = deferred<void>()
    const releasePublisher = deferred<void>()
    const scannerObserved = deferred<{ entryName: string; targetName: string }>()
    const releaseScanner = deferred<void>()
    const publication = publishPrivateFileNoReplace({
      target,
      artifact: targetName,
      content: "fixture-publication\n",
      afterTargetLink: async () => {
        publisherLinked.resolve()
        await releasePublisher.promise
      },
    })
    void publication.catch(() => {})

    let scan: Promise<readonly string[]> | undefined
    try {
      await publisherLinked.promise
      const linkedEntries = await readdir(directory)
      const temporaryName = linkedEntries.find(
        (name) => parsePrivateFilePublicationTemporary(name)?.targetName === targetName,
      )
      expect(linkedEntries).toContain(targetName)
      expect(temporaryName).toBeDefined()
      const parsed = parsePrivateFilePublicationTemporary(temporaryName as string)
      expect(parsed).toEqual({ targetName, pid: process.pid })
      const [temporaryStats, targetStats] = await Promise.all([
        lstat(join(directory, temporaryName as string)),
        lstat(target),
      ])
      expect(temporaryStats.isFile()).toBe(true)
      expect(temporaryStats.mode & 0o777).toBe(0o600)
      expect(temporaryStats.nlink).toBe(2)
      expect(targetStats.nlink).toBe(2)

      const store = createBaselineActivityStore({
        projectRoot: root,
        alias: "run",
        key: new Uint8Array(32),
        budget: { remainingBytes: 1024 * 1024 },
        publicationTestHooks: {
          onPublicationTemporaryObserved: async (observation) => {
            scannerObserved.resolve(observation)
            await releaseScanner.promise
          },
        },
      })
      scan = store.listReconciliationNames(0)
      void scan.catch(() => {})
      await expect(scannerObserved.promise).resolves.toEqual({
        entryName: temporaryName,
        targetName,
      })

      releasePublisher.resolve()
      releaseScanner.resolve()
      await expect(publication).resolves.toBe("created")
      await expect(scan).resolves.toEqual([targetName])
      expect(await readFile(target, "utf8")).toBe("fixture-publication\n")
      const finalStats = await lstat(target)
      expect(finalStats.isFile()).toBe(true)
      expect(finalStats.mode & 0o777).toBe(0o600)
      expect(finalStats.nlink).toBe(1)
      expect(
        (await readdir(directory)).filter((name) =>
          Boolean(parsePrivateFilePublicationTemporary(name)),
        ),
      ).toEqual([])
    } finally {
      releasePublisher.resolve()
      releaseScanner.resolve()
      await Promise.allSettled([publication, ...(scan === undefined ? [] : [scan])])
    }
  })

  it.each([
    [
      "ordinary file",
      (directory: string) =>
        writeFile(join(directory, "unexpected.json"), "unexpected", { mode: 0o600 }),
    ],
    [
      "directory",
      (directory: string) => mkdir(join(directory, "0000-attestation.json"), { mode: 0o700 }),
    ],
    [
      "malformed temporary lookalike",
      (directory: string) =>
        writeFile(join(directory, `.0000-attestation.json.${process.pid}.not-a-uuid.tmp`), "bad", {
          mode: 0o600,
        }),
    ],
    [
      "strict temporary for an unauthorized target",
      (directory: string) =>
        writeFile(
          join(directory, strictTemporaryName("unauthorized.json", process.pid, "1")),
          "bad",
          {
            mode: 0o600,
          },
        ),
    ],
  ])("rejects a %s without invoking publication stabilization", async (_label, arrange) => {
    const root = await ownedRoot()
    const directory = await reconciliationDirectory(root)
    await arrange(directory)
    let hookCalls = 0
    const store = reconciliationStore(root, {
      onPublicationTemporaryObserved: () => {
        hookCalls += 1
      },
    })

    await expect(store.listReconciliationNames(0)).rejects.toThrow(
      "BASELINE_ACTIVITY_HISTORY_INVALID",
    )
    expect(hookCalls).toBe(0)
  })

  it("lists past a dead writer's temporary that never linked, without deleting it", async () => {
    const root = await ownedRoot()
    const directory = await reconciliationDirectory(root)
    const temporary = join(
      directory,
      strictTemporaryName("0000-attestation.json", 2_147_483_647, "2"),
    )
    await writeFile(temporary, "untrusted", { mode: 0o600 })
    let hookCalls = 0

    await expect(
      reconciliationStore(root, {
        onPublicationTemporaryObserved: () => {
          hookCalls += 1
        },
      }).listReconciliationNames(0),
    ).resolves.toEqual([])
    expect(hookCalls).toBe(1)
    expect(await readFile(temporary, "utf8")).toBe("untrusted")
  })

  it("lists a dead writer's completed publication once, without deleting its temporary", async () => {
    const root = await ownedRoot()
    const directory = await reconciliationDirectory(root)
    const target = join(directory, "0000-attestation.json")
    await writeFile(target, "published", { mode: 0o600 })
    // Killed between its link and its unlink: the temporary is a second name for the target.
    const temporary = join(
      directory,
      strictTemporaryName("0000-attestation.json", 2_147_483_647, "2"),
    )
    await link(target, temporary)
    let hookCalls = 0

    await expect(
      reconciliationStore(root, {
        onPublicationTemporaryObserved: () => {
          hookCalls += 1
        },
      }).listReconciliationNames(0),
    ).resolves.toEqual(["0000-attestation.json"])
    expect(hookCalls).toBe(1)
    expect(await readFile(temporary, "utf8")).toBe("published")
    expect((await lstat(temporary)).nlink).toBe(2)
  })

  it.each([["unsafe mode", process.pid, 0o644]])(
    "rejects a matching strict %s temporary without deleting it",
    async (_label, pid, mode) => {
      const root = await ownedRoot()
      const directory = await reconciliationDirectory(root)
      const temporaryName = strictTemporaryName("0000-attestation.json", pid, "2")
      const temporary = join(directory, temporaryName)
      await writeFile(temporary, "untrusted", { mode })
      await chmod(temporary, mode)
      let hookCalls = 0
      const failure = await rejectionOf(
        reconciliationStore(root, {
          onPublicationTemporaryObserved: () => {
            hookCalls += 1
          },
        }).listReconciliationNames(0),
      )

      expect(failure).toMatchObject({
        message: "BASELINE_ACTIVITY_HISTORY_INVALID",
        cause: { code: "PATH_INVALID" },
      })
      expect(hookCalls).toBe(1)
      expect(await readFile(temporary, "utf8")).toBe("untrusted")
      expect((await lstat(temporary)).mode & 0o777).toBe(mode)
    },
  )

  it.each(["matching-first", "unauthorized-first"])(
    "rejects mixed registered and unauthorized temporaries with forced %s enumeration",
    async (order) => {
      const root = await ownedRoot()
      const directory = await reconciliationDirectory(root)
      const targetName = "0000-attestation.json"
      const target = join(directory, targetName)
      const publisherLinked = deferred<void>()
      const releasePublisher = deferred<void>()
      const publication = publishPrivateFileNoReplace({
        target,
        artifact: targetName,
        content: "registered-publication\n",
        afterTargetLink: async () => {
          publisherLinked.resolve()
          await releasePublisher.promise
        },
      })
      void publication.catch(() => {})
      await publisherLinked.promise
      const matchingName = (await readdir(directory)).find(
        (name) => parsePrivateFilePublicationTemporary(name)?.targetName === targetName,
      )
      expect(matchingName).toBeDefined()
      const unauthorizedName = strictTemporaryName("0000-unauthorized.json", process.pid, "4")
      const unauthorized = join(directory, unauthorizedName)
      await writeFile(unauthorized, unauthorizedName, { mode: 0o600 })
      const forcedOrder =
        order === "matching-first"
          ? [targetName, matchingName as string, unauthorizedName]
          : [targetName, unauthorizedName, matchingName as string]
      forcedEnumeration.directory = directory
      forcedEnumeration.order = forcedOrder
      let hookCalls = 0
      const store = reconciliationStore(root, {
        onPublicationTemporaryObserved: () => {
          hookCalls += 1
          throw new Error("HOOK_RAN_BEFORE_FULL_CLASSIFICATION")
        },
      })

      try {
        await expect(store.listReconciliationNames(0)).rejects.toThrow(
          "BASELINE_ACTIVITY_HISTORY_INVALID",
        )
        expect(forcedEnumeration.observed).toEqual(forcedOrder)
        expect(hookCalls).toBe(0)
        expect(await readFile(unauthorized, "utf8")).toBe(unauthorizedName)
        await rm(unauthorized, { force: true })
        releasePublisher.resolve()
        await expect(publication).resolves.toBe("created")
      } finally {
        await rm(unauthorized, { force: true })
        releasePublisher.resolve()
        await Promise.allSettled([publication])
      }
    },
  )

  it("keeps the entry budget cumulative when a publication forces an owner rescan", async () => {
    const root = await ownedRoot()
    const directory = await ownerDirectory(root)
    for (let generation = 0; generation < 128; generation++) {
      for (const state of ["reserved", "released"]) {
        await writeFile(
          join(directory, `${String(generation).padStart(8, "0")}-${state}.json`),
          "fixture",
          { mode: 0o600 },
        )
      }
    }
    const targetName = "99999999-reserved.json"
    const target = join(directory, targetName)
    const publisherLinked = deferred<void>()
    const releasePublisher = deferred<void>()
    const publication = publishPrivateFileNoReplace({
      target,
      artifact: targetName,
      content: "registered-publication\n",
      afterTargetLink: async () => {
        publisherLinked.resolve()
        await releasePublisher.promise
      },
    })
    void publication.catch(() => {})
    await publisherLinked.promise
    let hookCalls = 0
    const store = createBaselineActivityStore({
      projectRoot: root,
      alias: "run",
      key: new Uint8Array(32),
      budget: { remainingBytes: 1024 * 1024 },
      publicationTestHooks: {
        onPublicationTemporaryObserved: () => {
          hookCalls += 1
          releasePublisher.resolve()
        },
      },
    })

    try {
      await expect(store.listOwnerNames()).rejects.toThrow("BASELINE_ACTIVITY_HISTORY_INVALID")
      expect(hookCalls).toBe(1)
      await expect(publication).resolves.toBe("created")
      expect(await readFile(target, "utf8")).toBe("registered-publication\n")
    } finally {
      releasePublisher.resolve()
      await Promise.allSettled([publication])
    }
  })
})

async function ownedRoot() {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-activity-publication-"))
  roots.push(root)
  return root
}

async function reconciliationDirectory(root: string) {
  return ensurePrivateProjectDirectory(
    root,
    ".goppi/baseline-discoveries/run/activity-reconciliations/00000000",
  )
}

async function ownerDirectory(root: string) {
  return ensurePrivateProjectDirectory(root, ".goppi/baseline-discoveries/run/activity-owners")
}

function reconciliationStore(
  root: string,
  testHooks?: {
    onPublicationTemporaryObserved?: (observation: {
      entryName: string
      targetName: string
    }) => void | Promise<void>
  },
) {
  return createBaselineActivityStore({
    projectRoot: root,
    alias: "run",
    key: new Uint8Array(32),
    budget: { remainingBytes: 1024 * 1024 },
    ...(testHooks === undefined ? {} : { publicationTestHooks: testHooks }),
  })
}

function strictTemporaryName(targetName: string, pid: number, suffix: string) {
  return `.${targetName}.${pid}.00000000-0000-4000-8000-${suffix.padStart(12, "0")}.tmp`
}

async function rejectionOf(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected rejection")
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
