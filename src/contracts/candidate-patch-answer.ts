import { z } from "zod"

/** Shared patch envelope; its historical wire name remains unchanged. */
export const CandidatePatchAnswerSchema = z
  .object({
    schema: z.literal("goppi.companion_test_candidate_answer.v1"),
    case_id: z.string().min(1),
    files: z
      .array(
        z
          .object({ path: z.string().min(1), content: z.string() })
          .strict()
          .readonly(),
      )
      .min(1)
      .readonly(),
  })
  .strict()
  .readonly()

export type CandidatePatchAnswer = z.infer<typeof CandidatePatchAnswerSchema>
export type CandidatePatchFile = CandidatePatchAnswer["files"][number]
