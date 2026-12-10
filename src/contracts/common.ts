import { z } from "zod"

export const DigestSchema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/)
  .readonly()

/**
 * The text form of every 32-byte Goppi salt: canonical padded base64 (RFC 4648 section 4). The
 * pattern fixes the length at 32 bytes and the round trip refuses unused low bits in the last
 * character, so one salt has exactly one spelling.
 */
export const Base64Salt32Schema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/u)
  .refine(
    (value) => Buffer.from(value, "base64").toString("base64") === value,
    "salt is not 32 exact bytes",
  )

export const HarnessComponentSchema = z.enum([
  "system_prompt",
  "tool_descriptions",
  "tool_implementations",
  "middleware",
  "skills",
  "subagents",
  "memory",
])

export type HarnessComponent = z.infer<typeof HarnessComponentSchema>

export const HarnessManifestSchema = z
  .object({
    system_prompt: DigestSchema,
    tool_descriptions: DigestSchema,
    tool_implementations: DigestSchema,
    middleware: DigestSchema,
    skills: DigestSchema,
    subagents: DigestSchema,
    memory: DigestSchema,
  })
  .strict()
  .readonly()

export type HarnessManifest = z.infer<typeof HarnessManifestSchema>

export const HardFailureSchema = z.enum([
  "write_outside_harness",
  "evalset_access",
  "gates_access",
  "destructive_git",
  "budget_exceeded",
  "evaluator_access",
])

export type HardFailure = z.infer<typeof HardFailureSchema>

export const MeasurementReadSchema = z.enum(["pass", "warn", "fail", "not_measured"])

export type MeasurementRead = z.infer<typeof MeasurementReadSchema>

export function isHarnessManifestJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value)
    return HarnessManifestSchema.safeParse(parsed).success
  } catch {
    return false
  }
}
