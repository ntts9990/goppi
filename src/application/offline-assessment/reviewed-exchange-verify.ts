import { lstat } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"

import { z } from "zod"

import { exactUtf8 } from "../../content-addressing/exact-utf8.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  FileReadLimitError,
  openNonBlockingNoFollow,
  readFileAtMost,
} from "../../project/file-descriptors.js"
import { rejectMutableAncestorSymlinks } from "../../project/project-path-boundary.js"
import {
  readStableDirectory,
  StableDirectoryReadError,
} from "../../project/stable-directory-reader.js"
import { OFFLINE_ASSESSMENT_LIMITS, OfflineAssessmentIdSchema } from "./contracts.js"
import {
  parseReviewedAnswerSourceSalt,
  REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES,
  REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE,
  REVIEWED_ANSWER_SOURCE_SALT_FILE,
  REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES,
  reviewedAnswerExchangeArtifactMaxBytes,
  reviewedAnswerSourceCommitment,
  validateReviewedAnswerExchangeClosure,
} from "./reviewed-exchange-profile.js"

const MAX_READ_MS = 30_000
const MAX_SOURCE_PATH_BYTES = 4096
const MAX_TOTAL_EXCHANGE_BYTES = REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.reduce(
  (total, name) => total + reviewedAnswerExchangeArtifactMaxBytes(name),
  0,
)

const PortableChainChecksSchema = z
  .object({
    private_capture_to_input_binding: z.literal("exporter_claimed_checked_not_reverified"),
    reviewed_answer_set_spec_to_intent: z.literal("exporter_claimed_checked_not_reverified"),
    case_inventory_review: z.literal("exporter_claimed_checked_not_reverified"),
    rows_result_completion: z.literal("exporter_claimed_checked_not_reverified"),
    public_projection: z.literal("exporter_claimed_checked_not_reverified"),
  })
  .strict()
  .readonly()

export const ReviewedAnswerExchangeVerificationResultSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_exchange_verification_result.v1"),
    action: z.literal("verify_exchange"),
    status: z.literal("valid"),
    format: z.literal("goppi.reviewed_answer_exchange.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    terminal_status: z.enum(["complete", "blocked_controls", "partial_operational"]),
    subject_count: z.literal(1),
    manifest_digest: DigestSchema,
    integrity_scope: z.literal("self_consistent_content_closure"),
    authenticity: z.literal("content_digest_only"),
    source_binding: z
      .object({
        commitment_profile: z.literal(REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE),
        source_commitment: DigestSchema,
      })
      .strict()
      .readonly(),
    source_check: z.enum(["not_checked", "matched_source_commitment"]),
    source_local_authentication_independently_reverified: z.literal(false),
    case_inventory_review_local_authentication: z.literal(
      "exporter_claimed_checked_not_reverified",
    ),
    review_declarations_local_authentication: z.literal("exporter_claimed_checked_not_reverified"),
    exporter_local_chain_checks: PortableChainChecksSchema,
    independent_provenance_established: z.literal(false),
    privacy_status: z.enum(["private_defaults_match", "private_defaults_differ"]),
    source_salt_privacy_status: z.enum([
      "not_checked",
      "private_defaults_match",
      "private_defaults_differ",
    ]),
    human_review: z.literal("required"),
    operational_effect_authorized: z.literal(false),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
    next_action: z.enum(["check_retained_source", "inspect_structural_actions"]),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    const sourceMatched = result.source_check === "matched_source_commitment"
    if (
      result.next_action !==
      (sourceMatched ? "inspect_structural_actions" : "check_retained_source")
    )
      context.addIssue({ code: "custom", path: ["next_action"], message: "source action mismatch" })
    if ((result.source_salt_privacy_status === "not_checked") === sourceMatched)
      context.addIssue({
        code: "custom",
        path: ["source_salt_privacy_status"],
        message: "salt privacy is reported exactly when the source was checked",
      })
  })

export type ReviewedAnswerExchangeVerificationResult = z.infer<
  typeof ReviewedAnswerExchangeVerificationResultSchema
>

export type ReviewedAnswerExchangeVerifyErrorCode =
  | "REVIEWED_ANSWER_VERIFY_INPUT_INVALID"
  | "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED"
  | "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID"
  | "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE"
  | "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID"
  | "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH"
  | "REVIEWED_ANSWER_VERIFY_SOURCE_INVALID"
  | "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH"

export class ReviewedAnswerExchangeVerifyError extends Error {
  readonly name = "ReviewedAnswerExchangeVerifyError"

  constructor(readonly code: ReviewedAnswerExchangeVerifyErrorCode) {
    super(code)
  }
}

