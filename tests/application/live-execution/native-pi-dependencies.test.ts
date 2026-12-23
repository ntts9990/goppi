import { spawnSync } from "node:child_process"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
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
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  readNativePiBaseIdentity,
  readNativePiBaseIdentityForProfile,
  verifyNativePiBaseIdentityForProfile,
} from "../../../src/application/live-execution/native-pi-identity.js"
import { materializeNativePiProfileForDescriptor } from "../../../src/application/live-execution/native-pi-profile.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "../../../src/application/live-execution/pi-profile-descriptor.js"
import {
  PI_1_3_0_COMPANIONS,
  PI_1_8_0_COMPANIONS,
  writePi180,
  writePiPackage,
} from "../../support/pi-packages.js"
import { PI_SELECTION } from "../../support/provider-selection.js"

/** Runs after each stable read of a file and before its last check. */
const afterRead = vi.hoisted(() => vi.fn<(path: string) => Promise<void> | undefined>())
vi.mock("../../../src/project/file-descriptors.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/project/file-descriptors.js")>()
  return {
    ...original,
    readStableRegularFile: (path: string, maxBytes: bigint) =>
      original.readStableRegularFile(path, maxBytes, { afterRead: () => afterRead(path) }),
  }
})

const companions = ["pi-agent-core", "pi-ai", "pi-client", "pi-protocol", "pi-tui"] as const
describe("native Pi installed dependency identities", () => {
  it("keeps the legacy reader on the unchanged v1 identity contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v1-contract-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v1'")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk")
      for (const name of companions) {
        await writePiPackage(join(sdkRoot, "node_modules/@earendil-works", name), name, "nested")
      }
      const paths = { sdkRoot, launcherPath }
      const direct = await readNativePiBaseIdentity(paths)
      const selected = await readNativePiBaseIdentityForProfile(PI_0_84_4_PROFILE_DESCRIPTOR, paths)

      expect(selected.base_profile_identity_digest).toBe(direct.base_profile_identity_digest)
      expect(selected.launcherPath).toBe(direct.launcherPath)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])(
    "follows actual SDK ESM imports with hoisted shadows=%s",
    async (shadowed) => {
      const root = await mkdtemp(join(tmpdir(), "native-pi-npm-"))
      try {
        const scope = join(root, "node_modules/@earendil-works")
        const sdkRoot = join(scope, "pi-coding-agent")
        const launcherPath = join(root, "launcher.mjs")
        await writeFile(launcherPath, "export const launcher = 1")
        await writePiPackage(sdkRoot, "pi-coding-agent", "sdk")
        for (const name of companions) {
          await writePiPackage(join(sdkRoot, "node_modules/@earendil-works", name), name, "nested")
          if (shadowed) await writePiPackage(join(scope, name), name, "shadow")
        }
        const probe = join(sdkRoot, "dist/probe.mjs")
        await writeFile(
          probe,
          "import {marker} from '@earendil-works/pi-ai'; process.stdout.write(marker)",
        )
        const imported = spawnSync(process.execPath, [probe], { encoding: "utf8" })
        expect(imported.status, imported.stderr).toBe(0)
        expect(imported.stdout).toBe("nested")
        const paths = { sdkRoot, launcherPath }
        const before = await readNativePiBaseIdentity(paths)
        if (shadowed) {
          await writeFile(
            join(scope, "pi-ai/dist/index.js"),
            "export const marker = 'changed-shadow'",
          )
          expect((await readNativePiBaseIdentity(paths)).base_profile_identity_digest).toBe(
            before.base_profile_identity_digest,
          )
        }
        const actualModule = join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/index.js")
        const original = await readFile(actualModule)
        await writeFile(actualModule, "export const marker = 'changed-nested'")
        expect((await readNativePiBaseIdentity(paths)).base_profile_identity_digest).not.toBe(
          before.base_profile_identity_digest,
        )
        await writeFile(actualModule, original)
        expect((await readNativePiBaseIdentity(paths)).base_profile_identity_digest).toBe(
          before.base_profile_identity_digest,
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("binds the exact seven-package Pi 1.3.0 closure to the v2 identity domain", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v2-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v2'")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk", "1.3.0")
      for (const name of PI_1_3_0_COMPANIONS) {
        await writePiPackage(
          join(sdkRoot, "node_modules/@earendil-works", name),
          name,
          "nested",
          "1.3.0",
        )
      }
      const paths = { sdkRoot, launcherPath }
      const identity = await readNativePiBaseIdentityForProfile(PI_1_3_0_PROFILE_DESCRIPTOR, paths)
      expect(identity.base_profile_identity_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
      await expect(
        materializeNativePiProfileForDescriptor(
          PI_1_3_0_PROFILE_DESCRIPTOR,
          {
            ...PI_SELECTION,
            harnessRoot: "/tmp/harness",
            model: "example-model-1",
            thinkingLevel: "high",
            maxTokens: 4096,
            systemPromptPaths: [],
            extensionPaths: [],
            skillPaths: [],
          },
          identity,
        ),
      ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
      await expect(
        verifyNativePiBaseIdentityForProfile(
          PI_1_3_0_PROFILE_DESCRIPTOR,
          identity.base_profile_identity_digest,
          paths,
        ),
      ).resolves.toMatchObject({
        base_profile_identity_digest: identity.base_profile_identity_digest,
      })

      await writeFile(
        join(sdkRoot, "node_modules/@earendil-works/pi-telemetry/dist/index.js"),
        "export const marker = 'changed-implementation'",
      )
      await expect(
        verifyNativePiBaseIdentityForProfile(
          PI_1_3_0_PROFILE_DESCRIPTOR,
          identity.base_profile_identity_digest,
          paths,
        ),
      ).rejects.toMatchObject({ code: "NATIVE_PI_PROFILE_IDENTITY_MISMATCH" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("binds the exact Pi 1.8.0 first-party closure including pi-schema", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v3-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v3'")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of PI_1_8_0_COMPANIONS) {
        await writePiPackage(
          join(sdkRoot, "node_modules/@earendil-works", name),
          name,
          "nested",
          "1.8.0",
        )
      }
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
        sdkRoot,
        launcherPath,
      })
      const profile = await materializeNativePiProfileForDescriptor(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        {
          ...PI_SELECTION,
          harnessRoot: "/tmp/harness",
          model: "example-model-1",
          thinkingLevel: "high",
          maxTokens: 4096,
          systemPromptPaths: [],
          extensionPaths: [],
          skillPaths: [],
        },
        identity,
      )
      expect(profile).toMatchObject({ profile: "native_pi_1_8_0", version: "1.8.0" })
      expect(profile.argv).toHaveLength(3)
      expect(profile.argv[0]).toBe(launcherPath)
      expect(JSON.parse(profile.argv[1] ?? "")).toMatchObject({ version: "1.8.0" })
      expect(profile.argv[2]).toBe(join(await realpath(sdkRoot), "dist/index.js"))
      expect(profile.profile_identity_digest).not.toBe(identity.base_profile_identity_digest)
      expect(PI_1_8_0_COMPANIONS).toContain("pi-schema")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps the base identity digest of a fixed synthetic Pi 1.8.0 closure", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v3-fixed-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v3'")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of PI_1_8_0_COMPANIONS)
        await writePiPackage(
          join(sdkRoot, "node_modules/@earendil-works", name),
          name,
          "nested",
          "1.8.0",
        )
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
        sdkRoot,
        launcherPath,
      })
      // Recorded from the identity reader for the fixed synthetic Pi 1.8.0 closure.
      expect(identity.base_profile_identity_digest).toBe(
        "sha256:595ada2eaec6dd7cc602019dc2c659eb316574aeb71d59b0db5aee4c4948a6b9",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reads the Pi that the user selected, wherever it is installed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "native-pi-selected-")))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of PI_1_8_0_COMPANIONS)
        await writePiPackage(join(root, "node_modules/@earendil-works", name), name, "x", "1.8.0")
      const cli = join(sdkRoot, "dist/cli.js")
      await writeFile(cli, "#!/usr/bin/env node\n", { mode: 0o755 })
      await symlink(cli, join(root, "pi"))
      vi.stubEnv("GOPPI_PI_EXECUTABLE", join(root, "pi"))

      const selected = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      expect(selected.sdkEntryPath).toBe(join(sdkRoot, "dist/index.js"))
      expect(selected).toEqual(
        await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, { sdkRoot }),
      )
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["of another version", "1.0.1", "needs @earendil-works/pi-mcp 1.8.0"],
    ["that is missing", undefined, "has no @earendil-works/pi-mcp package"],
  ])("rejects a Pi 1.8.0 closure with a package %s", async (_label, piMcp, problem) => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v2-mixed-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v3'")
      await writePiPackage(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of PI_1_8_0_COMPANIONS) {
        const version = name === "pi-mcp" ? piMcp : "1.8.0"
        if (version === undefined) continue
        await writePiPackage(
          join(sdkRoot, "node_modules/@earendil-works", name),
          name,
          "nested",
          version,
        )
      }

      await expect(
        readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
          sdkRoot,
          launcherPath,
        }),
      ).rejects.toMatchObject({
        code: "NATIVE_PI_INSTALLATION_INVALID",
        context: { remediation: expect.stringContaining(`is not complete: it ${problem}.`) },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps one identity when each file gains or loses a hard link during its first read", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "native-pi-linked-")))
    try {
      const sdkRoot = await writePi180(root)
      const files = (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
      const links = join(root, "links")
      await mkdir(links)
      const read = () =>
        readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, { sdkRoot })
      const undisturbed = await read()

      // As when pnpm installs the same packages in another project, and when that project goes away.
      // The added links stay until the second round, so that each round has another link count.
      for (const change of [link, (_path: string, linked: string) => unlink(linked)]) {
        const reads = new Map<string, number>()
        afterRead.mockImplementation(async (path) => {
          const index = files.indexOf(path)
          if (index === -1) return
          reads.set(path, (reads.get(path) ?? 0) + 1)
          if (reads.get(path) !== 1) return
          const { ctimeNs } = await lstat(path, { bigint: true })
          await change(path, join(links, `${index}`))
          // A coarse file system clock can give the changed file its old change time again.
          while ((await lstat(path, { bigint: true })).ctimeNs === ctimeNs) {
            await link(path, join(links, "again"))
            await unlink(join(links, "again"))
          }
        })
        expect(await read()).toEqual(undisturbed)
        // Each file was disturbed once and then read once more.
        expect(reads).toEqual(new Map(files.map((path) => [path, 2])))
      }
    } finally {
      afterRead.mockReset()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["a link in dist", (dist: string) => symlink("index.js", join(dist, "linked.js"))],
    [
      "a linked dist folder",
      async (dist: string) => {
        await rename(dist, `${dist}-moved`)
        await symlink(`${dist}-moved`, dist)
      },
    ],
    [
      "the linked package.json of Pi",
      (dist: string) => replaceWithLink(join(dist, "../package.json")),
    ],
    [
      "the linked package.json of a package that Pi uses",
      (dist: string) => replaceWithLink(join(dist, "../../pi-ai/package.json")),
    ],
  ])("names %s that Goppi cannot verify", async (_label, damage) => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-damaged-"))
    try {
      const sdkRoot = await writePi180(root)
      await damage(join(sdkRoot, "dist"))
      await expect(
        readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, { sdkRoot }),
      ).rejects.toMatchObject({
        code: "NATIVE_PI_INSTALLATION_INVALID",
        context: { remediation: expect.stringContaining("is a link, a special file or larger") },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["pi-ai/package.json", "is missing", (path: string) => rm(path)],
    ["pi-ai/package.json", "is empty", (path: string) => writeFile(path, "")],
    ["pi-ai/package.json", "is not a JSON file", (path: string) => writeFile(path, '{"name":')],
    ["pi-ai/dist", "is missing", (path: string) => rm(path, { recursive: true })],
    ["pi-ai/dist/index.js", "is missing", (path: string) => rm(path)],
    ["pi-ai/dist/index.js", "is empty", (path: string) => writeFile(path, "")],
    ["pi-coding-agent/dist", "is missing", (path: string) => rm(path, { recursive: true })],
    ["pi-coding-agent/dist/index.js", "is missing", (path: string) => rm(path)],
  ])("names the damaged %s that %s, and how to install Pi again", async (file, problem, damage) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "native-pi-damaged-")))
    try {
      const sdkRoot = await writePi180(root)
      const damaged = join(sdkRoot, "..", file)
      await damage(damaged)
      const refused = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
        sdkRoot,
      }).catch((cause) => cause)
      expect(refused.code).toBe("NATIVE_PI_INSTALLATION_INVALID")
      expect(refused.context.remediation).toContain(
        `The Pi installation is damaged: '${damaged}' ${problem}. To install Pi again, run npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0.`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.getuid?.() === 0)("keeps the code of an error that is no damage", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-unreadable-"))
    try {
      const sdkRoot = await writePi180(root)
      await chmod(join(sdkRoot, "../pi-ai/package.json"), 0o000)
      await expect(
        readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, { sdkRoot }),
      ).rejects.toMatchObject({ code: "EACCES" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects a cross-mixed profile descriptor before reading runtime files", async () => {
    await expect(
      readNativePiBaseIdentityForProfile({
        ...PI_1_3_0_PROFILE_DESCRIPTOR,
        nativeProfile: PI_0_84_4_PROFILE_DESCRIPTOR.nativeProfile,
      } as never),
    ).rejects.toThrow("NATIVE_PI_PROFILE_DESCRIPTOR_MISMATCH")
  })
})

async function replaceWithLink(path: string): Promise<void> {
  await rename(path, `${path}.moved`)
  await symlink(`${path}.moved`, path)
}
