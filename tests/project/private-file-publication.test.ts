import { type ChildProcess, fork } from "node:child_process"
import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest"

import {
  ensurePrivateProjectDirectory,
  projectFileExists,
  readProjectFile,
} from "../../src/project/artifacts.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import {
  assertNoOrphanPrivateFilePublication,
  isPublicationScanBudgetExhausted,
  type PrivateFilePublicationScanCounters,
  publishPrivateFileNoReplace,
} from "../../src/project/private-filesystem.js"
import { UNALLOCATABLE_PID } from "../runtime/unallocatable-pid.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { addOrdinaryPrivateFiles, MANY_ORDINARY_FILES } from "./ordinary-private-files.js"

const { GOPPI_PUBLICATION_WORKER: workerMode } = process.env

if (workerMode) {
  void runWorker(workerMode)
} else {
  describe("immutable publication classification", () => {
    it("PUB-02 accepts an exact immutable object idempotently without replacing it", async () => {
      const root = await temporaryDirectory("goppi-generic-exact-")
      const relative = ".goppi/objects/value.json"
      const value = { schema: "fixture.v1", value: "expected" }
      await expect(writeImmutableProjectJson(root, relative, value)).resolves.toBe("created")
      const target = join(root, relative)
      const before = await lstat(target)
      const bytes = await readFile(target, "utf8")

      await expect(writeImmutableProjectJson(root, relative, value)).resolves.toBe("existing")

      const after = await lstat(target)
      expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino })
      expect(await readFile(target, "utf8")).toBe(bytes)
      expect(after.nlink).toBe(1)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it("PUB-03 rejects a different immutable object without replacing the winner", async () => {
      const root = await temporaryDirectory("goppi-generic-different-")
      const relative = ".goppi/objects/value.json"
      const winner = { schema: "fixture.v1", value: "winner" }
      await writeImmutableProjectJson(root, relative, winner)
      const target = join(root, relative)
      const before = await lstat(target)
      const bytes = await readFile(target, "utf8")

      await expect(
        writeImmutableProjectJson(root, relative, { schema: "fixture.v1", value: "loser" }),
      ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })

      const after = await lstat(target)
      expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino })
      expect(await readFile(target, "utf8")).toBe(bytes)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it.each([
      ["malformed", "{"],
      ["partial", '{"schema":"fixture.v1"'],
      ["canonical-byte-different", '{"schema":"fixture.v1","value":"different"}\n'],
      ["whitespace-different", '{ "schema": "fixture.v1", "value": "expected" }\n'],
      ["key-order-different", '{"value":"expected","schema":"fixture.v1"}\n'],
      ["missing-final-newline", '{"schema":"fixture.v1","value":"expected"}'],
    ] as const)(
      "PUB-04 classifies generic %s bytes as IMMUTABLE_CONFLICT",
      async (_caseName, existingBytes) => {
        const root = await temporaryDirectory("goppi-generic-byte-conflict-")
        const relative = ".goppi/objects/value.json"
        await ensurePrivateProjectDirectory(root, ".goppi/objects")
        await writeFile(join(root, relative), existingBytes, { encoding: "utf8", mode: 0o600 })

        await expect(
          writeImmutableProjectJson(root, relative, { schema: "fixture.v1", value: "expected" }),
        ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
        await expect(readFile(join(root, relative), "utf8")).resolves.toBe(existingBytes)
      },
    )
  })

  describe("interrupted hard-link publication", () => {
    it("names a process id nothing on this machine can hold", () => {
      // The abandoned-temporary cases below only reach PATH_INVALID while the pid in the file name
      // is dead; a live one is a writer mid-publication, and the scan waits it out until its pass
      // budget is gone. This pins that premise, so lowering the constant to something an operating
      // system can allocate fails here by naming the cause instead of below as a budget exhaustion.
      expect(() => process.kill(UNALLOCATABLE_PID, 0)).toThrowError(
        expect.objectContaining({ code: "ESRCH" }),
      )
    })

    it("PUB-07 reads past a dead writer's completed publication and the next write removes its temporary", async () => {
      const root = await temporaryDirectory("goppi-immutable-shared-residue-")
      const relative = ".goppi/objects/content.json"
      const value = { schema: "fixture.v1", value: "stable" }
      await writeImmutableProjectJson(root, relative, value)
      const target = join(await realpath(root), relative)
      const bytes = await readFileWithoutScan(target)
      const temporary = abandonedTemporaryPath(target)
      await link(target, temporary)
      const { ino } = await lstat(target)

      await expect(readProjectFile(root, relative)).resolves.toBe(bytes)
      await expect(assertNoOrphanPrivateFilePublication(target, "content.json")).resolves.toEqual([
        {
          temporaryName: basename(temporary),
          targetName: "content.json",
          state: "completed",
          identity: expect.objectContaining({}),
        },
      ])
      expect((await lstat(target)).nlink).toBe(2)
      expect((await lstat(temporary)).nlink).toBe(2)

      await expect(writeImmutableProjectJson(root, relative, value)).resolves.toBe("existing")
      expect(await lstat(target)).toMatchObject({ ino, nlink: 1 })
      expect(await matchingTemporarySiblings(target)).toEqual([])
      await expect(readProjectFile(root, relative)).resolves.toBe(bytes)
    })

    it("PUB-07 reads a dead writer's pre-link temporary as nothing published and the next write removes it", async () => {
      const root = await temporaryDirectory("goppi-pre-link-residue-")
      const relative = ".goppi/objects/content.json"
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const temporary = abandonedTemporaryPath(target)
      await writeFile(temporary, "partial", { mode: 0o600 })

      await expect(readProjectFile(root, relative)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(projectFileExists(root, relative)).resolves.toBe(false)
      await expect(assertNoOrphanPrivateFilePublication(target, "content.json")).resolves.toEqual([
        expect.objectContaining({ temporaryName: basename(temporary), state: "pre_link" }),
      ])
      expect(await readFileWithoutScan(temporary)).toBe("partial")

      await expect(writeImmutableProjectJson(root, relative, { stable: true })).resolves.toBe(
        "created",
      )
      expect(await readdir(directory)).toEqual(["content.json"])
      expect((await lstat(target)).nlink).toBe(1)
    })

    it.each(["pre_link", "completed"] as const)(
      "PUB-07 lets a neighbour's dead %s residue neither block a read nor survive a write",
      async (state) => {
        const root = await temporaryDirectory("goppi-neighbour-residue-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const neighbour = join(directory, "neighbour.json")
        const temporary = abandonedTemporaryPath(neighbour)
        await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        if (state === "completed") {
          await writeImmutableProjectJson(root, ".goppi/objects/neighbour.json", { other: true })
          await link(neighbour, temporary)
        } else {
          await writeFile(temporary, "partial", { mode: 0o600 })
        }
        expect(await readdir(directory)).toContain(basename(temporary))

        if (state === "completed")
          await expect(readProjectFile(root, ".goppi/objects/neighbour.json")).resolves.toBe(
            '{"other":true}\n',
          )
        await expect(readProjectFile(root, ".goppi/objects/content.json")).resolves.toBe(
          '{"stable":true}\n',
        )
        expect(await readdir(directory)).toContain(basename(temporary))

        await expect(
          writeImmutableProjectJson(root, ".goppi/objects/third.json", { third: true }),
        ).resolves.toBe("created")
        expect((await readdir(directory)).sort()).toEqual(
          [
            "content.json",
            "third.json",
            ...(state === "completed" ? ["neighbour.json"] : []),
          ].sort(),
        )
        if (state === "completed") expect((await lstat(neighbour)).nlink).toBe(1)
      },
    )

    // A live PID's one-link temporary is PUB-11's stable_live_pid: a writer to wait for.
    // A live PID's completed-shape two-link temporary paired with its own target is also a writer
    // at work (between linkSync and unlink), so exhausting scan passes reports budget exhaustion
    // rather than PATH_INVALID while still failing closed without touching the directory.
    const unresolvableResidue = [
      // A two-link temporary whose other name is not its target.
      "linked_elsewhere",
      // The target is the temporary's inode, but a third name holds it too.
      "third_link",
      // A two-link temporary beside a target that is another file.
      "linked_beside_other_target",
      "not_private_mode",
      "symbolic_link",
      // A live (or reused) PID is a writer at work, never residue.
      "live_pid_completed",
    ] as const

    it.each(unresolvableResidue)(
      "PUB-07 keeps refusing residue that is neither crash shape: %s",
      async (kind) => {
        const root = await temporaryDirectory("goppi-unresolvable-residue-")
        const relative = ".goppi/objects/content.json"
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        const temporary =
          kind === "live_pid_completed"
            ? ownedTemporaryPath(target)
            : abandonedTemporaryPath(target)
        const elsewhere = join(directory, "elsewhere")
        if (kind === "not_private_mode") {
          await writeFile(temporary, "partial", { mode: 0o600 })
          await chmod(temporary, 0o644)
        } else if (kind === "linked_elsewhere" || kind === "linked_beside_other_target") {
          if (kind === "linked_beside_other_target")
            await writeImmutableProjectJson(root, relative, { stable: true })
          await writeFile(temporary, "partial", { mode: 0o600 })
          await link(temporary, elsewhere)
        } else if (kind === "symbolic_link") {
          await writeFile(elsewhere, "partial", { mode: 0o600 })
          await symlink(elsewhere, temporary)
        } else {
          await writeImmutableProjectJson(root, relative, { stable: true })
          await link(target, temporary)
          if (kind === "third_link") await link(target, elsewhere)
        }
        const before = await directorySnapshot(directory)
        const expectedCode =
          kind === "live_pid_completed" ? "PUBLICATION_SCAN_BUDGET_EXHAUSTED" : "PATH_INVALID"

        const refusal = await assertNoOrphanPrivateFilePublication(target, "content.json").then(
          () => undefined,
          (cause: unknown) => cause,
        )
        expect(refusal).toMatchObject({ code: expectedCode })
        expect(isPublicationScanBudgetExhausted(refusal)).toBe(kind === "live_pid_completed")
        await expect(readProjectFile(root, relative)).rejects.toMatchObject({
          code: expectedCode,
        })
        await expect(
          writeImmutableProjectJson(root, ".goppi/objects/other.json", { other: true }),
        ).rejects.toMatchObject({ code: expectedCode })
        expect(await directorySnapshot(directory)).toEqual(before)
      },
    )

    it.each(["pre_link", "completed"] as const)(
      "PUB-07 refuses to remove a dead %s temporary whose name changes before the unlink",
      async (state) => {
        const root = await temporaryDirectory("goppi-residue-swap-")
        const relative = ".goppi/objects/content.json"
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        const temporary = abandonedTemporaryPath(target)
        if (state === "completed") {
          await writeImmutableProjectJson(root, relative, { stable: true })
          await link(target, temporary)
        } else {
          await writeFile(temporary, "partial", { mode: 0o600 })
        }
        const replacement = join(directory, "replacement")
        await writeFile(replacement, "replacement", { mode: 0o600 })
        const { ino: replacementIno } = await lstat(replacement)

        await expect(
          publishPrivateFileNoReplace({
            target: join(directory, "other.json"),
            artifact: "other.json",
            content: "other\n",
            scan: {
              observer_validated_external_temp: async (observation) => {
                if (observation.temporary === temporary) await rename(replacement, temporary)
              },
            },
          }),
        ).rejects.toMatchObject({ code: expect.stringMatching(/^PATH_/) })
        expect(await lstat(temporary)).toMatchObject({ ino: replacementIno, nlink: 1 })
        expect(await readFileWithoutScan(temporary)).toBe("replacement")
        if (state === "completed") expect((await lstat(target)).nlink).toBe(1)
        await expect(lstat(join(directory, "other.json"))).rejects.toMatchObject({
          code: "ENOENT",
        })
      },
    )

    it("PUB-07 never leaves a completed record without a name when its target moves before the unlink", async () => {
      const root = await temporaryDirectory("goppi-residue-target-move-")
      const relative = ".goppi/objects/content.json"
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      await writeImmutableProjectJson(root, relative, { stable: true })
      const temporary = abandonedTemporaryPath(target)
      await link(target, temporary)
      const moved = join(directory, "moved")

      await expect(
        publishPrivateFileNoReplace({
          target: join(directory, "other.json"),
          artifact: "other.json",
          content: "other\n",
          scan: {
            observer_validated_external_temp: async (observation) => {
              if (observation.temporary === temporary) await rename(target, moved)
            },
          },
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })
      expect((await lstat(temporary)).nlink).toBe(2)
      expect(await readFileWithoutScan(temporary)).toBe('{"stable":true}\n')
    })

    it.each(["pre_link", "completed"] as const)(
      "PUB-07 reads the directory again when another publication removed the same dead %s temporary first",
      async (state) => {
        const root = await temporaryDirectory("goppi-residue-removal-race-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        const temporary = abandonedTemporaryPath(target)
        if (state === "completed") {
          await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
          await link(target, temporary)
        } else {
          await writeFile(temporary, "partial", { mode: 0o600 })
        }
        let raced = false

        // The first publication holds the temporary open to remove it when the second one, run
        // to completion inside that window, removes it first.
        await expect(
          publishPrivateFileNoReplace({
            target: join(directory, "first.json"),
            artifact: "first.json",
            content: "first\n",
            scan: {
              observer_validated_external_temp: async (observation) => {
                if (raced || observation.temporary !== temporary) return
                raced = true
                await expect(
                  publishPrivateFileNoReplace({
                    target: join(directory, "second.json"),
                    artifact: "second.json",
                    content: "second\n",
                  }),
                ).resolves.toBe("created")
              },
            },
          }),
        ).resolves.toBe("created")
        expect(raced).toBe(true)
        expect((await readdir(directory)).sort()).toEqual(
          [...(state === "completed" ? ["content.json"] : []), "first.json", "second.json"].sort(),
        )
        if (state === "completed") expect((await lstat(target)).nlink).toBe(1)
      },
    )

    it.each(["pre_link", "completed"] as const)(
      "PUB-07 lets concurrent publications and reads share one dead %s temporary without a refusal",
      async (state) => {
        const root = await temporaryDirectory("goppi-residue-concurrent-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        for (let round = 0; round < 8; round += 1) {
          const temporary = abandonedTemporaryPath(target)
          if (state === "completed") await link(target, temporary)
          else await writeFile(temporary, "partial", { mode: 0o600 })
          const names = Array.from({ length: 6 }, (_, index) => `round-${round}-${index}.json`)

          const outcomes = await Promise.all([
            ...names.map((name) =>
              publishPrivateFileNoReplace({
                target: join(directory, name),
                artifact: name,
                content: `${name}\n`,
              }),
            ),
            readProjectFile(root, ".goppi/objects/content.json"),
            readProjectFile(root, ".goppi/objects/content.json"),
          ])

          expect(outcomes).toEqual([
            ...names.map(() => "created"),
            '{"stable":true}\n',
            '{"stable":true}\n',
          ])
          await expect(lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" })
          expect((await lstat(target)).nlink).toBe(1)
        }
      },
    )

    it("PUB-07 leaves a temporary whose PID probe fails other than ESRCH to a writer at work", async () => {
      const root = await temporaryDirectory("goppi-residue-unprobed-pid-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const temporary = abandonedTemporaryPath(join(directory, "content.json"))
      await writeFile(temporary, "partial", { mode: 0o600 })
      const kill = process.kill.bind(process)
      const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === UNALLOCATABLE_PID && signal === 0)
          throw Object.assign(new Error("probe unavailable"), { code: "EIO" })
        return kill(pid, signal)
      })
      onTestFinished(() => probe.mockRestore())

      // Only ESRCH says no process holds the PID; any other failure says nothing about a writer.
      await expect(
        writeImmutableProjectJson(root, ".goppi/objects/other.json", { other: true }),
      ).rejects.toMatchObject({ code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED" })
      expect(await readFileWithoutScan(temporary)).toBe("partial")
    })

    it("PUB-11 refuses a reserved name whose PID no process can hold", async () => {
      const root = await temporaryDirectory("goppi-residue-impossible-pid-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      // Above the largest pid_t: no writer named it, so it is no temporary of theirs.
      const temporary = temporaryPath(join(directory, "content.json"), 3_000_000_000)
      await writeFile(temporary, "partial", { mode: 0o600 })

      await expect(
        writeImmutableProjectJson(root, ".goppi/objects/other.json", { other: true }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })
      expect(await readFileWithoutScan(temporary)).toBe("partial")
    })
  })

  describe("live hard-link publication identity", () => {
    it("excludes its own publication interval from an existing-target rescan", async () => {
      const root = await temporaryDirectory("goppi-publication-rescan-pause-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const content = '{"stable":true}\n'
      await writeFile(target, content, { mode: 0o600 })
      const original = await lstat(target)
      let monotonicNow = 0

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content,
          observerRetainedHandle: ({ phase }) => {
            if (phase === "before_link") monotonicNow = 30_001
          },
          scan: { monotonicNow: () => monotonicNow },
        }),
      ).resolves.toBe("existing")

      const current = await lstat(target)
      expect(current).toMatchObject({
        dev: original.dev,
        ino: original.ino,
        uid: original.uid,
        nlink: 1,
        size: original.size,
      })
      expect(current.mode & 0o777).toBe(0o600)
      expect(current.isFile()).toBe(true)
      expect(await readFileWithoutScan(target)).toBe(content)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it("still charges cumulative scan time around its own publication interval", async () => {
      const root = await temporaryDirectory("goppi-publication-rescan-budget-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const content = '{"stable":true}\n'
      await writeFile(target, content, { mode: 0o600 })
      const original = await lstat(target)
      const prescanTemporary = liveTemporaryPath(join(directory, "prescan.json"), 901)
      const postscanTemporary = liveTemporaryPath(join(directory, "postscan.json"), 902)
      await writeFile(prescanTemporary, "publication", { mode: 0o600 })
      const counters = scanCounters()
      let monotonicNow = 0
      let countersAfterPreflight: PrivateFilePublicationScanCounters | undefined
      let postscanReached = false

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content,
          observerRetainedHandle: async ({ phase }) => {
            if (phase !== "before_link") return
            countersAfterPreflight = { ...counters }
            monotonicNow = 45_000
            await writeFile(postscanTemporary, "publication", { mode: 0o600 })
          },
          scan: {
            monotonicNow: () => monotonicNow,
            counters,
            observer_validated_external_temp: async ({ temporary }) => {
              if (temporary === prescanTemporary) {
                monotonicNow = 15_000
                await unlink(prescanTemporary)
              } else if (temporary === postscanTemporary) {
                postscanReached = true
                monotonicNow = 60_001
                await unlink(postscanTemporary)
              }
            },
          },
        }),
      ).rejects.toMatchObject({ code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED" })

      expect(postscanReached).toBe(true)
      expect(countersAfterPreflight).toBeDefined()
      expect(counters.passes).toBeGreaterThan(countersAfterPreflight?.passes ?? 0)
      expect(counters.entryVisits).toBeGreaterThan(countersAfterPreflight?.entryVisits ?? 0)
      expect(counters.deepInspections).toBe((countersAfterPreflight?.deepInspections ?? 0) + 1)
      expect(counters.deadlineChecks).toBeGreaterThan(countersAfterPreflight?.deadlineChecks ?? 0)
      const current = await lstat(target)
      expect(current).toMatchObject({
        dev: original.dev,
        ino: original.ino,
        uid: original.uid,
        nlink: 1,
        size: original.size,
      })
      expect(current.mode & 0o777).toBe(0o600)
      expect(await readFileWithoutScan(target)).toBe(content)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it("PUB-10 retains one handle identity across the exact 1 to 2 to 1 link transition", async () => {
      const root = await temporaryDirectory("goppi-live-hardlink-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const observations: Array<{
        phase: "before_link" | "after_link" | "after_unlink"
        dev: bigint
        ino: bigint
        uid: number
        mode: number
        isFile: boolean
        links: number
      }> = []

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content: '{"stable":true}\n',
          observerRetainedHandle: ({ phase, identity }) => {
            observations.push({
              phase,
              dev: identity.dev,
              ino: identity.ino,
              uid: identity.uid,
              mode: identity.mode,
              isFile: identity.isFile,
              links: identity.nlink,
            })
          },
        }),
      ).resolves.toBe("created")

      const finalStats = await lstat(target)
      const finalIdentity = await lstat(target, { bigint: true })
      expect(observations.map(({ phase }) => phase)).toEqual([
        "before_link",
        "after_link",
        "after_unlink",
      ])
      expect(observations.map(({ dev, ino }) => ({ dev, ino }))).toEqual([
        { dev: finalIdentity.dev, ino: finalIdentity.ino },
        { dev: finalIdentity.dev, ino: finalIdentity.ino },
        { dev: finalIdentity.dev, ino: finalIdentity.ino },
      ])
      const expectedLinks = [1, 2, 1] as const
      for (const [index, observation] of observations.entries()) {
        expect(observation).toMatchObject({
          uid: process.geteuid?.() ?? observation.uid,
          mode: 0o600,
          isFile: true,
          links: expectedLinks[index],
        })
      }
      expect(observations[1]).toMatchObject({
        dev: finalIdentity.dev,
        ino: finalIdentity.ino,
        uid: process.geteuid?.() ?? finalStats.uid,
        mode: 0o600,
        isFile: true,
        links: 2,
      })
      expect(finalStats.nlink).toBe(1)
      expect(finalStats.mode & 0o777).toBe(0o600)
      expect(finalStats.isFile()).toBe(true)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it("preserves a replaced temporary path and rejects identity mismatch", async () => {
      const root = await temporaryDirectory("goppi-live-hardlink-mismatch-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      let replacedTemporary: string | undefined

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content: '{"stable":true}\n',
          afterTargetLink: async () => {
            const [temporary] = await matchingTemporarySiblings(target)
            if (temporary === undefined) throw new Error("publication temporary missing")
            replacedTemporary = join(directory, temporary)
            await unlink(replacedTemporary)
            await writeFile(replacedTemporary, "attacker", { mode: 0o600 })
          },
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })

      expect(replacedTemporary).toBeDefined()
      expect(await lstat(replacedTemporary as string)).toMatchObject({ nlink: 1 })
      expect((await lstat(target)).nlink).toBe(1)
    })

    it("requires exactly two links before unlinking its retained temporary", async () => {
      const root = await temporaryDirectory("goppi-live-hardlink-third-link-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const attackerLink = join(directory, "attacker-link.json")

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content: '{"stable":true}\n',
          afterTargetLink: async () => {
            await link(target, attackerLink)
          },
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })

      const [temporary] = await matchingTemporarySiblings(target)
      expect(temporary).toBeDefined()
      expect((await lstat(target)).nlink).toBe(3)
      expect((await lstat(attackerLink)).nlink).toBe(3)
      expect((await lstat(join(directory, temporary as string))).nlink).toBe(3)
    })
  })

  describe("orphan publication detection", () => {
    it.each([
      ["absent", "matching_name"],
      ["absent", "another_target_name"],
      ["single_link", "matching_name"],
      ["single_link", "another_target_name"],
    ] as const)(
      "PUB-11 enumerates the whole directory for a dead writer's one-link temporary: %s/%s",
      async (targetState, temporaryKind) => {
        const root = await temporaryDirectory("goppi-orphan-publication-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        if (targetState === "single_link") {
          await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        }
        const temporary =
          temporaryKind === "matching_name"
            ? abandonedTemporaryPath(target)
            : abandonedTemporaryPath(join(directory, "another.json"))
        await writeFile(temporary, "orphan", { mode: 0o600 })
        const before =
          targetState === "single_link" ? await lstat(target, { bigint: true }) : undefined

        // One link is its inode's only name, so nothing was published from it, whether or not
        // a target stands beside it (a link that met an existing target leaves exactly this).
        await expect(assertNoOrphanPrivateFilePublication(target, "content.json")).resolves.toEqual(
          [expect.objectContaining({ temporaryName: basename(temporary), state: "pre_link" })],
        )
        const read = readProjectFile(root, ".goppi/objects/content.json")
        if (targetState === "absent") await expect(read).rejects.toMatchObject({ code: "ENOENT" })
        else await expect(read).resolves.toBe('{"stable":true}\n')
        expect((await lstat(temporary)).nlink).toBe(1)

        await expect(
          writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true }),
        ).resolves.toBe(targetState === "absent" ? "created" : "existing")
        await expect(lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" })
        const after = await lstat(target, { bigint: true })
        expect(after.nlink).toBe(1n)
        if (before !== undefined) expect(after.ino).toBe(before.ino)
      },
    )

    // A dead writer's one-link temporary is pre-link residue at either target state (above).
    const unsafeReservedEntries = [
      "malformed_dot_temp",
      "wrong_mode",
      "wrong_type",
      "nlink_other",
      "stable_live_pid",
    ] as const

    it.each(
      (["absent", "single_link"] as const).flatMap((targetState) =>
        unsafeReservedEntries.map((entryKind) => [targetState, entryKind] as const),
      ),
    )(
      "PUB-11 preserves and refuses a reserved entry it cannot clear: %s/%s",
      async (targetState, entryKind) => {
        const root = await temporaryDirectory("goppi-publication-namespace-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        if (targetState === "single_link")
          await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        const temporary =
          entryKind === "malformed_dot_temp"
            ? join(directory, ".content.json.not-a-publication.tmp")
            : ownedTemporaryPath(target)

        if (entryKind === "wrong_type") await mkdir(temporary, { mode: 0o700 })
        else await writeFile(temporary, "suspect", { mode: 0o600 })
        if (entryKind === "wrong_mode") await chmod(temporary, 0o644)
        const extraLink = join(directory, "attacker-hard-link")
        if (entryKind === "nlink_other") await link(temporary, extraLink)
        const targetBytes =
          targetState === "single_link" ? await readFileWithoutScan(target) : undefined

        // Three of these are unsafe on sight and are refused on the pass that sees them.
        // stable_live_pid is not: it is a well-formed temporary at one link whose encoded
        // PID is alive, so nothing is wrong with it and the scan simply runs out of patience
        // waiting for its owner. It used to reach the same PATH_INVALID by running an
        // injected clock past the old 250 ms stop, which is the misattribution this change
        // is about. It still refuses; it no longer calls the path invalid.
        const refusal = await assertNoOrphanPrivateFilePublication(target, "content.json").then(
          () => undefined,
          (cause: unknown) => cause,
        )
        expect(refusal).toMatchObject({
          code:
            entryKind === "stable_live_pid" ? "PUBLICATION_SCAN_BUDGET_EXHAUSTED" : "PATH_INVALID",
        })
        // A reader that must fail closed tells the two apart with this predicate: the offline
        // assessment store reports an incomplete read for the first and an invalid artifact for
        // the second.
        expect(isPublicationScanBudgetExhausted(refusal)).toBe(entryKind === "stable_live_pid")

        if (targetBytes !== undefined) expect(await readFileWithoutScan(target)).toBe(targetBytes)
        expect((await lstat(temporary)).isDirectory()).toBe(entryKind === "wrong_type")
        if (entryKind !== "wrong_type") expect(await readFileWithoutScan(temporary)).toBe("suspect")
        if (entryKind === "nlink_other") expect((await lstat(extraLink)).nlink).toBe(2)
      },
    )

    it.runIf(typeof process.geteuid === "function" && process.geteuid() === 0)(
      "PUB-11 preserves and rejects a wrong-owner reserved entry where ownership mutation is supported",
      async () => {
        const root = await temporaryDirectory("goppi-publication-owner-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        const temporary = ownedTemporaryPath(target)
        await writeFile(temporary, "suspect", { mode: 0o600 })
        await chown(temporary, 1, (await lstat(temporary)).gid)

        await expect(
          assertNoOrphanPrivateFilePublication(target, "content.json"),
        ).rejects.toMatchObject({ code: "PATH_INVALID" })
        expect(await readFileWithoutScan(temporary)).toBe("suspect")
      },
    )

    it("PUB-11 ignores ordinary target, nonhidden tmp, and hidden non-tmp siblings", async () => {
      const root = await temporaryDirectory("goppi-publication-ordinary-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const ordinary = [
        join(directory, "another.json"),
        join(directory, "content.json.tmp"),
        join(directory, ".content.json.note"),
      ]
      for (const sibling of ordinary) await writeFile(sibling, "ordinary", { mode: 0o600 })

      await expect(assertNoOrphanPrivateFilePublication(target, "content.json")).resolves.toEqual(
        [],
      )

      for (const sibling of ordinary) expect(await readFileWithoutScan(sibling)).toBe("ordinary")
    })

    it("awaits a verified live in-process publication for another target", async () => {
      const root = await temporaryDirectory("goppi-active-publication-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const firstTarget = join(directory, "first.json")
      const secondTarget = join(directory, "second.json")
      let releaseFirst!: () => void
      const firstMayFinish = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let reportFirstLinked!: () => void
      const firstLinked = new Promise<void>((resolve) => {
        reportFirstLinked = resolve
      })
      const firstPublication = publishPrivateFileNoReplace({
        target: firstTarget,
        artifact: "first.json",
        content: '{"first":true}\n',
        afterTargetLink: async () => {
          reportFirstLinked()
          await firstMayFinish
        },
      })
      await firstLinked

      const secondPublication = publishPrivateFileNoReplace({
        target: secondTarget,
        artifact: "second.json",
        content: '{"second":true}\n',
      })
      releaseFirst()
      await expect(firstPublication).resolves.toBe("created")
      await expect(secondPublication).resolves.toBe("created")
      expect((await lstat(firstTarget)).nlink).toBe(1)
      expect((await lstat(secondTarget)).nlink).toBe(1)
    })

    it.each(["before_link", "after_link"] as const)(
      "fails closed on a stable private temporary for another target despite its live encoded PID: %s",
      async (phase) => {
        const root = await temporaryDirectory("goppi-external-live-publication-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        const otherTarget = join(directory, "another.json")
        const temporary = ownedTemporaryPath(otherTarget)
        await writeFile(temporary, "in progress", { mode: 0o600 })
        if (phase === "after_link") await link(temporary, otherTarget)

        // Both phases fail closed without calling a slow live writer's publication residue:
        // before_link has not linked yet, and after_link holds only its own target at two links,
        // so outlasting the settling passes reports budget exhaustion rather than PATH_INVALID.
        await expect(readProjectFile(root, ".goppi/objects/content.json")).rejects.toMatchObject({
          code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
          context: { budget: "passes" },
        })
        await expect(readFileWithoutScan(join(directory, "content.json"))).resolves.toBe(
          '{"stable":true}\n',
        )
        expect((await lstat(temporary)).nlink).toBe(phase === "after_link" ? 2 : 1)
      },
    )
  })

  describe("cooperating publication settling", () => {
    it.each([
      ["same_target", "before_link"],
      ["same_target", "after_link"],
      ["different_target", "before_link"],
      ["different_target", "after_link"],
    ] as const)(
      "PUB-12 permits a real child-process %s publication paused %s without trusting its temporary",
      async (targetKind, phase) => {
        const root = await temporaryDirectory("goppi-cooperating-publication-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const observedTarget = join(directory, "content.json")
        const publisherTarget =
          targetKind === "same_target" ? observedTarget : join(directory, "another.json")
        if (targetKind === "different_target") {
          await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        }

        const child = fork(fileURLToPath(import.meta.url), [], {
          execArgv: ["--import", "tsx"],
          env: {
            ...process.env,
            GOPPI_PUBLICATION_WORKER: "cooperating-publication",
            GOPPI_PUBLICATION_TARGET: publisherTarget,
            GOPPI_PUBLICATION_PHASE: phase,
          },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        })
        const messages = childMessages(child)
        await messages.next("publication_ready")

        let releaseObserver!: () => void
        const observerMayContinue = new Promise<void>((resolve) => {
          releaseObserver = resolve
        })
        let acknowledgeObserver!: (event: {
          target: string
          temporary: string
          identity: { dev: bigint; ino: bigint }
          phase: "before_link" | "after_link"
        }) => void
        const observerAcknowledged = new Promise<Parameters<typeof acknowledgeObserver>[0]>(
          (resolve) => {
            acknowledgeObserver = resolve
          },
        )
        const scan = assertNoOrphanPrivateFilePublication(observedTarget, "content.json", {
          observer_validated_external_temp: async (event) => {
            acknowledgeObserver(event)
            await observerMayContinue
          },
        })

        const observation = await observerAcknowledged
        expect(observation).toMatchObject({
          target: publisherTarget,
          phase,
        })
        expect(observation.temporary).toContain(`.${basename(publisherTarget)}.${child.pid}.`)
        expect(observation.identity.dev).toBeTypeOf("bigint")
        expect(observation.identity.ino).toBeTypeOf("bigint")

        child.send({ type: "continue" })
        releaseObserver()
        await messages.next("child_settled")
        await expect(scan).resolves.toEqual([])
        await expect(messages.exited).resolves.toBe(0)

        const observedContent = await readProjectFile(root, ".goppi/objects/content.json")
        expect(observedContent).toBe(
          targetKind === "same_target" ? '{"published":true}\n' : '{"stable":true}\n',
        )
        if (targetKind === "different_target") {
          expect(await readProjectFile(root, ".goppi/objects/another.json")).toBe(
            '{"published":true}\n',
          )
        }
        expect((await lstat(publisherTarget)).nlink).toBe(1)
        expect(await matchingTemporarySiblings(publisherTarget)).toEqual([])
      },
    )
  })

  describe("publication settling threat boundary", () => {
    it("PUB-13 bounds a wait on a same-process publisher held open by the stop, without mutating its retained paths", async () => {
      const root = await temporaryDirectory("goppi-pending-publication-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const publishingTarget = join(directory, "publishing.json")
      const observedTarget = join(directory, "observed.json")
      let releasePublisher!: () => void
      const publisherMayFinish = new Promise<void>((resolve) => {
        releasePublisher = resolve
      })
      let reportLinked!: () => void
      const linked = new Promise<void>((resolve) => {
        reportLinked = resolve
      })
      const publication = publishPrivateFileNoReplace({
        target: publishingTarget,
        artifact: "publishing.json",
        content: '{"publishing":true}\n',
        afterTargetLink: async () => {
          reportLinked()
          await publisherMayFinish
        },
      })
      await linked
      const [temporary] = await matchingTemporarySiblings(publishingTarget)
      if (temporary === undefined) throw new Error("publication temporary missing")
      const counters = scanCounters()
      let clockReads = 0

      // The publisher waits on this test and the test on the scan: a loop only a caller's
      // callback can close, so no completion will end the scan's wait. The scan knows the
      // publisher is this process's own, so it waits for its completion in one pass and
      // charges neither a settling pass nor an inspection; the stop bounds the wait. The
      // clock leaves 10 ms of it.
      await expect(
        assertNoOrphanPrivateFilePublication(observedTarget, "observed.json", {
          monotonicNow: () => (clockReads++ === 0 ? 0 : 29_990),
          counters,
        }),
      ).rejects.toMatchObject({
        code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
        context: { budget: "elapsed", passes: "0", deep_inspections: "0" },
      })

      expect(counters.passes).toBe(1)
      expect((await lstat(publishingTarget)).nlink).toBe(2)
      expect((await lstat(join(directory, temporary))).nlink).toBe(2)
      releasePublisher()
      await expect(publication).resolves.toBe("created")
    })

    it("PUB-13 waits out a same-process publication held open past the whole settling window", async () => {
      const root = await temporaryDirectory("goppi-held-publication-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const observedTarget = join(directory, "observed.json")
      let releasePublisher!: () => void
      const publisherMayLink = new Promise<void>((resolve) => {
        releasePublisher = resolve
      })
      let reportHeld!: () => void
      const held = new Promise<void>((resolve) => {
        reportHeld = resolve
      })
      // Held where a slow fsync holds a publication: written, not yet linked.
      const publication = publishPrivateFileNoReplace({
        target: join(directory, "publishing.json"),
        artifact: "publishing.json",
        content: '{"publishing":true}\n',
        observerRetainedHandle: async ({ phase }) => {
          if (phase !== "before_link") return
          reportHeld()
          await publisherMayLink
        },
      })
      await held
      const entries = (await readdir(directory)).length
      const counters = scanCounters()
      const scan = assertNoOrphanPrivateFilePublication(observedTarget, "observed.json", {
        counters,
      })
      void scan.catch(() => {})
      while (counters.entryVisits <= entries) await new Promise((resolve) => setTimeout(resolve, 1))

      // The first pass has read the whole listing. 128 settling passes of at least 1 ms each
      // are over long before this; the scan is still on that pass, waiting for the publication
      // rather than polling for it.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(counters.passes).toBe(1)
      releasePublisher()
      await expect(scan).resolves.toEqual([])
      await expect(publication).resolves.toBe("created")
      expect(counters.passes).toBe(2)
      expect(counters.deepInspections).toBe(0)
    })

    it("PUB-13 lets a scan go as soon as the same-process publication it waits on fails", async () => {
      const root = await temporaryDirectory("goppi-failed-own-publication-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const publishingTarget = join(directory, "publishing.json")
      let failPublisher!: () => void
      const publisherMayFail = new Promise<void>((resolve) => {
        failPublisher = resolve
      })
      let reportHeld!: () => void
      const held = new Promise<void>((resolve) => {
        reportHeld = resolve
      })
      const publication = publishPrivateFileNoReplace({
        target: publishingTarget,
        artifact: "publishing.json",
        content: '{"publishing":true}\n',
        observerRetainedHandle: async ({ phase }) => {
          if (phase !== "before_link") return
          reportHeld()
          await publisherMayFail
          throw new Error("publication-failure-canary")
        },
      })
      void publication.catch(() => {})
      await held
      const entries = (await readdir(directory)).length
      const counters = scanCounters()
      let clockReads = 0
      // The stop is 2 s away in real time, so a scan the failure did not let go refuses.
      const scan = assertNoOrphanPrivateFilePublication(
        join(directory, "observed.json"),
        "observed.json",
        {
          monotonicNow: () => performance.now() - (clockReads++ === 0 ? 28_000 : 0),
          counters,
        },
      )
      void scan.catch(() => {})
      while (counters.entryVisits <= entries) await new Promise((resolve) => setTimeout(resolve, 1))
      failPublisher()

      // A failed publication withdraws as surely as a finished one, so the scan waiting on it
      // walks the directory once more, clean, and returns.
      await expect(publication).rejects.toThrow("publication-failure-canary")
      await expect(scan).resolves.toEqual([])
      expect(counters.passes).toBe(2)
      await expect(lstat(publishingTarget)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await matchingTemporarySiblings(publishingTarget)).toEqual([])
    })

    it.each([
      ["a foreign temporary", "foreign_temporary"],
      ["an unresolved second link", "unresolved_link"],
    ] as const)(
      "PUB-13 still charges a pass that saw %s while it waited on this process's own",
      async (_label, evidence) => {
        const root = await temporaryDirectory("goppi-mixed-settling-pass-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        if (evidence === "unresolved_link") {
          await writeFile(target, '{"stable":true}\n', { mode: 0o600 })
          await link(target, join(directory, "attacker-hard-link"))
        }
        let releasePublisher!: () => void
        const publisherMayLink = new Promise<void>((resolve) => {
          releasePublisher = resolve
        })
        let reportHeld!: () => void
        const held = new Promise<void>((resolve) => {
          reportHeld = resolve
        })
        const publication = publishPrivateFileNoReplace({
          target: join(directory, "own.json"),
          artifact: "own.json",
          content: '{"own":true}\n',
          observerRetainedHandle: async ({ phase }) => {
            if (phase !== "before_link") return
            reportHeld()
            await publisherMayLink
          },
        })
        await held
        if (evidence === "foreign_temporary")
          await writeFile(liveTemporaryPath(join(directory, "foreign.json"), 0), "publication", {
            mode: 0o600,
          })
        const entries = (await readdir(directory)).length
        const counters = scanCounters()
        const scan = assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => 0,
          counters,
        })
        void scan.catch(() => {})
        while (counters.entryVisits <= entries)
          await new Promise((resolve) => setTimeout(resolve, 1))
        releasePublisher()

        // The first pass saw this process's publication and the other evidence together and
        // waited for the first. It still counts as one of the 128 settling passes, so the
        // ceiling and its verdict arrive on the same pass they would without the publication.
        await expect(scan).rejects.toMatchObject(
          evidence === "foreign_temporary"
            ? { code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED", context: { budget: "passes" } }
            : { code: "PATH_INVALID" },
        )
        expect(counters.passes).toBe(128)
        await expect(publication).resolves.toBe("created")
      },
    )

    it("PUB-13 never lets a same-process publication wait back on a scan waiting for it", async () => {
      const root = await temporaryDirectory("goppi-publication-wait-order-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const content = '{"stable":true}\n'
      await expect(
        publishPrivateFileNoReplace({ target, artifact: "content.json", content }),
      ).resolves.toBe("created")
      let releaseFirst!: () => void
      const firstMayLink = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let reportFirstHeld!: () => void
      const firstHeld = new Promise<void>((resolve) => {
        reportFirstHeld = resolve
      })
      const firstCounters = scanCounters()
      const secondCounters = scanCounters()
      const settled: string[] = []
      const first = publishPrivateFileNoReplace({
        target,
        artifact: "content.json",
        content,
        observerRetainedHandle: async ({ phase }) => {
          if (phase !== "before_link") return
          reportFirstHeld()
          await firstMayLink
        },
        scan: { counters: firstCounters },
      }).then((state) => {
        settled.push("first")
        return state
      })
      await firstHeld
      const second = publishPrivateFileNoReplace({
        target,
        artifact: "content.json",
        content,
        scan: { counters: secondCounters },
      }).then((state) => {
        settled.push("second")
        return state
      })
      // Two entries and the end of the listing: the first's temporary has been looked up.
      while (secondCounters.entryVisits < 3) await new Promise((resolve) => setTimeout(resolve, 1))
      releaseFirst()

      // The second scan met the first's temporary and waits for it. The first then finds the
      // target taken, unlinks its temporary and scans again while the second still waits --
      // the one moment the two could wait on each other. They do not: the second registers
      // only once its own scan returns, so the first's second scan cannot see it.
      await expect(Promise.all([first, second])).resolves.toEqual(["existing", "existing"])
      expect(settled).toEqual(["first", "second"])
      expect(firstCounters.passes).toBe(2)
      expect(secondCounters.passes).toBe(3)
      expect(secondCounters.deepInspections).toBe(0)
      expect(await matchingTemporarySiblings(target)).toEqual([])
    })

    it("PUB-13 settles same-process publications and reads of one directory while every fsync is held", async () => {
      const root = await temporaryDirectory("goppi-held-fsync-publication-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const shared = join(directory, "shared.json")
      const content = '{"shared":true}\n'
      const publishShared = () =>
        publishPrivateFileNoReplace({ target: shared, artifact: "shared.json", content })
      const restoreFsync = await holdEveryFsync(root, 400)
      let outcomes: unknown[]
      try {
        const firstWave = [
          publishShared(),
          publishShared(),
          ...[0, 1, 2].map((index) =>
            publishPrivateFileNoReplace({
              target: join(directory, `own-${index}.json`),
              artifact: `own-${index}.json`,
              content: `{"own":${index}}\n`,
            }),
          ),
        ]
        while ((await matchingTemporarySiblings(shared)).length === 0)
          await new Promise((resolve) => setTimeout(resolve, 1))
        // Everything below meets neighbours holding their temporaries through a 400 ms
        // fsync, longer than the 128 settling passes last: losers scanning again, scans
        // before a first link, and plain reads, all of this one process.
        outcomes = await Promise.all([
          ...firstWave,
          publishShared(),
          publishShared(),
          assertNoOrphanPrivateFilePublication(shared, "shared.json"),
          assertNoOrphanPrivateFilePublication(join(directory, "own-0.json"), "own-0.json"),
        ])
      } finally {
        restoreFsync()
      }

      expect([outcomes[0], outcomes[1], outcomes[5], outcomes[6]].sort()).toEqual([
        "created",
        "existing",
        "existing",
        "existing",
      ])
      expect(outcomes.slice(2, 5)).toEqual(["created", "created", "created"])
      expect(outcomes.slice(7)).toEqual([[], []])
      expect(await readFileWithoutScan(shared)).toBe(content)
      expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    })

    it.each(["before_link", "after_link"] as const)(
      "PUB-13 still refuses another process that holds its publication open past the settling window: %s",
      async (phase) => {
        const root = await temporaryDirectory("goppi-foreign-held-publication-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        await writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true })
        const child = fork(fileURLToPath(import.meta.url), [], {
          execArgv: ["--import", "tsx"],
          env: {
            ...process.env,
            GOPPI_PUBLICATION_WORKER: "cooperating-publication",
            GOPPI_PUBLICATION_TARGET: join(directory, "another.json"),
            GOPPI_PUBLICATION_PHASE: phase,
          },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        })
        const messages = childMessages(child)
        await messages.next("publication_ready")

        // A publication held open as in the cases above, but by another process, before or after
        // its hard link. Only the directory can report a foreign publication, so the scan still
        // polls it and runs out of patience without calling a live writer's post-link window
        // PATH_INVALID.
        try {
          await expect(readProjectFile(root, ".goppi/objects/content.json")).rejects.toMatchObject({
            code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
            context: { budget: "passes" },
          })
        } finally {
          child.send({ type: "continue" })
        }
        await messages.next("child_settled")
        await expect(messages.exited).resolves.toBe(0)
        await expect(readProjectFile(root, ".goppi/objects/content.json")).resolves.toBe(
          '{"stable":true}\n',
        )
      },
    )

    describe("a directory of more than 4,096 ordinary entries", () => {
      const ownedRoots = new Set<string>()
      let manyEntries!: { root: string; directory: string; target: string }
      const cleanupOwnedRoots = async () => {
        const roots = [...ownedRoots]
        const cleanup = await Promise.allSettled(
          roots.map((root) => rm(root, { recursive: true, force: true })),
        )
        const failures = cleanup.flatMap((result, index) => {
          if (result.status === "rejected") return [result.reason]
          const root = roots[index]
          if (root !== undefined) ownedRoots.delete(root)
          return []
        })
        if (failures.length > 0) throw new AggregateError(failures, "fixture cleanup failed")
      }

      // Setup of 4,097 real files can exceed the behavior deadline on overlayfs, so its
      // independently bounded lifecycle is prepared before the unchanged 5s assertions.
      beforeAll(async () => {
        try {
          const root = await mkdtemp(join(tmpdir(), "goppi-publication-many-entries-"))
          ownedRoots.add(root)
          const directory = await addOrdinaryPrivateFiles(root, ".goppi/objects")
          manyEntries = { root, directory, target: join(directory, "content.json") }
        } catch (cause) {
          try {
            await cleanupOwnedRoots()
          } catch (cleanupCause) {
            throw new AggregateError([cause, cleanupCause], "fixture setup and cleanup failed")
          }
          throw cause
        }
      }, 30_000)

      afterAll(cleanupOwnedRoots, 30_000)

      it("PUB-13 visits each ordinary entry once and inspects none", async () => {
        const { directory, target } = manyEntries
        const counters = scanCounters()

        await expect(
          assertNoOrphanPrivateFilePublication(target, "content.json", { counters }),
        ).resolves.toEqual([])

        // The last visit is the read that finds the end of the directory.
        expect(counters).toMatchObject({
          passes: 1,
          entryVisits: MANY_ORDINARY_FILES + 1,
          deepInspections: 0,
        })
        expect(await readdir(directory)).toHaveLength(MANY_ORDINARY_FILES)
      })

      it("PUB-13 publishes and reads a file there", async () => {
        const { root, target } = manyEntries
        onTestFinished(() => rm(target, { force: true }))

        await expect(
          writeImmutableProjectJson(root, ".goppi/objects/content.json", { stable: true }),
        ).resolves.toBe("created")
        await expect(readProjectFile(root, ".goppi/objects/content.json")).resolves.toBe(
          '{"stable":true}\n',
        )
      })

      it.each(["malformed_name", "symbolic_link", "wrong_mode", "wrong_type"] as const)(
        "PUB-13 still refuses a leftover temporary there: %s",
        async (kind) => {
          const { directory, target } = manyEntries
          const temporary =
            kind === "malformed_name"
              ? join(directory, ".content.json.not-a-pid.tmp")
              : abandonedTemporaryPath(target)
          onTestFinished(() => rm(temporary, { recursive: true, force: true }))
          if (kind === "symbolic_link")
            await symlink(join(directory, "0".repeat(64).concat(".json")), temporary)
          else if (kind === "wrong_type") await mkdir(temporary, { mode: 0o700 })
          else await writeFile(temporary, "leftover", { mode: 0o600 })
          if (kind === "wrong_mode") await chmod(temporary, 0o640)

          await expect(
            assertNoOrphanPrivateFilePublication(target, "content.json"),
          ).rejects.toMatchObject({ code: "PATH_INVALID" })
          expect(await readdir(directory)).toContain(basename(temporary))
        },
      )

      it("PUB-13 still stops at 256 temporaries there", async () => {
        const { directory, target } = manyEntries
        const temporaries = await createLivePublicationTemporaries(directory, 257, "another")
        onTestFinished(async () => {
          await Promise.all(temporaries.map((path) => rm(path, { force: true })))
        })
        const counters = scanCounters()

        await expect(
          assertNoOrphanPrivateFilePublication(target, "content.json", { counters }),
        ).rejects.toMatchObject({ code: "PATH_INVALID" })
        expect(counters.deepInspections).toBe(256)
      })

      it("PUB-13 ends a walk of ordinary entries at the 30 s monotonic stop", async () => {
        const { target } = manyEntries
        const counters = scanCounters()

        // The clock passes the stop part way through the walk, so only the stop can end it.
        await expect(
          assertNoOrphanPrivateFilePublication(target, "content.json", {
            monotonicNow: () => (counters.entryVisits < 1_000 ? 0 : 30_001),
            counters,
          }),
        ).rejects.toMatchObject({
          code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
          context: { budget: "elapsed", entry_visits: "1000" },
        })
        expect(counters.passes).toBe(1)
      })
    })

    it("PUB-13 stops after 256 exact publication-temp inspections without mutation", async () => {
      const root = await temporaryDirectory("goppi-publication-inspection-budget-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const temporaries = await createLivePublicationTemporaries(directory, 257, "another")
      const counters = scanCounters()

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", { counters }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })

      expect(counters.deepInspections).toBe(256)
      expect(await readdir(directory)).toEqual(
        expect.arrayContaining(temporaries.map((path) => basename(path))),
      )
      expect(await Promise.all(temporaries.map(async (path) => (await lstat(path)).nlink))).toEqual(
        Array.from({ length: 257 }, () => 1),
      )
    })

    it("PUB-13 stops after 128 settling passes under ordinary-name churn", async () => {
      const root = await temporaryDirectory("goppi-publication-pass-budget-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const temporary = liveTemporaryPath(target, 0)
      await writeFile(temporary, "publication", { mode: 0o600 })
      const firstChurnPath = join(directory, "ordinary-churn-a")
      const secondChurnPath = join(directory, "ordinary-churn-b")
      await writeFile(firstChurnPath, "ordinary", { mode: 0o600 })
      const counters = scanCounters()
      let churn = true
      let churnCount = 0
      const churner = (async () => {
        let source = firstChurnPath
        let destination = secondChurnPath
        while (churn) {
          await rename(source, destination)
          ;[source, destination] = [destination, source]
          churnCount += 1
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })()

      try {
        // Frozen clock, so this pins the pass ceiling itself rather than anything about
        // elapsed time. The temporary sits at one link, so what runs out is patience.
        await expect(
          assertNoOrphanPrivateFilePublication(target, "content.json", {
            monotonicNow: () => 0,
            counters,
          }),
        ).rejects.toMatchObject({
          code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
          context: { budget: "passes" },
        })
      } finally {
        churn = false
        await churner
      }

      expect(counters.passes).toBe(128)
      expect(churnCount).toBeGreaterThan(0)
      expect(await lstat(temporary)).toMatchObject({ nlink: 1 })
    })

    it("PUB-13 keeps an unresolved second link a verdict when the same 128 passes run out", async () => {
      const root = await temporaryDirectory("goppi-publication-pass-verdict-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      await writeFile(target, '{"stable":true}\n', { mode: 0o600 })
      await link(target, join(directory, "attacker-hard-link"))
      const counters = scanCounters()

      // The companion to the case above: same ceiling, same frozen clock, same 128 passes,
      // and the opposite answer, because a target that stays doubly linked is residue rather
      // than a neighbour being slow. This is the boundary the immutable-target hard-link
      // case in tests/security rests on, pinned here against the clock as well.
      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => 0,
          counters,
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })

      expect(counters.passes).toBe(128)
      expect((await lstat(target)).nlink).toBe(2)
    })

    it("PUB-13 exhausts pass budget for a live writer's two-link target pair but keeps an unrelated two-link temporary invalid", async () => {
      const root = await temporaryDirectory("goppi-publication-live-two-link-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      await writeFile(target, '{"stable":true}\n', { mode: 0o600 })
      const pairedTemporary = ownedTemporaryPath(target)
      await link(target, pairedTemporary)
      const pairedCounters = scanCounters()

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => 0,
          counters: pairedCounters,
        }),
      ).rejects.toMatchObject({
        code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
        context: { budget: "passes" },
      })
      expect(pairedCounters.passes).toBe(128)
      expect((await lstat(target)).nlink).toBe(2)
      expect((await lstat(pairedTemporary)).nlink).toBe(2)
      await unlink(pairedTemporary)

      // A live PID's two-link temporary whose other link is NOT its own target is still residue.
      const strayTemporary = ownedTemporaryPath(target)
      await writeFile(strayTemporary, "stray", { mode: 0o600 })
      const extraLink = join(directory, "attacker-hard-link")
      await link(strayTemporary, extraLink)
      const strayCounters = scanCounters()

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => 0,
          counters: strayCounters,
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })
      expect(strayCounters.passes).toBe(128)
      expect((await lstat(strayTemporary)).nlink).toBe(2)
    })

    it.each([
      ["a live writer's temporary it keeps", "kept", "PUBLICATION_SCAN_BUDGET_EXHAUSTED", 1],
      ["a live writer's temporary it then unlinks", "unlinked", null, 2],
      ["an unrelated name", "unrelated", "PATH_INVALID", 1],
    ] as const)(
      "PUB-13 rescans once when a peer hard-links the target to %s between the scan and open",
      async (_label, shape, code, targetOpens) => {
        const root = await temporaryDirectory("goppi-publication-open-race-")
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const target = join(directory, "content.json")
        const bytes = '{"stable":true}\n'
        await writeFile(target, bytes, { mode: 0o600 })
        const secondName =
          shape === "unrelated" ? join(directory, "attacker-hard-link") : ownedTemporaryPath(target)
        // The link lands after the reader's clean scan and before its open; a `kept` or `unlinked`
        // name is this process's own publication temporary, so the scan treats it as a live writer.
        let opens = 0
        vi.resetModules()
        vi.doMock("../../src/project/file-descriptors.js", async (importOriginal) => {
          const original =
            await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
          return {
            ...original,
            openNonBlockingNoFollow: async (path: string | URL) => {
              if (path !== target) return original.openNonBlockingNoFollow(path)
              opens += 1
              if (opens > 1) return original.openNonBlockingNoFollow(path)
              await link(target, secondName)
              const handle = await original.openNonBlockingNoFollow(path)
              if (shape === "unlinked") {
                // The writer finishes once the reader has given up its first look.
                const close = handle.close.bind(handle)
                handle.close = async () => {
                  await close()
                  setTimeout(() => void unlink(secondName), 10)
                }
              }
              return handle
            },
          }
        })
        onTestFinished(() => {
          vi.doUnmock("../../src/project/file-descriptors.js")
          vi.resetModules()
        })
        const { readProjectFile: readRacing } = await import("../../src/project/artifacts.js")

        const read = readRacing(root, ".goppi/objects/content.json")
        if (code === null) await expect(read).resolves.toBe(bytes)
        else await expect(read).rejects.toMatchObject({ code })
        expect(opens).toBe(targetOpens)
        expect((await lstat(target)).nlink).toBe(shape === "unlinked" ? 1 : 2)
      },
    )

    /**
     * This case simulates a host stall that exhausts elapsed time before filesystem work
     * starts. The stop measures the host, not the directory, so it reports only that the scan
     * could not finish rather than PATH_INVALID. Publication is still refused, and the work
     * budgets below still answer PATH_INVALID because those are verdicts about residue.
     */
    it("PUB-13 admits no new filesystem work after the 30 s monotonic stop", async () => {
      const root = await temporaryDirectory("goppi-publication-stop-budget-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const temporary = liveTemporaryPath(target, 0)
      await writeFile(temporary, "publication", { mode: 0o600 })
      const counters = scanCounters()
      let clockReads = 0

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => (clockReads++ === 0 ? 0 : 30_001),
          counters,
        }),
      ).rejects.toMatchObject({
        code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
        context: { artifact: "content.json", budget: "elapsed", elapsed_ms: "30001" },
      })

      expect(counters.deadlineChecks).toBeGreaterThan(0)
      expect(counters.passes).toBeLessThanOrEqual(1)
      expect(counters.entryVisits).toBe(0)
      expect(counters.deepInspections).toBe(0)
      expect(await lstat(temporary)).toMatchObject({ nlink: 1 })
    })

    it("PUB-13 does not stop one millisecond under the 30 s monotonic stop", async () => {
      const root = await temporaryDirectory("goppi-publication-stop-edge-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      await writeFile(target, '{"stable":true}\n', { mode: 0o600 })
      let clockReads = 0

      // Pins the constant from the other side: the case above throws for any stop at or
      // below 30_001, including a silent revert to 250, and this one throws for any stop
      // above 29_999. Together they fix the number.
      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => (clockReads++ === 0 ? 0 : 29_999),
        }),
      ).resolves.toEqual([])
    })

    it("PUB-13 publishes nothing when the stop is reached and admits the retry that follows", async () => {
      const root = await temporaryDirectory("goppi-publication-stop-retry-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const content = '{"published":true}\n'
      let clockReads = 0

      await expect(
        publishPrivateFileNoReplace({
          target,
          artifact: "content.json",
          content,
          scan: { monotonicNow: () => (clockReads++ === 0 ? 0 : 30_001) },
        }),
      ).rejects.toMatchObject({ code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED" })

      // Fail-closed means nothing was written, which is what makes the retry safe: the same
      // caller publishing the same bytes once the host recovers must simply succeed.
      await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await matchingTemporarySiblings(target)).toEqual([])

      await expect(
        publishPrivateFileNoReplace({ target, artifact: "content.json", content }),
      ).resolves.toBe("created")
      expect(await readFileWithoutScan(target)).toBe(content)
    })

    it("PUB-13 lets already-admitted inspection finish but starts no later work after the stop", async () => {
      const root = await temporaryDirectory("goppi-publication-admitted-work-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const temporary = liveTemporaryPath(target, 0)
      await writeFile(temporary, "publication", { mode: 0o600 })
      const counters = scanCounters()
      let monotonicNow = 0
      let admittedInspectionFinished = false

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => monotonicNow,
          counters,
          observer_validated_external_temp: () => {
            admittedInspectionFinished = true
            monotonicNow = 30_001
          },
        }),
      ).rejects.toMatchObject({ code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED" })

      expect(admittedInspectionFinished).toBe(true)
      expect(counters.deepInspections).toBe(1)
      expect(counters.passes).toBe(1)
      expect((await lstat(temporary)).nlink).toBe(1)
    })

    it("PUB-13 bounds continuous publication-name churn by the inspection budget", async () => {
      const root = await temporaryDirectory("goppi-publication-name-churn-")
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const target = join(directory, "content.json")
      const original = liveTemporaryPath(target, 0)
      await writeFile(original, "publication", { mode: 0o600 })
      const counters = scanCounters()
      const created = [original]
      let sequence = 1

      await expect(
        assertNoOrphanPrivateFilePublication(target, "content.json", {
          monotonicNow: () => 0,
          counters,
          observer_validated_external_temp: async () => {
            if (sequence >= 257) return
            const [next] = await createLivePublicationTemporaries(
              directory,
              1,
              `content-churn-${sequence}`,
              sequence,
            )
            if (next !== undefined) created.push(next)
            sequence += 1
          },
        }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })

      expect(counters.deepInspections).toBe(256)
      expect(await readdir(directory)).toEqual(
        expect.arrayContaining(created.map((path) => basename(path))),
      )
      expect(await lstat(original)).toMatchObject({ nlink: 1 })
    })
  })
}

async function runWorker(mode: string): Promise<never> {
  if (mode === "cooperating-publication") return runCooperatingPublicationWorker()
  throw new Error("invalid GOPPI_PUBLICATION_WORKER")
}

async function runCooperatingPublicationWorker(): Promise<never> {
  const target = requiredEnv("GOPPI_PUBLICATION_TARGET")
  const phase = requiredPublicationPhase("GOPPI_PUBLICATION_PHASE")
  const temporary = ownedTemporaryPath(target)
  await writeFile(temporary, '{"published":true}\n', { mode: 0o600 })
  if (phase === "after_link") await link(temporary, target)
  await sendProcessMessage({ type: "publication_ready" })
  await waitForProcessMessage("continue")
  if (phase === "before_link") await link(temporary, target)
  await unlink(temporary)
  await sendProcessMessage({ type: "child_settled" })
  process.exit(0)
}

/**
 * A temporary left behind by a writer that will never come back. The pid is not a parameter on
 * purpose: the scan waits while the encoded pid names a live process, so a caller free to pass a
 * literal can reintroduce a temporary whose deadness depends on what the machine happens to be
 * running.
 */
function abandonedTemporaryPath(target: string): string {
  return temporaryPath(target, UNALLOCATABLE_PID)
}

/** A temporary this very process owns, which the scan must treat as a writer still at work. */
function ownedTemporaryPath(target: string): string {
  return temporaryPath(target, process.pid)
}

function temporaryPath(target: string, pid: number): string {
  return join(
    dirname(target),
    `.${basename(target)}.${pid}.123e4567-e89b-42d3-a456-426614174000.tmp`,
  )
}

function liveTemporaryPath(target: string, sequence: number): string {
  return join(
    dirname(target),
    `.${basename(target)}.${process.pid}.123e4567-e89b-42d3-a456-${sequence.toString().padStart(12, "0")}.tmp`,
  )
}

async function createLivePublicationTemporaries(
  directory: string,
  count: number,
  targetPrefix: string,
  sequenceOffset = 0,
): Promise<string[]> {
  const temporaries: string[] = []
  for (let index = 0; index < count; index += 1) {
    const target = join(directory, `${targetPrefix}-${sequenceOffset + index}.json`)
    const temporary = liveTemporaryPath(target, sequenceOffset + index)
    await writeFile(temporary, "publication", { mode: 0o600 })
    temporaries.push(temporary)
  }
  return temporaries
}

function scanCounters(): PrivateFilePublicationScanCounters {
  return { passes: 0, entryVisits: 0, deepInspections: 0, deadlineChecks: 0 }
}

async function readFileWithoutScan(path: string): Promise<string> {
  return readFile(path, "utf8")
}

/** Holds every FileHandle.sync() of this process, as a disk slow to fsync would; returns undo. */
async function holdEveryFsync(scratch: string, milliseconds: number): Promise<() => void> {
  const probe = await open(join(scratch, "fsync-probe"), "w")
  const prototype = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  await probe.close()
  await unlink(join(scratch, "fsync-probe"))
  const sync = prototype.sync
  prototype.sync = async function (this: unknown) {
    await new Promise((resolve) => setTimeout(resolve, milliseconds))
    return sync.call(this)
  }
  return () => {
    prototype.sync = sync
  }
}

function childMessages(child: ChildProcess): {
  readonly next: (type: string) => Promise<void>
  readonly exited: Promise<number | null>
} {
  const pending = new Map<string, () => void>()
  const received = new Set<string>()
  let stderr = ""
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
  })
  child.on("message", (message: { type?: string }) => {
    if (message.type === undefined) return
    const resolve = pending.get(message.type)
    if (resolve === undefined) received.add(message.type)
    else {
      pending.delete(message.type)
      resolve()
    }
  })
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code) => {
      if (code === 0) resolve(code)
      else reject(new Error(`worker exited with ${code}: ${stderr}`))
    })
  })
  return {
    next: async (type) => {
      if (received.delete(type)) return
      await new Promise<void>((resolve) => pending.set(type, resolve))
    },
    exited,
  }
}

async function sendProcessMessage(message: { readonly type: string }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.send?.(message, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function waitForProcessMessage(type: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const receive = (message: { type?: string }) => {
      if (message.type !== type) return
      process.off("message", receive)
      resolve()
    }
    process.on("message", receive)
  })
}

function requiredPublicationPhase(name: string): "before_link" | "after_link" {
  const value = requiredEnv(name)
  if (value !== "before_link" && value !== "after_link") throw new Error(`invalid ${name}`)
  return value
}

/** Every name in a directory with its inode, link count and mode, to prove nothing changed. */
async function directorySnapshot(directory: string) {
  const names = (await readdir(directory)).sort()
  return Promise.all(
    names.map(async (name) => {
      const { ino, nlink, mode } = await lstat(join(directory, name))
      return { name, ino, nlink, mode }
    }),
  )
}

async function matchingTemporarySiblings(target: string): Promise<string[]> {
  const prefix = `.${basename(target)}.`
  return (await readdir(dirname(target))).filter(
    (name) => name.startsWith(prefix) && name.endsWith(".tmp"),
  )
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`missing ${name}`)
  return value
}
