import { sep } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { TaskWorldDeltaReceipt } from "../../contracts/task-world-delta.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import {
  canonicalizeTaskWorldWorkspacePath,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
  type TaskWorldWorkspaceReadErrorCode,
} from "../../runtime/task-world-workspace-reader.js"
import { TaskWorldDraftRequestSchema } from "./draft.js"
import { inspectTaskWorldExposure } from "./materialize.js"

export const TaskWorldDeltaRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_delta_request.v1"),
    draft: TaskWorldDraftRequestSchema,
    workspace_path: z.string().trim().min(1),
  })
  .strict()
  .readonly()

export type TaskWorldDeltaErrorCode = TaskWorldWorkspaceReadErrorCode

export class TaskWorldDeltaError extends Error {
  readonly code: TaskWorldDeltaErrorCode

  constructor(code: TaskWorldDeltaErrorCode, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldDeltaError"
    this.code = code
  }
}

type FileState = Readonly<{
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

type FileChange = Readonly<{
  path: string
  operation: "add" | "modify" | "delete"
  before?: FileState
  after?: FileState
}>

export type { TaskWorldDeltaReceipt } from "../../contracts/task-world-delta.js"

/** Compares actual workspace bytes with the immutable base without trusting writable Git metadata. */
export function inspectTaskWorldDelta(input: unknown): TaskWorldDeltaReceipt {
  const request = TaskWorldDeltaRequestSchema.parse(input)
  const sourceRoot = canonicalizeGitRepositoryPath(
    readGitTopLevel(
      canonicalizeGitRepositoryPath(request.draft.repository_path),
      createInventoryGitReadSession(),
    ),
  )
  let workspace: string
  try {
    workspace = canonicalizeTaskWorldWorkspacePath(request.workspace_path)
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) {
      throw new TaskWorldDeltaError(cause.code, cause)
    }
    throw cause
  }
  if (
    workspace === sourceRoot ||
    workspace.startsWith(`${sourceRoot}${sep}`) ||
    sourceRoot.startsWith(`${workspace}${sep}`)
  ) {
    throw new TaskWorldDeltaError("workspace_invalid")
  }
  const exposure = inspectTaskWorldExposure(request.draft)
  let observed: ReturnType<typeof scanTaskWorldWorkspace>
  try {
    observed = scanTaskWorldWorkspace(workspace)
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) {
      throw new TaskWorldDeltaError(cause.code, cause)
    }
    throw cause
  }

  const base = new Map(
    exposure.files.map(({ path, mode, sha256, size_bytes }) => [
      path,
      { mode, sha256, size_bytes },
    ]),
  )
  const after = new Map(
    observed.files.map(({ path, mode, sha256, size_bytes }) => [
      path,
      { mode, sha256, size_bytes },
    ]),
  )
  const paths = [...new Set([...base.keys(), ...after.keys()])].sort(compareText)
  const changes = paths.flatMap((path): readonly FileChange[] => {
    const before = base.get(path)
    const current = after.get(path)
    if (before === undefined && current !== undefined) {
      return [{ path, operation: "add", after: current }]
    }
    if (before !== undefined && current === undefined) {
      return [{ path, operation: "delete", before }]
    }
    if (
      before !== undefined &&
      current !== undefined &&
      (before.sha256 !== current.sha256 ||
        before.mode !== current.mode ||
        before.size_bytes !== current.size_bytes)
    ) {
      return [{ path, operation: "modify", before, after: current }]
    }
    return []
  })
  const withoutDigest = {
    schema: "goppi.task_world_delta.v1" as const,
    workspace_path: workspace,
    base_commit: exposure.base_commit,
    base_tree_oid: exposure.base_tree_oid,
    agent_draft_digest: exposure.agent_draft_digest,
    exposure_digest: exposure.content_digest,
    base_file_count: exposure.file_count,
    observed_file_count: observed.files.length,
    observed_byte_count: observed.byte_count,
    changes,
    status:
      changes.length === 0
        ? ("no_changes_observed" as const)
        : ("unattributed_workspace_delta" as const),
    observation: "read_only_workspace_scan" as const,
    workspace_origin: "not_established" as const,
    workspace_quiescence: "not_attested" as const,
    producer_identity: "not_established" as const,
    agent_execution: "not_observed" as const,
    test_execution: "not_observed" as const,
    reference_isolation: "not_established" as const,
  }
  return {
    ...withoutDigest,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-delta:v1",
      canonicalJson(withoutDigest),
    ]),
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
