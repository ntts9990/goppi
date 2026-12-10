import { performance } from "node:perf_hooks"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { readProjectFile } from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { OBSERVATION_CONTROL_ROOT } from "./publication.js"
import { readBaselineObservation } from "./store.js"

const pinPayload = z
  .object({
    schema: z.literal("goppi.observation_retention_pin.v1"),
    purpose: z.enum(["audit", "review", "backup"]),
    observations: z
      .array(
        z
          .object({
            observation_id: DigestSchema,
            manifest_digest: DigestSchema,
            object_digests: z.array(DigestSchema).min(1).max(5).readonly().refine(sortedUnique),
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .max(1000)
      .readonly()
      .refine((values) => sortedUnique(values.map((value) => value.observation_id))),
  })
  .strict()
export const ObservationRetentionPinSchema = pinPayload
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest, ...payload } = value
    if (retentionDigest(payload) !== content_digest)
      context.addIssue({ code: "custom", message: "pin digest mismatch" })
  })
export type ObservationRetentionPin = z.infer<typeof ObservationRetentionPinSchema>
const tombstonePayload = z
  .object({
    schema: z.literal("goppi.observation_retention_tombstone.v1"),
    pin_digest: DigestSchema,
    reason: z.enum(["retention_period_ended", "operator_request"]),
    effect: z.literal("record_only_no_deletion"),
  })
  .strict()
export const ObservationRetentionTombstoneSchema = tombstonePayload
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest, ...payload } = value
    if (retentionDigest(payload) !== content_digest)
      context.addIssue({ code: "custom", message: "tombstone digest mismatch" })
  })

function sortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || value > (values[index - 1] ?? ""))
}
function retentionDigest(value: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:observation-retention:v1", canonicalJson(value)])
}

/** Pins verified content, never producer authenticity or execution authority. No automatic expiry. */
export async function createObservationRetentionPin(
  input: Readonly<{
    projectRoot: string
    observationIds: readonly string[]
    purpose: "audit" | "review" | "backup"
  }>,
): Promise<ObservationRetentionPin> {
  const ids = z.array(DigestSchema).min(1).max(1000).parse(input.observationIds)
  if (new Set(ids).size !== ids.length)
    throw new TypeError("OBSERVATION_RETENTION_SELECTION_INVALID")
  const observations = []
  const budget = { remainingBytes: 64 * 1024 * 1024 }
  const deadline = performance.now() + 30000
  for (const id of [...ids].sort()) {
    if (performance.now() > deadline) throw new TypeError("OBSERVATION_RETENTION_LIMIT")
    const stored = await readBaselineObservation(input.projectRoot, id, budget)
    if (stored === undefined) throw new TypeError("OBSERVATION_RETENTION_TARGET_MISSING")
    observations.push({
      observation_id: id,
      manifest_digest: stored.manifest.content_digest,
      object_digests: [
        ...new Set(
          Object.values(stored.manifest.artifacts)
            .filter((ref) => ref !== undefined)
            .filter((ref) => ref.availability === "private_object")
            .map((ref) => ref.content_digest),
        ),
      ].sort(),
    })
  }
  if (performance.now() > deadline) throw new TypeError("OBSERVATION_RETENTION_LIMIT")
  const payload = pinPayload.parse({
    schema: "goppi.observation_retention_pin.v1",
    purpose: input.purpose,
    observations,
  })
  const pin = ObservationRetentionPinSchema.parse({
    ...payload,
    content_digest: retentionDigest(payload),
  })
  await writeImmutableProjectJson(
    input.projectRoot,
    `${OBSERVATION_CONTROL_ROOT}/pins/${pin.content_digest.slice(7)}.json`,
    pin,
  )
  return pin
}

/** Append-only retention expiry declaration. It neither removes a pin nor authorizes deleting its closure. */
export async function recordObservationRetentionTombstone(
  input: Readonly<{
    projectRoot: string
    pinDigest: string
    reason: "retention_period_ended" | "operator_request"
  }>,
): Promise<z.infer<typeof ObservationRetentionTombstoneSchema>> {
  const digest = DigestSchema.parse(input.pinDigest)
  const pin = ObservationRetentionPinSchema.parse(
    JSON.parse(
      await readProjectFile(
        input.projectRoot,
        `${OBSERVATION_CONTROL_ROOT}/pins/${digest.slice(7)}.json`,
        { maxBytes: 1024 * 1024 },
      ),
    ),
  )
  if (pin.content_digest !== digest) throw new TypeError("OBSERVATION_RETENTION_PIN_INVALID")
  const payload = tombstonePayload.parse({
    schema: "goppi.observation_retention_tombstone.v1",
    pin_digest: digest,
    reason: input.reason,
    effect: "record_only_no_deletion",
  })
  const tombstone = ObservationRetentionTombstoneSchema.parse({
    ...payload,
    content_digest: retentionDigest(payload),
  })
  await writeImmutableProjectJson(
    input.projectRoot,
    `${OBSERVATION_CONTROL_ROOT}/tombstones/${digest.slice(7)}.json`,
    tombstone,
  )
  return tombstone
}
