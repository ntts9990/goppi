import { posix } from "node:path"

import type { HarnessComponent } from "../../contracts/common.js"

const EXTENSION_COMPONENTS = new Set<HarnessComponent>([
  "tool_descriptions",
  "tool_implementations",
  "middleware",
  "subagents",
])

export type NativePiResourceSelectionErrorCode =
  | "extension_entrypoint_invalid"
  | "unsupported_resource"

export class NativePiResourceSelectionError extends TypeError {
  constructor(readonly code: NativePiResourceSelectionErrorCode) {
    super(code)
    this.name = "NativePiResourceSelectionError"
  }
}

export type NativePiResourcePaths = Readonly<{
  prompts: readonly string[]
  extensions: readonly string[]
  skills: readonly string[]
}>

/** Selects the Pi-owned resources from one already validated harness inventory. */
export function selectNativePiResourcePaths(
  input: Readonly<{
    files: readonly Readonly<{ path: string; component: HarnessComponent }>[]
    extensionEntrypoints: readonly string[]
    unsupportedFiles: "allow" | "reject"
  }>,
): NativePiResourcePaths {
  const extensions = input.extensionEntrypoints
  if (
    new Set(extensions).size !== extensions.length ||
    extensions.some(
      (path) =>
        !/\.(?:ts|js|mjs)$/u.test(path) ||
        !input.files.some((file) => file.path === path && EXTENSION_COMPONENTS.has(file.component)),
    )
  ) {
    throw new NativePiResourceSelectionError("extension_entrypoint_invalid")
  }

  const skills = input.files
    .filter((file) => file.component === "skills" && posix.basename(file.path) === "SKILL.md")
    .map((file) => file.path)
  const prompts = input.files
    .filter(
      (file) =>
        (file.component === "system_prompt" || file.component === "memory") &&
        /\.md$/iu.test(file.path),
    )
    .map((file) => file.path)

  if (input.unsupportedFiles === "reject") {
    const supported = new Set([...extensions, ...skills, ...prompts])
    const unsupported = input.files.some(
      (file) =>
        !supported.has(file.path) &&
        !(
          file.component === "skills" &&
          skills.some((skill) => file.path.startsWith(`${posix.dirname(skill)}/`))
        ) &&
        !(extensions.length > 0 && EXTENSION_COMPONENTS.has(file.component)),
    )
    if (unsupported) throw new NativePiResourceSelectionError("unsupported_resource")
  }

  return Object.freeze({
    prompts: Object.freeze(prompts),
    extensions: Object.freeze([...extensions]),
    skills: Object.freeze(skills),
  })
}
