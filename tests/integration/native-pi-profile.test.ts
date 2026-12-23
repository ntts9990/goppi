import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { materializeNativePiProfileForDescriptor } from "../../src/application/live-execution/native-pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { PI_SELECTION } from "../support/provider-selection.js"

const launcherPath = fileURLToPath(
  new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
)
describe("native Pi material integrity", () => {
  it("rejects changed profile material before provider access", async () => {
    // Given
    const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      harnessRoot: "/tmp/harness",
      model: "example-model-1",
      maxTokens: 100,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
      launcherPath,
    })
    const material = JSON.parse(profile.argv[1] ?? "")
    material.settingsContent = "{}"
    // When
    const result = spawnSync(process.execPath, [launcherPath, JSON.stringify(material)], {
      input: "task",
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "" },
      timeout: 5000,
    })
    // Then
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("NATIVE_PI_CONTROL_DIGEST_MISMATCH")
    expect(result.stdout).toBe("")
  })
  it("rejects a Pi that changed version after Goppi verified it", async () => {
    const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      harnessRoot: "/tmp/harness",
      model: "example-model-1",
      maxTokens: 100,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
      launcherPath,
    })
    const root = await mkdtemp(join(tmpdir(), "goppi-updated-pi-"))
    try {
      const sdkEntry = join(root, "index.mjs")
      await writeFile(sdkEntry, 'export const VERSION = "1.11.0"\n')
      const result = spawnSync(process.execPath, [...profile.argv.slice(0, 2), sdkEntry], {
        input: "task",
        encoding: "utf8",
        env: { PATH: process.env["PATH"] ?? "" },
        timeout: 5000,
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("NATIVE_PI_VERSION_UNSUPPORTED")
      expect(result.stdout).toBe("")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("binds changed controls into identity when token budget changes", async () => {
    // Given
    const input = {
      harnessRoot: "/tmp/harness",
      model: "example-model-1" as const,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
      launcherPath,
    }
    const before = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      ...input,
      maxTokens: 100,
    })
    // When
    const after = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      ...input,
      maxTokens: 101,
    })
    // Then
    expect(after.base_profile_identity_digest).toBe(before.base_profile_identity_digest)
    expect(after.profile_identity_digest).not.toBe(before.profile_identity_digest)
    const material = JSON.parse(after.argv[1] ?? "")
    expect(material.modelsDigest).toBe(
      `sha256:${createHash("sha256").update(material.modelsContent).digest("hex")}`,
    )
  })
})
