import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { ApplicationError } from "../../src/application/errors.js"
import { initializeProject } from "../../src/application/init.js"
import { sealStageArtifact } from "../../src/artifacts/contracts.js"
import { createFileStageArtifactStore } from "../../src/artifacts/store.js"
import { createEvalsetDraft } from "../../src/evalset/authoring.js"
import { storeEvalsetDraft } from "../../src/evalset/storage.js"
import { sealStageStopReceipt } from "../../src/measurement/receipts.js"
import {
  atomicWriteCanonicalJson,
  readProjectFile,
  reserveRunDirectory,
} from "../../src/project/artifacts.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"
import { createSyntheticPrivateConfirmArtifact } from "../fixtures/pilot/private-confirm.js"
import { createSyntheticPilotEvalset } from "../fixtures/pilot/synthetic-evalset.js"

describe("persisted filesystem boundaries", () => {
  it("rejects malformed artifact identifiers before constructing a path", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-artifact-id-"))
    const store = createFileStageArtifactStore(root)

    // When / Then
    expect(() => store.artifactPath("../../outside", DIGEST_A)).toThrowError(
      expect.objectContaining({ code: "IDENTIFIER_INVALID" }),
    )
    expect(() => store.referencePath(DIGEST_A, "held_out", "../../outside")).toThrowError(
      expect.objectContaining({ code: "IDENTIFIER_INVALID" }),
    )
    await expect(store.get("not-a-digest", "same_batch", DIGEST_B)).rejects.toMatchObject({
      code: "IDENTIFIER_INVALID",
    })
  })

  it("rejects symlinked artifact roots and intermediate run directories", async () => {
    // Given
    const project = await mkdtemp(join(tmpdir(), "goppi-artifact-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-artifact-outside-"))
    const linkedRoot = join(project, ".goppi")
    await symlink(outside, linkedRoot)
    const linkedStore = createFileStageArtifactStore(linkedRoot)
    const normalRoot = join(project, "normal-store")
    await mkdir(join(normalRoot, "runs"), { recursive: true, mode: 0o700 })
    await symlink(outside, join(normalRoot, "runs", DIGEST_A.slice("sha256:".length)))
    const intermediateStore = createFileStageArtifactStore(normalRoot)

    // When / Then
    await expect(linkedStore.get(DIGEST_A, "same_batch", DIGEST_B)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    await expect(linkedStore.put(closedArtifact())).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    await expect(intermediateStore.get(DIGEST_A, "same_batch", DIGEST_B)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    await expect(intermediateStore.put(closedArtifact())).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("rejects symlinked reservation roots and existing run directories", async () => {
    // Given
    const project = await mkdtemp(join(tmpdir(), "goppi-reservation-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-reservation-outside-"))
    const linkedRoot = join(project, "runs-link")
    await symlink(outside, linkedRoot)
    const runsRoot = join(project, "runs")
    await mkdir(runsRoot)
    await symlink(outside, join(runsRoot, DIGEST_A.slice("sha256:".length)))

    // When / Then
    await expect(reserveRunDirectory(linkedRoot, DIGEST_A)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
    await expect(reserveRunDirectory(runsRoot, DIGEST_A)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("rejects an atomic write through an intermediate symlink", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-atomic-outside-"))
    await symlink(outside, join(root, "escape"))
    const target = join(root, "escape", "deep", "inventory.json")

    // When / Then
    await expect(
      atomicWriteCanonicalJson({ target, value: { escaped: true } }),
    ).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
  })

  it("does not create a missing immutable parent when it is required to exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-immutable-parent-required-"))
    const parent = join(root, ".goppi", "runs", "live", "resume-replays")
    const relative = ".goppi/runs/live/resume-replays/attempt.json"
    await mkdir(dirname(parent), { recursive: true, mode: 0o700 })

    await expect(
      writeImmutableProjectJson(
        root,
        relative,
        { attempt: "missing-parent" },
        { parent: "require_existing" },
      ),
    ).rejects.toMatchObject({ name: "ProjectError" })
    await expect(lstat(parent)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps the default immutable parent creation and canonical bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-immutable-parent-default-"))
    const relative = ".goppi/runs/live/resume-replays/attempt.json"

    await expect(writeImmutableProjectJson(root, relative, { preserved: true })).resolves.toBe(
      "created",
    )
    expect(await readFile(join(root, relative), "utf8")).toBe('{"preserved":true}\n')
  })

  it("does not recreate an atomic replacement parent deleted before rename", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-parent-deleted-"))
    const directory = join(root, "transport-waits")
    const target = join(directory, "attempt.json")
    await mkdir(directory, { mode: 0o700 })
    await writeFile(target, '{"state":"waiting"}\n', { mode: 0o600 })

    await expect(
      atomicWriteCanonicalJson({
        target,
        value: { state: "connected" },
        parent: "require_existing",
        beforeRename: () => rm(directory, { recursive: true }),
      }),
    ).rejects.toMatchObject({ name: "ProjectError" })
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each(["symlink", "directory_swap", "wrong_mode"] as const)(
    "refuses an atomic replacement after a required parent %s",
    async (mutation) => {
      const root = await mkdtemp(join(tmpdir(), `goppi-atomic-parent-${mutation}-`))
      const directory = join(root, "transport-waits")
      const displaced = join(root, "transport-waits-displaced")
      const target = join(directory, "attempt.json")
      const outside = await mkdtemp(join(tmpdir(), "goppi-atomic-parent-outside-"))
      const outsideMarker = join(outside, "protected")
      await mkdir(directory, { mode: 0o700 })
      await writeFile(target, '{"state":"waiting"}\n', { mode: 0o600 })
      await writeFile(outsideMarker, "protected\n", { mode: 0o600 })

      await expect(
        atomicWriteCanonicalJson({
          target,
          value: { state: "connected" },
          parent: "require_existing",
          beforeRename: async () => {
            if (mutation === "wrong_mode") {
              await chmod(directory, 0o755)
              return
            }
            await rename(directory, displaced)
            if (mutation === "symlink") await symlink(outside, directory)
            else await mkdir(directory, { mode: 0o700 })
          },
        }),
      ).rejects.toMatchObject({ name: "ProjectError" })

      expect(await readFile(outsideMarker, "utf8")).toBe("protected\n")
      if (mutation === "wrong_mode") {
        expect((await lstat(directory)).mode & 0o777).toBe(0o755)
        expect(await readFile(target, "utf8")).toBe('{"state":"waiting"}\n')
      } else {
        expect(await readFile(join(displaced, "attempt.json"), "utf8")).toBe(
          '{"state":"waiting"}\n',
        )
        if (mutation === "symlink") expect((await lstat(directory)).isSymbolicLink()).toBe(true)
        else expect(await readdir(directory)).toEqual([])
      }
    },
  )

  it("refuses a concurrent target replacement before atomic rename", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-target-replaced-"))
    const directory = join(root, "transport-waits")
    const target = join(directory, "attempt.json")
    const displaced = join(directory, "attempt-original.json")
    await mkdir(directory, { mode: 0o700 })
    await writeFile(target, '{"state":"waiting"}\n', { mode: 0o600 })

    await expect(
      atomicWriteCanonicalJson({
        target,
        value: { state: "connected" },
        parent: "require_existing",
        beforeRename: async () => {
          await rename(target, displaced)
          await writeFile(target, "attacker\n", { mode: 0o600 })
        },
      }),
    ).rejects.toMatchObject({ name: "ProjectError" })
    expect(await readFile(target, "utf8")).toBe("attacker\n")
    expect(await readFile(displaced, "utf8")).toBe('{"state":"waiting"}\n')
  })

  it("does not follow a swapped directory while cleaning an interrupted atomic write", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cleanup-swap-"))
    const directory = join(root, "work")
    const displaced = join(root, "displaced")
    const outside = await mkdtemp(join(tmpdir(), "goppi-cleanup-outside-"))
    await mkdir(directory)
    let outsideMarker = ""

    const action = atomicWriteCanonicalJson({
      target: join(directory, "inventory.json"),
      value: { state: "new" },
      beforeRename: async () => {
        const temporaryName = (await readdir(directory)).find((name) => name.endsWith(".tmp"))
        if (temporaryName === undefined) throw new Error("atomic temporary file not found")
        await rename(directory, displaced)
        await symlink(outside, directory)
        outsideMarker = join(outside, temporaryName)
        await writeFile(outsideMarker, "protected\n", "utf8")
      },
    })

    await expect(action).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
    expect(await readFile(outsideMarker, "utf8")).toBe("protected\n")
  })

  it("does not unlink a colliding temporary that this atomic write did not create", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-atomic-collision-"))
    const target = join(root, "inventory.json")
    const uuid = "123e4567-e89b-42d3-a456-426614174000"
    const temporary = join(root, `.inventory.json.${process.pid}.${uuid}.tmp`)
    await writeFile(temporary, "protected\n", { mode: 0o600 })
    const randomUuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid)

    try {
      await expect(
        atomicWriteCanonicalJson({ target, value: { state: "new" } }),
      ).rejects.toMatchObject({ code: "ATOMIC_WRITE_FAILED" })
    } finally {
      randomUuid.mockRestore()
    }
    expect(await readFile(temporary, "utf8")).toBe("protected\n")
  })

  it("allows only one non-identical immutable project writer to win", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-immutable-race-"))
    const path = ".goppi/evalset/draft/race.json"

    // When
    const results = await Promise.allSettled([
      writeImmutableProjectJson(root, path, { writer: "first" }),
      writeImmutableProjectJson(root, path, { writer: "second" }),
    ])
    const stored = JSON.parse(await readFile(join(root, path), "utf8"))

    // Then
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    expect(["first", "second"]).toContain(stored.writer)
  })

  it("rejects an immutable target symlink without modifying its referent", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-immutable-link-"))
    const outside = join(await mkdtemp(join(tmpdir(), "goppi-immutable-referent-")), "data.json")
    await writeFile(outside, '{"protected":true}\n', "utf8")
    await mkdir(join(root, ".goppi", "evalset"), { recursive: true, mode: 0o700 })
    await symlink(outside, join(root, ".goppi", "evalset", "draft.json"))

    // When / Then
    await expect(
      writeImmutableProjectJson(root, ".goppi/evalset/draft.json", { protected: false }),
    ).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
    expect(await readFile(outside, "utf8")).toBe('{"protected":true}\n')
  })

  it("rejects an immutable target hard link without changing referent permissions", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-immutable-hardlink-"))
    const outside = join(await mkdtemp(join(tmpdir(), "goppi-hardlink-referent-")), "data.json")
    await writeFile(outside, '{"protected":true}\n', { encoding: "utf8", mode: 0o644 })
    await mkdir(join(root, ".goppi", "evalset"), { recursive: true, mode: 0o700 })
    await link(outside, join(root, ".goppi", "evalset", "draft.json"))

    // When / Then
    await expect(
      writeImmutableProjectJson(root, ".goppi/evalset/draft.json", { protected: false }),
    ).rejects.toMatchObject({ code: "PATH_INVALID" })
    expect((await lstat(outside)).mode & 0o077).toBe(0o044)
  })

  it("rejects an evalset store rooted through a symlink", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-evalset-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-evalset-outside-"))
    const projectFile = join(root, "goppi.json")
    await writeFile(projectFile, "{}\n", "utf8")
    await symlink(outside, join(root, ".goppi"))
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = createEvalsetDraft({
      schema: "goppi.evalset_draft.v1",
      evalset,
      private_confirm_digest: privateConfirm.content_digest,
    })

    // When / Then
    await expect(storeEvalsetDraft(projectFile, draft, privateConfirm)).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it.each([".goppi", ".goppi/evalset", ".goppi/evalset/draft"])(
    "rejects widened established directory permissions without repairing %s",
    async (relativeDirectory) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-init-permissions-"))
      await mkdir(join(root, "harness"))
      await initializeProject(root, "./harness")
      const directory = join(root, ...relativeDirectory.split("/"))
      await chmod(directory, 0o755)

      await expect(initializeProject(root, "./harness")).rejects.toMatchObject({
        code: "PATH_INVALID",
      })
      expect((await lstat(directory)).mode & 0o077).toBe(0o055)
    },
  )

  it("rejects widened durable file permissions on read without repairing them", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-read-permissions-"))
    const relative = ".goppi/objects/content.json"
    await writeImmutableProjectJson(root, relative, { stable: true })
    const target = join(root, relative)
    await chmod(target, 0o644)

    await expect(readProjectFile(root, relative)).rejects.toMatchObject({ code: "PATH_INVALID" })
    expect((await lstat(target)).mode & 0o077).toBe(0o044)
  })

  const publicationAncestorDepths = [
    ["goppi", 1],
    ["runs", 2],
    ["run", 3],
    ["store", 4],
    ["group", 5],
    ["entry", 6],
  ] as const

  it.each(
    publicationAncestorDepths.flatMap(([label, depth]) =>
      (["symlink", "replacement", "mode_0755", "file_directory_swap"] as const).map(
        (mutation) => [label, depth, mutation] as const,
      ),
    ),
  )(
    "PUB-09 rejects a static %s ancestor %s without repairing it",
    async (_label, depth, mutation) => {
      const fixture = await publicationAncestorFixture()
      const ancestor = join(fixture.root, ...fixture.segments.slice(0, depth))
      const displaced = `${ancestor}.displaced`
      const outside = await mkdtemp(join(tmpdir(), "goppi-publication-outside-"))
      const outsideMarker = join(outside, "protected")
      await writeFile(outsideMarker, "protected", { mode: 0o600 })
      if (mutation === "mode_0755") await chmod(ancestor, 0o755)
      else {
        await rename(ancestor, displaced)
        if (mutation === "symlink") await symlink(outside, ancestor)
        else if (mutation === "replacement") await mkdir(ancestor, { mode: 0o755 })
        else await writeFile(ancestor, "attacker", { mode: 0o600 })
      }

      await expect(
        writeImmutableProjectJson(fixture.root, fixture.relative, { published: true }),
      ).rejects.toMatchObject({
        code: mutation === "symlink" ? "PATH_SYMLINK_REJECTED" : "PATH_INVALID",
      })
      expect(await readFile(outsideMarker, "utf8")).toBe("protected")
      if (mutation === "mode_0755") expect((await lstat(ancestor)).mode & 0o777).toBe(0o755)
      else if (mutation === "file_directory_swap")
        expect(await readFile(ancestor, "utf8")).toBe("attacker")
      else if (mutation === "symlink") expect((await lstat(ancestor)).isSymbolicLink()).toBe(true)
      else expect((await lstat(ancestor)).mode & 0o777).toBe(0o755)
    },
  )

  it.each(["symlink", "replacement", "mode_0644", "file_directory_swap"] as const)(
    "PUB-09 rejects a target entry %s without repairing it",
    async (mutation) => {
      const fixture = await publicationAncestorFixture()
      const outside = join(await mkdtemp(join(tmpdir(), "goppi-target-outside-")), "protected")
      await writeFile(outside, "protected", { mode: 0o600 })
      const displaced = `${fixture.target}.displaced`
      await rename(fixture.target, displaced)
      if (mutation === "symlink") await symlink(outside, fixture.target)
      else if (mutation === "file_directory_swap") await mkdir(fixture.target, { mode: 0o700 })
      else
        await writeFile(fixture.target, "attacker", {
          mode: mutation === "mode_0644" || mutation === "replacement" ? 0o644 : 0o600,
        })

      await expect(
        writeImmutableProjectJson(fixture.root, fixture.relative, { published: true }),
      ).rejects.toMatchObject({
        code: mutation === "symlink" ? "PATH_SYMLINK_REJECTED" : "PATH_INVALID",
      })
      expect(await readFile(outside, "utf8")).toBe("protected")
      expect(await readFile(displaced, "utf8")).toBe(fixture.originalBytes)
      if (mutation === "symlink") expect((await lstat(fixture.target)).isSymbolicLink()).toBe(true)
      else if (mutation === "file_directory_swap")
        expect((await lstat(fixture.target)).isDirectory()).toBe(true)
      else expect(await readFile(fixture.target, "utf8")).toBe("attacker")
    },
  )

  describe.runIf(typeof process.geteuid === "function" && process.geteuid() === 0)(
    "publication ownership boundary",
    () => {
      it.each(publicationAncestorDepths)(
        "PUB-09 rejects a wrong-owner %s ancestor without repairing ownership",
        async (_label, depth) => {
          const fixture = await publicationAncestorFixture()
          const ancestor = join(fixture.root, ...fixture.segments.slice(0, depth))
          await chown(ancestor, 1, (await lstat(ancestor)).gid)

          await expect(
            writeImmutableProjectJson(fixture.root, fixture.relative, { published: true }),
          ).rejects.toMatchObject({ code: "PATH_INVALID" })
          expect((await lstat(ancestor)).uid).toBe(1)
        },
      )
    },
  )

  it("rejects symlinked layout components", async () => {
    const outside = await mkdtemp(join(tmpdir(), "goppi-init-outside-"))

    const linkedRoot = await mkdtemp(join(tmpdir(), "goppi-init-link-"))
    await mkdir(join(linkedRoot, "harness"))
    await symlink(outside, join(linkedRoot, ".goppi"))
    await expect(initializeProject(linkedRoot, "./harness")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })

    const linkedTargetRoot = await mkdtemp(join(tmpdir(), "goppi-init-target-link-"))
    await symlink(outside, join(linkedTargetRoot, "harness"))
    await expect(initializeProject(linkedTargetRoot, "./harness")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("does not expose absolute project paths in typed init error context", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-init-error-context-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-init-error-outside-"))

    try {
      await initializeProject(root, outside)
      throw new Error("expected initialization to reject an external target")
    } catch (cause) {
      if (!(cause instanceof ApplicationError)) throw cause
      expect(cause).toMatchObject({ code: "INIT_TARGET_INVALID", context: {} })
      expect(JSON.stringify(cause)).not.toContain(root)
      expect(JSON.stringify(cause)).not.toContain(outside)
    }
  })
})

