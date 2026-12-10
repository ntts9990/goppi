import { canonicalJson } from "../content-addressing/canonical-json.js"
import { projectFileExists, type ReadProjectByteBudget } from "../project/artifacts.js"
import {
  readAuthenticatedArtifact,
  writeAuthenticatedArtifact,
} from "../project/authenticated-artifacts.js"
import {
  assertInventoryProjectionBinding,
  assertReviewBinding,
  projectCaseInventory,
} from "./authoring.js"
import {
  type AuthoredCaseInventory,
  CASE_INVENTORY_LIMITS,
  CaseInventoryError,
  CaseInventoryIdSchema,
  CaseInventoryPrivateClosureSchema,
  type CaseInventoryReview,
  CaseInventoryReviewSchema,
  type ReviewedCaseInventory,
  verifyCaseInventoryArtifact,
} from "./contracts.js"

const verifyPrivateClosure = (value: unknown, key: Uint8Array) =>
  verifyCaseInventoryArtifact(CaseInventoryPrivateClosureSchema, "private-closure", value, key)
const verifyReview = (value: unknown, key: Uint8Array) =>
  verifyCaseInventoryArtifact(CaseInventoryReviewSchema, "review", value, key)

export type CaseInventoryStore = Readonly<{
  writeInventory(value: AuthoredCaseInventory): Promise<void>
  readInventory(inventoryId: string): Promise<AuthoredCaseInventory>
  writeReview(value: CaseInventoryReview): Promise<void>
  readReviewedInventory(inventoryId: string): Promise<ReviewedCaseInventory>
  assertAuthoringVacant(inventoryId: string): Promise<void>
  assertCompatibleInventoryOccupant(value: AuthoredCaseInventory): Promise<void>
}>

export function createCaseInventoryStore(input: {
  readonly projectRoot: string
  readonly key: Uint8Array
  readonly budget: ReadProjectByteBudget
}): CaseInventoryStore {
  const readPrivate = (path: string) =>
    readAuthenticatedArtifact(
      input.projectRoot,
      path,
      CaseInventoryPrivateClosureSchema,
      verifyPrivateClosure,
      input.key,
      { maxBytes: CASE_INVENTORY_LIMITS.maxArtifactBytes, budget: input.budget },
    )
  const readReview = (path: string) =>
    readAuthenticatedArtifact(
      input.projectRoot,
      path,
      CaseInventoryReviewSchema,
      verifyReview,
      input.key,
      { maxBytes: CASE_INVENTORY_LIMITS.maxReviewBytes, budget: input.budget },
    )

  const readInventory = async (inventoryId: string): Promise<AuthoredCaseInventory> => {
    const paths = inventoryPaths(inventoryId)
    const privateClosure = await readPrivate(paths.privateClosure)
    if (privateClosure === undefined) throw new CaseInventoryError("CASE_INVENTORY_INCOMPLETE")
    if (privateClosure.inventory_id !== inventoryId)
      throw new CaseInventoryError("CASE_INVENTORY_BINDING_MISMATCH")
    const inventory = projectCaseInventory(privateClosure, input.key)
    const authored = { private_closure: privateClosure, inventory }
    assertInventoryProjectionBinding(authored, input.key)
    return authored
  }

  return Object.freeze({
    writeInventory: async (value) => {
      assertInventoryProjectionBinding(value, input.key)
      const paths = inventoryPaths(value.inventory.inventory_id)
      await writeAuthenticatedArtifact(
        input.projectRoot,
        paths.privateClosure,
        CaseInventoryPrivateClosureSchema,
        verifyPrivateClosure,
        input.key,
        CASE_INVENTORY_LIMITS.maxArtifactBytes,
        value.private_closure,
        input.budget,
      )
    },
    readInventory,
    writeReview: async (review) => {
      const authored = await readInventory(review.inventory_id)
      assertReviewBinding(authored, review, input.key)
      await writeAuthenticatedArtifact(
        input.projectRoot,
        inventoryPaths(review.inventory_id).review,
        CaseInventoryReviewSchema,
        verifyReview,
        input.key,
        CASE_INVENTORY_LIMITS.maxReviewBytes,
        review,
        input.budget,
      )
    },
    readReviewedInventory: async (inventoryId) => {
      const authored = await readInventory(inventoryId)
      const review = await readReview(inventoryPaths(inventoryId).review)
      if (review === undefined) throw new CaseInventoryError("CASE_INVENTORY_REVIEW_MISSING")
      assertReviewBinding(authored, review, input.key)
      return { ...authored, review }
    },
    assertAuthoringVacant: async (inventoryId) => {
      const paths = inventoryPaths(inventoryId)
      const privateExists = await projectFileExists(input.projectRoot, paths.privateClosure)
      const reviewExists = await projectFileExists(input.projectRoot, paths.review)
      if (!privateExists && !reviewExists) return

      const authored = privateExists ? await readInventory(inventoryId) : undefined
      const review = reviewExists ? await readReview(paths.review) : undefined
      if (authored !== undefined && review !== undefined)
        assertReviewBinding(authored, review, input.key)
      throw new CaseInventoryError("CASE_INVENTORY_BINDING_MISMATCH")
    },
    assertCompatibleInventoryOccupant: async (value) => {
      assertInventoryProjectionBinding(value, input.key)
      const inventoryId = value.inventory.inventory_id
      const paths = inventoryPaths(inventoryId)
      const privateExists = await projectFileExists(input.projectRoot, paths.privateClosure)
      const reviewExists = await projectFileExists(input.projectRoot, paths.review)
      if (!privateExists && !reviewExists) return
      if (!privateExists) {
        await readReview(paths.review)
        throw new CaseInventoryError("CASE_INVENTORY_INCOMPLETE")
      }
      const existing = await readInventory(inventoryId)
      if (canonicalJson(existing) !== canonicalJson(value))
        throw new CaseInventoryError("CASE_INVENTORY_BINDING_MISMATCH")
      if (!reviewExists) return
      const review = await readReview(paths.review)
      if (review === undefined) throw new CaseInventoryError("CASE_INVENTORY_REVIEW_MISSING")
      assertReviewBinding(existing, review, input.key)
    },
  })
}

function inventoryPaths(inventoryId: string) {
  const parsed = CaseInventoryIdSchema.parse(inventoryId)
  const root = `.goppi/case-inventory/by-id/${parsed}`
  return Object.freeze({
    privateClosure: `${root}/private.json`,
    review: `${root}/review.json`,
  })
}
