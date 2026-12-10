import { type ChildProcess, fork } from "node:child_process"
import type { Stats } from "node:fs"
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  CodexSkillSetupResultSchema,
  executeCodexSkillSetup,
} from "../../src/application/codex-skill-setup.js"

const SKILL_PATH = ".agents/skills/goppi-assessment/SKILL.md"
const SKILL_BYTES = Buffer.from(
  "---\nname: goppi-assessment\ndescription: Evaluate one reviewed binary case.\n---\n",
)
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

// Each case runs under Ubuntu's default umask 002 and the common 022: directories and files the
// harness stands up get explicit modes, so no case depends on the umask the suite started with.
describe.each([
  ["022", 0o022],
  ["002", 0o002],
] as const)("Codex project skill setup under umask %s", (_label, umask) => {
  let previousUmask = 0
  beforeEach(() => {
    previousUmask = process.umask(umask)
  })
  afterEach(() => {
    process.umask(previousUmask)
  })

  it("creates owner-writable skill directories whatever the umask", async () => {
    const fixture = await setupFixture("directory-modes")

    await install(fixture)

    for (const directory of [".agents", ".agents/skills", ".agents/skills/goppi-assessment"]) {
      expect((await stat(join(fixture.projectRoot, directory))).mode & 0o777).toBe(0o755)
    }
    expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
  })

  it("installs the packaged bytes once with a strict, non-executing result", async () => {
    const fixture = await setupFixture("fresh")
    await seedUnrelatedState(fixture.projectRoot)
    const before = await unrelatedState(fixture.projectRoot)

    const result = await install(fixture)

    expect(CodexSkillSetupResultSchema.parse(result)).toEqual({
      schema: "goppi.codex_skill_setup.v1",
      action: "install",
      outcome: "installed",
      path: SKILL_PATH,
      codex_discovery: "not_verified",
      next_invocation: "$goppi-assessment",
      verifier_process_starts: 0,
      model_or_provider_calls: 0,
    })
    expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
    expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
    expect(await unrelatedState(fixture.projectRoot)).toEqual(before)
  })

  it("reuses exact bytes without changing inode, mode, or mtime", async () => {
    const fixture = await setupFixture("reinstall")
    await install(fixture)
    const oldTime = new Date("2001-02-03T04:05:06.000Z")
    await utimes(target(fixture), oldTime, oldTime)
    const before = await stat(target(fixture))

    const result = await install(fixture)
    const after = await stat(target(fixture))

    expect(result).toMatchObject({ action: "install", outcome: "existing_identical" })
    expect(after.ino).toBe(before.ino)
    expect(after.mode).toBe(before.mode)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
  })

  it("preserves another process's live staging file during concurrent installation", async () => {
    const fixture = await setupFixture("cross-process-prelink")
    const child = startSetupChild(fixture, "pause-staging")
    const exit = new Promise<number | null>((resolve) => child.once("exit", resolve))
    try {
      const staged = await nextChildMessage(child, "staged")
      expect(typeof staged.path).toBe("string")
      const peer = await install(fixture)
      expect(peer.outcome).toBe("installed")
      expect(await readFile(String(staged.path))).toEqual(SKILL_BYTES)

      const result = nextChildMessage(child, "result")
      child.send("continue")
      expect((await result).outcome).toBe("existing_identical")
      expect(await exit).toBe(0)
      expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
      await expect(lstat(String(staged.path))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      if (child.exitCode === null) {
        if (child.connected) child.send("continue")
        child.kill()
        await exit
      }
    }
  })

  it("waits for another process to finish a linked publication", async () => {
    const fixture = await setupFixture("cross-process-linked")
    const child = startSetupChild(fixture, "pause-linked")
    const exit = new Promise<number | null>((resolve) => child.once("exit", resolve))
    try {
      const linked = await nextChildMessage(child, "linked")
      const peer = install(fixture)
      await pause(50)
      expect(await readFile(String(linked.path))).toEqual(SKILL_BYTES)
      const result = nextChildMessage(child, "result")
      child.send("continue")
      expect((await result).outcome).toBe("installed")
      expect((await peer).outcome).toBe("existing_identical")
      expect(await exit).toBe(0)
      expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
    } finally {
      if (child.exitCode === null) {
        if (child.connected) child.send("continue")
        child.kill()
        await exit
      }
    }
  })

  it("accepts a linked target that becomes single-link during exact-byte verification", async () => {
    const fixture = await setupFixture("cross-process-link-count-settlement")
    const child = startSetupChild(fixture, "pause-linked")
    const exit = new Promise<number | null>((resolve) => child.once("exit", resolve))
    try {
      await nextChildMessage(child, "linked")
      const ownerResult = nextChildMessage(child, "result")
      let released = false
      const peer = install(fixture, {
        async afterConcurrentTargetRead() {
          if (released) return
          released = true
          child.send("continue")
          expect((await ownerResult).outcome).toBe("installed")
        },
      })
      expect((await peer).outcome).toBe("existing_identical")
      expect(released).toBe(true)
      expect(await exit).toBe(0)
      expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
    } finally {
      if (child.exitCode === null) {
        if (child.connected) child.send("continue")
        child.kill()
        await exit
      }
    }
  })

  it.each(["mode", "bytes"] as const)(
    "does not hide a %s change behind normal link settlement",
    async (mutation) => {
      const fixture = await setupFixture(`cross-process-${mutation}-change`)
      const child = startSetupChild(fixture, "pause-linked")
      const exit = new Promise<number | null>((resolve) => child.once("exit", resolve))
      try {
        await nextChildMessage(child, "linked")
        const ownerResult = nextChildMessage(child, "result")
        const peer = install(fixture, {
          async afterConcurrentTargetRead() {
            child.send("continue")
            expect((await ownerResult).outcome).toBe("installed")
            if (mutation === "mode") {
              await chmod(target(fixture), 0o600)
            } else {
              const changed = Buffer.from(SKILL_BYTES)
              changed[0] = changed[0] === 0 ? 1 : 0
              await writeFile(target(fixture), changed)
            }
          },
        })
        await expect(peer).rejects.toMatchObject({
          code:
            mutation === "mode" ? "CODEX_SKILL_SETUP_PATH_UNSAFE" : "CODEX_SKILL_SETUP_CONFLICT",
        })
        expect(await exit).toBe(0)
      } finally {
        if (child.exitCode === null) {
          if (child.connected) child.send("continue")
          child.kill()
          await exit
        }
      }
    },
    15_000,
  )

  it("recovers a staging file left by a terminated installer process", async () => {
    const fixture = await setupFixture("cross-process-recovery")
    const child = startSetupChild(fixture, "exit-staging")
    const exit = new Promise<number | null>((resolve) => child.once("exit", resolve))
    const staged = await nextChildMessage(child, "staged")
    expect(await exit).toBe(23)
    expect(await readFile(String(staged.path))).toEqual(SKILL_BYTES)

    expect((await install(fixture)).outcome).toBe("installed")
    await expect(lstat(String(staged.path))).rejects.toMatchObject({ code: "ENOENT" })
    expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
  })

  it.each(["prelink", "postlink"] as const)(
    "converges when another installer settles a recoverable %s stage",
    async (phase) => {
      const fixture = await setupFixture(`concurrent-stale-${phase}`)
      let stagingPath = ""
      await expect(
        install(fixture, {
          ...(phase === "prelink"
            ? {
                afterStagingPrepared(path: string) {
                  stagingPath = path
                  throw new Error("simulated prior stop")
                },
              }
            : {
                afterTargetLinked(path: string) {
                  stagingPath = path
                  throw new Error("simulated prior stop")
                },
              }),
        }),
      ).rejects.toThrow()

      const result = await install(fixture, {
        async afterRecoverableStagingRead(path) {
          expect(path).toBe(stagingPath)
          await unlink(path)
        },
      })
      expect(result.outcome).toBe(phase === "prelink" ? "installed" : "existing_identical")
      await expect(lstat(stagingPath)).rejects.toMatchObject({ code: "ENOENT" })
      expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
    },
  )

  it.each(["mode", "bytes"] as const)(
    "does not accept a changed %s while another installer settles a stale link",
    async (mutation) => {
      const fixture = await setupFixture(`stale-${mutation}-change`)
      await expect(
        install(fixture, {
          afterTargetLinked() {
            throw new Error("simulated prior stop")
          },
        }),
      ).rejects.toThrow()

      await expect(
        install(fixture, {
          async afterRecoverableStagingRead(path) {
            await unlink(path)
            if (mutation === "mode") {
              await chmod(target(fixture), 0o600)
            } else {
              const changed = Buffer.from(SKILL_BYTES)
              changed[0] = changed[0] === 0 ? 1 : 0
              await writeFile(target(fixture), changed)
            }
          },
        }),
      ).rejects.toMatchObject({
        code: mutation === "mode" ? "CODEX_SKILL_SETUP_PATH_UNSAFE" : "CODEX_SKILL_SETUP_CONFLICT",
      })
    },
  )

  it("preserves a conflicting target byte-for-byte", async () => {
    const fixture = await setupFixture("conflict")
    const conflicting = Buffer.from("maintainer-owned skill\n")
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await writeFile(target(fixture), conflicting, { mode: 0o644 })
    await chmod(target(fixture), 0o644)
    const before = await stat(target(fixture))

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })

    const after = await stat(target(fixture))
    expect(await readFile(target(fixture))).toEqual(conflicting)
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeMs).toBe(before.mtimeMs)
  })

  it("removes only an exact installed skill and reports a later removal as absent", async () => {
    const fixture = await setupFixture("remove-exact")
    await install(fixture)

    await expect(remove(fixture)).resolves.toMatchObject({
      action: "remove",
      outcome: "removed",
      next_invocation: null,
      verifier_process_starts: 0,
      model_or_provider_calls: 0,
    })
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(dirname(target(fixture)))).rejects.toMatchObject({ code: "ENOENT" })
    expect((await stat(join(fixture.projectRoot, ".agents/skills"))).isDirectory()).toBe(true)
    await expect(remove(fixture)).resolves.toMatchObject({ action: "remove", outcome: "absent" })
  })

  it("refuses to remove a locally modified skill and preserves its bytes", async () => {
    const fixture = await setupFixture("remove-modified")
    await install(fixture)
    const modified = Buffer.concat([SKILL_BYTES, Buffer.from("\nLocal notes.\n")])
    await writeFile(target(fixture), modified)

    await expect(remove(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })
    expect(await readFile(target(fixture))).toEqual(modified)
  })

  it("removes the exact target while preserving an unrelated file in its directory", async () => {
    const fixture = await setupFixture("remove-with-sibling")
    const sibling = join(dirname(target(fixture)), "maintainer-notes.md")
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await writeFile(sibling, "keep this file\n")
    const before = await stat(sibling)
    await install(fixture)

    await expect(remove(fixture)).resolves.toMatchObject({ outcome: "removed" })

    expect(await readFile(sibling, "utf8")).toBe("keep this file\n")
    const after = await stat(sibling)
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect((await stat(dirname(target(fixture)))).isDirectory()).toBe(true)
  })

  it.each(["project-root", "agents", "skills", "skill-directory", "target"] as const)(
    "refuses a symlink at the %s boundary without touching its referent",
    async (boundary) => {
      const fixture = await setupFixture(`symlink-${boundary}`)
      const outside = join(fixture.root, `outside-${boundary}`)
      const canary = join(outside, "canary")
      await mkdir(outside)
      await writeFile(canary, "outside\n")

      if (boundary === "project-root") {
        await rm(fixture.projectRoot, { recursive: true })
        await symlink(outside, fixture.projectRoot, "dir")
      } else if (boundary === "agents") {
        await symlink(outside, join(fixture.projectRoot, ".agents"), "dir")
      } else if (boundary === "skills") {
        await mkdir(join(fixture.projectRoot, ".agents"), { mode: 0o755 })
        await symlink(outside, join(fixture.projectRoot, ".agents/skills"), "dir")
      } else if (boundary === "skill-directory") {
        await mkdir(join(fixture.projectRoot, ".agents/skills"), { recursive: true, mode: 0o755 })
        await symlink(outside, dirname(target(fixture)), "dir")
      } else {
        await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
        await symlink(canary, target(fixture))
      }

      await expect(install(fixture)).rejects.toMatchObject({
        code: "CODEX_SKILL_SETUP_PATH_UNSAFE",
      })
      expect(await readFile(canary, "utf8")).toBe("outside\n")
    },
  )

  it.each([
    ["project root", ".", 0o770],
    ["project root", ".", 0o702],
    [".agents", ".agents", 0o770],
    [".agents", ".agents", 0o707],
    ["skills", ".agents/skills", 0o770],
    ["skills", ".agents/skills", 0o707],
    ["skill directory", ".agents/skills/goppi-assessment", 0o770],
    ["skill directory", ".agents/skills/goppi-assessment", 0o707],
  ] as const)("refuses a group/world-writable %s (%s)", async (_label, relative, mode) => {
    const fixture = await setupFixture(
      `writable-directory-${relative.replaceAll("/", "-")}-${mode}`,
    )
    const path = join(fixture.projectRoot, relative)
    await mkdir(path, { recursive: true, mode: 0o755 })
    await chmod(path, mode)

    const refusal = await install(fixture).catch((cause: unknown) => cause)
    expect(refusal).toMatchObject({ code: "CODEX_SKILL_SETUP_PATH_UNSAFE" })
    const { remediation } = refusal as { remediation: string }
    expect(remediation).toMatch(
      `'${relative}' can be written by its group or by other users (mode 0${mode.toString(8)})`,
    )
    expect(remediation.endsWith(`From the project root, run: chmod go-w '${relative}'`)).toBe(true)
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
  })

  describe("group write on the way to the skill", () => {
    const DIRECTORIES = [".", ".agents", ".agents/skills", ".agents/skills/goppi-assessment"]

    async function groupWritableFixture(name: string, mode: number) {
      const fixture = await setupFixture(name)
      for (const relative of DIRECTORIES) {
        await mkdir(join(fixture.projectRoot, relative), { recursive: true, mode: 0o755 })
      }
      for (const relative of DIRECTORIES) await chmod(join(fixture.projectRoot, relative), mode)
      // The harness's own group stands in for the account's user private group.
      return { fixture, gid: (await stat(fixture.projectRoot)).gid }
    }

    it("installs and removes through 0775 directories of the account's user private group", async () => {
      const { fixture, gid } = await groupWritableFixture("private-group", 0o775)
      const hooks = { observeUserPrivateGroupId: async () => gid }

      await expect(install(fixture, hooks)).resolves.toMatchObject({ outcome: "installed" })
      await expect(install(fixture, hooks)).resolves.toMatchObject({
        outcome: "existing_identical",
      })
      expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
      await expect(remove(fixture, hooks)).resolves.toMatchObject({ outcome: "removed" })
    })

    it.each<[string, (gid: number) => number | undefined]>([
      ["no-private-group", () => undefined],
      ["another-group", (gid) => gid + 1],
    ])("refuses 0775 directories with %s", async (label, privateGroup) => {
      const { fixture, gid } = await groupWritableFixture(label, 0o775)

      await expect(
        install(fixture, { observeUserPrivateGroupId: async () => privateGroup(gid) }),
      ).rejects.toMatchObject({
        code: "CODEX_SKILL_SETUP_PATH_UNSAFE",
        remediation: expect.stringContaining("run: chmod go-w '.'"),
      })
      await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
    })

    it.each([0o777, 0o757])(
      "refuses other write (mode %o) even in the user private group",
      async (mode) => {
        const { fixture, gid } = await groupWritableFixture(`other-write-${mode}`, mode)

        await expect(
          install(fixture, { observeUserPrivateGroupId: async () => gid }),
        ).rejects.toMatchObject({ code: "CODEX_SKILL_SETUP_PATH_UNSAFE" })
        await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
      },
    )
  })

  it.each([0o660, 0o606])("refuses an otherwise exact target with unsafe mode %o", async (mode) => {
    const fixture = await setupFixture(`writable-file-${mode}`)
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await writeFile(target(fixture), SKILL_BYTES)
    await chmod(target(fixture), mode)

    await expect(install(fixture)).rejects.toMatchObject({ code: "CODEX_SKILL_SETUP_PATH_UNSAFE" })
    expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
    expect((await stat(target(fixture))).mode & 0o777).toBe(mode)
  })

  it("refuses an exact target with another hard link", async () => {
    const fixture = await setupFixture("hardlink")
    const external = join(fixture.root, "external-link")
    await writeFile(external, SKILL_BYTES, { mode: 0o644 })
    await chmod(external, 0o644)
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await link(external, target(fixture))

    await expect(install(fixture)).rejects.toMatchObject({ code: "CODEX_SKILL_SETUP_PATH_UNSAFE" })
    expect(await readFile(external)).toEqual(SKILL_BYTES)
    expect((await stat(external)).nlink).toBe(2)
  })

  it("removes a recognized pre-link orphan and completes a fresh install", async () => {
    const fixture = await setupFixture("recover-prelink")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterStagingPrepared(path) {
          stagingPath = path
          throw new Error("simulated-prelink-stop")
        },
      }),
    ).rejects.toThrow()
    expect(stagingPath).not.toBe("")
    expect(fileShape(await stat(stagingPath))).toEqual({ mode: 0o644, nlink: 1 })
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })

    await expect(install(fixture)).resolves.toMatchObject({ outcome: "installed" })
    await expect(lstat(stagingPath)).rejects.toMatchObject({ code: "ENOENT" })
    expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
    expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
  })

  it("repairs the exact post-link nlink=2 state as an identical install", async () => {
    const fixture = await setupFixture("recover-postlink")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterTargetLinked(stage, published) {
          stagingPath = stage
          expect(published).toBe(target(fixture))
          throw new Error("simulated-postlink-stop")
        },
      }),
    ).rejects.toThrow()
    expect(stagingPath).not.toBe("")
    expect((await stat(stagingPath)).ino).toBe((await stat(target(fixture))).ino)
    expect((await stat(target(fixture))).nlink).toBe(2)

    await expect(install(fixture)).resolves.toMatchObject({ outcome: "existing_identical" })
    await expect(lstat(stagingPath)).rejects.toMatchObject({ code: "ENOENT" })
    expect(fileShape(await stat(target(fixture)))).toEqual({ mode: 0o644, nlink: 1 })
  })

  it("refuses an exact-looking target and staging file with different inodes", async () => {
    const fixture = await setupFixture("different-staging-inode")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterStagingPrepared(path) {
          stagingPath = path
          throw new Error("simulated-prelink-stop")
        },
      }),
    ).rejects.toThrow()
    await writeFile(target(fixture), SKILL_BYTES, { mode: 0o644 })
    await chmod(target(fixture), 0o644)
    const stageBefore = await stat(stagingPath)
    const targetBefore = await stat(target(fixture))
    expect(stageBefore.ino).not.toBe(targetBefore.ino)

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })

    expect((await stat(stagingPath)).ino).toBe(stageBefore.ino)
    expect((await stat(target(fixture))).ino).toBe(targetBefore.ino)
    expect(await readFile(stagingPath)).toEqual(SKILL_BYTES)
    expect(await readFile(target(fixture))).toEqual(SKILL_BYTES)
  })

  it("refuses post-link recovery when a third hard link exists", async () => {
    const fixture = await setupFixture("three-staging-links")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterTargetLinked(stage) {
          stagingPath = stage
          throw new Error("simulated-postlink-stop")
        },
      }),
    ).rejects.toThrow()
    const thirdLink = join(fixture.root, "third-link")
    await link(target(fixture), thirdLink)

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })

    expect((await stat(target(fixture))).nlink).toBe(3)
    expect((await stat(stagingPath)).nlink).toBe(3)
    expect((await stat(thirdLink)).nlink).toBe(3)
  })

  it("does not erase an interrupted installation's staging file during removal", async () => {
    const fixture = await setupFixture("remove-preserves-staging")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterStagingPrepared(path) {
          stagingPath = path
          throw new Error("simulated-prelink-stop")
        },
      }),
    ).rejects.toThrow()
    const before = await stat(stagingPath)

    await expect(remove(fixture)).resolves.toMatchObject({ action: "remove", outcome: "absent" })

    expect(await readFile(stagingPath)).toEqual(SKILL_BYTES)
    expect((await stat(stagingPath)).ino).toBe(before.ino)
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses removal while a post-link staging name still shares the target", async () => {
    const fixture = await setupFixture("remove-preserves-linked-staging")
    let stagingPath = ""
    await expect(
      install(fixture, {
        afterTargetLinked(stage) {
          stagingPath = stage
          throw new Error("simulated-postlink-stop")
        },
      }),
    ).rejects.toThrow()

    await expect(remove(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_PATH_UNSAFE",
    })
    expect((await stat(target(fixture))).nlink).toBe(2)
    expect((await stat(stagingPath)).nlink).toBe(2)
  })

  it("treats a similar installer-reserved staging name as a conflict", async () => {
    const fixture = await setupFixture("similar-staging")
    const stage = join(dirname(target(fixture)), ".goppi-assessment.install-not-a-uuid.tmp")
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await writeFile(stage, SKILL_BYTES, { mode: 0o644 })
    await chmod(stage, 0o644)

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })
    expect(await readFile(stage)).toEqual(SKILL_BYTES)
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves an older UUID-only staging file whose live owner cannot be identified", async () => {
    const fixture = await setupFixture("unknown-staging-owner")
    const stage = join(
      dirname(target(fixture)),
      ".goppi-assessment.install-123e4567-e89b-42d3-a456-426614174000.tmp",
    )
    await mkdir(dirname(target(fixture)), { recursive: true, mode: 0o755 })
    await writeFile(stage, SKILL_BYTES, { mode: 0o644 })
    await chmod(stage, 0o644)

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
      remediation: expect.stringContaining("Confirm no setup process is active"),
    })
    expect(await readFile(stage)).toEqual(SKILL_BYTES)
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves and refuses multiple recognized staging candidates", async () => {
    const fixture = await setupFixture("ambiguous-staging")
    let first = ""
    let second = ""
    await expect(
      install(fixture, {
        async afterStagingPrepared(path) {
          first = path
          second = alternateStagingPath(path)
          await copyFile(path, second)
          await chmod(second, 0o644)
          throw new Error("simulated-ambiguous-stop")
        },
      }),
    ).rejects.toThrow()

    await expect(install(fixture)).rejects.toMatchObject({
      code: "CODEX_SKILL_SETUP_CONFLICT",
    })
    expect(await readFile(first)).toEqual(SKILL_BYTES)
    expect(await readFile(second)).toEqual(SKILL_BYTES)
    expect((await stat(first)).nlink).toBe(1)
    expect((await stat(second)).nlink).toBe(1)
    await expect(lstat(target(fixture))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

type Fixture = Readonly<{
  root: string
  projectRoot: string
  assetUrl: URL
}>

type Hooks = NonNullable<Parameters<typeof executeCodexSkillSetup>[0]["testHooks"]>

async function setupFixture(name: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), `goppi-codex-skill-${name}-`))
  roots.add(root)
  const projectRoot = join(root, "project")
  const assetPath = join(root, "packaged-SKILL.md")
  await mkdir(projectRoot, { mode: 0o700 })
  await chmod(projectRoot, 0o700)
  await writeFile(assetPath, SKILL_BYTES, { mode: 0o644 })
  await chmod(assetPath, 0o644)
  return { root, projectRoot, assetUrl: pathToFileURL(assetPath) }
}

