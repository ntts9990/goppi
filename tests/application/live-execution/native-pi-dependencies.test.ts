import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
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
import { PI_SELECTION } from "../../support/provider-selection.js"

const companions = ["pi-agent-core", "pi-ai", "pi-client", "pi-protocol", "pi-tui"] as const
const v2Companions = [
  "pi-agent-core",
  "pi-ai",
  "pi-codemode",
  "pi-mcp",
  "pi-telemetry",
  "pi-tui",
] as const
const v3Companions = [...v2Companions, "pi-schema"] as const
async function packageFixture(root: string, name: string, marker: string, version = "0.84.4") {
  await mkdir(join(root, "dist"), { recursive: true })
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: `@earendil-works/${name}`,
      version,
      type: "module",
      exports: { ".": { import: "./dist/index.js" } },
    }),
  )
  await writeFile(join(root, "dist/index.js"), `export const marker = ${JSON.stringify(marker)};`)
}

describe("native Pi installed dependency identities", () => {
  it("keeps the legacy reader on the unchanged v1 identity contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v1-contract-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v1'")
      await packageFixture(sdkRoot, "pi-coding-agent", "sdk")
      for (const name of companions) {
        await packageFixture(join(sdkRoot, "node_modules/@earendil-works", name), name, "nested")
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
        await packageFixture(sdkRoot, "pi-coding-agent", "sdk")
        for (const name of companions) {
          await packageFixture(join(sdkRoot, "node_modules/@earendil-works", name), name, "nested")
          if (shadowed) await packageFixture(join(scope, name), name, "shadow")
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
      await packageFixture(sdkRoot, "pi-coding-agent", "sdk", "1.3.0")
      for (const name of v2Companions) {
        await packageFixture(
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
      await packageFixture(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of v3Companions) {
        await packageFixture(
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
      expect(JSON.parse(profile.argv[1] ?? "")).toMatchObject({ version: "1.8.0" })
      expect(profile.profile_identity_digest).not.toBe(identity.base_profile_identity_digest)
      expect(v3Companions).toContain("pi-schema")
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
      await packageFixture(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of v3Companions)
        await packageFixture(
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

  it("rejects a mixed-version Pi 1.8.0 first-party closure", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-pi-v2-mixed-"))
    try {
      const sdkRoot = join(root, "node_modules/@earendil-works/pi-coding-agent")
      const launcherPath = join(root, "launcher.mjs")
      await writeFile(launcherPath, "export const launcher = 'v3'")
      await packageFixture(sdkRoot, "pi-coding-agent", "sdk", "1.8.0")
      for (const name of v3Companions) {
        await packageFixture(
          join(sdkRoot, "node_modules/@earendil-works", name),
          name,
          "nested",
          name === "pi-mcp" ? "1.0.1" : "1.8.0",
        )
      }

      await expect(
        readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
          sdkRoot,
          launcherPath,
        }),
      ).rejects.toThrow()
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
