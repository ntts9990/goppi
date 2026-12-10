import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "../../contracts/relative-project-path.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "../../contracts/task-world-path.js"
import { GitHistoryImportError, GitHistoryImportErrorCode } from "../../evalset/git-read-process.js"
import { TaskWorldDraftRequestSchema } from "./draft.js"
import { inspectTaskWorldExposure } from "./materialize.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const ScopeFileSchema = z
  .object({
    path: RelativeProjectPathSchema,
    mode: z.enum(["100644", "100755"]),
    blob_oid: GitOid,
    sha256: Digest,
    size_bytes: z
      .number()
      .int()
      .min(0)
      .max(8 * 1024 * 1024),
  })
  .strict()

export const TaskWorldCandidateScopeRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_candidate_scope_request.v1"),
    draft: TaskWorldDraftRequestSchema,
    include: z.array(z.string().min(1).max(513)).min(1).max(32),
  })
  .strict()
  .readonly()

export const TaskWorldCandidateScopeSchema = z
  .object({
    schema: z.literal("goppi.task_world_candidate_scope.v1"),
    base_commit: GitOid,
    base_tree_oid: GitOid,
    agent_draft_digest: Digest,
    exposure_digest: Digest,
    selectors: z.array(z.string().min(1).max(513)).min(1).max(32),
    files: z.array(ScopeFileSchema).min(1).max(5_000),
    blocked_paths: z.array(z.string().min(1).max(512)).max(5_000),
    exposure_file_count: z.number().int().min(1).max(5_000),
    candidate_file_count: z.number().int().min(1).max(5_000),
    candidate_byte_count: z
      .number()
      .int()
      .min(0)
      .max(64 * 1024 * 1024),
    excluded_file_count: z.number().int().min(0).max(5_000),
    audience: z.literal("operator_only"),
    review_status: z.literal("human_content_review_required"),
    answer_leakage_review: z.literal("not_performed"),
    host_filesystem_scope: z.literal("not_assessed"),
    content_digest: Digest,
  })
  .strict()
  .readonly()

export type TaskWorldCandidateScope = z.infer<typeof TaskWorldCandidateScopeSchema>

export type TaskWorldCandidateScopeErrorCode =
  | "selector_invalid"
  | "selector_missing"
  | "held_selection"
  | "scope_empty"
  | "scope_invalid"
  | "scope_source_failed"
  | "resource_limit"

export class TaskWorldCandidateScopeError extends Error {
  readonly code: TaskWorldCandidateScopeErrorCode

  constructor(code: TaskWorldCandidateScopeErrorCode) {
    super(code)
    this.name = "TaskWorldCandidateScopeError"
    this.code = code
  }
}

