import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  buildPiControlContents,
  materializePiProfileForDescriptor,
} from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { COMPAT_SELECTION, exampleDeclaredModel } from "../../support/provider-selection.js"

const REASONING = exampleDeclaredModel({ reasoning: true })

/**
 * The bytes of `models.json` decide what Pi sends. These digests were made with Goppi 0.0.6
 * (commit 034895ee), before a plan could name an API or more than three levels.
 */
describe("the model control of a plan that names no API", () => {
  it.each([
    ["no declared model", {}, "bb1fce2e3b4f410def4338b117eeab53cb7dff440e48b3d74e66f05184462803"],
    [
      "token prices",
      { declaredModel: exampleDeclaredModel() },
      "9588579f3de54c302a5d05a59612f91d113f2dc5b8ec500ff963f2ec937f2046",
    ],
    [
      "a field of the output limit",
      {
        declaredModel: {
          ...exampleDeclaredModel(),
          output_limit_request_field: "max_completion_tokens" as const,
        },
      },
      "0ac9d2c028dce4c96c9cf1bf3ee99ee8d37e480848ff2d9ea28fd010f0351d07",
    ],
    [
      "the level low",
      { thinkingLevel: "low" as const, declaredModel: REASONING },
      "23c295ef2f7bb11d91ca85ebdd57f34de3af83a6d88748c76c3cbc9a96cc52ec",
    ],
    [
      "the level high",
      { thinkingLevel: "high" as const, declaredModel: REASONING },
      "e081ffa519220f6c7ce889f9e87d7cfe43b7232599a736f69a86d2b1d8cee343",
    ],
    [
      "the level max",
      { thinkingLevel: "max" as const, declaredModel: REASONING },
      "372452525a1ddb07581545eec3bcc461a1d81edb13e0ac6191f16d238123a096",
    ],
  ])("keeps the bytes of Goppi 0.0.6 with %s", (_name, selection, digest) => {
    const { modelsContent, settingsContent } = buildPiControlContents({
      ...COMPAT_SELECTION,
      ...selection,
      maxTokens: 4_096,
    })
    const bytes = `${modelsContent}\n${settingsContent}`
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest)
  })
})

describe("the model control of a plan that declares image input", () => {
  it.each(["chat_completions", "responses"] as const)(
    "changes only the input of the model for %s, in a native and in a Docker run",
    async (api) => {
      const select = (images: boolean) => ({
        ...COMPAT_SELECTION,
        declaredModel: exampleDeclaredModel({ api, images }),
        maxTokens: 4_096,
      })
      const [text, images] = [false, true].map((declared) =>
        buildPiControlContents(select(declared)),
      )
      const input = '"input":["text"]'
      expect(text?.modelsContent.split(input)).toHaveLength(2)
      expect(images).toEqual({
        ...text,
        modelsContent: text?.modelsContent.replace(input, '"input":["text","image"]'),
      })
      const files = { systemPromptPaths: [], extensionPaths: [], skillPaths: [] }
      const docker = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...select(true),
        ...files,
      })
      expect(docker.controlFiles.models.content).toBe(images?.modelsContent)
    },
  )
})
