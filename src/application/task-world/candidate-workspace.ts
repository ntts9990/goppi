import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  sealTaskWorldCandidateWorkspaceReceipt,
  type TaskWorldCandidateWorkspaceReceipt,
} from "../../contracts/task-world-candidate-workspace.js"
import { verifyTaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import { findTrustedGitExecutable } from "../../evalset/git-executable.js"
import { GitHistoryImportError, GitHistoryImportErrorCode } from "../../evalset/git-read-process.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import {
  canonicalizeTaskWorldWorkspacePath,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../runtime/task-world-workspace-reader.js"
import {
  createTaskWorldDirectory,
  writeTaskWorldBaseFile,
} from "../../runtime/task-world-workspace-writer.js"
import {
  createTaskWorldCandidateScope,
  type TaskWorldCandidateScope,
  TaskWorldCandidateScopeRequestSchema,
  verifyTaskWorldCandidateScope,
} from "./candidate-scope.js"
import { createTaskWorldDraft } from "./draft.js"
import {
  createTaskWorldRepository,
  readVerifiedTaskWorldBaseBlobs,
  TaskWorldMaterializeError,
  validateOutputPath,
  verifyTaskWorldReferenceIsolation,
} from "./materialize.js"
import {
  inspectTaskWorldWorkspaceGit,
  type TaskWorldWorkspaceGit,
  taskWorldObjectFormat,
} from "./workspace-git.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)

export const TaskWorldCandidateWorkspaceRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_candidate_workspace_request.v1"),
    selection: TaskWorldCandidateScopeRequestSchema,
    expected_scope_digest: Digest,
    output_directory: z.string().trim().min(1),
  })
  .strict()
  .readonly()

export type TaskWorldCandidateWorkspaceErrorCode =
  | "scope_mismatch"
  | "output_invalid"
  | "resource_limit"
  | "unsupported_tree_entry"
  | "blob_read_failed"
  | "tree_mismatch"
  | "reference_object_present"
  | "git_unavailable"
  | "materialization_failed"

export class TaskWorldCandidateWorkspaceError extends Error {
  readonly code: TaskWorldCandidateWorkspaceErrorCode
  readonly partialOutputDirectory: string | undefined

  constructor(code: TaskWorldCandidateWorkspaceErrorCode, partialOutputDirectory?: string) {
    super(code)
    this.name = "TaskWorldCandidateWorkspaceError"
    this.code = code
    this.partialOutputDirectory = partialOutputDirectory
  }
}

/** Recovers an already completed selected tree without writing or trusting its Git metadata alone. */
export function inspectTaskWorldCandidateWorkspace(
  scopeInput: unknown,
  workspacePath: string,
  referenceFixCommit: string,
): TaskWorldCandidateWorkspaceReceipt {
  const scope: TaskWorldCandidateScope = verifyTaskWorldCandidateScope(scopeInput)
  return inspectSelectedWorkspace(
    {
      base_commit: scope.base_commit,
      base_tree_oid: scope.base_tree_oid,
      scope_digest: scope.content_digest,
      exposure_digest: scope.exposure_digest,
      files: scope.files,
      byte_count: scope.candidate_byte_count,
    },
    workspacePath,
    referenceFixCommit,
  )
}

/** Completes a stored intent after the source repository has disappeared. */
export function inspectTaskWorldCandidateWorkspaceFromIntent(
  intentInput: unknown,
): TaskWorldCandidateWorkspaceReceipt {
  const intent = verifyTaskWorldTaskIntent(intentInput)
  return inspectSelectedWorkspace(
    {
      base_commit: intent.source_base_commit,
      base_tree_oid: intent.source_base_tree_oid,
      scope_digest: intent.scope_digest,
      exposure_digest: intent.exposure_digest,
      files: intent.selected_files,
      byte_count: intent.selected_files.reduce((sum, file) => sum + file.size_bytes, 0),
    },
    intent.workspace_path,
    intent.reference_fix_commit,
  )
}

