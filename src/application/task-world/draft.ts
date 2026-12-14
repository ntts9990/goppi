import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "../../contracts/relative-project-path.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "../../contracts/task-world-path.js"
import { readGitCommitMetadata, readGitTopLevel } from "../../evalset/git-object-reader.js"
import {
  executeReadOnlyGitProcess,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type InventoryGitReadSession,
} from "../../evalset/git-read-process.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
} from "../../evalset/git-read-runtime.js"

const CommitIdSchema = z.string().regex(/^(?:[a-f0-9]{7,64})$/u)
const MAX_RELEVANT_FILES = 8
const MAX_CANDIDATE_FILES = 64
const MAX_TEXT_FILE_BYTES = 64 * 1024
const MAX_SOURCE_ROOTS = 16
const MAX_SOURCE_ROOT_LENGTH = 256
const DEFAULT_SOURCE_ROOTS = ["src"] as const
const SOURCE_FILE_PATTERN = /\.(?:c|cc|cpp|go|java|js|jsx|mjs|py|rs|ts|tsx)$/u
const ENTRY_POINT_PATTERN = /(?:^|\/)(?:service|command|index)\.[^/]+$/u
const SEARCH_STOP_WORDS = new Set([
  "after",
  "and",
  "before",
  "but",
  "does",
  "for",
  "from",
  "have",
  "into",
  "not",
  "run",
  "should",
  "that",
  "the",
  "then",
  "this",
  "those",
  "when",
  "with",
  "without",
])

/**
 * One operator-chosen directory to search, relative to the repository top level. A single trailing
 * `/` is dropped; the repository itself (`.`), parent or absolute paths, `.git`, non-ASCII names
 * and recognized held names (tests, fixtures, verifiers, hidden, private, dot-prefixed) are refused.
 */
const TaskWorldSourceRootSchema = z
  .string()
  .min(1)
  .max(MAX_SOURCE_ROOT_LENGTH)
  .transform((value) => (value.endsWith("/") ? value.slice(0, -1) : value))
  .pipe(
    RelativeProjectPathSchema.refine(
      (value) => isSupportedTaskWorldPath(value) && !isHeldTaskWorldPath(value),
      "source root must not name held material",
    ),
  )

/** The searched directories, deduplicated and sorted so equal choices bind one digest. */
export const TaskWorldSourceRootsSchema = z
  .array(TaskWorldSourceRootSchema)
  .min(1)
  .max(MAX_SOURCE_ROOTS)
  .transform((roots) => [...new Set(roots)].sort(compareText))

export const TaskWorldDraftRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_draft_request.v1"),
    repository_path: z.string().trim().min(1),
    fix_commit: CommitIdSchema,
    problem: z.string().trim().min(1).max(4_000),
    action: z.string().trim().min(1).max(1_000),
    expected: z.string().trim().min(1).max(2_000),
    source_roots: TaskWorldSourceRootsSchema.optional(),
  })
  .strict()
  .readonly()

export type TaskWorldDraftRequest = z.infer<typeof TaskWorldDraftRequestSchema>

export type TaskWorldDraftErrorCode =
  | "git_read_failed"
  | "resource_limit"
  | "unsupported_commit_topology"
  | "unsupported_tree_entry"

export class TaskWorldDraftError extends Error {
  readonly code: TaskWorldDraftErrorCode

  constructor(code: TaskWorldDraftErrorCode, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldDraftError"
    this.code = code
  }
}

export type RelevantFile = Readonly<{
  path: string
  blob_oid: string
  sha256: string
  size_bytes: number
  matched_terms: readonly string[]
  matching_lines: readonly number[]
  evidence: "observed_base_blob"
}>

export type AgentTaskWorldDraft = Readonly<{
  schema: "goppi.task_world_agent_draft.v1"
  base_commit: string
  base_tree_oid: string
  problem: string
  action: string
  expected: string
  relevant_files: readonly RelevantFile[]
  relevance_status:
    | "inferred_matches"
    | "no_matches"
    | "incomplete_search"
    | "unsupported_source_layout"
  search_scope: Readonly<{
    profile: "src_only_excluding_tests_and_verifiers" | "source_roots_excluding_tests_and_verifiers"
    /** Present only when the request named source roots. */
    source_roots?: readonly string[]
    eligible_files: number
    inspected_files: number
    skipped_large_files: number
    skipped_unreadable_files: number
    skipped_unsafe_paths: number
    complete: boolean
  }>
  status: "draft_not_approved"
  reference_isolation: "not_established"
  content_digest: string
}>

