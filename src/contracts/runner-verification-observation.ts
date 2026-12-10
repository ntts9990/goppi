import { z } from "zod"

export const RunnerVerificationObservationV1Schema = z
  .object({
    schema: z.literal("goppi.runner_verification_observation.v1"),
    case_id: z.string().min(1),
    run_id: z.string().min(1),
    variant_id: z.string().min(1),
    instruction: z.string(),
    assistant_output: z.string(),
    trace_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()
  .readonly()

export type RunnerVerificationObservationV1 = z.infer<typeof RunnerVerificationObservationV1Schema>
