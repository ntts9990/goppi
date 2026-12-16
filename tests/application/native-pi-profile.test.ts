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
  NATIVE_PI_1_8_0_PROFILE_ID,
} from "../../src/application/live-execution/native-pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { COMPAT_SELECTION, EXAMPLE_MODEL, PI_SELECTION } from "../support/provider-selection.js"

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

const selection = {
  ...PI_SELECTION,
  harnessRoot: "/tmp/harness",
  model: EXAMPLE_MODEL,
  maxTokens: 100,
  systemPromptPaths: [],
  extensionPaths: [],
  skillPaths: [],
} as const

describe("native Pi profile", () => {
  it("exposes a distinct native profile ID for Pi 1.8.0", () => {
    expect(NATIVE_PI_1_8_0_PROFILE_ID).toBe("native_pi_1_8_0")
  })

  it("rejects a verified historical identity for a selected Pi 1.8.0 materialization", async () => {
    const legacyIdentity = await legacyIdentityFixture()

    await expect(
      materializeNativePiProfileForDescriptor(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        selection,
        legacyIdentity,
      ),
    ).rejects.toThrow("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
  })

  it("binds the selected launcher and the declared provider selection when materialized", async () => {
    const harnessRoot = fileURLToPath(new URL("../fixtures", import.meta.url))
    const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...selection,
      harnessRoot,
      launcherPath: fileURLToPath(
        new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
      ),
    })
    expect(profile.executable.path).toBe(process.execPath)
    expect(profile.executable.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.base_profile_identity_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.profile_identity_digest).not.toBe(profile.base_profile_identity_digest)
    expect(profile.profile_identity_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(profile.environmentNames).toEqual([PI_SELECTION.credentialEnvName])
    expect(profile.controlFiles).toEqual(createNativePiControlFiles(selection))
    expect(profile).toMatchObject({ profile: "native_pi_1_8_0", version: "1.8.0" })
    const material = JSON.parse(profile.argv[1] ?? "") as Record<string, unknown>
    expect(material["version"]).toBe("1.8.0")
    expect(material["provider"]).toBe(PI_SELECTION.provider)
    expect(material["model"]).toBe(EXAMPLE_MODEL)
    expect(await readFile(profile.argv[0] ?? "", "utf8")).not.toContain("sha256sum")
  })

  it("refuses to materialize a plan that declares no provider", async () => {
    const { provider: _provider, ...undeclared } = selection
    await expect(
      materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, undeclared),
    ).rejects.toMatchObject({ code: "PROVIDER_UNDECLARED" })
    await expect(materializeNativePiProfile(undeclared)).rejects.toMatchObject({
      code: "PROVIDER_UNDECLARED",
    })
  })

  it("names the declared endpoint in the launch material of an openai_compatible selection", async () => {
    const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...selection,
      ...COMPAT_SELECTION,
    })
    const material = JSON.parse(profile.argv[1] ?? "") as Record<string, unknown>
    // The endpoint is sealed in the control bytes; the launcher material binds their digest.
    expect(material["provider"]).toBe("openai_compatible")
    const models = JSON.parse(material["modelsContent"] as string) as {
      providers: Record<string, { baseUrl: string }>
    }
    expect(models.providers["openai_compatible"]?.baseUrl).toBe(COMPAT_SELECTION.endpoint)
  })

  it("rejects resources outside immutable harness when materialized", async () => {
    const input = {
      ...selection,
      model: "example-model-2",
      maxTokens: 10,
      systemPromptPaths: ["/tmp/unowned"],
    }
    await expect(materializeNativePiProfile(input)).rejects.toMatchObject({
      code: "UNOWNED_RESOURCE_PATH",
    })
  })
})

it("uses the executable source launcher before build when run from source", async () => {
  const profile = await materializeNativePiProfileForDescriptor(
    PI_1_8_0_PROFILE_DESCRIPTOR,
    selection,
  )
  expect(profile.argv[0]).toBe(
    fileURLToPath(new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url)),
  )
})
