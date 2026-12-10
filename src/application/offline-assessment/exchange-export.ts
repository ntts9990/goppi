import { join } from "node:path"

import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import { loadOperatorAnswerUme1SchemaBytes } from "../../operator-answer-exchange-resource.js"
import {
  publishPrivateFileNoReplace,
  reserveFreshPrivateExchangeDirectory,
} from "../../project/private-filesystem.js"
import { OfflineAssessmentTerminalStatusSchema } from "./contracts.js"
import { OfflineAssessmentError } from "./errors.js"
import {
  buildOperatorAnswerExchangeArtifacts,
  type OperatorAnswerExchangeArtifactName,
  validateOperatorAnswerExchangeClosure,
} from "./exchange-profile.js"
import { loadAuthenticatedOperatorAnswerExchangeSnapshot } from "./service.js"

export const OperatorAnswerExchangeExportResultSchema = z
  .object({
    schema: z.literal("goppi.operator_answer_exchange_export_result.v1"),
    status: z.literal("exported"),
    format: z.literal("v1"),
    output: z.string().min(1),
    assessment_id: z.string().min(1),
    terminal_status: OfflineAssessmentTerminalStatusSchema,
    subject_count: z.number().int().positive(),
    manifest_digest: DigestSchema,
    source_local_authentication_checked: z.literal(true),
    producer_execution_authenticated: z.literal(false),
    independent_provenance_established: z.literal(false),
    human_review: z.literal("required"),
  })
  .strict()
  .readonly()

export type OperatorAnswerExchangeExportErrorCode =
  | "OPERATOR_ANSWER_EXPORT_SOURCE_INVALID"
  | "OPERATOR_ANSWER_EXPORT_LIMIT_EXCEEDED"
  | "OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID"

export class OperatorAnswerExchangeExportError extends Error {
  readonly name = "OperatorAnswerExchangeExportError"
  constructor(
    readonly code: OperatorAnswerExchangeExportErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export async function exportOperatorAnswerAssessment(
  input: Readonly<{ projectRoot: string; assessmentId: string; outputRoot: string }>,
  injected: Readonly<{
    beforeWrite?: (name: OperatorAnswerExchangeArtifactName) => void | Promise<void>
  }> = {},
) {
  let snapshot: Awaited<ReturnType<typeof loadAuthenticatedOperatorAnswerExchangeSnapshot>>
  let pinnedSchema: Awaited<ReturnType<typeof loadOperatorAnswerUme1SchemaBytes>>
  try {
    snapshot = await loadAuthenticatedOperatorAnswerExchangeSnapshot({
      projectRoot: input.projectRoot,
      assessmentId: input.assessmentId,
    })
    pinnedSchema = await loadOperatorAnswerUme1SchemaBytes()
  } catch (cause) {
    if (cause instanceof OfflineAssessmentError && cause.code === "ASSESSMENT_EXPORT_UNSUPPORTED")
      throw cause
    throw new OperatorAnswerExchangeExportError("OPERATOR_ANSWER_EXPORT_SOURCE_INVALID", { cause })
  }

  let artifacts: ReturnType<typeof buildOperatorAnswerExchangeArtifacts>
  let closure: ReturnType<typeof validateOperatorAnswerExchangeClosure>
  try {
    artifacts = buildOperatorAnswerExchangeArtifacts(snapshot, pinnedSchema)
    closure = validateOperatorAnswerExchangeClosure(artifacts)
  } catch (cause) {
    if (cause instanceof RangeError)
      throw new OperatorAnswerExchangeExportError("OPERATOR_ANSWER_EXPORT_LIMIT_EXCEEDED", {
        cause,
      })
    throw new OperatorAnswerExchangeExportError("OPERATOR_ANSWER_EXPORT_SOURCE_INVALID", { cause })
  }

  let output: string
  try {
    output = await reserveFreshPrivateExchangeDirectory(input.projectRoot, input.outputRoot)
  } catch (cause) {
    throw new OperatorAnswerExchangeExportError("OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID", { cause })
  }

  for (const { name, bytes } of artifacts) {
    try {
      await injected.beforeWrite?.(name)
      const state = await publishPrivateFileNoReplace({
        target: join(output, name),
        artifact: name,
        content: Buffer.from(bytes).toString("utf8"),
      })
      if (state !== "created") throw new Error("exchange member already exists")
    } catch (cause) {
      throw new OperatorAnswerExchangeExportError("OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID", {
        cause,
      })
    }
  }

  return OperatorAnswerExchangeExportResultSchema.parse({
    schema: "goppi.operator_answer_exchange_export_result.v1",
    status: "exported",
    format: "v1",
    output,
    assessment_id: closure.assessment.assessment_id,
    terminal_status: closure.assessment.terminal_status,
    subject_count: closure.assessment.cases.length,
    manifest_digest: closure.manifest.content_digest,
    source_local_authentication_checked: true,
    producer_execution_authenticated: false,
    independent_provenance_established: false,
    human_review: "required",
  })
}
