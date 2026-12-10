import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"

/**
 * T-only identity carried inside the existing JSON-stdio v2 request envelope.
 *
 * `config_hash` deliberately keeps the response-v2 echo name. It is the final run's project
 * configuration digest; `version_config_digest` binds the selected harness version separately.
 */
export const FinalVerifierExpectedV2Schema = z
  .object({
    schema: z.literal("goppi.final_verifier_outcome.v1"),
    data_role: z.literal("final"),
    context_digest: DigestSchema,
    case_id: z.string().min(1),
    run_id: z.string().min(1),
    variant_id: z.string().min(1),
    split: z.literal("sealed_test"),
    config_hash: DigestSchema,
    version_config_digest: DigestSchema,
    harness_version: DigestSchema,
    snapshot_digest: DigestSchema,
    trace_digest: DigestSchema,
    verifier: z
      .object({ verifier_id: z.string().min(1), verifier_digest: DigestSchema })
      .strict()
      .readonly(),
    verifier_runtime_digest: DigestSchema,
  })
  .strict()
  .readonly()

export type FinalVerifierExpectedV2 = z.infer<typeof FinalVerifierExpectedV2Schema>
