import { z } from "zod"

export const AuthoredCaseIdSchema = z.string().trim().min(1)
export const AuthoredCaseFamilySchema = z.string().trim().min(1)
export const AuthoredVerifierIdSchema = z
  .string()
  .max(128)
  .regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/,
    "verifier_id must be a multi-part kebab-case opaque identifier",
  )
export const AuthoredInstructionSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "instruction is required")
export const AuthoredVerifierBodySchema = z
  .string()
  .refine((value) => value.trim().length > 0, "verifier body is required")

export const AuthoredSourceClaimSchema = z
  .object({
    kind: z.enum(["git_pr", "manual", "synthetic"]),
    reference: z.string().min(1),
  })
  .strict()
  .readonly()

export const AuthoredVerifierReferenceSchema = z
  .object({
    verifier_id: AuthoredVerifierIdSchema,
    outcome: z.enum(["binary", "scalar"]),
  })
  .strict()
  .readonly()
