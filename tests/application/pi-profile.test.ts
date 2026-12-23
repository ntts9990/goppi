import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  materializePiProfile,
  materializePiProfileForDescriptor,
  PI_1_8_0_PROFILE_ID,
  PI_1_8_0_VERSION,
  PiProfileError,
} from "../../src/application/live-execution/pi-profile.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
  PI_PROFILE_DESCRIPTORS,
} from "../../src/application/live-execution/pi-profile-descriptor.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  COMPAT_SELECTION,
  EXAMPLE_MODEL,
  EXAMPLE_PROVIDER,
  PI_SELECTION,
} from "../support/provider-selection.js"

describe("Pi 0.84.4 profile", () => {
  it("keeps the legacy profile readable while selecting 1.8.0 for future authoring", () => {
    expect(PI_0_84_4_PROFILE_DESCRIPTOR).toEqual({
      runnerProfile: "pi_0_84_4",
      nativeProfile: "native_pi_0_84_4",
      version: "0.84.4",
      readable: true,
      authorable: false,
      executable: false,
    })
    expect(PI_1_8_0_PROFILE_DESCRIPTOR).toEqual({
      runnerProfile: "pi_1_8_0",
      nativeProfile: "native_pi_1_8_0",
      version: "1.8.0",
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
      PI_1_8_0_PROFILE_DESCRIPTOR,
    ])
    expect(PI_1_8_0_PROFILE_ID).toBe("pi_1_8_0")
    expect(PI_1_8_0_VERSION).toBe("1.8.0")
  })

  it("materializes the legacy profile deterministically from an explicit provider selection", () => {
    const input = {
      ...PI_SELECTION,
      maxTokens: 8192,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: ["/goppi/harness/harness/skills/review/SKILL.md"],
    } as const
    const profile = materializePiProfile(input)
    expect(createHash("sha256").update(canonicalJson(profile)).digest("hex")).toBe(
      createHash("sha256")
        .update(canonicalJson(materializePiProfile(input)))
        .digest("hex"),
    )
    expect(profile.environmentNames).toEqual([PI_SELECTION.credentialEnvName])
  })

  it("materializes the selected Pi 1.8.0 model controls and argv", () => {
    const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      thinkingLevel: "high",
      maxTokens: 4096,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: [],
    })

    expect(profile).toMatchObject({
      profile: "pi_1_8_0",
      version: "1.8.0",
      executable: "/bin/sh",
      environmentNames: [PI_SELECTION.credentialEnvName],
    })
    expect(profile.controlFiles.models.content).toBe(
      canonicalJson({
        providers: {
          [EXAMPLE_PROVIDER]: {
            apiKey: `\${${PI_SELECTION.credentialEnvName}}`,
            modelOverrides: { [EXAMPLE_MODEL]: { maxTokens: 4096 } },
          },
        },
      }),
    )
    expect(profile.controlFiles.settings.content).toContain('"maxRetries":0')
    expect(profile.argv).toEqual(
      expect.arrayContaining([
        "--mode",
        "json",
        "--offline",
        "--no-skills",
        "--model",
        `${EXAMPLE_PROVIDER}/${EXAMPLE_MODEL}:high`,
      ]),
    )
    // No secret value and no undeclared provider appears in the control bytes or the argv.
    expect(profile.controlFiles.models.content).not.toMatch(/sk-|Bearer/u)
    expect(Object.keys(JSON.parse(profile.controlFiles.models.content).providers)).toEqual([
      EXAMPLE_PROVIDER,
    ])
  })

  it("requires an explicit provider, model and credential environment name", () => {
    const base = {
      maxTokens: 4096,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    }
    expect(() =>
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...base,
        model: EXAMPLE_MODEL,
        credentialEnvName: PI_SELECTION.credentialEnvName,
        provider: undefined as never,
      }),
    ).toThrowError(PiProfileError)
    expect(() =>
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...base,
        ...PI_SELECTION,
        model: "",
      }),
    ).toThrowError(/model identifier is invalid/u)
    expect(() =>
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...base,
        ...PI_SELECTION,
        credentialEnvName: "PATH",
      }),
    ).toThrowError(/credential environment name is invalid/u)
    expect(() =>
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...base,
        ...PI_SELECTION,
        credentialEnvName: "DOCKER_HOST",
      }),
    ).toThrowError(/credential environment name is invalid/u)
  })

  it("requires a canonical HTTPS endpoint for openai_compatible and refuses bad endpoints", () => {
    const base = {
      ...PI_SELECTION,
      maxTokens: 4096,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    }
    expect(() =>
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...base,
        provider: "openai_compatible",
      }),
    ).toThrowError(/explicit HTTPS endpoint is required/u)
    for (const endpoint of [
      "http://api.example-provider.test/v1",
      "https://user:pass@api.example-provider.test/v1",
      "https://127.0.0.1/v1",
      "https://localhost/v1",
      "https://api.example-provider.test/v1?x=1",
      "https://api.example-provider.test/v1#f",
      "https://api.example-provider.test/v1/",
      "https://API.example-provider.test/v1",
    ])
      expect(() =>
        materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
          ...base,
          provider: "openai_compatible",
          endpoint,
        }),
      ).toThrowError(PiProfileError)
  })

  it("writes an openai_compatible model with its endpoint and an environment key reference", () => {
    const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...COMPAT_SELECTION,
      maxTokens: 2048,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })
    const models = JSON.parse(profile.controlFiles.models.content) as {
      providers: Record<
        string,
        {
          api: string
          apiKey: string
          baseUrl: string
          models: { id: string; maxTokens: number; compat: object }[]
        }
      >
    }
    const provider = models.providers["openai_compatible"]
    expect(provider?.api).toBe("openai-completions")
    expect(provider?.baseUrl).toBe(COMPAT_SELECTION.endpoint)
    expect(provider?.apiKey).toBe(`\${${COMPAT_SELECTION.credentialEnvName}}`)
    expect(provider?.models[0]).toMatchObject({
      id: EXAMPLE_MODEL,
      maxTokens: 2048,
      compat: { supportsStore: false, maxTokensField: "max_tokens" },
    })
    expect(profile.argv).toContain(`openai_compatible/${EXAMPLE_MODEL}:off`)
    expect(profile.environmentNames).toEqual([COMPAT_SELECTION.credentialEnvName])
  })

  it("does not expose the historical descriptor through selected authoring", () => {
    for (const descriptor of [PI_0_84_4_PROFILE_DESCRIPTOR, PI_1_3_0_PROFILE_DESCRIPTOR]) {
      expect(() =>
        materializePiProfileForDescriptor(descriptor, {
          ...PI_SELECTION,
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
      ...PI_SELECTION,
      maxTokens: 8192,
      systemPromptPaths: ["/goppi/harness/harness/system.md"],
      extensionPaths: ["/goppi/harness/harness/extension.ts"],
      skillPaths: ["/goppi/harness/harness/skills/review/SKILL.md"],
    })

    expect(profile).toMatchObject({
      profile: "pi_0_84_4",
      version: "0.84.4",
      executable: "/bin/sh",
      environmentNames: [PI_SELECTION.credentialEnvName],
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
        `${EXAMPLE_PROVIDER}/${EXAMPLE_MODEL}:max`,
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
        ...PI_SELECTION,
        maxTokens: 1,
        systemPromptPaths: ["/host/private"],
        extensionPaths: [],
        skillPaths: [],
      }),
    ).toThrowError(PiProfileError)
    expect(() =>
      materializePiProfile({
        ...PI_SELECTION,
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
      ...PI_SELECTION,
      maxTokens: 8192,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })

    expect(profile.argv).toContain(`${EXAMPLE_PROVIDER}/${EXAMPLE_MODEL}:max`)
  })

  it("pins each declared thinking level into the model argument", () => {
    for (const level of ["low", "high", "max"] as const) {
      const profile = materializePiProfile({
        ...PI_SELECTION,
        thinkingLevel: level,
        maxTokens: 8192,
        systemPromptPaths: [],
        extensionPaths: [],
        skillPaths: [],
      })

      expect(profile.argv).toContain(`${EXAMPLE_PROVIDER}/${EXAMPLE_MODEL}:${level}`)
    }
  })

  it("leaves the control files identical across thinking levels", () => {
    const base = {
      ...PI_SELECTION,
      maxTokens: 8192,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    } as const
    const low = materializePiProfile({
      ...PI_SELECTION,
      ...base,
      thinkingLevel: "low",
    })
    const max = materializePiProfile({
      ...PI_SELECTION,
      ...base,
      thinkingLevel: "max",
    })

    expect(low.controlFiles).toEqual(max.controlFiles)
    expect(low.argv).not.toEqual(max.argv)
  })

  it("rejects a thinking level outside the supported set", () => {
    expect(() =>
      materializePiProfile({
        ...PI_SELECTION,
        thinkingLevel: "medium" as never,
        maxTokens: 8192,
        systemPromptPaths: [],
        extensionPaths: [],
        skillPaths: [],
      }),
    ).toThrowError(/thinking level must be one of low, high, max/u)
  })
})
