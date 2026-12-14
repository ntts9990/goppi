import { createHash } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { isSupportedTaskWorldPath } from "../../contracts/task-world-path.js"
import { findTrustedGitExecutable } from "../../evalset/git-executable.js"
import {
  executeReadOnlyGitProcess,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type ResourceLimitExceeded,
  readGitBlobBatch,
} from "../../evalset/git-read-process.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import { runWorkspaceGit } from "../../runtime/task-world-git-process.js"
import {
  createTaskWorldDirectory,
  createTaskWorldGitStaging,
  discardTaskWorldGitStaging,
  publishTaskWorldGitStaging,
  writeTaskWorldBaseFile,
} from "../../runtime/task-world-workspace-writer.js"
import { createTaskWorldDraft, parseTreeEntry, TaskWorldDraftRequestSchema } from "./draft.js"
import {
  type TaskWorldWorkspaceGit,
  taskWorldObjectFormat,
  taskWorldWorkspaceGit,
} from "./workspace-git.js"

const MAX_FILE_COUNT = 5_000
const MAX_BLOB_BYTES = 8 * 1024 * 1024
const MAX_TREE_BYTES = 64 * 1024 * 1024

export const TaskWorldMaterializeRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_materialize_request.v1"),
    draft: TaskWorldDraftRequestSchema,
    output_directory: z.string().trim().min(1),
  })
  .strict()
  .readonly()

export type TaskWorldMaterializeErrorCode =
  | "output_invalid"
  | "unsupported_tree_entry"
  | "resource_limit"
  | "blob_read_failed"
  | "tree_mismatch"
  | "reference_object_present"
  | "git_unavailable"
  | "materialization_failed"

export class TaskWorldMaterializeError extends Error {
  readonly code: TaskWorldMaterializeErrorCode
  readonly partialOutputDirectory: string | undefined
  /** The tree limit a `resource_limit` stopped at; a Git read limit stays on the cause. */
  readonly limit: ResourceLimitExceeded | undefined

  constructor(
    code: TaskWorldMaterializeErrorCode,
    partialOutputDirectory?: string,
    cause?: unknown,
    limit?: ResourceLimitExceeded,
  ) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldMaterializeError"
    this.code = code
    this.partialOutputDirectory = partialOutputDirectory
    this.limit = limit
  }
}

export type TaskWorldWorkspaceReceipt = Readonly<{
  schema: "goppi.task_world_workspace_receipt.v1"
  workspace_path: string
  base_commit: string
  base_tree_oid: string
  file_count: number
  byte_count: number
  agent_draft_digest: string
  reference_fix_object: "absent"
  source_remote: "none"
  answer_leakage_review: "not_performed"
  filesystem_isolation: "not_established"
  context_delivery: "not_attempted"
  content_digest: string
}>

export type TaskWorldExposureReceipt = Readonly<{
  schema: "goppi.task_world_exposure.v1"
  base_commit: string
  base_tree_oid: string
  agent_draft_digest: string
  files: readonly Readonly<{
    path: string
    mode: "100644" | "100755"
    blob_oid: string
    sha256: string
    size_bytes: number
  }>[]
  file_count: number
  byte_count: number
  review_status: "human_content_review_required"
  answer_leakage_review: "not_performed"
  host_filesystem_scope: "not_assessed"
  content_digest: string
}>

/** Lists every base blob for operator review without granting candidate clearance. */
export function inspectTaskWorldExposure(input: unknown): TaskWorldExposureReceipt {
  const request = TaskWorldDraftRequestSchema.parse(input)
  const draft = createTaskWorldDraft(request)
  const session = createInventoryGitReadSession()
  const requestedRepo = canonicalizeGitRepositoryPath(request.repository_path)
  const sourceRoot = canonicalizeGitRepositoryPath(readGitTopLevel(requestedRepo, session))
  const tree = readSupportedTaskWorldTree(sourceRoot, draft.agent.base_commit, session)
  const files = readVerifiedTaskWorldBaseBlobs(sourceRoot, tree.files, session).map(
    ({ file, bytes }) => ({
      path: file.path,
      mode: file.mode,
      blob_oid: file.oid,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size_bytes: file.size,
    }),
  )
  const withoutDigest = {
    schema: "goppi.task_world_exposure.v1" as const,
    base_commit: draft.agent.base_commit,
    base_tree_oid: draft.agent.base_tree_oid,
    agent_draft_digest: draft.agent.content_digest,
    files,
    file_count: files.length,
    byte_count: tree.byteCount,
    review_status: "human_content_review_required" as const,
    answer_leakage_review: "not_performed" as const,
    host_filesystem_scope: "not_assessed" as const,
  }
  return {
    ...withoutDigest,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-exposure:v1",
      canonicalJson(withoutDigest),
    ]),
  }
}