/** Selects exact base blobs, but never calls their content safe or reviewer-approved. */
export function createTaskWorldCandidateScope(input: unknown): TaskWorldCandidateScope {
  const request = TaskWorldCandidateScopeRequestSchema.parse(input)
  const selectors = [...new Set(request.include)].sort(compareText)
  for (const selector of selectors) {
    const path = selector.endsWith("/") ? selector.slice(0, -1) : selector
    if (!isSupportedTaskWorldPath(path)) throw new TaskWorldCandidateScopeError("selector_invalid")
    if (isHeldTaskWorldPath(path)) throw new TaskWorldCandidateScopeError("held_selection")
  }
  let exposure: ReturnType<typeof inspectTaskWorldExposure>
  try {
    exposure = inspectTaskWorldExposure(request.draft)
  } catch (cause) {
    if (cause instanceof GitHistoryImportError)
      throw new TaskWorldCandidateScopeError(
        cause.code === GitHistoryImportErrorCode.resource_limit
          ? "resource_limit"
          : "scope_source_failed",
      )
    throw cause
  }
  const matched = new Map<string, (typeof exposure.files)[number]>()
  for (const selector of selectors) {
    const isDirectory = selector.endsWith("/")
    const selected = exposure.files.filter((file) =>
      isDirectory ? file.path.startsWith(selector) : file.path === selector,
    )
    if (selected.length === 0) throw new TaskWorldCandidateScopeError("selector_missing")
    for (const file of selected) matched.set(file.path, file)
  }
  const files = [...matched.values()]
    .filter((file) => !isHeldTaskWorldPath(file.path))
    .sort((left, right) => compareText(left.path, right.path))
  if (files.length === 0) throw new TaskWorldCandidateScopeError("scope_empty")
  const blockedPaths = [...matched.keys()]
    .filter((path) => isHeldTaskWorldPath(path))
    .sort(compareText)
  const payload = {
    schema: "goppi.task_world_candidate_scope.v1" as const,
    base_commit: exposure.base_commit,
    base_tree_oid: exposure.base_tree_oid,
    agent_draft_digest: exposure.agent_draft_digest,
    exposure_digest: exposure.content_digest,
    selectors,
    files,
    blocked_paths: blockedPaths,
    exposure_file_count: exposure.file_count,
    candidate_file_count: files.length,
    candidate_byte_count: files.reduce((sum, file) => sum + file.size_bytes, 0),
    excluded_file_count: exposure.file_count - files.length,
    audience: "operator_only" as const,
    review_status: "human_content_review_required" as const,
    answer_leakage_review: "not_performed" as const,
    host_filesystem_scope: "not_assessed" as const,
  }
  return verifyTaskWorldCandidateScope({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-candidate-scope:v1",
      canonicalJson(payload),
    ]),
  })
}

export function verifyTaskWorldCandidateScope(input: unknown): TaskWorldCandidateScope {
  const scope = TaskWorldCandidateScopeSchema.parse(input)
  if (
    scope.candidate_file_count !== scope.files.length ||
    scope.candidate_byte_count !== scope.files.reduce((sum, file) => sum + file.size_bytes, 0) ||
    scope.excluded_file_count !== scope.exposure_file_count - scope.files.length ||
    scope.blocked_paths.length > scope.excluded_file_count ||
    !strictlySorted(scope.selectors) ||
    !strictlySorted(scope.files.map((file) => file.path)) ||
    !strictlySortedOrEmpty(scope.blocked_paths) ||
    scope.selectors.some(
      (selector) =>
        !validSelector(selector) ||
        (!scope.files.some((file) => matches(selector, file.path)) &&
          !scope.blocked_paths.some((path) => matches(selector, path))),
    ) ||
    scope.files.some(
      (file) =>
        !isSupportedTaskWorldPath(file.path) ||
        isHeldTaskWorldPath(file.path) ||
        !scope.selectors.some((selector) => matches(selector, file.path)),
    ) ||
    scope.blocked_paths.some(
      (path) =>
        !isSupportedTaskWorldPath(path) ||
        !isHeldTaskWorldPath(path) ||
        !scope.selectors.some((selector) => matches(selector, path)),
    )
  )
    throw new TaskWorldCandidateScopeError("scope_invalid")
  const { content_digest: actual, ...payload } = scope
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-candidate-scope:v1",
    canonicalJson(payload),
  ])
  if (actual !== expected) throw new TaskWorldCandidateScopeError("scope_invalid")
  return scope
}

function strictlySorted(values: readonly string[]): boolean {
  if (values.length === 0) return false
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1]
    const current = values[index]
    if (previous === undefined || current === undefined || previous >= current) return false
  }
  return true
}

function strictlySortedOrEmpty(values: readonly string[]): boolean {
  return values.length === 0 || strictlySorted(values)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function validSelector(selector: string): boolean {
  const path = selector.endsWith("/") ? selector.slice(0, -1) : selector
  return isSupportedTaskWorldPath(path) && !isHeldTaskWorldPath(path)
}

function matches(selector: string, path: string): boolean {
  return selector.endsWith("/") ? path.startsWith(selector) : path === selector
}