function closedArtifact() {
  const stopReceipt = sealStageStopReceipt({
    schema: "goppi.stage_stop_receipt.v1",
    run_id: DIGEST_A,
    stage: "same_batch",
    stage_input_digest: DIGEST_B,
    reason: "partial",
    hard_failures: [],
    limitations: ["security fixture"],
  })
  return sealStageArtifact({
    schema: "goppi.cycle_stage_artifact.v1",
    run_id: DIGEST_A,
    stage: "same_batch",
    stage_input_digest: DIGEST_B,
    status: "closed",
    from_state: "proposed",
    next_state: "proposed",
    classification: "indeterminate",
    stop_receipt: stopReceipt,
    reason_codes: ["partial_stage"],
    hard_failures: [],
    limitations: stopReceipt.limitations,
    decision: {
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    },
  })
}

async function publicationAncestorFixture(): Promise<{
  readonly root: string
  readonly segments: readonly string[]
  readonly relative: string
  readonly target: string
  readonly originalBytes: string
}> {
  const root = await mkdtemp(join(tmpdir(), "goppi-publication-ancestor-"))
  const segments = [
    ".goppi",
    "runs",
    DIGEST_A.slice("sha256:".length),
    "store",
    "group",
    DIGEST_B.slice("sha256:".length),
  ] as const
  await mkdir(join(root, ...segments), { recursive: true, mode: 0o700 })
  const relative = `${segments.join("/")}/value.json`
  await writeImmutableProjectJson(root, relative, { stable: true })
  const target = join(root, relative)
  return { root, segments, relative, target, originalBytes: await readFile(target, "utf8") }
}