/** Materializes only regular base-tree blobs; no source Git config or history is copied. */
export function materializeTaskWorld(input: unknown): TaskWorldWorkspaceReceipt {
  const request = TaskWorldMaterializeRequestSchema.parse(input)
  const draft = createTaskWorldDraft(request.draft)
  const session = createInventoryGitReadSession()
  const requestedRepo = canonicalizeGitRepositoryPath(request.draft.repository_path)
  const sourceRoot = canonicalizeGitRepositoryPath(readGitTopLevel(requestedRepo, session))
  const output = validateOutputPath(request.output_directory, sourceRoot)
  const tree = readSupportedTaskWorldTree(sourceRoot, draft.agent.base_commit, session)
  const git = findTrustedGitExecutable()
  if (git === undefined) throw new TaskWorldMaterializeError("git_unavailable")

  let created = false
  try {
    createTaskWorldDirectory(output)
    created = true
    for (const { file, bytes } of readVerifiedTaskWorldBaseBlobs(sourceRoot, tree.files, session))
      writeTaskWorldBaseFile(output, file.path, bytes, file.mode)
    if (existsSync(join(output, ".git"))) {
      throw new TaskWorldMaterializeError("unsupported_tree_entry")
    }
    createTaskWorldRepository(git, output, draft.agent.base_tree_oid, (repository) => {
      if (repository.headTree() !== draft.agent.base_tree_oid)
        throw new TaskWorldMaterializeError("tree_mismatch")
      verifyTaskWorldReferenceIsolation(repository, draft.review.reference_fix_commit)
    })
    const withoutDigest = {
      schema: "goppi.task_world_workspace_receipt.v1" as const,
      workspace_path: output,
      base_commit: draft.agent.base_commit,
      base_tree_oid: draft.agent.base_tree_oid,
      file_count: tree.files.length,
      byte_count: tree.byteCount,
      agent_draft_digest: draft.agent.content_digest,
      reference_fix_object: "absent" as const,
      source_remote: "none" as const,
      answer_leakage_review: "not_performed" as const,
      filesystem_isolation: "not_established" as const,
      context_delivery: "not_attempted" as const,
    }
    return {
      ...withoutDigest,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:task-world-workspace-receipt:v1",
        canonicalJson(withoutDigest),
      ]),
    }
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      Reflect.get(cause, "code") === "EEXIST" &&
      !created
    ) {
      throw new TaskWorldMaterializeError("output_invalid", undefined, cause)
    }
    if (cause instanceof TaskWorldMaterializeError) {
      throw new TaskWorldMaterializeError(cause.code, created ? output : undefined, cause)
    }
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    ) {
      throw new TaskWorldMaterializeError("resource_limit", created ? output : undefined, cause)
    }
    throw new TaskWorldMaterializeError(
      "materialization_failed",
      created ? output : undefined,
      cause,
    )
  }
}

export function validateOutputPath(input: string, sourceRoot: string): string {
  if (!isAbsolute(input)) throw new TaskWorldMaterializeError("output_invalid")
  const normalized = resolve(input)
  if (input !== normalized) throw new TaskWorldMaterializeError("output_invalid")
  try {
    const parent = realpathSync(dirname(normalized))
    const output = join(parent, basename(normalized))
    if (output === sourceRoot || output.startsWith(`${sourceRoot}${sep}`)) {
      throw new TaskWorldMaterializeError("output_invalid")
    }
    return output
  } catch (cause) {
    if (cause instanceof TaskWorldMaterializeError) throw cause
    throw new TaskWorldMaterializeError("output_invalid", undefined, cause)
  }
}

export type TreeFile = Readonly<{
  mode: "100644" | "100755"
  oid: string
  size: number
  path: string
}>

export function readSupportedTaskWorldTree(
  sourceRoot: string,
  baseCommit: string,
  session: ReturnType<typeof createInventoryGitReadSession>,
): Readonly<{ files: readonly TreeFile[]; byteCount: number }> {
  return parseSupportedTree(
    executeReadOnlyGitProcess(
      sourceRoot,
      ["ls-tree", "-r", "-z", "--full-tree", "--long", baseCommit],
      session,
    ),
  )
}

function parseSupportedTree(
  output: string,
): Readonly<{ files: readonly TreeFile[]; byteCount: number }> {
  const entries = output.split("\0").filter((entry) => entry.length > 0)
  if (entries.length > MAX_FILE_COUNT) {
    throwTreeLimit("task_world_file_count", entries.length, MAX_FILE_COUNT)
  }
  let byteCount = 0
  const seen = new Set<string>()
  const files = entries.map((entry): TreeFile => {
    const parsed = parseTreeEntry(entry)
    if (
      parsed.type !== "blob" ||
      (parsed.mode !== "100644" && parsed.mode !== "100755") ||
      !isSupportedTaskWorldPath(parsed.path) ||
      seen.has(parsed.path)
    ) {
      throw new TaskWorldMaterializeError("unsupported_tree_entry")
    }
    seen.add(parsed.path)
    if (parsed.size > MAX_BLOB_BYTES)
      throwTreeLimit("task_world_blob_bytes", parsed.size, MAX_BLOB_BYTES)
    byteCount += parsed.size
    if (!Number.isSafeInteger(byteCount) || byteCount > MAX_TREE_BYTES) {
      throwTreeLimit("task_world_tree_bytes", byteCount, MAX_TREE_BYTES)
    }
    return { mode: parsed.mode, oid: parsed.oid, size: parsed.size, path: parsed.path }
  })
  return { files, byteCount }
}

