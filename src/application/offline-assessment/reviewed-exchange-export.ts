import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { dirname, join } from "node:path"

import { z } from "zod"
import { exactUtf8 } from "../../content-addressing/exact-utf8.js"
import { DigestSchema } from "../../contracts/common.js"
import { loadOperatorAnswerUme1SchemaBytes } from "../../operator-answer-exchange-resource.js"
import {
  publishPrivateFileNoReplace,
  reserveFreshPrivateExchangeDirectory,
} from "../../project/private-filesystem.js"
import {
  PrivateSaltPublicationError,
  publishPrivateSaltBeforeExchange,
} from "../../project/private-salt-publication.js"
import { rejectMutableAncestorSymlinks } from "../../project/project-path-boundary.js"
import { readStableDirectory } from "../../project/stable-directory-reader.js"
import { OfflineAssessmentIdSchema, OfflineAssessmentTerminalStatusSchema } from "./contracts.js"
import { OfflineAssessmentError, type OfflineAssessmentErrorCode } from "./errors.js"
import {
  buildReviewedAnswerExchangeArtifacts,
  REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE,
  REVIEWED_ANSWER_SOURCE_SALT_BYTES,
  REVIEWED_ANSWER_SOURCE_SALT_FILE,
  REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES,
  type ReviewedAnswerExchangeArtifactName,
  ReviewedExporterLocalChainChecksSchema,
  reviewedAnswerExchangeArtifactMaxBytes,
  serializeReviewedAnswerSourceSalt,
  validateReviewedAnswerExchangeClosure,
} from "./reviewed-exchange-profile.js"
import { loadAuthenticatedReviewedAnswerExchangeSnapshot } from "./service.js"

/**
 * Assessment states with their own next action keep their code; only a record that cannot be read
 * or verified becomes REVIEWED_ANSWER_EXPORT_SOURCE_INVALID.
 */
const ASSESSMENT_STATE_CODES: ReadonlySet<OfflineAssessmentErrorCode> = new Set([
  "OFFLINE_ASSESSMENT_INPUT_INVALID",
  "OFFLINE_ASSESSMENT_NOT_FOUND",
  "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW",
  "OFFLINE_ASSESSMENT_READY_NOT_EXECUTED",
  "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN",
  "OFFLINE_ASSESSMENT_READ_INCOMPLETE",
  "ASSESSMENT_EXPORT_UNSUPPORTED",
])

export const ReviewedAnswerExchangeExportResultSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_exchange_export_result.v1"),
    action: z.literal("export"),
    status: z.literal("exported"),
    format: z.literal("goppi.reviewed_answer_exchange.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    terminal_status: OfflineAssessmentTerminalStatusSchema,
    subject_count: z.literal(1),
    manifest_digest: DigestSchema,
    source_binding: z
      .object({
        commitment_profile: z.literal(REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE),
        source_commitment: DigestSchema,
      })
      .strict()
      .readonly(),
    source_salt: z.literal("written_outside_exchange"),
    local_integrity_authentication: z.literal("checked_existing_key"),
    verifier_process_starts: z.literal(0),
    model_or_provider_calls: z.literal(0),
    provider_credential_resolver_called: z.literal(false),
    case_inventory_review_local_authentication: z.literal("checked_existing_key"),
    review_declarations_local_authentication: z.literal("checked_existing_key"),
    exporter_local_chain_checks: ReviewedExporterLocalChainChecksSchema,
    human_review: z.literal("required"),
    independent_provenance_established: z.literal(false),
    operational_effect_authorized: z.literal(false),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
    next_action: z.literal("verify_exchange_or_inspect_structural_actions"),
  })
  .strict()
  .readonly()

export type ReviewedAnswerExchangeExportErrorCode =
  | "REVIEWED_ANSWER_EXPORT_SOURCE_INVALID"
  | "REVIEWED_ANSWER_EXPORT_RESOURCE_UNAVAILABLE"
  | "REVIEWED_ANSWER_EXPORT_LIMIT_EXCEEDED"
  | "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID"
  | "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID"

export class ReviewedAnswerExchangeExportError extends Error {
  readonly name = "ReviewedAnswerExchangeExportError"

  constructor(readonly code: ReviewedAnswerExchangeExportErrorCode) {
    super(code)
  }
}

/** Test seam only: it can interrupt publication but cannot select a path or alter member bytes. */
export type ReviewedAnswerExchangeExportTestHooks = Readonly<{
  beforeWrite?: (name: ReviewedAnswerExchangeArtifactName) => void | Promise<void>
  afterSourceSaltWrite?: () => void | Promise<void>
}>

