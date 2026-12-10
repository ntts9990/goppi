import { describe, expect, it } from "vitest"

import {
  type NativePiResourceSelectionError,
  selectNativePiResourcePaths,
} from "../../../src/application/live-execution/native-pi-resources.js"
import type { HarnessComponent } from "../../../src/contracts/common.js"

type File = Readonly<{ path: string; component: HarnessComponent }>

const file = (path: string, component: HarnessComponent): File => ({ path, component })

describe("native Pi resource selection", () => {
  const supportedFiles = [
    file("harness/system-prompt.md", "system_prompt"),
    file("harness/memory/context.md", "memory"),
    file("harness/skills/review/SKILL.md", "skills"),
    file("harness/skills/review/reference.md", "skills"),
    file("harness/tools/run.mjs", "tool_implementations"),
    file("harness/tools/helper.ts", "tool_implementations"),
  ] as const

  it("selects prompts, skill roots and declared extensions in source order", () => {
    expect(
      selectNativePiResourcePaths({
        files: supportedFiles,
        extensionEntrypoints: ["harness/tools/run.mjs"],
        unsupportedFiles: "reject",
      }),
    ).toEqual({
      prompts: ["harness/system-prompt.md", "harness/memory/context.md"],
      extensions: ["harness/tools/run.mjs"],
      skills: ["harness/skills/review/SKILL.md"],
    })
  })

  it.each([
    ["duplicates", ["harness/tools/run.mjs", "harness/tools/run.mjs"]],
    ["unsupported suffix", ["harness/tools/run.cjs"]],
    ["missing file", ["harness/tools/missing.mjs"]],
    ["unsupported component", ["harness/system-prompt.md"]],
  ])("rejects invalid extension entrypoints: %s", (_name, extensionEntrypoints) => {
    expect(() =>
      selectNativePiResourcePaths({
        files: supportedFiles,
        extensionEntrypoints,
        unsupportedFiles: "allow",
      }),
    ).toThrow(
      expect.objectContaining<Partial<NativePiResourceSelectionError>>({
        code: "extension_entrypoint_invalid",
      }),
    )
  })

  it("rejects unsupported files only in strict mode", () => {
    const files = [
      file("harness/system-prompt.txt", "system_prompt"),
      file("harness/skills/orphan/reference.md", "skills"),
      file("harness/tools/unselected.mjs", "tool_implementations"),
    ]
    expect(() =>
      selectNativePiResourcePaths({
        files,
        extensionEntrypoints: [],
        unsupportedFiles: "reject",
      }),
    ).toThrow(
      expect.objectContaining<Partial<NativePiResourceSelectionError>>({
        code: "unsupported_resource",
      }),
    )
    expect(
      selectNativePiResourcePaths({
        files,
        extensionEntrypoints: [],
        unsupportedFiles: "allow",
      }),
    ).toEqual({ prompts: [], extensions: [], skills: [] })
  })

  it("allows skill descendants and extension-component companions in strict mode", () => {
    expect(() =>
      selectNativePiResourcePaths({
        files: supportedFiles,
        extensionEntrypoints: ["harness/tools/run.mjs"],
        unsupportedFiles: "reject",
      }),
    ).not.toThrow()
  })
})
