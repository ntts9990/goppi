import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  type TaskWorldAcceptanceCandidate,
  type TaskWorldAcceptanceReview,
  type TaskWorldAcceptanceSeal,
  type TaskWorldAcceptanceStored,
  TaskWorldTestIdSchema,
  taskWorldAcceptanceReviewFitsCandidate,
  verifyTaskWorldAcceptanceCandidate,
  verifyTaskWorldAcceptanceReview,
  verifyTaskWorldAcceptanceSeal,
} from "../contracts/task-world-acceptance.js"
import { TaskWorldTaskIdSchema } from "../contracts/task-world-task.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import { canonicalProjectRoot, isMissing } from "../project/private-filesystem.js"
import { openTaskWorldTaskStore } from "./task-world-task-store.js"

// A test holds two scripts of at most 32 KiB each, with room for JSON escapes.
const MAX_CANDIDATE_BYTES = 256 * 1024
const MAX_REVIEW_BYTES = 16 * 1024
const MAX_SEAL_BYTES = 4 * 1024
const MAX_TEST_NAMESPACE_ENTRIES = 100_000

export type TaskWorldAcceptanceStore = Readonly<{
  inspect(): Promise<TaskWorldAcceptanceStored>
  publishCandidate(candidate: TaskWorldAcceptanceCandidate): Promise<"created" | "existing">
  publishReview(review: TaskWorldAcceptanceReview): Promise<"created" | "existing">
  publishSeal(seal: TaskWorldAcceptanceSeal): Promise<"created" | "existing">
}>

