import { z } from "zod"

export const VerifierOutcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("binary"), value: z.boolean() })
    .strict()
    .readonly(),
  z
    .object({ kind: z.literal("scalar"), value: z.number().finite() })
    .strict()
    .readonly(),
  z
    .object({ kind: z.literal("unknown"), reason: z.string().min(1) })
    .strict()
    .readonly(),
  z
    .object({ kind: z.literal("indeterminate"), reason: z.string().min(1) })
    .strict()
    .readonly(),
])

const VerifierResponseIdentityShape = {
  case_id: z.string().min(1),
  run_id: z.string().min(1),
  variant_id: z.string().min(1),
  config_hash: z.string().min(1),
  trace_digest: z.string().min(1),
  verifier: z
    .object({ verifier_id: z.string().min(1), verifier_digest: z.string().min(1) })
    .strict()
    .readonly(),
} as const

export const VerifierResponseV1Schema = z
  .object({
    schema: z.literal("goppi.verifier_response.v1"),
    ...VerifierResponseIdentityShape,
    outcome: VerifierOutcomeSchema,
  })
  .strict()
  .readonly()

export const VerifierResponseV2Schema = z
  .object({
    schema: z.literal("goppi.verifier_response.v2"),
    ...VerifierResponseIdentityShape,
    verifier_runtime_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    outcome: VerifierOutcomeSchema,
  })
  .strict()
  .readonly()

export type VerifierResponseV1 = z.infer<typeof VerifierResponseV1Schema>
export type VerifierResponseV2 = z.infer<typeof VerifierResponseV2Schema>

type VerifierResponseExpectedIdentity = Readonly<{
  case_id: string
  run_id: string
  variant_id: string
  config_hash: string
  trace_digest: string
  verifier: Readonly<{ verifier_id: string; verifier_digest: string }>
}>

export function responseIdentityMatches(
  response: VerifierResponseV1 | VerifierResponseV2,
  expected: VerifierResponseExpectedIdentity,
): boolean {
  return (
    response.case_id === expected.case_id &&
    response.run_id === expected.run_id &&
    response.variant_id === expected.variant_id &&
    response.config_hash === expected.config_hash &&
    response.trace_digest === expected.trace_digest &&
    response.verifier.verifier_id === expected.verifier.verifier_id &&
    response.verifier.verifier_digest === expected.verifier.verifier_digest
  )
}
