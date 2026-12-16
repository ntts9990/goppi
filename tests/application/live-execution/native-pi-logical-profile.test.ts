import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  createNativePiLogicalProfileIdentity,
  createSelectedNativePiLogicalProfileIdentity,
  NativePiLogicalProfileError,
} from "../../../src/application/live-execution/native-pi-logical-profile.js"

const digest = (marker: string) => `sha256:${marker.repeat(64)}`

function input(root: string) {
  return {
    harnessRoot: root,
    model: "example-model-1" as const,
    thinkingLevel: "high" as const,
    maxTokens: 4096,
    systemPrompts: [{ path: join(root, "prompts/system.md"), contentDigest: digest("a") }],
    extensions: [{ path: join(root, "extensions/guard.mjs"), contentDigest: digest("b") }],
    skills: [{ path: join(root, "skills/extract/SKILL.md"), contentDigest: digest("c") }],
    sourceFiles: [
      { path: join(root, "prompts/system.md"), contentDigest: digest("a") },
      { path: join(root, "extensions/guard.mjs"), contentDigest: digest("b") },
      { path: join(root, "skills/extract/SKILL.md"), contentDigest: digest("c") },
      { path: join(root, "extensions/helper.mjs"), contentDigest: digest("d") },
    ],
    controlFiles: {
      modelsContentDigest: digest("d"),
      settingsContentDigest: digest("e"),
    },
  }
}

describe("native Pi logical profile identity", () => {
  it("is stable across absolute harness roots with the same relative resources and content", () => {
    const first = createNativePiLogicalProfileIdentity(input("/workspace/one/harness"))
    const second = createNativePiLogicalProfileIdentity(input("/restored/elsewhere/harness"))

    expect(second).toEqual(first)
    expect(first.material.resources.system_prompts).toEqual([
      { name: "prompts/system.md", content_digest: digest("a") },
    ])
    expect(JSON.stringify(first)).not.toContain("/workspace/one")
    expect(first.logical_profile_identity_digest).toBe(
      "sha256:bf91268ee48e99c875fb1a2a9ab03ea9b53d91b1c5bb6bd4b00a5100917da85a",
    )
  })

  it("gives selected Pi 1.8.0 a distinct v2 logical identity", () => {
    const legacy = createNativePiLogicalProfileIdentity(input("/workspace/one/harness"))
    const selected = createSelectedNativePiLogicalProfileIdentity(input("/workspace/one/harness"))

    expect(selected).toMatchObject({
      schema: "goppi.native_pi_logical_profile.v2",
      material: { profile: "native_pi_1_8_0", version: "1.8.0" },
    })
    expect(selected.logical_profile_identity_digest).not.toBe(
      legacy.logical_profile_identity_digest,
    )
  })

  it("changes when resource content, controls, or behavior settings change", () => {
    const base = input("/workspace/harness")
    const identity = createNativePiLogicalProfileIdentity(base).logical_profile_identity_digest
    const changedResource = createNativePiLogicalProfileIdentity({
      ...base,
      systemPrompts: [
        { path: join(base.harnessRoot, "prompts/system.md"), contentDigest: digest("f") },
      ],
      sourceFiles: base.sourceFiles.map((file) =>
        file.path.endsWith("system.md") ? { ...file, contentDigest: digest("f") } : file,
      ),
    }).logical_profile_identity_digest
    const changedControl = createNativePiLogicalProfileIdentity({
      ...base,
      controlFiles: { ...base.controlFiles, settingsContentDigest: digest("f") },
    }).logical_profile_identity_digest
    const changedTokens = createNativePiLogicalProfileIdentity({
      ...base,
      maxTokens: base.maxTokens + 1,
    }).logical_profile_identity_digest
    const changedModel = createNativePiLogicalProfileIdentity({
      ...base,
      model: "example-model-2",
    }).logical_profile_identity_digest
    const changedThinking = createNativePiLogicalProfileIdentity({
      ...base,
      thinkingLevel: "low",
    }).logical_profile_identity_digest

    expect(
      new Set([
        identity,
        changedResource,
        changedControl,
        changedTokens,
        changedModel,
        changedThinking,
      ]),
    ).toHaveLength(6)
  })

  it("preserves resource order and rejects paths outside the declared harness", () => {
    const base = input("/workspace/harness")
    base.sourceFiles.push({
      path: join(base.harnessRoot, "prompts/second.md"),
      contentDigest: digest("f"),
    })
    const reordered = createNativePiLogicalProfileIdentity({
      ...base,
      systemPrompts: [
        { path: join(base.harnessRoot, "prompts/second.md"), contentDigest: digest("f") },
        ...base.systemPrompts,
      ],
    })
    const opposite = createNativePiLogicalProfileIdentity({
      ...base,
      systemPrompts: [...reordered.material.resources.system_prompts].reverse().map((resource) => ({
        path: join(base.harnessRoot, resource.name),
        contentDigest: resource.content_digest,
      })),
    })
    expect(reordered.logical_profile_identity_digest).not.toBe(
      opposite.logical_profile_identity_digest,
    )

    expect(() =>
      createNativePiLogicalProfileIdentity({
        ...base,
        skills: [{ path: "/workspace/other/SKILL.md", contentDigest: digest("c") }],
      }),
    ).toThrowError(NativePiLogicalProfileError)
  })

  it("binds imported helper contents and refuses entrypoints outside the verified closure", () => {
    const base = input("/workspace/harness")
    base.sourceFiles.push({
      path: join(base.harnessRoot, "skills/extract/reference.txt"),
      contentDigest: digest("e"),
    })
    const first = createNativePiLogicalProfileIdentity(base)
    expect(
      createNativePiLogicalProfileIdentity({
        ...base,
        sourceFiles: [...base.sourceFiles].reverse(),
      }),
    ).toEqual(first)
    const changed = createNativePiLogicalProfileIdentity({
      ...base,
      sourceFiles: base.sourceFiles.map((file) =>
        file.path.endsWith("helper.mjs") ? { ...file, contentDigest: digest("f") } : file,
      ),
    })
    expect(changed.logical_profile_identity_digest).not.toBe(first.logical_profile_identity_digest)
    const changedAttachment = createNativePiLogicalProfileIdentity({
      ...base,
      sourceFiles: base.sourceFiles.map((file) =>
        file.path.endsWith("reference.txt") ? { ...file, contentDigest: digest("f") } : file,
      ),
    })
    expect(changedAttachment.logical_profile_identity_digest).not.toBe(
      first.logical_profile_identity_digest,
    )
    expect(() =>
      createNativePiLogicalProfileIdentity({
        ...base,
        sourceFiles: base.sourceFiles.filter((file) => !file.path.endsWith("guard.mjs")),
      }),
    ).toThrow(/closure/)
  })
})
