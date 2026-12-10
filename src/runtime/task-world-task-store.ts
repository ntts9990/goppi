import { canonicalJson } from "../content-addressing/canonical-json.js"
import { verifyTaskWorldCandidateWorkspaceReceipt } from "../contracts/task-world-candidate-workspace.js"
import {
  createTaskWorldTaskFileManifest,
  type TaskWorldTaskCreated,
  type TaskWorldTaskFileReview,
  TaskWorldTaskIdSchema,
  type TaskWorldTaskIntent,
  verifyTaskWorldTaskCreated,
  verifyTaskWorldTaskFileReview,
  verifyTaskWorldTaskIntent,
} from "../contracts/task-world-task.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import { canonicalProjectRoot, isMissing } from "../project/private-filesystem.js"

const MAX_INTENT_BYTES = 8 * 1024 * 1024
const MAX_CREATED_BYTES = 512 * 1024
const MAX_FILE_REVIEW_BYTES = 16 * 1024

export type TaskWorldTaskIdPage = Readonly<{
  ids: readonly string[]
  next_cursor: string | null
}>

/** Lists one bounded task-ID page without reading private intents or creating project state. */
export async function listTaskWorldTaskIds(
  projectRoot: string,
  options: Readonly<{ limit?: number; cursor?: string }> = {},
): Promise<TaskWorldTaskIdPage> {
  const limit = options.limit ?? 100
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new TypeError("TASK_WORLD_TASK_LIST_LIMIT_INVALID")
  const cursor = options.cursor
  if (cursor !== undefined) TaskWorldTaskIdSchema.parse(cursor)
  const root = await canonicalProjectRoot(projectRoot)
  const namespace = ".goppi/task-world-tasks"
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
  if (observed === undefined) return { ids: [], next_cursor: null }
  return readObservedProjectDirectory(observed, namespace, async (entries) => {
    const page: string[] = []
    let scanned = 0
    for await (const entry of entries) {
      scanned += 1
      if (
        scanned > 100_000 ||
        !entry.isDirectory() ||
        !TaskWorldTaskIdSchema.safeParse(entry.name).success
      )
        throw new TypeError("TASK_WORLD_TASK_NAMESPACE_INVALID")
      if (cursor !== undefined && entry.name <= cursor) continue
      page.push(entry.name)
      if (page.length > limit + 1) {
        page.sort()
        page.pop()
      }
    }
    page.sort()
    const ids = page.slice(0, limit)
    return { ids, next_cursor: page.length > limit ? (ids.at(-1) ?? null) : null }
  })
}

/**
 * Reports whether a task's directory holds any entry without reading, verifying or creating any
 * record, so a corrupt record elsewhere cannot hide an existing task.
 */