export type ModelProbeDraft = Readonly<{
  schema: "goppi.model_probe_draft.v1"
  agent_draft_digest: string
  status: "inferred_hypothesis" | "insufficient_context"
  action: string
  predicted_change: string
  inferred_mediator_paths: readonly string[]
  falsifier: string
  authority: "none"
  content_digest: string
}>

export type AcceptanceCandidateDraft = Readonly<{
  schema: "goppi.acceptance_candidate_draft.v1"
  agent_draft_digest: string
  given: string
  when: string
  expected_observation: string
  executable_test: "not_authored"
  review_status: "pending_independent_review"
  authority: "none"
  content_digest: string
}>

export type TaskWorldReviewDraft = Readonly<{
  schema: "goppi.task_world_review_draft.v1"
  base_commit: string
  reference_fix_commit: string
  agent_draft_digest: string
  model_probe: ModelProbeDraft
  acceptance_candidate: AcceptanceCandidateDraft
  calibration: "not_run"
  agent_patch: "not_run"
  content_digest: string
}>

export function createTaskWorldDraft(input: unknown): Readonly<{
  agent: AgentTaskWorldDraft
  review: TaskWorldReviewDraft
}> {
  const request = TaskWorldDraftRequestSchema.parse(input)
  try {
    const session = createInventoryGitReadSession()
    const repositoryPath = canonicalizeGitRepositoryPath(request.repository_path)
    const topLevel = canonicalizeGitRepositoryPath(readGitTopLevel(repositoryPath, session))
    const fixCommit = resolveCommit(topLevel, request.fix_commit, session)
    const metadata = readGitCommitMetadata(topLevel, fixCommit, session)
    if (metadata.parentCommitIds.length !== 1) {
      throw new TaskWorldDraftError("unsupported_commit_topology")
    }
    const baseCommit = metadata.parentCommitIds[0]
    if (baseCommit === undefined) throw new TaskWorldDraftError("unsupported_commit_topology")
    const baseTreeOid = readLine(
      executeReadOnlyGitProcess(topLevel, ["rev-parse", `${baseCommit}^{tree}`], session),
    )
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseTreeOid)) {
      throw new TaskWorldDraftError("git_read_failed")
    }
    const selection = readRelevantFiles(topLevel, baseCommit, request, session)
    const files = selection.files
    const agentWithoutDigest = {
      schema: "goppi.task_world_agent_draft.v1" as const,
      base_commit: baseCommit,
      base_tree_oid: baseTreeOid,
      problem: request.problem,
      action: request.action,
      expected: request.expected,
      relevant_files: files,
      relevance_status:
        files.length > 0
          ? ("inferred_matches" as const)
          : selection.searchScope.eligible_files === 0
            ? ("unsupported_source_layout" as const)
            : selection.searchScope.complete
              ? ("no_matches" as const)
              : ("incomplete_search" as const),
      search_scope: selection.searchScope,
      status: "draft_not_approved" as const,
      reference_isolation: "not_established" as const,
    }
    const agent = {
      ...agentWithoutDigest,
      content_digest: digest("goppi:task-world-agent-draft:v1", agentWithoutDigest),
    }
    const mediatorPaths = files.map((file) => file.path)
    const probeWithoutDigest = {
      schema: "goppi.model_probe_draft.v1" as const,
      agent_draft_digest: agent.content_digest,
      status:
        mediatorPaths.length === 0
          ? ("insufficient_context" as const)
          : ("inferred_hypothesis" as const),
      action: request.action,
      predicted_change: request.expected,
      inferred_mediator_paths: mediatorPaths,
      falsifier:
        mediatorPaths.length === 0
          ? "No base-tree source path matched the task terms; an operator must supply a testable model hypothesis."
          : "A valid fix can satisfy the expected behavior without changing or depending on any inferred mediator path.",
      authority: "none" as const,
    }
    const modelProbe = {
      ...probeWithoutDigest,
      content_digest: digest("goppi:model-probe-draft:v1", probeWithoutDigest),
    }
    const acceptanceWithoutDigest = {
      schema: "goppi.acceptance_candidate_draft.v1" as const,
      agent_draft_digest: agent.content_digest,
      given: `Repository at base commit ${baseCommit}`,
      when: request.action,
      expected_observation: request.expected,
      executable_test: "not_authored" as const,
      review_status: "pending_independent_review" as const,
      authority: "none" as const,
    }
    const acceptanceCandidate = {
      ...acceptanceWithoutDigest,
      content_digest: digest("goppi:acceptance-candidate-draft:v1", acceptanceWithoutDigest),
    }
    const reviewWithoutDigest = {
      schema: "goppi.task_world_review_draft.v1" as const,
      base_commit: baseCommit,
      reference_fix_commit: fixCommit,
      agent_draft_digest: agent.content_digest,
      model_probe: modelProbe,
      acceptance_candidate: acceptanceCandidate,
      calibration: "not_run" as const,
      agent_patch: "not_run" as const,
    }
    return {
      agent,
      review: {
        ...reviewWithoutDigest,
        content_digest: digest("goppi:task-world-review-draft:v1", reviewWithoutDigest),
      },
    }
  } catch (cause) {
    if (cause instanceof TaskWorldDraftError) throw cause
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    ) {
      throw new TaskWorldDraftError("resource_limit", cause)
    }
    throw new TaskWorldDraftError("git_read_failed", cause)
  }
}

