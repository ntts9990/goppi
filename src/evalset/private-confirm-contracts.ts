import { z } from "zod"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { CandidateJsonCallSchema } from "./candidate-call-contracts.js"

const PrivateConfirmCaseSchema = z
  .object({
    case_id: z.string().min(1),
    instruction: z.string().min(1),
    verifier_body: z.string().min(1),
    candidate_call: CandidateJsonCallSchema.optional(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()

const PrivateConfirmArtifactInputSchema = z
  .object({
    evalset_digest: DigestSchema,
    confirm_cases: z.array(PrivateConfirmCaseSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

export const PrivateConfirmArtifactSchema = z
  .object({
    schema: z.literal("goppi.private_confirm_artifact.v1"),
    evalset_digest: DigestSchema,
    confirm_cases: z.array(PrivateConfirmCaseSchema).min(1).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((artifact, context) => {
    const caseIds = artifact.confirm_cases.map((confirmCase) => confirmCase.case_id)
    if (new Set(caseIds).size !== caseIds.length) {
      context.addIssue({ code: "custom", message: "private confirm case IDs must be unique" })
    }
    if (artifact.content_digest !== calculatePrivateConfirmArtifactDigest(artifact)) {
      context.addIssue({
        code: "custom",
        message: "private confirm artifact digest does not match",
      })
    }
  })
export type PrivateConfirmArtifact = z.infer<typeof PrivateConfirmArtifactSchema>

export function createPrivateConfirmArtifact(input: unknown): PrivateConfirmArtifact {
  const parsed = PrivateConfirmArtifactInputSchema.parse(input)
  const withoutDigest = {
    schema: "goppi.private_confirm_artifact.v1" as const,
    ...parsed,
  }
  return PrivateConfirmArtifactSchema.parse({
    ...withoutDigest,
    content_digest: calculatePrivateConfirmArtifactDigest(withoutDigest),
  })
}

export function calculatePrivateConfirmArtifactDigest(
  artifact: Omit<PrivateConfirmArtifact, "content_digest"> | PrivateConfirmArtifact,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:private-confirm-artifact-digest:v1",
    artifact.schema,
    artifact.evalset_digest,
    ...artifact.confirm_cases.flatMap((confirmCase) => [
      confirmCase.case_id,
      confirmCase.instruction,
      confirmCase.verifier_body,
      confirmCase.content_digest,
    ]),
  ])
}
