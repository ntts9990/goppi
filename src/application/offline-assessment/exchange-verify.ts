import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"

import {
  readStableDirectory,
  StableDirectoryReadError,
} from "../../project/stable-directory-reader.js"
import { OfflineAssessmentTerminalStatusSchema } from "./contracts.js"
import {
  OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES,
  OPERATOR_ANSWER_EXCHANGE_MAX_TOTAL_BYTES,
  operatorAnswerExchangeArtifactMaxBytes,
  validateOperatorAnswerExchangeClosure,
} from "./exchange-profile.js"

const MAX_READ_MS = 30_000

export const OperatorAnswerExchangeVerifyResultSchema = z
  .object({
    schema: z.literal("goppi.operator_answer_exchange_verify_result.v1"),
    status: z.literal("valid"),
    format: z.literal("v1"),
    terminal_status: OfflineAssessmentTerminalStatusSchema,
    subject_count: z.number().int().positive(),
    manifest_digest: DigestSchema,
    integrity_scope: z.literal("self_consistent_content_closure"),
    authenticity: z.literal("content_digest_only"),
    source_local_authentication_independently_reverified: z.literal(false),
    independent_provenance_established: z.literal(false),
    privacy_status: z.enum(["private_defaults_match", "private_defaults_differ"]),
    human_review: z.literal("required"),
  })
  .strict()
  .readonly()
export type OperatorAnswerExchangeVerifyResult = z.infer<
  typeof OperatorAnswerExchangeVerifyResultSchema
>

export type OperatorAnswerExchangeVerifyErrorCode =
  | "OPERATOR_ANSWER_VERIFY_INPUT_INVALID"
  | "OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED"
  | "OPERATOR_ANSWER_VERIFY_EXCHANGE_INVALID"

export class OperatorAnswerExchangeVerifyError extends Error {
  readonly name = "OperatorAnswerExchangeVerifyError"
  constructor(
    readonly code: OperatorAnswerExchangeVerifyErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export async function verifyOperatorAnswerAssessmentExchange(
  input: Readonly<{ inputRoot: string; maxReadMs?: number }>,
  injected: Readonly<{
    afterRead?: (
      name: (typeof OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES)[number],
    ) => void | Promise<void>
  }> = {},
): Promise<OperatorAnswerExchangeVerifyResult> {
  const maxReadMs = input.maxReadMs ?? MAX_READ_MS
  if (!Number.isInteger(maxReadMs) || maxReadMs <= 0 || maxReadMs > MAX_READ_MS)
    throw new OperatorAnswerExchangeVerifyError("OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED")
  try {
    const read = await readStableDirectory(
      {
        root: input.inputRoot,
        files: OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES.map((name) => ({
          name,
          maxBytes: operatorAnswerExchangeArtifactMaxBytes(name),
        })),
        maxBytes: OPERATOR_ANSWER_EXCHANGE_MAX_TOTAL_BYTES,
        maxReadMs,
      },
      injected,
    )
    read.assertWithinDeadline()
    const closure = validateOperatorAnswerExchangeClosure(
      OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES.map((name) => ({ name, bytes: read.bytes[name] })),
    )
    read.assertWithinDeadline()
    return OperatorAnswerExchangeVerifyResultSchema.parse({
      schema: "goppi.operator_answer_exchange_verify_result.v1",
      status: "valid",
      format: "v1",
      terminal_status: closure.assessment.terminal_status,
      subject_count: closure.assessment.cases.length,
      manifest_digest: closure.manifest.content_digest,
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      source_local_authentication_independently_reverified: false,
      independent_provenance_established: false,
      privacy_status: read.privateDefaultsMatch
        ? "private_defaults_match"
        : "private_defaults_differ",
      human_review: "required",
    })
  } catch (cause) {
    if (cause instanceof StableDirectoryReadError)
      throw new OperatorAnswerExchangeVerifyError(
        cause.code === "INPUT_INVALID"
          ? "OPERATOR_ANSWER_VERIFY_INPUT_INVALID"
          : "OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED",
        { cause },
      )
    throw new OperatorAnswerExchangeVerifyError("OPERATOR_ANSWER_VERIFY_EXCHANGE_INVALID", {
      cause,
    })
  }
}