// The host's own account files never decide a case: without a hook there is no private group.
function install(fixture: Fixture, testHooks?: Hooks) {
  return executeCodexSkillSetup({
    projectRoot: fixture.projectRoot,
    assetUrl: fixture.assetUrl,
    action: "install",
    testHooks: { observeUserPrivateGroupId: async () => undefined, ...testHooks },
  })
}

function remove(fixture: Fixture, testHooks?: Hooks) {
  return executeCodexSkillSetup({
    projectRoot: fixture.projectRoot,
    assetUrl: fixture.assetUrl,
    action: "remove",
    testHooks: { observeUserPrivateGroupId: async () => undefined, ...testHooks },
  })
}

function target(fixture: Fixture) {
  return join(fixture.projectRoot, SKILL_PATH)
}

function fileShape(value: Stats) {
  return { mode: value.mode & 0o777, nlink: value.nlink }
}

async function seedUnrelatedState(projectRoot: string) {
  await mkdir(join(projectRoot, ".agents/skills/other-skill"), { recursive: true, mode: 0o755 })
  await mkdir(join(projectRoot, ".codex"), { mode: 0o755 })
  await mkdir(join(projectRoot, ".goppi"), { mode: 0o755 })
  await writeFile(join(projectRoot, ".agents/AGENTS.md"), "existing agent policy\n")
  await writeFile(join(projectRoot, ".agents/skills/other-skill/SKILL.md"), "other skill\n")
  await writeFile(join(projectRoot, ".codex/config.toml"), "model = 'existing'\n")
  await writeFile(join(projectRoot, ".goppi/sentinel"), "no initialization\n")
  await writeFile(join(projectRoot, "package-lock.json"), '{"lockfileVersion":3}\n')
}