function throwTreeLimit(name: string, value: number, limit: number): never {
  throw new TaskWorldMaterializeError("resource_limit", undefined, undefined, {
    name,
    value,
    limit,
  })
}

function throwBlobReadFailure(): never {
  throw new TaskWorldMaterializeError("blob_read_failed")
}

/**
 * Reads base blobs through one Git process, in the order given, and returns each only after its
 * byte count and recomputed Git object ID match the tree entry that named it.
 */
export function readVerifiedTaskWorldBaseBlobs<
  File extends Readonly<{ oid: string; size: number }>,
>(
  repository: string,
  files: readonly File[],
  session: ReturnType<typeof createInventoryGitReadSession>,
): { file: File; bytes: Buffer }[] {
  let blobs: Buffer[]
  try {
    blobs = readGitBlobBatch(
      repository,
      files.map((file) => file.oid),
      session,
    )
  } catch (cause) {
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    )
      throw cause
    throw new TaskWorldMaterializeError("blob_read_failed", undefined, cause)
  }
  if (blobs.length !== files.length) throwBlobReadFailure()
  return files.map((file, index) => {
    const bytes = blobs[index]
    if (
      bytes === undefined ||
      bytes.byteLength !== file.size ||
      gitBlobOid(bytes, file.oid.length) !== file.oid
    )
      throwBlobReadFailure()
    return { file, bytes }
  })
}

function gitBlobOid(bytes: Buffer, length: number): string {
  const algorithm = length === 64 ? "sha256" : "sha1"
  return createHash(algorithm)
    .update(`blob ${bytes.byteLength}\0`, "utf8")
    .update(bytes)
    .digest("hex")
}

/**
 * Builds the history-free repository of a written workspace in a staging Git directory beside it,
 * checks it there with `verify`, and only then renames it into place as the workspace's `.git`. Git
 * runs only on that directory, which no public path names, so a process that knows the workspace
 * path cannot plant config, hooks or attributes for the add, write-tree and commit to follow, and a
 * `.git` it places in the workspace first makes the publication fail. The base tree's length names
 * the object format, passed for SHA-1 too, and files the ref format, so neither follows a Git's
 * default, which Git 3.0 changes to SHA-256 and reftable. Returns the tree the index records.
 */
export function createTaskWorldRepository(
  git: string,
  output: string,
  baseTreeOid: string,
  verify: (repository: TaskWorldWorkspaceGit, indexedTree: string) => void,
): string {
  const staging = createTaskWorldGitStaging(output)
  try {
    const gitDirectory = join(staging, ".git")
    runWorkspaceGit(git, { gitDirectory, workTree: null }, [
      "-c",
      "init.templateDir=",
      "init",
      "-q",
      `--object-format=${taskWorldObjectFormat(baseTreeOid)}`,
      "--ref-format=files",
    ])
    const repository = { gitDirectory, workTree: output }
    runWorkspaceGit(git, repository, ["add", "-f", "--all", "--", "."])
    const indexedTree = runWorkspaceGit(git, repository, ["write-tree"]).trim()
    // Automatic maintenance may detach and keep writing the staging directory after its rename.
    runWorkspaceGit(git, repository, [
      "-c",
      "maintenance.auto=false",
      "commit",
      "--allow-empty",
      "-qm",
      "base-only task world",
    ])
    verify(
      taskWorldWorkspaceGit(git, repository, {
        config: join(gitDirectory, "config"),
        objects: join(gitDirectory, "objects"),
        objectFormat: taskWorldObjectFormat(baseTreeOid),
      }),
      indexedTree,
    )
    if (!publishTaskWorldGitStaging(output, staging).published)
      throw new TaskWorldMaterializeError("materialization_failed")
    return indexedTree
  } finally {
    discardTaskWorldGitStaging(output, staging)
  }
}

/** Refuses copied source history and external object or remote references. */
export function verifyTaskWorldReferenceIsolation(
  repository: TaskWorldWorkspaceGit,
  referenceFixCommit: string,
): void {
  if (
    repository.configReferencesSource() ||
    repository.borrowsObjects() ||
    repository.hasCommit(referenceFixCommit) ||
    repository.unreachableObjects().length > 0
  )
    throw new TaskWorldMaterializeError("reference_object_present")
}