type SelectedManifest = Readonly<{
  base_commit: string
  base_tree_oid: string
  scope_digest: string
  exposure_digest: string
  files: TaskWorldCandidateScope["files"]
  byte_count: number
}>

function inspectSelectedWorkspace(
  manifest: SelectedManifest,
  workspacePath: string,
  referenceFixCommit: string,
): TaskWorldCandidateWorkspaceReceipt {
  let output: string
  try {
    output = canonicalizeTaskWorldWorkspacePath(workspacePath)
  } catch {
    throw new TaskWorldCandidateWorkspaceError("output_invalid")
  }
  if (output !== workspacePath) throw new TaskWorldCandidateWorkspaceError("output_invalid")
  const observed = scanTaskWorldWorkspace(output)
  const selected = manifest.files.map(({ path, mode, sha256, size_bytes }) => ({
    path,
    mode,
    sha256,
    size_bytes,
  }))
  if (canonicalJson(observed.files) !== canonicalJson(selected))
    throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
  const git = findTrustedGitExecutable()
  if (git === undefined) throw new TaskWorldCandidateWorkspaceError("git_unavailable")
  try {
    const inspection = inspectTaskWorldWorkspaceGit(
      git,
      output,
      taskWorldObjectFormat(manifest.base_tree_oid),
      (repository) => {
        verifyTaskWorldIndexedBlobs(repository, manifest.files)
        const headTree = repository.headTree()
        if (repository.indexChanges().length !== 0 || repository.commitCount() !== "1")
          throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
        verifyTaskWorldReferenceIsolation(repository, referenceFixCommit)
        return headTree
      },
    )
    if (inspection.borrowsObjects)
      throw new TaskWorldCandidateWorkspaceError("reference_object_present")
    const derivedTree = inspection.value
    return sealTaskWorldCandidateWorkspaceReceipt({
      schema: "goppi.task_world_candidate_workspace_receipt.v1",
      workspace_path: output,
      source_base_commit: manifest.base_commit,
      source_base_tree_oid: manifest.base_tree_oid,
      scope_digest: manifest.scope_digest,
      exposure_digest: manifest.exposure_digest,
      derived_tree_oid: derivedTree,
      file_count: manifest.files.length,
      byte_count: manifest.byte_count,
      workspace_type: "selected_base_tree",
      reference_fix_object: "absent",
      source_remote: "none",
      content_review: "required",
      answer_leakage_review: "not_performed",
      host_filesystem_scope: "not_assessed",
      candidate_access: "not_authorized",
      agent_execution: "not_started",
    })
  } catch (cause) {
    if (cause instanceof TaskWorldCandidateWorkspaceError) throw cause
    if (cause instanceof TaskWorldMaterializeError)
      throw new TaskWorldCandidateWorkspaceError(cause.code)
    throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
  }
}

