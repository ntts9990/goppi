import { createHash, randomUUID } from "node:crypto"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { manifestForFiles } from "../../../src/application/live-execution/harness-snapshot.js"
import { buildNativeSnapshotMaterial } from "../../../src/application/live-execution/native-snapshot-material.js"
import {
  materializeNativeWorkspaceCacheV2,
  validateNativeWorkspaceCacheV2,
} from "../../../src/application/live-execution/native-workspace-cache.js"
import {
  captureNativeWorkspaceGraphV2,
  NativeWorkspaceGraphV2Schema,
  readNativeWorkspaceGraphV2,
} from "../../../src/application/live-execution/native-workspace-graph.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import { calculateHarnessFileDigest } from "../../../src/proposals/digests.js"

const roots = new Set<string>()

const filesystemRace = vi.hoisted(() => ({
  lstat: undefined as
    | undefined
    | ((
        delegate: (...args: unknown[]) => Promise<unknown>,
        ...args: unknown[]
      ) => Promise<unknown>),
  link: undefined as
    | undefined
    | ((delegate: (...args: unknown[]) => Promise<void>, ...args: unknown[]) => Promise<void>),
  unlink: undefined as
    | undefined
    | ((delegate: (...args: unknown[]) => Promise<void>, ...args: unknown[]) => Promise<void>),
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) =>
      filesystemRace.lstat === undefined
        ? actual.lstat(...args)
        : filesystemRace.lstat(actual.lstat as (...args: unknown[]) => Promise<unknown>, ...args),
    link: (...args: Parameters<typeof actual.link>) =>
      filesystemRace.link === undefined
        ? actual.link(...args)
        : filesystemRace.link(actual.link as (...args: unknown[]) => Promise<void>, ...args),
    unlink: (...args: Parameters<typeof actual.unlink>) =>
      filesystemRace.unlink === undefined
        ? actual.unlink(...args)
        : filesystemRace.unlink(actual.unlink as (...args: unknown[]) => Promise<void>, ...args),
  }
})

