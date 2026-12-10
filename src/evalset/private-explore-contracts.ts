import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  CandidateJsonCallSchema,
  calculateCandidateJsonCallDigest,
} from "./candidate-call-contracts.js"
import { VerifierIdSchema } from "./types.js"

export const LocalVerifierOutcomeSchema = z.enum(["binary", "scalar"])
export type LocalVerifierOutcome = z.infer<typeof LocalVerifierOutcomeSchema>

export const VerifierLogicDigestInputSchema = z
  .object({
    verifier_id: VerifierIdSchema,
    outcome: LocalVerifierOutcomeSchema,
    protocol: z.literal("json_stdio_v2"),
    verifier_body: z.string().min(1),
  })
  .strict()
  .readonly()

export type VerifierLogicDigestInput = z.infer<typeof VerifierLogicDigestInputSchema>

export function calculateVerifierLogicDigest(input: VerifierLogicDigestInput): string {
  const parsed = VerifierLogicDigestInputSchema.parse(input)
  return calculateLengthPrefixedSha256([
    "goppi:verifier-logic-digest:v1",
    parsed.verifier_id,
    parsed.outcome,
    parsed.protocol,
    parsed.verifier_body,
  ])
}

export const PrivateExploreCaseSchema = z
  .object({
    case_id: z.string().min(1),
    verifier_body: z.string().min(1),
    candidate_call: CandidateJsonCallSchema.optional(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.content_digest !== calculatePrivateExploreCaseDigest(value)) {
      context.addIssue({
        code: "custom",
        message: "private explore case digest does not match contents",
      })
    }
  })

export type PrivateExploreCase = z.infer<typeof PrivateExploreCaseSchema>

const PrivateExploreArtifactInputSchema = z
  .object({
    evalset_digest: DigestSchema,
    explore_cases: z.array(PrivateExploreCaseSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

export const PrivateExploreArtifactSchema = z
  .object({
    schema: z.literal("goppi.private_explore_artifact.v1"),
    evalset_digest: DigestSchema,
    explore_cases: z.array(PrivateExploreCaseSchema).min(1).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((artifact, context) => {
    const caseIds = artifact.explore_cases.map(({ case_id: caseId }) => caseId)
    if (new Set(caseIds).size !== caseIds.length) {
      context.addIssue({ code: "custom", message: "private explore case IDs must be unique" })
    }
    if (artifact.content_digest !== calculatePrivateExploreArtifactDigest(artifact)) {
      context.addIssue({
        code: "custom",
        message: "private explore artifact digest does not match contents",
      })
    }
  })

export type PrivateExploreArtifact = z.infer<typeof PrivateExploreArtifactSchema>

export function createPrivateExploreArtifact(input: unknown): PrivateExploreArtifact {
  const parsed = PrivateExploreArtifactInputSchema.parse(input)
  const withoutDigest = {
    schema: "goppi.private_explore_artifact.v1" as const,
    ...parsed,
  }
  return PrivateExploreArtifactSchema.parse({
    ...withoutDigest,
    content_digest: calculatePrivateExploreArtifactDigest(withoutDigest),
  })
}

export function calculatePrivateExploreCaseDigest(
  value: Omit<PrivateExploreCase, "content_digest"> | PrivateExploreCase,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:private-explore-case-digest:v1",
    value.case_id,
    value.verifier_body,
    ...(value.candidate_call === undefined
      ? []
      : ["candidate-call", calculateCandidateJsonCallDigest(value.candidate_call)]),
  ])
}

export function calculatePrivateExploreArtifactDigest(
  artifact: Omit<PrivateExploreArtifact, "content_digest"> | PrivateExploreArtifact,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:private-explore-artifact-digest:v1",
    artifact.schema,
    artifact.evalset_digest,
    ...artifact.explore_cases.flatMap((evalCase) => [
      evalCase.case_id,
      evalCase.verifier_body,
      evalCase.content_digest,
    ]),
  ])
}
