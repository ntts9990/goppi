import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  TaskWorldStateInputSchema,
  type TaskWorldStatePrediction,
  verifyTaskWorldStatePrediction,
} from "../../contracts/task-world-state.js"
import {
  executeReadOnlyGitBufferProcess,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
} from "../../evalset/git-read-process.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import {
  createTaskWorldDraft,
  isCandidateContextSourcePath,
  TaskWorldDraftRequestSchema,
} from "./draft.js"
import { inspectTaskWorldExposure } from "./materialize.js"

export const TaskWorldStateRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_state_request.v1"),
    draft: TaskWorldDraftRequestSchema,
    state: TaskWorldStateInputSchema,
  })
  .strict()
  .readonly()

export type TaskWorldStateErrorCode =
  | "source_not_candidate_visible"
  | "source_line_invalid"
  | "source_binding_invalid"
  | "source_read_failed"
  | "resource_limit"

export class TaskWorldStateError extends Error {
  readonly code: TaskWorldStateErrorCode

  constructor(code: TaskWorldStateErrorCode, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldStateError"
    this.code = code
  }
}

/** Binds an operator's falsifiable claim to base bytes, without claiming runtime observation. */
export function createTaskWorldStatePrediction(input: unknown): TaskWorldStatePrediction {
  const request = TaskWorldStateRequestSchema.parse(input)
  const draft = createTaskWorldDraft(request.draft)
  let exposure: ReturnType<typeof inspectTaskWorldExposure>
  try {
    exposure = inspectTaskWorldExposure(request.draft)
  } catch (cause) {
    if (cause instanceof GitHistoryImportError)
      throw new TaskWorldStateError(
        cause.code === GitHistoryImportErrorCode.resource_limit
          ? "resource_limit"
          : "source_read_failed",
        cause,
      )
    throw cause
  }
  if (
    exposure.agent_draft_digest !== draft.agent.content_digest ||
    exposure.base_tree_oid !== draft.agent.base_tree_oid
  )
    throw new TaskWorldStateError("source_binding_invalid")

  const source = exposure.files.find((file) => file.path === request.state.source_path)
  if (
    source === undefined ||
    !isCandidateContextSourcePath(source.path, request.draft.source_roots)
  )
    throw new TaskWorldStateError("source_not_candidate_visible")
  let bytes: Buffer
  try {
    const session = createInventoryGitReadSession()
    const requested = canonicalizeGitRepositoryPath(request.draft.repository_path)
    const repository = canonicalizeGitRepositoryPath(readGitTopLevel(requested, session))
    bytes = executeReadOnlyGitBufferProcess(
      repository,
      ["cat-file", "blob", source.blob_oid],
      session,
    )
  } catch (cause) {
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    )
      throw new TaskWorldStateError("resource_limit", cause)
    throw new TaskWorldStateError("source_read_failed", cause)
  }
  if (bytes.byteLength !== source.size_bytes || sha256(bytes) !== source.sha256)
    throw new TaskWorldStateError("source_binding_invalid")
  let lineBytes: Buffer | null
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    lineBytes = exactLine(bytes, request.state.source_line)
  } catch {
    throw new TaskWorldStateError("source_line_invalid")
  }
  if (lineBytes === null || lineBytes.toString("utf8").trim().length === 0)
    throw new TaskWorldStateError("source_line_invalid")

  const payload = {
    schema: "goppi.task_world_state_prediction.v1" as const,
    agent_draft_digest: draft.agent.content_digest,
    base_tree_oid: draft.agent.base_tree_oid,
    exposure_digest: exposure.content_digest,
    state: {
      name: request.state.name,
      before:
        request.state.before === null
          ? ({ value: null, provenance: "unavailable" } as const)
          : ({ value: request.state.before, provenance: "operator_declared" } as const),
      expected_after: request.state.after,
      comparison: "equals" as const,
      source: {
        path: source.path,
        blob_oid: source.blob_oid,
        sha256: source.sha256,
        line: request.state.source_line,
        line_sha256: sha256(lineBytes),
        evidence: "observed_base_blob" as const,
        state_meaning: "not_verified" as const,
      },
    },
    action: request.draft.action,
    requirement: request.draft.expected,
    relation_authority: "operator_declared" as const,
    falsifier: "observed_after_differs_from_expected" as const,
    observation: {
      instructions: request.state.observe,
      status: "not_run" as const,
      executable_test: "not_authored" as const,
    },
    review_status: "draft_not_approved" as const,
    acceptance: "not_established" as const,
  }
  return verifyTaskWorldStatePrediction({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-state-prediction:v1",
      canonicalJson(payload),
    ]),
  })
}

function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

/** LF-based line numbering preserves the exact bytes, including a trailing CR or LF. */
function exactLine(bytes: Buffer, lineNumber: number): Buffer | null {
  let start = 0
  let line = 1
  for (let index = 0; index < bytes.byteLength; index += 1) {
    if (bytes[index] !== 10) continue
    if (line === lineNumber) return bytes.subarray(start, index + 1)
    start = index + 1
    line += 1
  }
  return line === lineNumber && start < bytes.byteLength ? bytes.subarray(start) : null
}
