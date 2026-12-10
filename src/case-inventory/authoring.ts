import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  type AuthoredCaseInventory,
  CASE_INVENTORY_LIMITS,
  type CaseInventory,
  CaseInventoryAuthoringSpecSchema,
  CaseInventoryError,
  type CaseInventoryPrivateClosure,
  CaseInventoryPrivateClosureSchema,
  type CaseInventoryReview,
  type CaseInventoryReviewInput,
  CaseInventoryReviewInputSchema,
  CaseInventoryReviewSchema,
  CaseInventorySchema,
  calculateCaseInventoryTextDigest,
  calculateCaseInventoryValueDigest,
  calculatePrivateClosureBindingTag,
  sealCaseInventoryArtifact,
  verifyCaseInventoryArtifact,
} from "./contracts.js"

export function authorCaseInventory(input: unknown, key: Uint8Array): AuthoredCaseInventory {
  const spec = CaseInventoryAuthoringSpecSchema.parse(input)
  const verifierProfile = {
    verifier_id: spec.verifier.verifier_id,
    outcome: spec.verifier.outcome,
    protocol: spec.verifier.protocol,
  }
  const verifier = {
    ...verifierProfile,
    verifier_body: spec.verifier.verifier_body,
    source_digest: calculateCaseInventoryTextDigest("verifier-source", spec.verifier.verifier_body),
    profile_identity_digest: calculateCaseInventoryValueDigest("verifier-profile", verifierProfile),
  }
  const verifierIdentityDigest = calculateCaseInventoryValueDigest("verifier-identity", verifier)
  const cases = spec.cases.map((authoredCase) => {
    const source = {
      ...authoredCase.source,
      claim_digest: calculateCaseInventoryValueDigest("source-claim", authoredCase.source),
    }
    const controls = [
      controlWithIdentity(authoredCase.controls[0]),
      controlWithIdentity(authoredCase.controls[1]),
    ] as const
    const withoutDigest = {
      case_id: authoredCase.case_id,
      family: authoredCase.family,
      source_group: authoredCase.source_group,
      source,
      instruction: authoredCase.instruction,
      instruction_digest: calculateCaseInventoryTextDigest("instruction", authoredCase.instruction),
      private_material: authoredCase.private_material,
      private_material_digest: calculateCaseInventoryTextDigest(
        "private-material",
        authoredCase.private_material,
      ),
      verifier_identity_digest: verifierIdentityDigest,
      controls,
    }
    return {
      ...withoutDigest,
      content_digest: calculateCaseInventoryValueDigest("authored-case", withoutDigest),
    }
  })
  const privateClosure = sealCaseInventoryArtifact(
    CaseInventoryPrivateClosureSchema,
    "private-closure",
    {
      schema: "goppi.case_inventory_private.v1",
      inventory_id: spec.inventory_id,
      created_at: spec.created_at,
      classification: spec.classification,
      verifier,
      cases,
    },
    key,
  )
  const inventory = projectCaseInventory(privateClosure, key)
  assertArtifactSize(privateClosure, CASE_INVENTORY_LIMITS.maxArtifactBytes)
  assertArtifactSize(inventory, CASE_INVENTORY_LIMITS.maxArtifactBytes)
  return { private_closure: privateClosure, inventory }
}

export function projectCaseInventory(
  privateClosure: CaseInventoryPrivateClosure,
  key: Uint8Array,
): CaseInventory {
  const verified = verifyCaseInventoryArtifact(
    CaseInventoryPrivateClosureSchema,
    "private-closure",
    privateClosure,
    key,
  )
  return deriveSafeInventoryMetadata(verified, key)
}

