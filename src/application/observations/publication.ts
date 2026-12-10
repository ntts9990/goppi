import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { readProjectFile } from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { ObservationRetentionProfileSchema } from "./contracts.js"

export const OBSERVATION_CONTROL_ROOT = ".goppi/observations/private/control"
const sortedDigests = z
  .array(DigestSchema)
  .min(1)
  .max(8)
  .readonly()
  .refine((values) =>
    values.every((value, index) => index === 0 || value > (values[index - 1] ?? "")),
  )
const intentPayload = z
  .object({
    schema: z.literal("goppi.observation_publication_intent.v1"),
    target: z.enum(["baseline", "pending-baseline"]),
    observation_id: DigestSchema,
    target_digest: DigestSchema,
    retention_profile: ObservationRetentionProfileSchema,
    object_digests: sortedDigests,
  })
  .strict()

export const ObservationPublicationIntentSchema = intentPayload
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest, ...payload } = value
    if (content_digest !== publicationDigest(payload))
      context.addIssue({ code: "custom", message: "intent digest mismatch" })
  })
export type ObservationPublicationIntent = z.infer<typeof ObservationPublicationIntentSchema>
export const ObservationPublicationCompletionSchema = z
  .object({
    schema: z.literal("goppi.observation_publication_completion.v1"),
    intent_digest: DigestSchema,
    target_digest: DigestSchema,
  })
  .strict()
  .readonly()

export function publicationDigest(value: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:observation-publication:v1", canonicalJson(value)])
}

export function publicationIntentPath(
  intent: Pick<ObservationPublicationIntent, "target" | "observation_id">,
): string {
  const key = publicationDigest({ target: intent.target, observation_id: intent.observation_id })
  return `${OBSERVATION_CONTROL_ROOT}/intents/${key.slice(7)}.json`
}

/** A deterministic operation reservation is durable before any payload, and never grants execution. */
export async function beginObservationPublication(
  projectRoot: string,
  input: Omit<ObservationPublicationIntent, "schema" | "content_digest">,
): Promise<ObservationPublicationIntent> {
  const payload = intentPayload.parse({
    ...input,
    schema: "goppi.observation_publication_intent.v1",
  })
  const intent = ObservationPublicationIntentSchema.parse({
    ...payload,
    content_digest: publicationDigest(payload),
  })
  await writeImmutableProjectJson(projectRoot, publicationIntentPath(intent), intent)
  return intent
}

/** Completion is optional for old records and crash prefixes; only the actual target can release an intent. */
export async function completeObservationPublication(
  projectRoot: string,
  intent: ObservationPublicationIntent,
): Promise<void> {
  const target = JSON.parse(
    await readProjectFile(
      projectRoot,
      `.goppi/observations/private/${intent.target}/${intent.observation_id.slice(7)}.json`,
      { maxBytes: 64 * 1024 },
    ),
  ) as Record<string, unknown>
  if (target["content_digest"] !== intent.target_digest)
    throw new TypeError("OBSERVATION_PUBLICATION_TARGET_MISMATCH")
  await writeImmutableProjectJson(
    projectRoot,
    `${OBSERVATION_CONTROL_ROOT}/completions/${intent.content_digest.slice(7)}.json`,
    ObservationPublicationCompletionSchema.parse({
      schema: "goppi.observation_publication_completion.v1",
      intent_digest: intent.content_digest,
      target_digest: intent.target_digest,
    }),
  )
}