async function unrelatedState(projectRoot: string) {
  const paths = [
    ".agents/AGENTS.md",
    ".agents/skills/other-skill/SKILL.md",
    ".codex/config.toml",
    ".goppi/sentinel",
    "package-lock.json",
  ]
  return Promise.all(
    paths.map(async (path) => {
      const absolute = join(projectRoot, path)
      const [bytes, metadata] = await Promise.all([readFile(absolute), stat(absolute)])
      return { path, bytes, ino: metadata.ino, mode: metadata.mode, mtimeMs: metadata.mtimeMs }
    }),
  )
}

function alternateStagingPath(path: string) {
  const name = basename(path)
  const changed = name.replace(/([0-9a-f])(?=[^0-9a-f]*$)/u, (value) => (value === "f" ? "e" : "f"))
  if (changed === name) throw new Error(`fixture could not derive a peer staging name from ${name}`)
  return join(dirname(path), changed)
}

function startSetupChild(
  fixture: Fixture,
  mode: "pause-staging" | "pause-linked" | "exit-staging",
): ChildProcess {
  return fork(
    fileURLToPath(new URL("./fixtures/codex-skill-setup-child.ts", import.meta.url)),
    [fixture.projectRoot, fileURLToPath(fixture.assetUrl), mode],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"] },
  )
}

type SetupChildMessage =
  | Readonly<{ kind: "staged"; path: string }>
  | Readonly<{ kind: "linked"; path: string }>
  | Readonly<{ kind: "result"; outcome: string }>

function nextChildMessage<Kind extends SetupChildMessage["kind"]>(
  child: ChildProcess,
  kind: Kind,
): Promise<Extract<SetupChildMessage, { kind: Kind }>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error(`child did not report ${kind}`))
    }, 10_000)
    const onMessage = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("kind" in message)) return
      if (message.kind === "error") {
        cleanup()
        reject(new Error(`child setup failed: ${JSON.stringify(message)}`))
      } else if (message.kind === kind) {
        cleanup()
        resolve(message as Extract<SetupChildMessage, { kind: Kind }>)
      }
    }
    const onExit = (code: number | null) => {
      cleanup()
      reject(new Error(`child exited before ${kind}: ${code}`))
    }
    const cleanup = () => {
      clearTimeout(timeout)
      child.off("message", onMessage)
      child.off("exit", onExit)
    }
    child.on("message", onMessage)
    child.on("exit", onExit)
  })
}
