import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  materializePiProfile,
  materializePiProfileForDescriptor,
  PI_1_5_0_PROFILE_ID,
  PI_1_5_0_VERSION,
  PiProfileError,
} from "../../src/application/live-execution/pi-profile.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_5_0_PROFILE_DESCRIPTOR,
  PI_PROFILE_DESCRIPTORS,
} from "../../src/application/live-execution/pi-profile-descriptor.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

describe("Pi 0.84.4 profile", () => {
  it("keeps the legacy profile readable while selecting 1.5.0 for future authoring", () => {
    expect(PI_0_84_4_PROFILE_DESCRIPTOR).toEqual({
      runnerProfile: "pi_0_84_4",
      nativeProfile: "native_pi_0_84_4",
      version: "0.84.4",
      readable: true,
      authorable: false,
      executable: false,
    })
    expect(PI_1_5_0_PROFILE_DESCRIPTOR).toEqual({
      runnerProfile: "pi_1_5_0",
      nativeProfile: "native_pi_1_5_0",
      version: "1.5.0",
      readable: true,
      authorable: true,
      executable: true,
    })
    expect(PI_1_3_0_PROFILE_DESCRIPTOR).toEqual({
      runnerProfile: "pi_1_3_0",
      nativeProfile: "native_pi_1_3_0",
      version: "1.3.0",
      readable: true,
      authorable: false,
      executable: false,
    })
    expect(PI_PROFILE_DESCRIPTORS).toEqual([
      PI_0_84_4_PROFILE_DESCRIPTOR,
      PI_1_3_0_PROFILE_DESCRIPTOR,
      PI_1_5_0_PROFILE_DESCRIPTOR,
    ])
    expect(PI_1_5_0_PROFILE_ID).toBe("pi_1_5_0")
    expect(PI_1_5_0_VERSION).toBe("1.5.0")
  })

  it("keeps the legacy materialization bytes unchanged", () => {
    const profile = materializePiProfile({
      model: "glm-5.3-flash",
      maxTokens: 8192,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: ["/goppi/harness/harness/skills/review/SKILL.md"],
    })

    expect(createHash("sha256").update(canonicalJson(profile)).digest("hex")).toBe(
      "4df5cdb9975d9e8ea711bc4c22fa9ad8611dab9af99bab4128c1af484c67c77d",
    )
  })

  it("materializes the selected Pi 1.5.0 model controls and argv", () => {
    const profile = materializePiProfileForDescriptor(PI_1_5_0_PROFILE_DESCRIPTOR, {
      model: "glm-5.3-flash",
      thinkingLevel: "high",
      maxTokens: 4096,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: [],
    })

    expect(profile).toMatchObject({
      profile: "pi_1_5_0",
      version: "1.5.0",
      executable: "/bin/sh",
      environmentNames: ["ZAI_API_KEY"],
    })
    expect(profile.controlFiles.models.content).toContain('"maxTokens":4096')
    expect(profile.controlFiles.settings.content).toContain('"maxRetries":0')
    expect(profile.argv).toEqual(
      expect.arrayContaining([
        "--mode",
        "json",
        "--offline",
        "--no-skills",
        "--model",
        "zai/glm-5.3-flash:high",
      ]),
    )
  })

  it("does not expose the historical descriptor through selected authoring", () => {
    for (const descriptor of [PI_0_84_4_PROFILE_DESCRIPTOR, PI_1_3_0_PROFILE_DESCRIPTOR]) {
      expect(() =>
        materializePiProfileForDescriptor(descriptor, {
          model: "glm-5.3-flash",
          maxTokens: 4096,
          systemPromptPaths: [],
          extensionPaths: [],
          skillPaths: [],
        }),
      ).toThrowError(/readable evidence only/u)
    }
  })

  it("pins model, isolation flags, explicit resources, and digest-checked scratch controls", () => {
    const profile = materializePiProfile({
      model: "glm-5.3-flash",
      maxTokens: 8192,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: ["/goppi/harness/harness/skills/review/SKILL.md"],
    })

    expect(profile).toMatchObject({
      profile: "pi_0_84_4",
      version: "0.84.4",
      executable: "/bin/sh",
      environmentNames: ["ZAI_API_KEY"],
    })
    expect(profile.argv).toEqual(
      expect.arrayContaining([
        "--mode",
        "json",
        "-p",
        "--offline",
        "--no-extensions",
        "-e",
        "--skill",
        "--model",
        "zai/glm-5.3-flash:max",
      ]),
    )
    expect(profile.argv).not.toContain("--no-skills")
    expect(profile.controlFiles.models.content).toContain('"maxTokens":8192')
    expect(profile.controlFiles.settings.content).toContain('"enabled":false')
    expect(profile.argv.join("\n")).toContain("sha256sum")
    expect(profile.argv.join("\n")).toContain('exec pi "$@" -- "$instruction"')
    expect(profile.argv.join("\n")).not.toContain("instruction=$(cat)")
  })

  it("rejects resources outside the owned harness and unsupported components", () => {
    expect(() =>
      materializePiProfile({
        model: "glm-5.3",
        maxTokens: 1,
        systemPromptPaths: ["/host/private"],
        extensionPaths: [],
        skillPaths: [],
      }),
    ).toThrowError(PiProfileError)
    expect(() =>
      materializePiProfile({
        model: "glm-5.3",
        maxTokens: 1,
        systemPromptPaths: [],
        extensionPaths: [],
        skillPaths: [],
        unsupportedResources: [{ component: "memory", path: "harness/memory.md" }],
      }),
    ).toThrowError(/cannot represent memory/u)
  })

  it("keeps the max thinking level when the caller declares none", () => {
    const profile = materializePiProfile({
      model: "glm-5.3-flash",
      maxTokens: 8192,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })

    expect(profile.argv).toContain("zai/glm-5.3-flash:max")
  })

  it("pins each declared thinking level into the model argument", () => {
    for (const level of ["low", "high", "max"] as const) {
      const profile = materializePiProfile({
        model: "glm-5.3-flash",
        thinkingLevel: level,
        maxTokens: 8192,
        systemPromptPaths: [],
        extensionPaths: [],
        skillPaths: [],
      })

      expect(profile.argv).toContain(`zai/glm-5.3-flash:${level}`)
    }
  })

  it("leaves the control files identical across thinking levels", () => {
    const base = {
      model: "glm-5.3-flash",
      maxTokens: 8192,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    } as const
    const low = materializePiProfile({ ...base, thinkingLevel: "low" })
    const max = materializePiProfile({ ...base, thinkingLevel: "max" })

    expect(low.controlFiles).toEqual(max.controlFiles)
    expect(low.argv).not.toEqual(max.argv)
  })

  it("rejects a thinking level the Z.ai GLM models do not map", () => {
    expect(() =>
      materializePiProfile({
        model: "glm-5.3-flash",
        thinkingLevel: "medium" as never,
        maxTokens: 8192,
        systemPromptPaths: [],
        extensionPaths: [],
        skillPaths: [],
      }),
    ).toThrowError(/thinking level must be one of low, high, max/u)
  })
})