function resolveCommit(
  repositoryPath: string,
  abbreviatedId: string,
  session: InventoryGitReadSession,
): string {
  const resolved = readLine(
    executeReadOnlyGitProcess(
      repositoryPath,
      ["rev-parse", "--verify", "--end-of-options", `${abbreviatedId}^{commit}`],
      session,
    ),
  )
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(resolved)) {
    throw new TaskWorldDraftError("git_read_failed")
  }
  return resolved
}

function readRelevantFiles(
  repositoryPath: string,
  baseCommit: string,
  request: TaskWorldDraftRequest,
  session: InventoryGitReadSession,
): Readonly<{
  files: readonly RelevantFile[]
  searchScope: AgentTaskWorldDraft["search_scope"]
}> {
  const tree = executeReadOnlyGitProcess(
    repositoryPath,
    ["ls-tree", "-r", "-z", "--full-tree", "--long", baseCommit],
    session,
  )
  const terms = tokenize(`${request.problem} ${request.action} ${request.expected}`)
  const sourceRoots = request.source_roots
  const regularBlobs = tree
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(parseTreeEntry)
    .filter(
      (entry) => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"),
    )
  const sourceEntries = regularBlobs.filter((entry) =>
    isCandidateContextSourcePath(entry.path, sourceRoots),
  )
  let skippedUnsafePaths = 0
  const eligible = sourceEntries.flatMap((entry) => {
    const path = RelativeProjectPathSchema.safeParse(entry.path)
    if (path.success) return [{ ...entry, path: path.data }]
    skippedUnsafePaths += 1
    return []
  })
  const inspectable = eligible.filter((entry) => entry.size <= MAX_TEXT_FILE_BYTES)
  const ranked = inspectable
    .map((entry) => ({
      ...entry,
      matchedTerms: terms.filter((term) => entry.path.toLowerCase().includes(term)),
      pathScore:
        terms.filter((term) => entry.path.toLowerCase().includes(term)).length +
        (ENTRY_POINT_PATTERN.test(entry.path) ? 3 : 0),
    }))
    .sort((left, right) => right.pathScore - left.pathScore || compareText(left.path, right.path))
  const prioritized = [
    ...ranked.filter((entry) => entry.matchedTerms.length > 0).slice(0, 48),
    ...ranked.filter((entry) => entry.matchedTerms.length === 0).slice(0, 16),
  ]
  const chosenPaths = new Set(prioritized.map((entry) => entry.path))
  const candidates = [
    ...prioritized,
    ...ranked.filter((entry) => !chosenPaths.has(entry.path)),
  ].slice(0, MAX_CANDIDATE_FILES)
  let skippedUnreadableFiles = 0
  const observed = candidates.flatMap((entry) => {
    let content: string
    try {
      content = executeReadOnlyGitProcess(
        repositoryPath,
        ["show", `${baseCommit}:${entry.path}`],
        session,
      )
    } catch (cause) {
      if (
        cause instanceof GitHistoryImportError &&
        cause.code === GitHistoryImportErrorCode.resource_limit
      ) {
        throw cause
      }
      skippedUnreadableFiles += 1
      return []
    }
    const sizeBytes = Buffer.byteLength(content, "utf8")
    if (sizeBytes !== entry.size) throw new TaskWorldDraftError("git_read_failed")
    const lines = content.split("\n")
    const contentTerms = terms.filter((term) => content.toLowerCase().includes(term))
    const matchingLines = lines
      .flatMap((line, index) => {
        if (/^\s*(?:import|export\s+type)\b/u.test(line)) return []
        const score = contentTerms.filter((term) => line.toLowerCase().includes(term)).length
        return score === 0 ? [] : [{ line: index + 1, score }]
      })
      .sort((left, right) => right.score - left.score || left.line - right.line)
      .slice(0, 3)
      .map(({ line }) => line)
    return [
      {
        path: entry.path,
        blob_oid: entry.oid,
        sha256: `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`,
        size_bytes: sizeBytes,
        matched_terms: [...new Set([...entry.matchedTerms, ...contentTerms])],
        matching_lines: matchingLines,
        evidence: "observed_base_blob" as const,
        relevanceScore:
          entry.matchedTerms.length * 3 +
          contentTerms.length +
          (ENTRY_POINT_PATTERN.test(entry.path) ? 1 : 0),
      },
    ]
  })
  const files = observed
    .filter((file) => file.matched_terms.length > 0)
    .sort(
      (left, right) =>
        right.relevanceScore - left.relevanceScore || compareText(left.path, right.path),
    )
    .slice(0, MAX_RELEVANT_FILES)
    .map(({ relevanceScore: _score, ...file }) => file)
  return {
    files,
    searchScope: {
      ...(sourceRoots === undefined
        ? { profile: "src_only_excluding_tests_and_verifiers" as const }
        : {
            profile: "source_roots_excluding_tests_and_verifiers" as const,
            source_roots: sourceRoots,
          }),
      eligible_files: eligible.length,
      inspected_files: candidates.length,
      skipped_large_files: eligible.length - inspectable.length,
      skipped_unreadable_files: skippedUnreadableFiles,
      skipped_unsafe_paths: skippedUnsafePaths,
      complete:
        eligible.length > 0 &&
        eligible.length === candidates.length &&
        skippedUnreadableFiles === 0 &&
        skippedUnsafePaths === 0,
    },
  }
}

