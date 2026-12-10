import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import {
  type ApprovedEvalsetBundle,
  EvalsetStorageError,
  loadApprovedEvalset,
} from "../evalset/storage.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
} from "../project/artifacts.js"
import { ProjectError } from "../project/errors.js"
import { isMissing } from "../project/private-filesystem.js"
import { ApplicationError } from "./errors.js"
import { resolveLocalReference } from "./live-execution/references.js"
import { type EvalsetInspectionData, EvalsetInspectionDataSchema } from "./usability-contracts.js"

const SMALL_ARTIFACT_MAX_BYTES = 64 * 1024
const QUERY_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024
const QUERY_TOTAL_READ_BYTES = 64 * 1024 * 1024

const DraftReferenceSchema = z.union([DigestSchema, LocalAliasSchema])

export type EvalsetInspectionOutcome = Readonly<
  | {
      status: "success"
      code: "COMMAND_COMPLETED"
      exit_code: 0
      data: EvalsetInspectionData
    }
  | {
      status: "refused"
      code: "COMMAND_FAILED"
      exit_code: 3
      data: Readonly<{ failure_code: string; remediation: string }>
    }
>

export function isEvalsetInspectionCommand(args: readonly string[]): boolean {
  return args[0] === "inspect"
}

export async function inspectApprovedEvalset(
  projectRoot: string,
  args: readonly string[],
): Promise<EvalsetInspectionOutcome> {
  const reference = parseDraftReference(args)
  const budget: ReadProjectByteBudget = { remainingBytes: QUERY_TOTAL_READ_BYTES }
  let approved: ApprovedEvalsetBundle
  try {
    const draftDigest = await resolveLocalReference(projectRoot, "draft", reference, {
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
    approved = await loadApprovedEvalset(`${projectRoot}/goppi.project.json`, draftDigest, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
  } catch (cause) {
    if (isUnavailable(cause)) return inspectionFailure(true)
    if (isInvalidArtifact(cause)) return inspectionFailure(false)
    throw cause
  }
  return {
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: EvalsetInspectionDataSchema.parse({
      schema: "goppi.evalset_inspection.v1",
      action: "evalset_inspect",
      draft_digest: approved.receipt.draft_digest,
      evalset_digest: approved.evalset.content_digest,
      approval_receipt_digest: approved.receipt.content_digest,
      assignment_digest: approved.partition.assignment_digest,
      explore_case_ids: approved.partition.explore_case_ids,
    }),
  }
}

function parseDraftReference(args: readonly string[]): string {
  if (
    args.length !== 3 ||
    args[0] !== "inspect" ||
    args[1] !== "--draft" ||
    args[2] === undefined ||
    args[2].startsWith("--")
  ) {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: "evalset" })
  }
  const parsed = DraftReferenceSchema.safeParse(args[2])
  if (!parsed.success) throw new ApplicationError("CLI_USAGE_INVALID", { command: "evalset" })
  return parsed.data
}

function isUnavailable(cause: unknown): boolean {
  return (
    (cause instanceof EvalsetStorageError && cause.code === "ARTIFACT_NOT_FOUND") ||
    isMissing(cause)
  )
}

function isInvalidArtifact(cause: unknown): boolean {
  return (
    (cause instanceof EvalsetStorageError &&
      (cause.code === "APPROVED_ARTIFACT_INVALID" || cause.code === "STORED_ARTIFACT_INVALID")) ||
    cause instanceof ProjectArtifactTooLargeError ||
    cause instanceof ProjectReadBudgetExceededError ||
    (cause instanceof ProjectError &&
      [
        "PATH_INVALID",
        "PATH_SYMLINK_REJECTED",
        "DIGEST_INVALID",
        "PROJECT_CONFIG_INVALID",
      ].includes(cause.code)) ||
    // The existing reference reader reports malformed JSON/schema and pointer mismatch this way.
    cause instanceof SyntaxError ||
    cause instanceof z.ZodError ||
    (cause instanceof TypeError && cause.message === "LOCAL_REFERENCE_MISMATCH")
  )
}

function inspectionFailure(unavailable: boolean): EvalsetInspectionOutcome {
  return {
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: unavailable
      ? {
          failure_code: "APPROVED_EVALSET_UNAVAILABLE",
          remediation:
            "Draft and approve the evaluation set, then inspect the approved draft alias or digest.",
        }
      : {
          failure_code: "APPROVED_EVALSET_INVALID",
          remediation:
            "Restore the original approved evaluation-set artifacts and local draft reference before retrying.",
        },
  }
}