export async function exportReviewedAnswerAssessment(
  input: Readonly<{
    projectRoot: string
    assessmentId: string
    outputRoot: string
    sourceSaltOutput: string
  }>,
  testHooks: ReviewedAnswerExchangeExportTestHooks = {},
) {
  const sourceSalt = randomBytes(REVIEWED_ANSWER_SOURCE_SALT_BYTES)
  let snapshot: Awaited<ReturnType<typeof loadAuthenticatedReviewedAnswerExchangeSnapshot>>
  let pinnedSchema: Awaited<ReturnType<typeof loadOperatorAnswerUme1SchemaBytes>>
  try {
    snapshot = await loadAuthenticatedReviewedAnswerExchangeSnapshot({
      projectRoot: input.projectRoot,
      assessmentId: input.assessmentId,
      sourceSalt,
    })
  } catch (cause) {
    if (cause instanceof OfflineAssessmentError && ASSESSMENT_STATE_CODES.has(cause.code))
      throw cause
    throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_SOURCE_INVALID")
  }
  try {
    pinnedSchema = await loadOperatorAnswerUme1SchemaBytes()
  } catch {
    throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_RESOURCE_UNAVAILABLE")
  }

  let artifacts: ReturnType<typeof buildReviewedAnswerExchangeArtifacts>
  let closure: ReturnType<typeof validateReviewedAnswerExchangeClosure>
  let serializedArtifacts: readonly Readonly<{
    name: ReviewedAnswerExchangeArtifactName
    content: string
  }>[]
  let saltBytes: Uint8Array
  try {
    artifacts = buildReviewedAnswerExchangeArtifacts(snapshot, pinnedSchema)
    closure = validateReviewedAnswerExchangeClosure(artifacts)
    serializedArtifacts = Object.freeze(
      artifacts.map(({ name, bytes }) => {
        const content = exactUtf8(bytes)
        if (content === null) throw new TypeError("reviewed exchange member is not UTF-8")
        return Object.freeze({ name, content })
      }),
    )
    saltBytes = serializeReviewedAnswerSourceSalt(
      sourceSalt,
      closure.assessment.source.source_commitment,
    )
  } catch (cause) {
    if (cause instanceof RangeError)
      throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_LIMIT_EXCEEDED")
    throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_SOURCE_INVALID")
  }

  // Both destinations are checked before either is written, and the salt is written first.
  try {
    await publishPrivateSaltBeforeExchange({
      projectRoot: input.projectRoot,
      exchangeOutput: input.outputRoot,
      saltOutput: input.sourceSaltOutput,
      saltFile: REVIEWED_ANSWER_SOURCE_SALT_FILE,
      saltBytes,
      maxSaltBytes: REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES,
      ...(testHooks.afterSourceSaltWrite === undefined
        ? {}
        : { afterSaltWrite: testHooks.afterSourceSaltWrite }),
    })
  } catch (cause) {
    throw new ReviewedAnswerExchangeExportError(
      cause instanceof PrivateSaltPublicationError && cause.destination === "exchange"
        ? "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID"
        : "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID",
    )
  }

  let output: string
  try {
    await rejectMutableAncestorSymlinks(dirname(input.outputRoot))
    output = await reserveFreshPrivateExchangeDirectory(input.projectRoot, input.outputRoot)
  } catch {
    throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID")
  }

  try {
    const directory = await open(
      output,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      const reserved = await directory.stat({ bigint: true })
      const assertReservedDirectory = async () => {
        const current = await lstat(output, { bigint: true })
        if (
          !current.isDirectory() ||
          current.dev !== reserved.dev ||
          current.ino !== reserved.ino ||
          current.uid !== reserved.uid ||
          current.mode !== reserved.mode
        )
          throw new Error("reviewed exchange directory identity changed")
      }
      const publish = async ({ name, content }: (typeof serializedArtifacts)[number]) => {
        await assertReservedDirectory()
        await testHooks.beforeWrite?.(name)
        await assertReservedDirectory()
        const publication = await publishPrivateFileNoReplace({
          target: join(output, name),
          artifact: name,
          content,
        })
        if (publication !== "created") throw new Error("reviewed exchange member already exists")
        await assertReservedDirectory()
      }
      const readBack = async (published: typeof serializedArtifacts) => {
        const read = await readStableDirectory({
          root: output,
          files: published.map(({ name }) => ({
            name,
            maxBytes: reviewedAnswerExchangeArtifactMaxBytes(name),
          })),
          maxBytes: published.reduce(
            (total, { name }) => total + reviewedAnswerExchangeArtifactMaxBytes(name),
            0,
          ),
          maxReadMs: 30_000,
        })
        if (!read.privateDefaultsMatch)
          throw new Error("reviewed exchange private modes or owner changed")
        await assertReservedDirectory()
        for (const { name } of published) {
          const expected = artifacts.find((entry) => entry.name === name)
          if (expected === undefined || !read.bytes[name].equals(expected.bytes))
            throw new Error("reviewed exchange member bytes changed")
        }
        await read.assertUnchanged()
        await assertReservedDirectory()
      }
      const members = serializedArtifacts.slice(0, -1)
      const manifest = serializedArtifacts.at(-1)
      if (manifest?.name !== "manifest.json") throw new Error("reviewed exchange manifest order")
      await assertReservedDirectory()
      for (const member of members) await publish(member)
      // The manifest marks a complete exchange, so it names only members already read back.
      await readBack(members)
      await publish(manifest)
      await readBack(serializedArtifacts)
    } finally {
      await directory.close()
    }
  } catch {
    throw new ReviewedAnswerExchangeExportError("REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID")
  }

  return ReviewedAnswerExchangeExportResultSchema.parse({
    schema: "goppi.reviewed_answer_exchange_export_result.v1",
    action: "export",
    status: "exported",
    format: "goppi.reviewed_answer_exchange.v1",
    assessment_id: closure.assessment.assessment_id,
    terminal_status: closure.assessment.terminal_status,
    subject_count: 1,
    manifest_digest: closure.manifest.content_digest,
    source_binding: {
      commitment_profile: closure.assessment.source.commitment_profile,
      source_commitment: closure.assessment.source.source_commitment,
    },
    source_salt: "written_outside_exchange",
    local_integrity_authentication: "checked_existing_key",
    verifier_process_starts: 0,
    model_or_provider_calls: 0,
    provider_credential_resolver_called: false,
    case_inventory_review_local_authentication: "checked_existing_key",
    review_declarations_local_authentication: "checked_existing_key",
    exporter_local_chain_checks: closure.assessment.exporter_local_chain_checks,
    human_review: "required",
    independent_provenance_established: false,
    operational_effect_authorized: false,
    merge_authorized: false,
    revert_authorized: false,
    next_action: "verify_exchange_or_inspect_structural_actions",
  })
}
