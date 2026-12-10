import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { readNativePiBaseIdentity } from "../../src/application/live-execution/native-pi-identity.js"
import {
  createNativePiControlFiles,
  materializeNativePiProfile,
  materializeNativePiProfileForDescriptor,
  NATIVE_PI_1_5_0_PROFILE_ID,
} from "../../src/application/live-execution/native-pi-profile.js"
import { PI_1_5_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function legacyIdentityFixture() {
  const root = await mkdtemp(join(tmpdir(), "native-pi-profile-legacy-"))
  roots.push(root)
  const scope = join(root, "node_modules/@earendil-works")
  const launcherPath = join(root, "launcher.mjs")
  await writeFile(launcherPath, "export const launcher = 'legacy'")
  for (const name of [
    "pi-coding-agent",
    "pi-agent-core",
    "pi-ai",
    "pi-client",
    "pi-protocol",
    "pi-tui",
  ]) {
    const packageRoot = join(scope, name)
    await mkdir(join(packageRoot, "dist"), { recursive: true })
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: `@earendil-works/${name}`, version: "0.84.4" }),
    )
    await writeFile(join(packageRoot, "dist/index.js"), "export const runtime = 1")
  }
  return readNativePiBaseIdentity({
    launcherPath,
    sdkRoot: join(scope, "pi-coding-agent"),
  })
}

describe("native Pi profile", () => {
  it("exposes a distinct native profile ID for Pi 1.5.0", () => {
    expect(NATIVE_PI_1_5_0_PROFILE_ID).toBe("native_pi_1_5_0")
  })

  it("rejects a verified historical identity for a selected Pi 1.5.0 materialization", async () => {
    const legacyIdentity = await legacyIdentityFixture()

    await expect(
      materializeNativePiProfileForDescriptor(
        PI_1_5_0_PROFILE_DESCRIPTOR,
        {
          harnessRoot: "/tmp/harness",
          model: "glm-5.3-flash",
          maxTokens: 100,
          systemPromptPaths: [],
          extensionPaths: [],
          skillPaths: [],
        },
        legacyIdentity,
      ),
    ).rejects.toThrow("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
  })

  it("binds the selected Pi 1.5 launcher and model controls when materialized", async () => {
    // Given
    const harnessRoot = fileURLToPath(new URL("../fixtures", import.meta.url))
    // When
    const profile = await materializeNativePiProfileForDescriptor(PI_1_5_0_PROFILE_DESCRIPTOR, {
      harnessRoot,
      launcherPath: fileURLToPath(
        new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
      ),
      model: "glm-5.3-flash",
      maxTokens: 100,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })
    // Then
    expect(profile.executable.path).toBe(process.execPath)
    expect(profile.executable.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.base_profile_identity_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.profile_identity_digest).not.toBe(profile.base_profile_identity_digest)
    expect(profile.profile_identity_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.environmentNames).toEqual(["ZAI_API_KEY"])
    expect(profile.controlFiles).toEqual(
      createNativePiControlFiles({ model: "glm-5.3-flash", maxTokens: 100 }),
    )
    expect(profile).toMatchObject({ profile: "native_pi_1_5_0", version: "1.5.0" })
    expect(JSON.parse(profile.argv[1] ?? "").version).toBe("1.5.0")
    expect(await readFile(profile.argv[0] ?? "", "utf8")).not.toContain("sha256sum")
  })
  it("rejects resources outside immutable harness when materialized", async () => {
    // Given
    const input = {
      harnessRoot: "/tmp/harness",
      model: "glm-5.3" as const,
      maxTokens: 10,
      systemPromptPaths: ["/tmp/unowned"],
      extensionPaths: [],
      skillPaths: [],
    }
    // When / Then
    await expect(materializeNativePiProfile(input)).rejects.toMatchObject({
      code: "UNOWNED_RESOURCE_PATH",
    })
  })
})

it("uses the executable source launcher before build when run from source", async () => {
  const profile = await materializeNativePiProfileForDescriptor(PI_1_5_0_PROFILE_DESCRIPTOR, {
    harnessRoot: "/tmp/harness",
    model: "glm-5.3-flash",
    maxTokens: 100,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  })
  expect(profile.argv[0]).toBe(
    fileURLToPath(new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url)),
  )
})