type VerifyHooks = Readonly<{
  afterExchangeRead?: (
    name: (typeof REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES)[number],
  ) => void | Promise<void>
  afterSourceFirstRead?: () => void | Promise<void>
}>

export async function verifyReviewedAnswerExchange(
  input: Readonly<{
    inputRoot: string
    sourcePath?: string
    sourceSaltPath?: string
    maxReadMs?: number
  }>,
  hooks: VerifyHooks = {},
): Promise<ReviewedAnswerExchangeVerificationResult> {
  // The retained answer can be checked only with the salt that export wrote beside it; either one
  // alone is refused rather than reported as an unchecked success.
  if ((input.sourcePath === undefined) !== (input.sourceSaltPath === undefined))
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE")
  const maxReadMs = input.maxReadMs ?? MAX_READ_MS
  if (!Number.isInteger(maxReadMs) || maxReadMs <= 0 || maxReadMs > MAX_READ_MS)
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED")

  let read: Awaited<ReturnType<typeof readStableDirectory>>
  try {
    const boundedInputRoot = await rejectMutableAncestorSymlinks(input.inputRoot)
    if (boundedInputRoot !== input.inputRoot)
      throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_INPUT_INVALID")
    read = await readStableDirectory(
      {
        root: boundedInputRoot,
        files: REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.map((name) => ({
          name,
          maxBytes: reviewedAnswerExchangeArtifactMaxBytes(name),
        })),
        maxBytes: MAX_TOTAL_EXCHANGE_BYTES,
        maxReadMs,
      },
      hooks.afterExchangeRead === undefined ? {} : { afterRead: hooks.afterExchangeRead },
    )
  } catch (cause) {
    if (cause instanceof StableDirectoryReadError)
      throw new ReviewedAnswerExchangeVerifyError(
        cause.code === "LIMIT_EXCEEDED"
          ? "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED"
          : "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
      )
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_INPUT_INVALID")
  }

  let closure: ReturnType<typeof validateReviewedAnswerExchangeClosure>
  try {
    read.assertWithinDeadline()
    const artifacts = REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.map((name) => {
      const bytes = read.bytes[name]
      if (bytes === undefined) throw new TypeError("reviewed answer exchange member is missing")
      return { name, bytes }
    })
    closure = validateReviewedAnswerExchangeClosure(artifacts)
    read.assertWithinDeadline()
    await read.assertUnchanged()
  } catch (cause) {
    if (cause instanceof StableDirectoryReadError)
      throw new ReviewedAnswerExchangeVerifyError(
        cause.code === "LIMIT_EXCEEDED"
          ? "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED"
          : "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
      )
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID")
  }

  const source =
    input.sourcePath === undefined || input.sourceSaltPath === undefined
      ? ({ check: "not_checked", saltPrivacy: "not_checked" } as const)
      : await verifyRetainedSource(
          { sourcePath: input.sourcePath, sourceSaltPath: input.sourceSaltPath, maxReadMs },
          closure.assessment.source.source_commitment,
          hooks.afterSourceFirstRead,
        )

  try {
    read.assertWithinDeadline()
    await read.assertUnchanged()
  } catch (cause) {
    if (cause instanceof StableDirectoryReadError)
      throw new ReviewedAnswerExchangeVerifyError(
        cause.code === "LIMIT_EXCEEDED"
          ? "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED"
          : "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
      )
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_INPUT_INVALID")
  }

  return ReviewedAnswerExchangeVerificationResultSchema.parse({
    schema: "goppi.reviewed_answer_exchange_verification_result.v1",
    action: "verify_exchange",
    status: "valid",
    format: "goppi.reviewed_answer_exchange.v1",
    assessment_id: closure.assessment.assessment_id,
    terminal_status: closure.assessment.terminal_status,
    subject_count: 1,
    manifest_digest: closure.manifest.content_digest,
    integrity_scope: "self_consistent_content_closure",
    authenticity: "content_digest_only",
    source_binding: {
      commitment_profile: closure.assessment.source.commitment_profile,
      source_commitment: closure.assessment.source.source_commitment,
    },
    source_check: source.check,
    source_local_authentication_independently_reverified: false,
    case_inventory_review_local_authentication: "exporter_claimed_checked_not_reverified",
    review_declarations_local_authentication: "exporter_claimed_checked_not_reverified",
    exporter_local_chain_checks: {
      private_capture_to_input_binding: "exporter_claimed_checked_not_reverified",
      reviewed_answer_set_spec_to_intent: "exporter_claimed_checked_not_reverified",
      case_inventory_review: "exporter_claimed_checked_not_reverified",
      rows_result_completion: "exporter_claimed_checked_not_reverified",
      public_projection: "exporter_claimed_checked_not_reverified",
    },
    independent_provenance_established: false,
    privacy_status: read.privateDefaultsMatch
      ? "private_defaults_match"
      : "private_defaults_differ",
    source_salt_privacy_status: source.saltPrivacy,
    human_review: "required",
    operational_effect_authorized: false,
    merge_authorized: false,
    revert_authorized: false,
    next_action:
      source.check === "not_checked" ? "check_retained_source" : "inspect_structural_actions",
  })
}