afterEach(async () => {
  filesystemRace.lstat = undefined
  filesystemRace.link = undefined
  filesystemRace.unlink = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("native workspace graph and cache v2", () => {
  it("captures a relocation-stable graph and materializes exact BOM and whitespace bytes", async () => {
    const first = await projectRoot("native-workspace-first")
    const second = await projectRoot("native-workspace-second")
    const firstIdentity = (await enrollProjectDataIdentity(first)).identity
    const secondIdentity = (await enrollProjectDataIdentity(second)).identity
    const material = fixtureMaterial()

    const captured = await captureNativeWorkspaceGraphV2({
      projectRoot: first,
      dataIdentity: firstIdentity,
      material,
    })
    const relocated = await captureNativeWorkspaceGraphV2({
      projectRoot: second,
      dataIdentity: secondIdentity,
      material,
    })
    expect(relocated.graph).toEqual(captured.graph)
    expect(relocated.binding.content_digest).not.toBe(captured.binding.content_digest)

    const closure = await readNativeWorkspaceGraphV2({
      projectRoot: first,
      graphDigest: captured.graph.graph_digest,
      bindingDigest: captured.binding.content_digest,
      expectedDataIdentityDigest: firstIdentity.content_digest,
    })
    const [cache, concurrent] = await Promise.all([
      materializeNativeWorkspaceCacheV2({ projectRoot: first, ...closure }),
      materializeNativeWorkspaceCacheV2({ projectRoot: first, ...closure }),
    ])
    expect(concurrent.bind).toEqual(cache.bind)
    expect(cache.bind).toMatchObject({
      schema: "goppi.native_harness_snapshot_bind.v2",
      source_digest: material.source_digest,
      graph_digest: captured.graph.graph_digest,
      materialization_binding_digest: captured.binding.content_digest,
      data_identity_digest: firstIdentity.content_digest,
    })
    expect(await validateNativeWorkspaceCacheV2(first, cache.bind)).toEqual(cache.validated)
    expect(await readFile(join(cache.sourcePath, "system-prompt.md"))).toEqual(
      Buffer.from("\ufeffalpha  \n\n", "utf8"),
    )
    expect((await stat(join(cache.sourcePath, "system-prompt.md"))).mode & 0o777).toBe(0o444)
    expect((await stat(cache.sourcePath)).mode & 0o777).toBe(0o755)
  })

  it("settles a target linked after the publisher observed it missing", async () => {
    const fixture = await cacheFixture("native-workspace-missing-linked-race")
    const target = join(
      await realpath(fixture.root),
      `.goppi/cache/workspaces-v2/${fixture.material.source_digest.slice(7)}/system-prompt.md`,
    )
    const firstMissing = deferred<void>()
    const winnerLinked = deferred<void>()
    const releaseWinner = deferred<void>()
    let targetLstats = 0
    filesystemRace.lstat = async (delegate, path, ...args) => {
      if (path !== target || targetLstats++ !== 0) return delegate(path, ...args)
      let missing: unknown
      try {
        await delegate(path, ...args)
      } catch (cause) {
        missing = cause
      }
      expect(missing).toMatchObject({ code: "ENOENT" })
      firstMissing.resolve(undefined)
      await winnerLinked.promise
      throw missing
    }
    filesystemRace.link = async (delegate, source, destination, ...args) => {
      await delegate(source, destination, ...args)
      if (destination === target) {
        winnerLinked.resolve(undefined)
        await releaseWinner.promise
      }
    }

    const publishers: Promise<Awaited<ReturnType<typeof materializeNativeWorkspaceCacheV2>>>[] = []
    try {
      const first = materializeNativeWorkspaceCacheV2({
        projectRoot: fixture.root,
        ...fixture.closure,
      })
      publishers.push(first)
      await withTimeout(firstMissing.promise, "first missing observation")
      const second = materializeNativeWorkspaceCacheV2({
        projectRoot: fixture.root,
        ...fixture.closure,
      })
      publishers.push(second)
      await withTimeout(
        first.then(
          () => undefined,
          () => undefined,
        ),
        "first publisher settlement",
      )
      releaseWinner.resolve(undefined)
      const settled = await withTimeout(Promise.allSettled(publishers), "all publishers settlement")
      expect(settled.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"])
      await expectSettledCache(fixture.root, fixture.material.source_digest, settled)
    } finally {
      firstMissing.resolve(undefined)
      winnerLinked.resolve(undefined)
      releaseWinner.resolve(undefined)
      await withTimeout(Promise.allSettled(publishers), "publisher fault cleanup")
    }
  })

  it("settles the EEXIST loser while the winning stage alias remains linked", async () => {
    const fixture = await cacheFixture("native-workspace-eexist-linked-race")
    const target = join(
      await realpath(fixture.root),
      `.goppi/cache/workspaces-v2/${fixture.material.source_digest.slice(7)}/system-prompt.md`,
    )
    const bothAtLink = deferred<void>()
    const winnerLinked = deferred<void>()
    const releaseWinner = deferred<void>()
    let linkCalls = 0
    filesystemRace.link = async (delegate, source, destination, ...args) => {
      if (destination !== target) return delegate(source, destination, ...args)
      linkCalls += 1
      const call = linkCalls
      if (call === 2) bothAtLink.resolve(undefined)
      await bothAtLink.promise
      if (call === 1) {
        await delegate(source, destination, ...args)
        winnerLinked.resolve(undefined)
        await releaseWinner.promise
        return
      }
      await winnerLinked.promise
      await delegate(source, destination, ...args)
    }

    const publishers: Promise<Awaited<ReturnType<typeof materializeNativeWorkspaceCacheV2>>>[] = []
    try {
      const first = materializeNativeWorkspaceCacheV2({
        projectRoot: fixture.root,
        ...fixture.closure,
      })
      const second = materializeNativeWorkspaceCacheV2({
        projectRoot: fixture.root,
        ...fixture.closure,
      })
      publishers.push(first, second)
      await withTimeout(
        Promise.race([first, second]).then(
          () => undefined,
          () => undefined,
        ),
        "EEXIST publisher settlement",
      )
      releaseWinner.resolve(undefined)
      const settled = await withTimeout(Promise.allSettled(publishers), "all publishers settlement")
      expect(settled.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"])
      await expectSettledCache(fixture.root, fixture.material.source_digest, settled)
    } finally {
      bothAtLink.resolve(undefined)
      winnerLinked.resolve(undefined)
      releaseWinner.resolve(undefined)
      await withTimeout(Promise.allSettled(publishers), "publisher fault cleanup")
    }
  })

  it("refuses unowned prefixes and reconstructs a manually removed owned cache", async () => {
    const root = await projectRoot("native-workspace-prefix")
    const identity = (await enrollProjectDataIdentity(root)).identity
    const material = fixtureMaterial()
    const captured = await captureNativeWorkspaceGraphV2({
      projectRoot: root,
      dataIdentity: identity,
      material,
    })
    const closure = await readNativeWorkspaceGraphV2({
      projectRoot: root,
      graphDigest: captured.graph.graph_digest,
      bindingDigest: captured.binding.content_digest,
      expectedDataIdentityDigest: identity.content_digest,
    })
    await ensurePrivateProjectDirectory(root, ".goppi/cache/workspaces-v2")
    const prefix = join(root, `.goppi/cache/workspaces-v2/${material.source_digest.slice(7)}`)
    await mkdir(prefix, { mode: 0o755 })
    await chmod(prefix, 0o755)
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_UNOWNED_PREFIX")
    await rm(prefix, { recursive: true })

    const first = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    await rm(join(first.sourcePath, "memory/context.md"))
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure }),
    ).rejects.toThrow()
    await expect(stat(join(first.sourcePath, "memory/context.md"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await rm(first.sourcePath, { recursive: true })
    await expect(validateNativeWorkspaceCacheV2(root, first.bind)).rejects.toThrow()
    const rebuilt = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    expect(rebuilt.bind).toEqual(first.bind)
    expect(rebuilt.validated.files).toEqual(first.validated.files)

    // A matching owned prefix with no completion is an exact crash prefix, not a new cache.
    await rm(
      join(
        root,
        `.goppi/cache/workspaces-v2-control/${material.source_digest.slice(7)}/completion.json`,
      ),
    )
    await rm(join(rebuilt.sourcePath, "memory/context.md"))
    const resumed = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    expect(resumed.bind).toEqual(first.bind)
    expect(await readFile(join(resumed.sourcePath, "memory/context.md"), "utf8")).toBe(
      " context\t\n",
    )
    await expect(stat(join(root, ".goppi/workspaces"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("fails closed for graph, blob, cache, and data-identity corruption", async () => {
    const root = await projectRoot("native-workspace-corruption")
    const identity = (await enrollProjectDataIdentity(root)).identity
    const material = fixtureMaterial()
    const captured = await captureNativeWorkspaceGraphV2({
      projectRoot: root,
      dataIdentity: identity,
      material,
    })
    const closure = await readNativeWorkspaceGraphV2({
      projectRoot: root,
      graphDigest: captured.graph.graph_digest,
      bindingDigest: captured.binding.content_digest,
      expectedDataIdentityDigest: identity.content_digest,
    })
    expect(() =>
      NativeWorkspaceGraphV2Schema.parse({
        ...captured.graph,
        files: [...captured.graph.files, captured.graph.files[0]],
      }),
    ).toThrow()
    await expect(
      readNativeWorkspaceGraphV2({
        projectRoot: root,
        graphDigest: captured.graph.graph_digest,
        bindingDigest: captured.binding.content_digest,
        expectedDataIdentityDigest: `sha256:${"f".repeat(64)}`,
      }),
    ).rejects.toThrow("NATIVE_WORKSPACE_BINDING_MISMATCH")

    const cache = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    const target = join(cache.sourcePath, "system-prompt.md")
    await chmod(target, 0o644)
    await writeFile(target, "tampered\n")
    await chmod(target, 0o444)
    await expect(validateNativeWorkspaceCacheV2(root, cache.bind)).rejects.toThrow()
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure }),
    ).rejects.toThrow()
    expect(await readFile(target, "utf8")).toBe("tampered\n")

    const blob = captured.binding.objects[0]
    if (blob === undefined) throw new Error("missing blob")
    const blobPath = join(root, `.goppi/objects/sha256/${blob.raw_blob_sha256.slice(7)}.blob`)
    await writeFile(blobPath, "tampered\n", { mode: 0o600 })
    await expect(
      readNativeWorkspaceGraphV2({
        projectRoot: root,
        graphDigest: captured.graph.graph_digest,
        bindingDigest: captured.binding.content_digest,
        expectedDataIdentityDigest: identity.content_digest,
      }),
    ).rejects.toThrow("NATIVE_WORKSPACE_BLOB_MISMATCH")
  })

  it("changes graph identity for content changes and refuses foreign data identity", async () => {
    const root = await projectRoot("native-workspace-identity")
    const foreign = await projectRoot("native-workspace-foreign")
    const identity = (await enrollProjectDataIdentity(root)).identity
    await enrollProjectDataIdentity(foreign)
    const original = await captureNativeWorkspaceGraphV2({
      projectRoot: root,
      dataIdentity: identity,
      material: fixtureMaterial(),
    })
    const changedMaterial = fixtureMaterial("changed\n")
    const changed = await captureNativeWorkspaceGraphV2({
      projectRoot: root,
      dataIdentity: identity,
      material: changedMaterial,
    })
    expect(changed.graph.graph_digest).not.toBe(original.graph.graph_digest)
    expect(changed.graph.source_digest).not.toBe(original.graph.source_digest)
    const closure = await readNativeWorkspaceGraphV2({
      projectRoot: root,
      graphDigest: original.graph.graph_digest,
      bindingDigest: original.binding.content_digest,
      expectedDataIdentityDigest: identity.content_digest,
    })
    const cache = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    await expect(validateNativeWorkspaceCacheV2(foreign, cache.bind)).rejects.toThrow(
      "NATIVE_WORKSPACE_CACHE_IDENTITY_INVALID",
    )
    await expect(
      captureNativeWorkspaceGraphV2({
        projectRoot: foreign,
        dataIdentity: identity,
        material: fixtureMaterial(),
      }),
    ).rejects.toThrow("NATIVE_WORKSPACE_DATA_IDENTITY_MISMATCH")
  })

  it("refuses linked and unexpected cache entries without repairing them", async () => {
    const root = await projectRoot("native-workspace-links")
    const identity = (await enrollProjectDataIdentity(root)).identity
    const captured = await captureNativeWorkspaceGraphV2({
      projectRoot: root,
      dataIdentity: identity,
      material: fixtureMaterial(),
    })
    const closure = await readNativeWorkspaceGraphV2({
      projectRoot: root,
      graphDigest: captured.graph.graph_digest,
      bindingDigest: captured.binding.content_digest,
      expectedDataIdentityDigest: identity.content_digest,
    })
    const cache = await materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure })
    const target = join(cache.sourcePath, "system-prompt.md")
    const hardlink = join(cache.sourcePath, "unexpected-hardlink")
    await link(target, hardlink)
    await expect(validateNativeWorkspaceCacheV2(root, cache.bind)).rejects.toThrow()
    await rm(hardlink)
    const symbolic = join(cache.sourcePath, "unexpected-symbolic")
    await symlink(target, symbolic)
    await expect(validateNativeWorkspaceCacheV2(root, cache.bind)).rejects.toThrow()
    await rm(symbolic)
    expect((await stat(target)).nlink).toBe(1)

    const firstFile = captured.graph.files[0]
    if (firstFile === undefined) throw new Error("missing graph file")
    const firstTarget = join(cache.sourcePath, ...firstFile.path.split("/"))
    const outsideHardlink = join(root, "outside-hardlink")
    await link(firstTarget, outsideHardlink)
    await rm(
      join(
        root,
        `.goppi/cache/workspaces-v2-control/${cache.bind.source_digest.slice(7)}/completion.json`,
      ),
    )
    const staging = join(
      root,
      `.goppi/cache/workspaces-v2-staging/${cache.bind.source_digest.slice(7)}`,
    )
    await rm(staging, { recursive: true })
    const foreignStaging = join(root, "foreign-staging")
    await mkdir(foreignStaging, { mode: 0o700 })
    await symlink(foreignStaging, staging)
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: root, ...closure }),
    ).rejects.toThrow()
    expect((await stat(firstTarget)).nlink).toBe(2)
  })

  it("recovers only an exact owned post-link crash residue", async () => {
    const fixture = await cacheFixture("native-workspace-owned-stage")
    const cache = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    await removeCompletion(fixture.root, fixture.material.source_digest)
    const residue = await createStageResidue(cache.sourcePath, fixture.material.source_digest)
    expect((await stat(residue.target)).nlink).toBe(2)

    const resumed = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    expect(resumed.bind).toEqual(cache.bind)
    expect((await stat(residue.target)).nlink).toBe(1)
    await expect(stat(residue.alias)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(validateNativeWorkspaceCacheV2(fixture.root, resumed.bind)).resolves.toEqual(
      resumed.validated,
    )
  })

  it("refuses wrong-hash and third links without deleting aliases", async () => {
    const wrong = await cacheFixture("native-workspace-wrong-stage")
    const wrongCache = await materializeNativeWorkspaceCacheV2({
      projectRoot: wrong.root,
      ...wrong.closure,
    })
    await removeCompletion(wrong.root, wrong.material.source_digest)
    const wrongResidue = await createStageResidue(
      wrongCache.sourcePath,
      wrong.material.source_digest,
      "f".repeat(64),
    )
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: wrong.root, ...wrong.closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
    expect((await stat(wrongResidue.alias)).isFile()).toBe(true)
    expect((await stat(wrongResidue.target)).nlink).toBe(2)

    const extra = await cacheFixture("native-workspace-third-link")
    const extraCache = await materializeNativeWorkspaceCacheV2({
      projectRoot: extra.root,
      ...extra.closure,
    })
    await removeCompletion(extra.root, extra.material.source_digest)
    const exactResidue = await createStageResidue(
      extraCache.sourcePath,
      extra.material.source_digest,
    )
    const outside = join(extra.root, "outside-third-link")
    await link(exactResidue.target, outside)
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: extra.root, ...extra.closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
    expect((await stat(exactResidue.alias)).isFile()).toBe(true)
    expect((await stat(outside)).isFile()).toBe(true)
    expect((await stat(exactResidue.target)).nlink).toBe(3)
  })

  it("refuses an external-only hardlink while canonical staging remains intact", async () => {
    const fixture = await cacheFixture("native-workspace-external-only-link")
    const cache = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    await removeCompletion(fixture.root, fixture.material.source_digest)
    const target = join(cache.sourcePath, "system-prompt.md")
    const outside = join(fixture.root, "external-only-link")
    await link(target, outside)
    const staging = join(
      fixture.root,
      `.goppi/cache/workspaces-v2-staging/${fixture.material.source_digest.slice(7)}`,
    )
    expect((await stat(staging)).isDirectory()).toBe(true)

    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: fixture.root, ...fixture.closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
    expect((await stat(outside)).isFile()).toBe(true)
    expect((await stat(target)).nlink).toBe(2)
    expect((await stat(staging)).isDirectory()).toBe(true)
  })

  it("refuses an exact-hash same-inode stage with a noncanonical UUID", async () => {
    const fixture = await cacheFixture("native-workspace-malformed-stage-uuid")
    const cache = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    await removeCompletion(fixture.root, fixture.material.source_digest)
    const target = join(cache.sourcePath, "system-prompt.md")
    const staging = join(
      fixture.root,
      `.goppi/cache/workspaces-v2-staging/${fixture.material.source_digest.slice(7)}`,
    )
    const pathHash = createHash("sha256").update("system-prompt.md", "utf8").digest("hex")
    const malformed = join(staging, `.stage-${pathHash}-${"a".repeat(36)}.tmp`)
    await link(target, malformed)

    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: fixture.root, ...fixture.closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
    expect((await stat(malformed)).isFile()).toBe(true)
    expect((await stat(target)).nlink).toBe(2)
  })

  it("accepts a competing publisher unlink immediately before owned cleanup", async () => {
    const fixture = await cacheFixture("native-workspace-unlink-race")
    const cache = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    await removeCompletion(fixture.root, fixture.material.source_digest)
    const residue = await createStageResidue(cache.sourcePath, fixture.material.source_digest)
    let competed = false
    filesystemRace.unlink = async (delegate, path, ...args) => {
      if (path === residue.alias && !competed) {
        competed = true
        await delegate(path, ...args)
      }
      return delegate(path, ...args)
    }

    const resumed = await materializeNativeWorkspaceCacheV2({
      projectRoot: fixture.root,
      ...fixture.closure,
    })
    filesystemRace.unlink = undefined
    expect(competed).toBe(true)
    await expect(stat(residue.alias)).rejects.toMatchObject({ code: "ENOENT" })
    expect((await stat(residue.target)).nlink).toBe(1)
    expect(await readFile(residue.target)).toEqual(Buffer.from("\ufeffalpha  \n\n", "utf8"))
    await expect(validateNativeWorkspaceCacheV2(fixture.root, resumed.bind)).resolves.toEqual(
      resumed.validated,
    )
  })

  it("accepts publisher cleanup during scan and bounds expired reconciliation", async () => {
    const disappearing = await cacheFixture("native-workspace-disappearing-stage")
    const disappearingCache = await materializeNativeWorkspaceCacheV2({
      projectRoot: disappearing.root,
      ...disappearing.closure,
    })
    await removeCompletion(disappearing.root, disappearing.material.source_digest)
    const disappearingResidue = await createStageResidue(
      disappearingCache.sourcePath,
      disappearing.material.source_digest,
    )
    let removed = false
    filesystemRace.lstat = async (delegate, path, ...args) => {
      if (path === disappearingResidue.alias && !removed) {
        removed = true
        await rm(disappearingResidue.alias)
      }
      return delegate(path, ...args)
    }
    const resumed = await materializeNativeWorkspaceCacheV2({
      projectRoot: disappearing.root,
      ...disappearing.closure,
    })
    filesystemRace.lstat = undefined
    expect((await stat(disappearingResidue.target)).nlink).toBe(1)
    await expect(validateNativeWorkspaceCacheV2(disappearing.root, resumed.bind)).resolves.toEqual(
      resumed.validated,
    )

    const replaced = await cacheFixture("native-workspace-replaced-stage")
    const replacedCache = await materializeNativeWorkspaceCacheV2({
      projectRoot: replaced.root,
      ...replaced.closure,
    })
    await removeCompletion(replaced.root, replaced.material.source_digest)
    const replacedResidue = await createStageResidue(
      replacedCache.sourcePath,
      replaced.material.source_digest,
    )
    let candidateReads = 0
    filesystemRace.lstat = async (delegate, path, ...args) => {
      if (path === replacedResidue.alias && ++candidateReads === 2) {
        await rm(replacedResidue.alias)
        await writeFile(replacedResidue.alias, "replacement", { mode: 0o444 })
      }
      return delegate(path, ...args)
    }
    await expect(
      materializeNativeWorkspaceCacheV2({ projectRoot: replaced.root, ...replaced.closure }),
    ).rejects.toThrow("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
    filesystemRace.lstat = undefined
    expect(await readFile(replacedResidue.alias, "utf8")).toBe("replacement")

    const expired = await cacheFixture("native-workspace-expired-stage")
    const expiredCache = await materializeNativeWorkspaceCacheV2({
      projectRoot: expired.root,
      ...expired.closure,
    })
    await removeCompletion(expired.root, expired.material.source_digest)
    const expiredResidue = await createStageResidue(
      expiredCache.sourcePath,
      expired.material.source_digest,
    )
    let deadlineExpired = false
    const now = vi
      .spyOn(performance, "now")
      .mockImplementation(() => (deadlineExpired ? 30_001 : 0))
    filesystemRace.lstat = async (delegate, path, ...args) => {
      const state = await delegate(path, ...args)
      if (path === expiredResidue.target) deadlineExpired = true
      return state
    }
    try {
      await expect(
        materializeNativeWorkspaceCacheV2({ projectRoot: expired.root, ...expired.closure }),
      ).rejects.toThrow("NATIVE_WORKSPACE_OPERATION_LIMIT_EXCEEDED")
    } finally {
      filesystemRace.lstat = undefined
      now.mockRestore()
    }
    expect((await stat(expiredResidue.alias)).isFile()).toBe(true)
    expect((await stat(expiredResidue.target)).nlink).toBe(2)
  })
})

function fixtureMaterial(memory = " context\t\n") {
  const sourceFiles = [
    source("harness/system-prompt.md", "system_prompt", "\ufeffalpha  \n\n"),
    source("harness/memory/context.md", "memory", memory),
  ] as const
  return buildNativeSnapshotMaterial({
    sourceFiles,
    manifest: manifestForFiles(sourceFiles),
    generatedControls: [
      {
        path: `.goppi-runtime/${"a".repeat(16)}/settings.json`,
        content: '{"temperature":0}\n  ',
      },
    ],
  })
}

function source(path: string, component: "system_prompt" | "memory", content: string) {
  return {
    path,
    component,
    content,
    digest: calculateHarnessFileDigest(content),
    bytes: Buffer.byteLength(content, "utf8"),
  } as const
}

async function projectRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`))
  roots.add(root)
  return root
}

async function cacheFixture(prefix: string) {
  const root = await projectRoot(prefix)
  const identity = (await enrollProjectDataIdentity(root)).identity
  const material = fixtureMaterial()
  const captured = await captureNativeWorkspaceGraphV2({
    projectRoot: root,
    dataIdentity: identity,
    material,
  })
  const closure = await readNativeWorkspaceGraphV2({
    projectRoot: root,
    graphDigest: captured.graph.graph_digest,
    bindingDigest: captured.binding.content_digest,
    expectedDataIdentityDigest: identity.content_digest,
  })
  return { root, material, closure }
}

async function removeCompletion(root: string, sourceDigest: string) {
  await rm(
    join(root, `.goppi/cache/workspaces-v2-control/${sourceDigest.slice(7)}/completion.json`),
  )
}

async function createStageResidue(
  sourcePath: string,
  sourceDigest: string,
  pathHash = createHash("sha256").update("system-prompt.md", "utf8").digest("hex"),
) {
  const target = join(sourcePath, "system-prompt.md")
  const root = join(sourcePath, "../../../../")
  const staging = join(root, `.goppi/cache/workspaces-v2-staging/${sourceDigest.slice(7)}`)
  const alias = join(staging, `.stage-${pathHash}-${randomUUID()}.tmp`)
  await link(target, alias)
  return { target, alias }
}

async function expectSettledCache(
  root: string,
  sourceDigest: string,
  settled: readonly PromiseSettledResult<
    Awaited<ReturnType<typeof materializeNativeWorkspaceCacheV2>>
  >[],
) {
  const fulfilled = settled.filter(
    (
      item,
    ): item is PromiseFulfilledResult<
      Awaited<ReturnType<typeof materializeNativeWorkspaceCacheV2>>
    > => item.status === "fulfilled",
  )
  expect(fulfilled).toHaveLength(settled.length)
  expect(fulfilled[1]?.value.bind).toEqual(fulfilled[0]?.value.bind)
  const target = join(root, `.goppi/cache/workspaces-v2/${sourceDigest.slice(7)}/system-prompt.md`)
  expect(await readFile(target)).toEqual(Buffer.from("\ufeffalpha  \n\n", "utf8"))
  expect((await stat(target)).mode & 0o777).toBe(0o444)
  expect((await stat(target)).nlink).toBe(1)
  const staging = join(root, `.goppi/cache/workspaces-v2-staging/${sourceDigest.slice(7)}`)
  expect((await readdir(staging)).filter((name) => name.startsWith(".stage-"))).toEqual([])
  if (fulfilled[0] !== undefined)
    await expect(validateNativeWorkspaceCacheV2(root, fulfilled[0].value.bind)).resolves.toEqual(
      fulfilled[0].value.validated,
    )
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`test barrier timeout: ${label}`)), 5_000)
      }),
    ])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}