/**
 * The first coding profile may cite source files under the searched roots (`src/` unless the
 * request names others), never held test or verifier paths.
 */
export function isCandidateContextSourcePath(
  path: string,
  sourceRoots: readonly string[] = DEFAULT_SOURCE_ROOTS,
): boolean {
  return (
    sourceRoots.some((root) => path.startsWith(`${root}/`)) &&
    SOURCE_FILE_PATTERN.test(path) &&
    !isHeldTaskWorldPath(path)
  )
}

export function parseTreeEntry(
  entry: string,
): Readonly<{ mode: string; type: "blob" | "commit"; oid: string; size: number; path: string }> {
  const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}|[a-f0-9]{64}) +(-|[0-9]+)\t(.+)$/su.exec(
    entry,
  )
  if (match === null) throw new TaskWorldDraftError("unsupported_tree_entry")
  const [, mode, type, oid, rawSize, rawPath] = match
  const size = rawSize === "-" ? 0 : Number(rawSize)
  if (
    mode === undefined ||
    (type !== "blob" && type !== "commit") ||
    oid === undefined ||
    !Number.isSafeInteger(size) ||
    (type === "blob" && rawSize === "-") ||
    rawPath === undefined ||
    rawPath.length === 0
  ) {
    throw new TaskWorldDraftError("unsupported_tree_entry")
  }
  return { mode, type, oid, size, path: rawPath }
}

function tokenize(value: string): readonly string[] {
  const terms = value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  return [...new Set(terms.filter((term) => !SEARCH_STOP_WORDS.has(term)))]
}

function readLine(output: string): string {
  if (!output.endsWith("\n")) throw new TaskWorldDraftError("git_read_failed")
  return output.slice(0, -1)
}

function digest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(value)])
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
