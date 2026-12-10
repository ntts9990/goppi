import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import {
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { NativeAttemptIdSchema } from "../../runtime/native-contracts.js"
import { BaselineAnswerCheckpointSchema, ObservationObjectSchema } from "./contracts.js"

const PENDING_DIRECTORY = ".goppi/observations/private/pending-baseline"
const OBJECT_DIRECTORY = ".goppi/observations/private/objects/sha256"
const DIGEST_FILE = /^[a-f0-9]{64}\.json$/
const CHECKPOINT_MAX_BYTES = 64 * 1_024
const OBJECT_MAX_BYTES = 6 * 1_024 * 1_024 + 1_024

export const PendingBaselineAnswerMetadataQuerySchema = z
  .object({
    expected_attempt_ids: z.array(NativeAttemptIdSchema).min(1).max(400).readonly(),
    evalset_digest: DigestSchema,
    max_entries: z.number().int().positive().max(10_000).default(1_000),
    max_bytes: z
      .number()
      .int()
      .min(1_024)
      .max(64 * 1_024 * 1_024)
      .default(8 * 1_024 * 1_024),
    max_ms: z.number().int().positive().max(30_000).default(5_000),
  })
  .strict()
  .readonly()
  .superRefine((query, context) => {
    if (new Set(query.expected_attempt_ids).size !== query.expected_attempt_ids.length) {
      context.addIssue({ code: "custom", path: ["expected_attempt_ids"], message: "duplicates" })
    }
  })
export type PendingBaselineAnswerMetadataQuery = z.input<
  typeof PendingBaselineAnswerMetadataQuerySchema
>

const PendingBaselineAnswerMetadataSchema = z
  .object({
    observation_id: DigestSchema,
    checkpoint_digest: DigestSchema,
    case_id: z.string().min(1).max(256),
    attempt_id: NativeAttemptIdSchema,
    evalset_digest: DigestSchema,
    answer_digest: DigestSchema,
    answer_availability: z.enum(["private_object", "digest_only"]),
    retention_profile: z.enum(["verdict_only", "audit_private", "full_trace_private"]),
    verifier_status: z.literal("not_recorded"),
    completion_status: z.literal("not_published"),
  })
  .strict()
  .readonly()

export const PendingBaselineAnswerMetadataListSchema = z
  .object({
    schema: z.literal("goppi.pending_baseline_answer_metadata_list.v1"),
    authenticity: z.literal("content_digest_only"),
    scorable: z.literal(false),
    inventory_complete: z.boolean(),
    reason_codes: z
      .array(z.enum(["entry_limit", "byte_limit", "time_limit", "invalid_entry"]))
      .readonly(),
    scanned_entries: z.number().int().nonnegative(),
    items: z.array(PendingBaselineAnswerMetadataSchema).max(400).readonly(),
  })
  .strict()
  .readonly()
export type PendingBaselineAnswerMetadataList = z.infer<
  typeof PendingBaselineAnswerMetadataListSchema
>

/**
 * Lists only fully validated checkpoint metadata for the caller's exact attempt/evalset scope.
 * An incomplete inventory returns no items, so absence is never inferred from a partial scan.
 */
export async function listPendingBaselineAnswerMetadata(
  projectRoot: string,
  input: PendingBaselineAnswerMetadataQuery,
): Promise<PendingBaselineAnswerMetadataList> {
  const query = PendingBaselineAnswerMetadataQuerySchema.parse(input)
  const expected = new Set(query.expected_attempt_ids)
  const budget: ReadProjectByteBudget = { remainingBytes: query.max_bytes }
  const deadline = performance.now() + query.max_ms
  const items: z.infer<typeof PendingBaselineAnswerMetadataSchema>[] = []
  let scannedEntries = 0
  try {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(
      projectRoot,
      PENDING_DIRECTORY,
    )
    if (observed === undefined) return complete([], 0)
    const incompleteInventory = await readObservedProjectDirectory(
      observed,
      PENDING_DIRECTORY,
      async (entries) => {
        for await (const entry of entries) {
          if (performance.now() > deadline) {
            return incomplete("time_limit", scannedEntries)
          }
          if (scannedEntries === query.max_entries) {
            return incomplete("entry_limit", scannedEntries)
          }
          scannedEntries += 1
          if (!entry.isFile() || !DIGEST_FILE.test(entry.name)) {
            return incomplete("invalid_entry", scannedEntries)
          }
          const checkpoint = BaselineAnswerCheckpointSchema.parse(
            JSON.parse(
              await readProjectFile(projectRoot, `${PENDING_DIRECTORY}/${entry.name}`, {
                maxBytes: CHECKPOINT_MAX_BYTES,
                budget,
              }),
            ),
          )
          if (`${checkpoint.observation_id.slice(7)}.json` !== entry.name) {
            return incomplete("invalid_entry", scannedEntries)
          }
          if (
            checkpoint.identity.evalset_digest !== query.evalset_digest ||
            !expected.has(checkpoint.identity.attempt_id)
          ) {
            continue
          }
          if (!(await validateReference(projectRoot, checkpoint.runner_receipt, budget))) {
            return incomplete("invalid_entry", scannedEntries)
          }
          if (
            checkpoint.answer.availability === "private_object" &&
            !(await validateReference(projectRoot, checkpoint.answer, budget))
          ) {
            return incomplete("invalid_entry", scannedEntries)
          }
          items.push(
            PendingBaselineAnswerMetadataSchema.parse({
              observation_id: checkpoint.observation_id,
              checkpoint_digest: checkpoint.content_digest,
              case_id: checkpoint.identity.case_id,
              attempt_id: checkpoint.identity.attempt_id,
              evalset_digest: checkpoint.identity.evalset_digest,
              answer_digest: checkpoint.answer.content_digest,
              answer_availability: checkpoint.answer.availability,
              retention_profile: checkpoint.retention_profile,
              verifier_status: checkpoint.verifier_status,
              completion_status: checkpoint.completion_status,
            }),
          )
        }
        return undefined
      },
    )
    if (incompleteInventory !== undefined) return incompleteInventory
  } catch (cause) {
    if (cause instanceof ProjectReadBudgetExceededError)
      return incomplete("byte_limit", scannedEntries)
    return incomplete("invalid_entry", scannedEntries)
  }
  if (performance.now() > deadline) return incomplete("time_limit", scannedEntries)
  items.sort((left, right) => left.attempt_id.localeCompare(right.attempt_id))
  return complete(items, scannedEntries)
}

async function validateReference(
  projectRoot: string,
  reference: Readonly<{ kind: string; content_digest: string }>,
  budget: ReadProjectByteBudget,
): Promise<boolean> {
  const object = ObservationObjectSchema.parse(
    JSON.parse(
      await readProjectFile(
        projectRoot,
        `${OBJECT_DIRECTORY}/${reference.content_digest.slice(7)}.json`,
        { maxBytes: OBJECT_MAX_BYTES, budget },
      ),
    ),
  )
  return object.kind === reference.kind && object.content_digest === reference.content_digest
}

function complete(
  items: readonly z.infer<typeof PendingBaselineAnswerMetadataSchema>[],
  scannedEntries: number,
): PendingBaselineAnswerMetadataList {
  return PendingBaselineAnswerMetadataListSchema.parse({
    schema: "goppi.pending_baseline_answer_metadata_list.v1",
    authenticity: "content_digest_only",
    scorable: false,
    inventory_complete: true,
    reason_codes: [],
    scanned_entries: scannedEntries,
    items,
  })
}

function incomplete(
  reason: "entry_limit" | "byte_limit" | "time_limit" | "invalid_entry",
  scannedEntries: number,
): PendingBaselineAnswerMetadataList {
  return PendingBaselineAnswerMetadataListSchema.parse({
    schema: "goppi.pending_baseline_answer_metadata_list.v1",
    authenticity: "content_digest_only",
    scorable: false,
    inventory_complete: false,
    reason_codes: [reason],
    scanned_entries: scannedEntries,
    items: [],
  })
}