export function createCaseInventoryReview(
  authored: AuthoredCaseInventory,
  input: unknown,
  key: Uint8Array,
): CaseInventoryReview {
  const reviewInput = CaseInventoryReviewInputSchema.parse(input)
  assertInventoryProjectionBinding(authored, key)
  const caseIds = authored.inventory.cases.map(({ case_id: caseId }) => caseId)
  if (
    reviewInput.inventory_id !== authored.inventory.inventory_id ||
    reviewInput.inventory_digest !== authored.inventory.content_digest ||
    reviewInput.private_closure_tag !== authored.inventory.private_closure_tag ||
    !sameOrderedValues(reviewInput.case_ids, caseIds)
  )
    throw new CaseInventoryError("REVIEW_BINDING_MISMATCH")

  const review = sealCaseInventoryArtifact(
    CaseInventoryReviewSchema,
    "review",
    {
      schema: "goppi.case_inventory_review.v1",
      inventory_id: reviewInput.inventory_id,
      inventory_digest: reviewInput.inventory_digest,
      private_closure_tag: reviewInput.private_closure_tag,
      case_ids: reviewInput.case_ids,
      control_references: authored.private_closure.cases.map((privateCase) => ({
        case_id: privateCase.case_id,
        control_ids: privateCase.controls.map(({ control_id: controlId }) => controlId),
      })),
      reviewer_id: reviewInput.reviewer_id,
      decided_at: reviewInput.decided_at,
      decision: reviewInput.decision,
      review_scope: reviewInput.review_scope,
      exposure: reviewInput.exposure,
    },
    key,
  )
  assertArtifactSize(review, CASE_INVENTORY_LIMITS.maxReviewBytes)
  return review
}

export function assertInventoryProjectionBinding(
  authored: AuthoredCaseInventory,
  key: Uint8Array,
): void {
  const privateClosure = verifyCaseInventoryArtifact(
    CaseInventoryPrivateClosureSchema,
    "private-closure",
    authored.private_closure,
    key,
  )
  const inventory = CaseInventorySchema.parse(authored.inventory)
  const expected = deriveSafeInventoryMetadata(privateClosure, key)
  if (canonicalJson(expected) !== canonicalJson(inventory))
    throw new CaseInventoryError("CASE_INVENTORY_BINDING_MISMATCH")
}

export function assertReviewBinding(
  authored: AuthoredCaseInventory,
  review: CaseInventoryReview,
  key: Uint8Array,
): void {
  assertInventoryProjectionBinding(authored, key)
  const expected = createCaseInventoryReview(authored, reviewInputFromReceipt(review), key)
  if (canonicalJson(expected) !== canonicalJson(review))
    throw new CaseInventoryError("REVIEW_BINDING_MISMATCH")
}

export function assertSingleCaseBinaryInventoryCapability(authored: AuthoredCaseInventory): void {
  if (authored.inventory.cases.length !== 1)
    throw new CaseInventoryError("ASSESSMENT_CASE_COUNT_UNSUPPORTED")
  if (authored.inventory.verifier.outcome !== "binary")
    throw new CaseInventoryError("ASSESSMENT_OUTCOME_UNSUPPORTED")
}

function reviewInputFromReceipt(review: CaseInventoryReview): CaseInventoryReviewInput {
  return {
    schema: "goppi.case_inventory_review_input.v1",
    inventory_id: review.inventory_id,
    inventory_digest: review.inventory_digest,
    private_closure_tag: review.private_closure_tag,
    case_ids: review.case_ids,
    reviewer_id: review.reviewer_id,
    decided_at: review.decided_at,
    decision: review.decision,
    review_scope: review.review_scope,
    exposure: review.exposure,
  }
}

function assertArtifactSize(value: unknown, maxBytes: number): void {
  if (Buffer.byteLength(`${canonicalJson(value)}\n`, "utf8") > maxBytes)
    throw new RangeError("CASE_INVENTORY_ARTIFACT_TOO_LARGE")
}

function sameOrderedValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function controlWithIdentity(control: {
  readonly control_id: string
  readonly assistant_output: string
  readonly expected_binary: boolean
}) {
  return {
    ...control,
    output_digest: calculateCaseInventoryTextDigest("control-output", control.assistant_output),
  }
}

function deriveSafeInventoryMetadata(
  privateClosure: CaseInventoryPrivateClosure,
  key: Uint8Array,
): CaseInventory {
  const payload = {
    schema: "goppi.case_inventory.v1" as const,
    inventory_id: privateClosure.inventory_id,
    classification: privateClosure.classification,
    private_closure_tag: calculatePrivateClosureBindingTag(privateClosure, key),
    verifier: {
      verifier_id: privateClosure.verifier.verifier_id,
      outcome: privateClosure.verifier.outcome,
      protocol: privateClosure.verifier.protocol,
    },
    cases: privateClosure.cases.map(({ case_id: caseId, family, source_group: sourceGroup }) => ({
      case_id: caseId,
      family,
      source_group: sourceGroup,
    })),
  }
  return CaseInventorySchema.parse({
    ...payload,
    content_digest: calculateCaseInventoryValueDigest("safe-metadata", payload),
  })
}