/** Bounded per-task inventory; an interrupted publication may leave an empty test ID. */
export async function listTaskWorldTestIds(
  projectRoot: string,
  taskIdInput: string,
): Promise<string[]> {
  const root = await canonicalProjectRoot(projectRoot)
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const namespace = `.goppi/task-world-tests/${taskId}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
  if (observed === undefined) return []
  return readObservedProjectDirectory(observed, namespace, async (entries) => {
    const ids: string[] = []
    for await (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !TaskWorldTestIdSchema.safeParse(entry.name).success ||
        ids.length >= MAX_TEST_NAMESPACE_ENTRIES
      )
        throw new TypeError("TASK_WORLD_ACCEPTANCE_NAMESPACE_INVALID")
      ids.push(entry.name)
    }
    return ids.sort()
  })
}

/** Captured private test source, reviewer declaration, and pre-calibration seal. */
export async function openTaskWorldAcceptanceStore(
  projectRoot: string,
  taskIdInput: string,
  testIdInput: string,
): Promise<TaskWorldAcceptanceStore> {
  const root = await canonicalProjectRoot(projectRoot)
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const testId = TaskWorldTestIdSchema.parse(testIdInput)
  const base = `.goppi/task-world-tests/${taskId}/${testId}`
  const candidatePath = `${base}/00-candidate.json`
  const reviewPath = `${base}/10-review.json`
  const sealPath = `${base}/20-seal.json`

  const inspect = async (): Promise<TaskWorldAcceptanceStored> => {
    let candidateValue = await readOptionalJson(root, candidatePath, MAX_CANDIDATE_BYTES)
    let reviewValue = await readOptionalJson(root, reviewPath, MAX_REVIEW_BYTES)
    const sealValue = await readOptionalJson(root, sealPath, MAX_SEAL_BYTES)
    if (candidateValue === null && (reviewValue !== null || sealValue !== null))
      candidateValue = await readOptionalJson(root, candidatePath, MAX_CANDIDATE_BYTES)
    if (reviewValue === null && sealValue !== null)
      reviewValue = await readOptionalJson(root, reviewPath, MAX_REVIEW_BYTES)
    if (candidateValue === null) {
      if (reviewValue !== null || sealValue !== null)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_ORPHAN_RECORD")
      return { candidate: null, review: null, seal: null }
    }
    const candidate = verifyTaskWorldAcceptanceCandidate(candidateValue)
    if (candidate.task_id !== taskId || candidate.test_id !== testId)
      throw new TypeError("TASK_WORLD_ACCEPTANCE_ID_MISMATCH")
    const task = await (await openTaskWorldTaskStore(root, taskId)).inspect()
    if (
      task?.created === null ||
      task === null ||
      candidate.task_intent_digest !== task.intent.content_digest ||
      candidate.task_created_digest !== task.created.content_digest
    )
      throw new TypeError("TASK_WORLD_ACCEPTANCE_TASK_BINDING_INVALID")
    const review = reviewValue === null ? null : verifyTaskWorldAcceptanceReview(reviewValue)
    if (review !== null) verifyReviewBinding(candidate, review)
    if (sealValue !== null && review === null)
      throw new TypeError("TASK_WORLD_ACCEPTANCE_ORPHAN_SEAL")
    const seal = sealValue === null ? null : verifyTaskWorldAcceptanceSeal(sealValue)
    if (seal !== null && review !== null) verifySealBinding(candidate, review, seal)
    return { candidate, review, seal }
  }

  return Object.freeze({
    inspect,
    publishCandidate: async (input) => {
      const candidate = verifyTaskWorldAcceptanceCandidate(input)
      if (candidate.task_id !== taskId || candidate.test_id !== testId)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_ID_MISMATCH")
      const task = await (await openTaskWorldTaskStore(root, taskId)).inspect()
      if (
        task === null ||
        task.created === null ||
        candidate.task_intent_digest !== task.intent.content_digest ||
        candidate.task_created_digest !== task.created.content_digest
      )
        throw new TypeError("TASK_WORLD_ACCEPTANCE_TASK_BINDING_INVALID")
      const state = await writeImmutableProjectJson(root, candidatePath, candidate)
      const after = await inspect()
      if (after.candidate?.content_digest !== candidate.content_digest)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_CANDIDATE_PUBLICATION_INVALID")
      return state
    },
    publishReview: async (input) => {
      const review = verifyTaskWorldAcceptanceReview(input)
      const before = await inspect()
      if (before.candidate === null) throw new TypeError("TASK_WORLD_ACCEPTANCE_CANDIDATE_MISSING")
      verifyReviewBinding(before.candidate, review)
      const state = await writeImmutableProjectJson(root, reviewPath, review, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (after.review?.content_digest !== review.content_digest)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_REVIEW_PUBLICATION_INVALID")
      return state
    },
    publishSeal: async (input) => {
      const seal = verifyTaskWorldAcceptanceSeal(input)
      const before = await inspect()
      if (before.candidate === null || before.review === null)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_REVIEW_MISSING")
      verifySealBinding(before.candidate, before.review, seal)
      const state = await writeImmutableProjectJson(root, sealPath, seal, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (after.seal?.content_digest !== seal.content_digest)
        throw new TypeError("TASK_WORLD_ACCEPTANCE_SEAL_PUBLICATION_INVALID")
      return state
    },
  })
}

/** A review binds its test, its author, and the test version it was written for. */
function verifyReviewBinding(
  candidate: TaskWorldAcceptanceCandidate,
  review: TaskWorldAcceptanceReview,
): void {
  if (
    !taskWorldAcceptanceReviewFitsCandidate(candidate, review) ||
    review.task_id !== candidate.task_id ||
    review.test_id !== candidate.test_id ||
    review.candidate_digest !== candidate.content_digest ||
    review.author_label !== candidate.author_label
  )
    throw new TypeError("TASK_WORLD_ACCEPTANCE_REVIEW_BINDING_INVALID")
}

function verifySealBinding(
  candidate: TaskWorldAcceptanceCandidate,
  review: TaskWorldAcceptanceReview,
  seal: TaskWorldAcceptanceSeal,
): void {
  if (
    review.decision !== "approve" ||
    seal.task_id !== candidate.task_id ||
    seal.test_id !== candidate.test_id ||
    seal.candidate_digest !== candidate.content_digest ||
    seal.review_digest !== review.content_digest
  )
    throw new TypeError("TASK_WORLD_ACCEPTANCE_SEAL_BINDING_INVALID")
}

async function readOptionalJson(
  root: string,
  path: string,
  maxBytes: number,
): Promise<unknown | null> {
  try {
    const text = await readProjectFile(root, path, { maxBytes })
    const value = JSON.parse(text) as unknown
    if (text !== `${canonicalJson(value)}\n`)
      throw new TypeError("TASK_WORLD_ACCEPTANCE_NOT_CANONICAL")
    return value
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}
