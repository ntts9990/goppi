import { z } from "zod"

import { ExternalVerifierOutcomeSchema } from "../binding/types.js"
import { NormalizedProcessReceiptSchema } from "../runtime/receipt.js"

const VerifierFailureStatusSchema = z.enum([
  "verifier_timeout",
  "verifier_infrastructure",
  "verifier_input_limit",
  "verifier_exit_error",
  "verifier_protocol_error",
  "verifier_identity_mismatch",
  "unknown_outcome",
])

export const VerifierResultSchema = z.union([
  z
    .object({
      classification: z.enum(["success", "verifier"]),
      verdict: z.enum(["pass", "fail"]),
      outcome: ExternalVerifierOutcomeSchema,
      receipt: NormalizedProcessReceiptSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      classification: z.enum(["infrastructure", "verifier"]),
      status: VerifierFailureStatusSchema,
      receipt: NormalizedProcessReceiptSchema.optional(),
    })
    .strict()
    .readonly(),
])

export type VerifierResult = z.infer<typeof VerifierResultSchema>
