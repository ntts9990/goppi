import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const InputText = (max: number) => z.string().trim().min(1).max(max)
const CanonicalText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value === value.trim(), "text must be canonical")

/** One explicit, still-unverified state claim for a coding task. */
export const TaskWorldStateInputSchema = z
  .object({
    name: InputText(128),
    before: InputText(256).nullable(),
    after: InputText(256),
    source_path: RelativeProjectPathSchema,
    source_line: z.number().int().min(1).max(100_000),
    observe: InputText(1_000),
  })
  .strict()
  .readonly()

export const TaskWorldStatePredictionSchema = z
  .object({
    schema: z.literal("goppi.task_world_state_prediction.v1"),
    agent_draft_digest: Digest,
    base_tree_oid: GitOid,
    exposure_digest: Digest,
    state: z
      .object({
        name: CanonicalText(128),
        before: z.union([
          z
            .object({
              value: CanonicalText(256),
              provenance: z.literal("operator_declared"),
            })
            .strict(),
          z.object({ value: z.null(), provenance: z.literal("unavailable") }).strict(),
        ]),
        expected_after: CanonicalText(256),
        comparison: z.literal("equals"),
        source: z
          .object({
            path: RelativeProjectPathSchema,
            blob_oid: GitOid,
            sha256: Digest,
            line: TaskWorldStateInputSchema.unwrap().shape.source_line,
            line_sha256: Digest,
            evidence: z.literal("observed_base_blob"),
            state_meaning: z.literal("not_verified"),
          })
          .strict(),
      })
      .strict(),
    action: CanonicalText(1_000),
    requirement: CanonicalText(2_000),
    relation_authority: z.literal("operator_declared"),
    falsifier: z.literal("observed_after_differs_from_expected"),
    observation: z
      .object({
        instructions: CanonicalText(1_000),
        status: z.literal("not_run"),
        executable_test: z.literal("not_authored"),
      })
      .strict(),
    review_status: z.literal("draft_not_approved"),
    acceptance: z.literal("not_established"),
    content_digest: Digest,
  })
  .strict()
  .readonly()

export type TaskWorldStatePrediction = z.infer<typeof TaskWorldStatePredictionSchema>

/** A digest binds the canonical draft fields, not raw JSON whitespace or approval. */
export function verifyTaskWorldStatePrediction(input: unknown): TaskWorldStatePrediction {
  const prediction = TaskWorldStatePredictionSchema.parse(input)
  const { content_digest: actual, ...payload } = prediction
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-state-prediction:v1",
    canonicalJson(payload),
  ])
  if (actual !== expected) throw new TypeError("TASK_WORLD_STATE_DIGEST_MISMATCH")
  return prediction
}