/** Creates a selected Git tree without copying held paths or granting agent access. */
export function materializeTaskWorldCandidateWorkspace(
  input: unknown,
): TaskWorldCandidateWorkspaceReceipt {
  const request = TaskWorldCandidateWorkspaceRequestSchema.parse(input)
  const scope = createTaskWorldCandidateScope(request.selection)
  if (scope.content_digest !== request.expected_scope_digest)
    throw new TaskWorldCandidateWorkspaceError("scope_mismatch")
  const draft = createTaskWorldDraft(request.selection.draft)
  if (
    draft.agent.base_commit !== scope.base_commit ||
    draft.agent.base_tree_oid !== scope.base_tree_oid ||
    draft.agent.content_digest !== scope.agent_draft_digest
  )
    throw new TaskWorldCandidateWorkspaceError("scope_mismatch")
  const session = createInventoryGitReadSession()
  const requestedRepo = canonicalizeGitRepositoryPath(request.selection.draft.repository_path)
  const sourceRoot = canonicalizeGitRepositoryPath(readGitTopLevel(requestedRepo, session))
  const output = validateOutputPath(request.output_directory, sourceRoot)
  const git = findTrustedGitExecutable()
  if (git === undefined) throw new TaskWorldCandidateWorkspaceError("git_unavailable")

  let created = false
  try {
    createTaskWorldDirectory(output)
    created = true
    const blobs = readVerifiedTaskWorldBaseBlobs(
      sourceRoot,
      scope.files.map((file) => ({ ...file, oid: file.blob_oid, size: file.size_bytes })),
      session,
    )
    for (const { file, bytes } of blobs) {
      const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
      if (sha256 !== file.sha256) throw new TaskWorldCandidateWorkspaceError("scope_mismatch")
      writeTaskWorldBaseFile(output, file.path, bytes, file.mode)
    }
    if (existsSync(join(output, ".git")))
      throw new TaskWorldCandidateWorkspaceError("unsupported_tree_entry")
    const derivedTree = createTaskWorldRepository(
      git,
      output,
      scope.base_tree_oid,
      (repository, indexedTree) => {
        verifyTaskWorldIndexedBlobs(repository, scope.files)
        if (repository.headTree() !== indexedTree)
          throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
        verifyTaskWorldReferenceIsolation(repository, draft.review.reference_fix_commit)
      },
    )
    const observed = scanTaskWorldWorkspace(output)
    const selected = scope.files.map(({ path, mode, sha256, size_bytes }) => ({
      path,
      mode,
      sha256,
      size_bytes,
    }))
    if (canonicalJson(observed.files) !== canonicalJson(selected))
      throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
    return sealTaskWorldCandidateWorkspaceReceipt({
      schema: "goppi.task_world_candidate_workspace_receipt.v1",
      workspace_path: output,
      source_base_commit: scope.base_commit,
      source_base_tree_oid: scope.base_tree_oid,
      scope_digest: scope.content_digest,
      exposure_digest: scope.exposure_digest,
      derived_tree_oid: derivedTree,
      file_count: scope.files.length,
      byte_count: scope.candidate_byte_count,
      workspace_type: "selected_base_tree",
      reference_fix_object: "absent",
      source_remote: "none",
      content_review: "required",
      answer_leakage_review: "not_performed",
      host_filesystem_scope: "not_assessed",
      candidate_access: "not_authorized",
      agent_execution: "not_started",
    })
  } catch (cause) {
    if (!created && hasErrorCode(cause, "EEXIST"))
      throw new TaskWorldCandidateWorkspaceError("output_invalid")
    if (cause instanceof TaskWorldCandidateWorkspaceError)
      throw new TaskWorldCandidateWorkspaceError(cause.code, created ? output : undefined)
    if (cause instanceof TaskWorldMaterializeError)
      throw new TaskWorldCandidateWorkspaceError(cause.code, created ? output : undefined)
    if (cause instanceof TaskWorldWorkspaceReadError)
      throw new TaskWorldCandidateWorkspaceError(
        cause.code === "resource_limit" ? "resource_limit" : "tree_mismatch",
        created ? output : undefined,
      )
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    )
      throw new TaskWorldCandidateWorkspaceError("resource_limit", created ? output : undefined)
    throw new TaskWorldCandidateWorkspaceError(
      "materialization_failed",
      created ? output : undefined,
    )
  }
}

export function verifyTaskWorldIndexedBlobs(
  repository: TaskWorldWorkspaceGit,
  files: readonly Readonly<{ path: string; mode: string; blob_oid: string }>[],
): void {
  const entries = repository
    .indexEntries()
    .split("\0")
    .filter((entry) => entry.length > 0)
  const indexed = entries.map((entry) => {
    const match = /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([^\0]+)$/u.exec(entry)
    if (match === null) throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
    return { path: match[3], mode: match[1], blob_oid: match[2] }
  })
  const expected = files.map(({ path, mode, blob_oid }) => ({ path, mode, blob_oid }))
  if (canonicalJson(indexed) !== canonicalJson(expected))
    throw new TaskWorldCandidateWorkspaceError("tree_mismatch")
}

function hasErrorCode(value: unknown, code: string): boolean {
  return typeof value === "object" && value !== null && Reflect.get(value, "code") === code
}