async function verifyRetainedSource(
  input: Readonly<{ sourcePath: string; sourceSaltPath: string; maxReadMs: number }>,
  recordedCommitment: string,
  afterFirstRead?: () => void | Promise<void>,
): Promise<
  Readonly<{
    check: "matched_source_commitment"
    saltPrivacy: "private_defaults_match" | "private_defaults_differ"
  }>
> {
  const salt = await readSourceSalt(input.sourceSaltPath, input.maxReadMs)
  if (salt.source_commitment !== recordedCommitment)
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH")
  if (!(await usablePath(input.sourcePath, "file")))
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_INVALID")
  const source = await readRetainedSourceBytes(input.sourcePath, afterFirstRead)
  // A file too large to be the committed answer differs from it, whatever its permissions.
  if (source === "larger_than_any_committed_answer")
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH")
  if (reviewedAnswerSourceCommitment(salt.salt, source) !== recordedCommitment)
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH")
  return {
    check: "matched_source_commitment",
    saltPrivacy: salt.privateDefaultsMatch ? "private_defaults_match" : "private_defaults_differ",
  }
}

/** The private salt directory export wrote: exactly its one salt file, read stably. */
async function readSourceSalt(saltRoot: string, maxReadMs: number) {
  try {
    if (!(await usablePath(saltRoot, "directory"))) throw new TypeError("salt directory path")
    const read = await readStableDirectory({
      root: saltRoot,
      files: [
        {
          name: REVIEWED_ANSWER_SOURCE_SALT_FILE,
          maxBytes: REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES,
        },
      ],
      maxBytes: REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES,
      maxReadMs,
    })
    const bytes = read.bytes[REVIEWED_ANSWER_SOURCE_SALT_FILE]
    if (bytes === undefined) throw new TypeError("salt file missing")
    const salt = parseReviewedAnswerSourceSalt(bytes)
    read.assertWithinDeadline()
    await read.assertUnchanged()
    return { ...salt, privateDefaultsMatch: read.privateDefaultsMatch }
  } catch {
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID")
  }
}

/**
 * The retained answer's exact bytes. Its identity is its content, so ownership, permissions and
 * encoding are not conditions; it must be one regular file that stays the same while it is read.
 */
async function readRetainedSourceBytes(
  sourcePath: string,
  afterFirstRead?: () => void | Promise<void>,
): Promise<Buffer | "larger_than_any_committed_answer"> {
  const maxBytes = OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes
  try {
    const handle = await openNonBlockingNoFollow(sourcePath)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile()) throw new TypeError("retained source is not a regular file")
      if (before.size > BigInt(maxBytes)) return "larger_than_any_committed_answer"
      let bytes: Buffer
      try {
        bytes = await readFileAtMost(handle, maxBytes)
      } catch (cause) {
        if (cause instanceof FileReadLimitError) return "larger_than_any_committed_answer"
        throw cause
      }
      await afterFirstRead?.()
      const after = await handle.stat({ bigint: true })
      const current = await lstat(sourcePath, { bigint: true })
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs ||
        BigInt(bytes.byteLength) !== after.size ||
        current.dev !== before.dev ||
        current.ino !== before.ino
      )
        throw new Error("retained source changed while it was read")
      return bytes
    } finally {
      await handle.close()
    }
  } catch {
    throw new ReviewedAnswerExchangeVerifyError("REVIEWED_ANSWER_VERIFY_SOURCE_INVALID")
  }
}

/** A normalized absolute path with no symbolic link under a process-mutable directory above it. */
async function usablePath(path: string, kind: "directory" | "file"): Promise<boolean> {
  if (
    process.platform === "win32" ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    path.includes("\0") ||
    Buffer.byteLength(path, "utf8") > MAX_SOURCE_PATH_BYTES ||
    exactUtf8(Buffer.from(path, "utf8")) !== path ||
    invalidSourcePathSegments(path)
  )
    return false
  const directory = kind === "directory" ? path : dirname(path)
  try {
    return (await rejectMutableAncestorSymlinks(directory)) === directory
  } catch {
    return false
  }
}

function invalidSourcePathSegments(sourcePath: string): boolean {
  const segments = sourcePath.split("/").filter((segment) => segment.length > 0)
  return (
    segments.length === 0 ||
    segments.length > 64 ||
    segments.some((segment) => Buffer.byteLength(segment, "utf8") > 255)
  )
}