export async function hasTaskWorldTaskState(
  projectRoot: string,
  taskIdInput: string,
): Promise<boolean> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const root = await canonicalProjectRoot(projectRoot)
  const relative = `.goppi/task-world-tasks/${taskId}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
  if (observed === undefined) return false
  return readObservedProjectDirectory(observed, relative, async (entries) => {
    for await (const _entry of entries) return true
    return false
  })
}

export type TaskWorldStoredTask = Readonly<{
  intent: TaskWorldTaskIntent
  created: TaskWorldTaskCreated | null
  fileReview: TaskWorldTaskFileReview | null
}>

export type TaskWorldTaskStore = Readonly<{
  inspect(): Promise<TaskWorldStoredTask | null>
  reserveIntent(intent: TaskWorldTaskIntent): Promise<"created" | "existing">
  publishCreated(created: TaskWorldTaskCreated): Promise<"created" | "existing">
  publishFileReview(review: TaskWorldTaskFileReview): Promise<"created" | "existing">
}>

/** Project-local immutable artifacts; this store does not authenticate human identities. */
export async function openTaskWorldTaskStore(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldTaskStore> {
  const root = await canonicalProjectRoot(projectRoot)
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const base = `.goppi/task-world-tasks/${taskId}`
  const intentPath = `${base}/00-intent.json`
  const createdPath = `${base}/10-created.json`
  const fileReviewPath = `${base}/20-file-review.json`

  const inspect = async (): Promise<TaskWorldStoredTask | null> => {
    const intentValue = await readOptionalJson(root, intentPath, MAX_INTENT_BYTES)
    const createdValue = await readOptionalJson(root, createdPath, MAX_CREATED_BYTES)
    const fileReviewValue = await readOptionalJson(root, fileReviewPath, MAX_FILE_REVIEW_BYTES)
    if (intentValue === null) {
      if (createdValue !== null || fileReviewValue !== null)
        throw new TypeError("TASK_WORLD_TASK_ORPHAN_CREATED")
      return null
    }
    const intent = verifyTaskWorldTaskIntent(intentValue)
    if (intent.task_id !== taskId) throw new TypeError("TASK_WORLD_TASK_ID_MISMATCH")
    if (createdValue === null) {
      if (fileReviewValue !== null) throw new TypeError("TASK_WORLD_TASK_ORPHAN_FILE_REVIEW")
      return { intent, created: null, fileReview: null }
    }
    const created = verifyTaskWorldTaskCreated(createdValue)
    verifyTaskWorldCandidateWorkspaceReceipt(created.workspace)
    verifyBinding(intent, created)
    const fileReview =
      fileReviewValue === null ? null : verifyTaskWorldTaskFileReview(fileReviewValue)
    if (fileReview !== null) verifyFileReviewBinding(intent, created, fileReview)
    return { intent, created, fileReview }
  }

  return Object.freeze({
    inspect,
    reserveIntent: async (input) => {
      const intent = verifyTaskWorldTaskIntent(input)
      if (intent.task_id !== taskId) throw new TypeError("TASK_WORLD_TASK_ID_MISMATCH")
      const state = await writeImmutableProjectJson(root, intentPath, intent)
      const stored = await inspect()
      if (stored?.intent.content_digest !== intent.content_digest)
        throw new TypeError("TASK_WORLD_TASK_INTENT_PUBLICATION_INVALID")
      return state
    },
    publishCreated: async (input) => {
      const created = verifyTaskWorldTaskCreated(input)
      verifyTaskWorldCandidateWorkspaceReceipt(created.workspace)
      const stored = await inspect()
      if (stored === null) throw new TypeError("TASK_WORLD_TASK_INTENT_MISSING")
      verifyBinding(stored.intent, created)
      const state = await writeImmutableProjectJson(root, createdPath, created, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (after?.created?.content_digest !== created.content_digest)
        throw new TypeError("TASK_WORLD_TASK_CREATED_PUBLICATION_INVALID")
      return state
    },
    publishFileReview: async (input) => {
      const review = verifyTaskWorldTaskFileReview(input)
      const stored = await inspect()
      if (stored === null || stored.created === null)
        throw new TypeError("TASK_WORLD_TASK_CREATED_MISSING")
      verifyFileReviewBinding(stored.intent, stored.created, review)
      const state = await writeImmutableProjectJson(root, fileReviewPath, review, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (after?.fileReview?.content_digest !== review.content_digest)
        throw new TypeError("TASK_WORLD_TASK_FILE_REVIEW_PUBLICATION_INVALID")
      return state
    },
  })
}

function verifyFileReviewBinding(
  intent: TaskWorldTaskIntent,
  created: TaskWorldTaskCreated,
  review: TaskWorldTaskFileReview,
): void {
  const manifest = createTaskWorldTaskFileManifest(intent, created)
  if (
    review.task_id !== intent.task_id ||
    review.created_digest !== created.content_digest ||
    review.manifest_digest !== manifest.content_digest
  )
    throw new TypeError("TASK_WORLD_TASK_FILE_REVIEW_BINDING_INVALID")
}

function verifyBinding(intent: TaskWorldTaskIntent, created: TaskWorldTaskCreated): void {
  if (
    created.task_id !== intent.task_id ||
    created.intent_digest !== intent.content_digest ||
    created.scope_digest !== intent.scope_digest ||
    created.workspace.scope_digest !== intent.scope_digest ||
    created.workspace.exposure_digest !== intent.exposure_digest ||
    created.workspace.workspace_path !== intent.workspace_path ||
    created.workspace.source_base_commit !== intent.source_base_commit ||
    created.workspace.source_base_tree_oid !== intent.source_base_tree_oid ||
    created.workspace.file_count !== intent.selected_files.length ||
    created.workspace.byte_count !==
      intent.selected_files.reduce((sum, file) => sum + file.size_bytes, 0) ||
    created.problem !== intent.problem ||
    created.action !== intent.action ||
    created.expected !== intent.expected
  )
    throw new TypeError("TASK_WORLD_TASK_CREATED_BINDING_INVALID")
}

async function readOptionalJson(
  root: string,
  path: string,
  maxBytes: number,
): Promise<unknown | null> {
  try {
    const text = await readProjectFile(root, path, { maxBytes })
    const value = JSON.parse(text) as unknown
    if (text !== `${canonicalJson(value)}\n`) throw new TypeError("TASK_WORLD_TASK_NOT_CANONICAL")
    return value
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}
