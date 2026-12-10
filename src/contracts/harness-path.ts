import { z } from "zod"

import type { HarnessComponent } from "./common.js"

const COMPONENT_PATHS: Readonly<Record<HarnessComponent, readonly string[]>> = {
  system_prompt: [
    "harness/system-prompt.md",
    "harness/AGENTS.instructions.md",
    "harness/system-prompt/",
  ],
  tool_descriptions: ["harness/tool-descriptions/"],
  tool_implementations: ["harness/tools/"],
  middleware: ["harness/middleware/"],
  skills: ["harness/skills/"],
  subagents: ["harness/subagents/"],
  memory: ["harness/memory/", "harness/lessons.md"],
}

export const HARNESS_COMPONENTS = Object.freeze([
  "system_prompt",
  "tool_descriptions",
  "tool_implementations",
  "middleware",
  "skills",
  "subagents",
  "memory",
] as const satisfies readonly HarnessComponent[])

export function orderedHarnessComponents(): readonly HarnessComponent[] {
  return HARNESS_COMPONENTS
}

export const HarnessPathSchema = z
  .string()
  .min(1)
  .superRefine((path, context) => {
    const segments = path.split("/")
    const hasUnsafeSegment = segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
    if (
      !path.startsWith("harness/") ||
      path.includes("\\") ||
      hasUnsafeSegment ||
      hasControlCharacter(path)
    ) {
      context.addIssue({ code: "custom", message: "path must stay inside the harness workspace" })
    }
  })
  .readonly()

export function isHarnessComponentPath(component: HarnessComponent, path: string): boolean {
  return COMPONENT_PATHS[component].some((allowedPath) =>
    allowedPath.endsWith("/") ? path.startsWith(allowedPath) : path === allowedPath,
  )
}

export function componentForHarnessPath(path: string): HarnessComponent | null {
  if (!HarnessPathSchema.safeParse(path).success) return null
  const matches = HARNESS_COMPONENTS.filter((component) => isHarnessComponentPath(component, path))
  return matches.length === 1 ? (matches[0] ?? null) : null
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029
  })
}
