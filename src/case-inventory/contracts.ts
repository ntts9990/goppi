import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  canonicalContentAuthenticationMatches,
  canonicalContentAuthenticationTag,
} from "../project/authenticated-content.js"
import {
  AuthoredCaseFamilySchema,
  AuthoredCaseIdSchema,
  AuthoredInstructionSchema,
  AuthoredSourceClaimSchema,
  AuthoredVerifierBodySchema,
  AuthoredVerifierReferenceSchema,
} from "./authored-case.js"

export const CASE_INVENTORY_LIMITS = Object.freeze({
  maxCases: 40,
  maxArtifactBytes: 8 * 1024 * 1024,
  maxReviewBytes: 1024 * 1024,
  maxInstructionBytes: 1024 * 1024,
  maxPrivateMaterialBytes: 1024 * 1024,
  maxControlOutputBytes: 1024 * 1024,
  maxVerifierSourceBytes: 65_536,
  maxReferenceBytes: 4096,
  maxTokenBytes: 128,
})

const WellFormedTextSchema = z.string().refine((value) => value.isWellFormed(), "invalid UTF-16")
const boundedUtf8 = (maxBytes: number) =>
  WellFormedTextSchema.refine((value) => Buffer.byteLength(value, "utf8") <= maxBytes, {
    message: "text byte limit exceeded",
  })
export const CaseInventoryTokenSchema = boundedUtf8(CASE_INVENTORY_LIMITS.maxTokenBytes)
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
export const CaseInventoryReviewerIdSchema = CaseInventoryTokenSchema.refine(
  (value) => !/^(?:todo|tbd|placeholder|replace-me|your-name|unknown)$/iu.test(value),
  "reviewer_id must identify the reviewer",
)
const BoundedTokenSchema = CaseInventoryTokenSchema
export const CaseInventoryIdSchema = boundedUtf8(CASE_INVENTORY_LIMITS.maxTokenBytes)
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
const NonblankInstructionSchema = AuthoredInstructionSchema.and(
  boundedUtf8(CASE_INVENTORY_LIMITS.maxInstructionBytes),
)
const NonblankVerifierBodySchema = AuthoredVerifierBodySchema.and(
  boundedUtf8(CASE_INVENTORY_LIMITS.maxVerifierSourceBytes),
)
export const CaseInventoryCaseIdSchema = AuthoredCaseIdSchema.pipe(
  boundedUtf8(CASE_INVENTORY_LIMITS.maxTokenBytes).min(1),
)
const InventoryCaseIdSchema = CaseInventoryCaseIdSchema
const InventoryCaseFamilySchema = AuthoredCaseFamilySchema.pipe(
  boundedUtf8(CASE_INVENTORY_LIMITS.maxTokenBytes).min(1),
)
const InventoryVerifierIdSchema = AuthoredVerifierReferenceSchema.unwrap().shape.verifier_id.pipe(
  boundedUtf8(CASE_INVENTORY_LIMITS.maxTokenBytes),
)
const PrivateMaterialSchema = boundedUtf8(CASE_INVENTORY_LIMITS.maxPrivateMaterialBytes)
const ControlOutputSchema = boundedUtf8(CASE_INVENTORY_LIMITS.maxControlOutputBytes)

const InventorySourceInputSchema = AuthoredSourceClaimSchema.unwrap()
  .extend({ reference: boundedUtf8(CASE_INVENTORY_LIMITS.maxReferenceBytes).min(1) })
  .strict()
  .readonly()
const AuthoringControlSchema = z
  .object({
    control_id: BoundedTokenSchema,
    assistant_output: ControlOutputSchema,
    expected_binary: z.boolean(),
  })
  .strict()
  .readonly()
const AuthoringCaseSchema = z
  .object({
    case_id: InventoryCaseIdSchema,
    family: InventoryCaseFamilySchema,
    source_group: BoundedTokenSchema.nullable(),
    source: InventorySourceInputSchema,
    instruction: NonblankInstructionSchema,
    private_material: PrivateMaterialSchema,
    controls: z.tuple([AuthoringControlSchema, AuthoringControlSchema]).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const [left, right] = value.controls
    if (left.control_id === right.control_id)
      context.addIssue({ code: "custom", path: ["controls"], message: "control IDs must differ" })
    if (left.expected_binary === right.expected_binary)
      context.addIssue({
        code: "custom",
        path: ["controls"],
        message: "true/false controls required",
      })
  })
const AuthoringVerifierSchema = AuthoredVerifierReferenceSchema.unwrap()
  .extend({
    verifier_id: InventoryVerifierIdSchema,
    protocol: z.literal("json_stdio_assessment_v1"),
    verifier_body: NonblankVerifierBodySchema,
  })
  .strict()
  .readonly()

export const CaseInventoryAuthoringSpecSchema = z
  .object({
    schema: z.literal("goppi.case_inventory_authoring_spec.v1"),
    inventory_id: CaseInventoryIdSchema,
    created_at: z.string().datetime(),
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    verifier: AuthoringVerifierSchema,
    cases: z.array(AuthoringCaseSchema).min(1).max(CASE_INVENTORY_LIMITS.maxCases).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const caseIds = value.cases.map(({ case_id: caseId }) => caseId)
    if (new Set(caseIds).size !== caseIds.length)
      context.addIssue({ code: "custom", path: ["cases"], message: "case IDs must be unique" })
    const controlIds = value.cases.flatMap(({ controls }) =>
      controls.map(({ control_id: controlId }) => controlId),
    )
    if (new Set(controlIds).size !== controlIds.length)
      context.addIssue({ code: "custom", path: ["cases"], message: "control IDs must be unique" })
    const syntheticCount = value.cases.filter(({ source }) => source.kind === "synthetic").length
    const classificationMatches =
      (value.classification === "synthetic_fixture" && syntheticCount === value.cases.length) ||
      (value.classification === "curated_development" && syntheticCount === 0)
    if (!classificationMatches)
      context.addIssue({
        code: "custom",
        path: ["classification"],
        message: "classification must match case provenance",
      })
  })
export type CaseInventoryAuthoringSpec = z.infer<typeof CaseInventoryAuthoringSpecSchema>

const PrivateSourceIdentitySchema = z
  .object({
    kind: z.enum(["git_pr", "manual", "synthetic"]),
    reference: boundedUtf8(CASE_INVENTORY_LIMITS.maxReferenceBytes),
    claim_digest: DigestSchema,
  })
  .strict()
  .readonly()
const VerifierIdentitySchema = z
  .object({
    verifier_id: InventoryVerifierIdSchema,
    outcome: z.enum(["binary", "scalar"]),
    protocol: z.literal("json_stdio_assessment_v1"),
    verifier_body: NonblankVerifierBodySchema,
    source_digest: DigestSchema,
    profile_identity_digest: DigestSchema,
  })
  .strict()
  .readonly()
const PrivateControlSchema = z
  .object({
    control_id: BoundedTokenSchema,
    assistant_output: ControlOutputSchema,
    expected_binary: z.boolean(),
    output_digest: DigestSchema,
  })
  .strict()
  .readonly()
const PrivateCaseSchema = z
  .object({
    case_id: InventoryCaseIdSchema,
    family: InventoryCaseFamilySchema,
    source_group: BoundedTokenSchema.nullable(),
    source: PrivateSourceIdentitySchema,
    instruction: NonblankInstructionSchema,
    instruction_digest: DigestSchema,
    private_material: PrivateMaterialSchema,
    private_material_digest: DigestSchema,
    verifier_identity_digest: DigestSchema,
    controls: z.tuple([PrivateControlSchema, PrivateControlSchema]).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
const PrivateClosurePayloadSchema = z
  .object({
    schema: z.literal("goppi.case_inventory_private.v1"),
    inventory_id: CaseInventoryIdSchema,
    created_at: z.string().datetime(),
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    verifier: VerifierIdentitySchema,
    cases: z.array(PrivateCaseSchema).min(1).max(CASE_INVENTORY_LIMITS.maxCases).readonly(),
  })
  .strict()
export const CaseInventoryPrivateClosureSchema = PrivateClosurePayloadSchema.extend({
  content_digest: DigestSchema,
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkArtifactContent(value, "private-closure", context)
    checkPrivateClosureSemantics(value, context)
  })
export type CaseInventoryPrivateClosure = z.infer<typeof CaseInventoryPrivateClosureSchema>

const SafeInventoryCaseSchema = z
  .object({
    case_id: InventoryCaseIdSchema,
    family: InventoryCaseFamilySchema,
    source_group: BoundedTokenSchema.nullable(),
  })
  .strict()
  .readonly()
const SafeInventoryVerifierSchema = z
  .object({
    verifier_id: InventoryVerifierIdSchema,
    outcome: z.enum(["binary", "scalar"]),
    protocol: z.literal("json_stdio_assessment_v1"),
  })
  .strict()
  .readonly()
const SafeInventoryPayloadSchema = z
  .object({
    schema: z.literal("goppi.case_inventory.v1"),
    inventory_id: CaseInventoryIdSchema,
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    private_closure_tag: DigestSchema,
    verifier: SafeInventoryVerifierSchema,
    cases: z.array(SafeInventoryCaseSchema).min(1).max(CASE_INVENTORY_LIMITS.maxCases).readonly(),
  })
  .strict()
export const CaseInventorySchema = SafeInventoryPayloadSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: contentDigest, ...payload } = value
    if (contentDigest !== calculateCaseInventoryValueDigest("safe-metadata", payload))
      context.addIssue({ code: "custom", message: "case inventory metadata digest mismatch" })
  })
export type CaseInventory = z.infer<typeof CaseInventorySchema>

const ReviewScopeSchema = z
  .object({
    instructions_and_private_material_reviewed: z.literal(true),
    controls_reviewed: z.literal(true),
    verifier_source_reviewed: z.literal(true),
    source_claims_reviewed: z.literal(true),
  })
  .strict()
  .readonly()
const ReviewExposureSchema = z
  .object({
    subject_answer_seen_before_decision: z.boolean(),
    external_exposure: z.enum(["none_known", "known", "unknown"]),
  })
  .strict()
  .readonly()
export const CaseInventoryReviewInputSchema = z
  .object({
    schema: z.literal("goppi.case_inventory_review_input.v1"),
    inventory_id: CaseInventoryIdSchema,
    inventory_digest: DigestSchema,
    private_closure_tag: DigestSchema,
    case_ids: z.array(InventoryCaseIdSchema).min(1).max(CASE_INVENTORY_LIMITS.maxCases).readonly(),
    reviewer_id: CaseInventoryReviewerIdSchema,
    decided_at: z.string().datetime(),
    decision: z.literal("approved"),
    review_scope: ReviewScopeSchema,
    exposure: ReviewExposureSchema,
  })
  .strict()
  .readonly()
export type CaseInventoryReviewInput = z.infer<typeof CaseInventoryReviewInputSchema>

const ReviewControlReferenceSchema = z
  .object({
    case_id: InventoryCaseIdSchema,
    control_ids: z.tuple([BoundedTokenSchema, BoundedTokenSchema]).readonly(),
  })
  .strict()
  .readonly()
const ReviewPayloadSchema = z
  .object({
    schema: z.literal("goppi.case_inventory_review.v1"),
    inventory_id: CaseInventoryIdSchema,
    inventory_digest: DigestSchema,
    private_closure_tag: DigestSchema,
    case_ids: z.array(InventoryCaseIdSchema).min(1).max(CASE_INVENTORY_LIMITS.maxCases).readonly(),
    control_references: z
      .array(ReviewControlReferenceSchema)
      .min(1)
      .max(CASE_INVENTORY_LIMITS.maxCases)
      .readonly(),
    reviewer_id: BoundedTokenSchema,
    decided_at: z.string().datetime(),
    decision: z.literal("approved"),
    review_scope: ReviewScopeSchema,
    exposure: ReviewExposureSchema,
  })
  .strict()
export const CaseInventoryReviewSchema = ReviewPayloadSchema.extend({
  content_digest: DigestSchema,
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((value, context) => checkArtifactContent(value, "review", context))
export type CaseInventoryReview = z.infer<typeof CaseInventoryReviewSchema>

export type AuthoredCaseInventory = Readonly<{
  private_closure: CaseInventoryPrivateClosure
  inventory: CaseInventory
}>
export type ReviewedCaseInventory = AuthoredCaseInventory &
  Readonly<{ review: CaseInventoryReview }>

export function sealCaseInventoryArtifact<T>(
  schema: z.ZodType<T>,
  domain: CaseInventoryArtifactDomain,
  payload: Readonly<Record<string, unknown>>,
  key: Uint8Array,
): T {
  assertIntegrityKey(key)
  const withDigest = {
    ...payload,
    content_digest: calculateCaseInventoryValueDigest(domain, payload),
  }
  return schema.parse({
    ...withDigest,
    authentication_tag: canonicalContentAuthenticationTag(
      authenticationDomain(domain),
      withDigest,
      key,
    ),
  })
}

export function verifyCaseInventoryArtifact<T extends { readonly authentication_tag: string }>(
  schema: z.ZodType<T>,
  domain: CaseInventoryArtifactDomain,
  input: unknown,
  key: Uint8Array,
): T {
  assertIntegrityKey(key)
  const value = schema.parse(input)
  const { authentication_tag: authenticationTag, ...payload } = value
  if (
    !canonicalContentAuthenticationMatches(
      authenticationDomain(domain),
      payload,
      key,
      authenticationTag,
    )
  )
    throw new CaseInventoryError("CASE_INVENTORY_AUTHENTICATION_INVALID")
  return value
}

export function calculateCaseInventoryTextDigest(domain: string, value: string): string {
  return calculateLengthPrefixedSha256([`goppi:case-inventory-${domain}:v1`, value])
}
export function calculateCaseInventoryValueDigest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([`goppi:case-inventory-${domain}:v1`, canonicalJson(value)])
}

export function calculatePrivateClosureBindingTag(
  privateClosure: CaseInventoryPrivateClosure,
  key: Uint8Array,
): string {
  assertIntegrityKey(key)
  return canonicalContentAuthenticationTag(
    "goppi:case-inventory-private-closure-binding:v1\0",
    privateClosure,
    key,
  )
}

export type CaseInventoryErrorCode =
  | "ASSESSMENT_CASE_COUNT_UNSUPPORTED"
  | "ASSESSMENT_OUTCOME_UNSUPPORTED"
  | "CASE_INVENTORY_AUTHENTICATION_INVALID"
  | "CASE_INVENTORY_INCOMPLETE"
  | "CASE_INVENTORY_REVIEW_MISSING"
  | "CASE_INVENTORY_BINDING_MISMATCH"
  | "REVIEW_BINDING_MISMATCH"
export class CaseInventoryError extends Error {
  readonly code: CaseInventoryErrorCode

  constructor(code: CaseInventoryErrorCode) {
    super(code)
    this.name = "CaseInventoryError"
    this.code = code
  }
}

export type CaseInventoryArtifactDomain = "private-closure" | "review"

function checkArtifactContent(
  value: Readonly<Record<string, unknown>> & {
    readonly content_digest: string
    readonly authentication_tag: string
  },
  domain: CaseInventoryArtifactDomain,
  context: z.RefinementCtx,
): void {
  const {
    content_digest: contentDigest,
    authentication_tag: _authenticationTag,
    ...payload
  } = value
  if (contentDigest !== calculateCaseInventoryValueDigest(domain, payload))
    context.addIssue({ code: "custom", message: "case inventory content digest mismatch" })
}

function checkPrivateClosureSemantics(
  value: z.infer<typeof PrivateClosurePayloadSchema>,
  context: z.RefinementCtx,
): void {
  const { verifier_body: verifierBody, ...verifierProfileWithIdentities } = value.verifier
  const {
    source_digest: sourceDigest,
    profile_identity_digest: profileDigest,
    ...profile
  } = verifierProfileWithIdentities
  const expectedSourceDigest = calculateCaseInventoryTextDigest("verifier-source", verifierBody)
  const expectedProfileDigest = calculateCaseInventoryValueDigest("verifier-profile", profile)
  const expectedVerifierIdentity = calculateCaseInventoryValueDigest("verifier-identity", {
    ...profile,
    verifier_body: verifierBody,
    source_digest: sourceDigest,
    profile_identity_digest: profileDigest,
  })
  if (sourceDigest !== expectedSourceDigest || profileDigest !== expectedProfileDigest)
    context.addIssue({ code: "custom", path: ["verifier"], message: "verifier identity mismatch" })

  const caseIds = new Set<string>()
  const controlIds = new Set<string>()
  let syntheticCount = 0
  for (const [caseIndex, privateCase] of value.cases.entries()) {
    if (caseIds.has(privateCase.case_id))
      context.addIssue({ code: "custom", path: ["cases", caseIndex], message: "duplicate case ID" })
    caseIds.add(privateCase.case_id)
    if (privateCase.source.kind === "synthetic") syntheticCount += 1
    const { claim_digest: sourceClaimDigest, ...sourceClaim } = privateCase.source
    if (
      sourceClaimDigest !== calculateCaseInventoryValueDigest("source-claim", sourceClaim) ||
      privateCase.instruction_digest !==
        calculateCaseInventoryTextDigest("instruction", privateCase.instruction) ||
      privateCase.private_material_digest !==
        calculateCaseInventoryTextDigest("private-material", privateCase.private_material) ||
      privateCase.verifier_identity_digest !== expectedVerifierIdentity
    )
      context.addIssue({
        code: "custom",
        path: ["cases", caseIndex],
        message: "authored case identity mismatch",
      })
    for (const [controlIndex, control] of privateCase.controls.entries()) {
      if (controlIds.has(control.control_id))
        context.addIssue({
          code: "custom",
          path: ["cases", caseIndex, "controls", controlIndex],
          message: "duplicate control ID",
        })
      controlIds.add(control.control_id)
      if (
        control.output_digest !==
        calculateCaseInventoryTextDigest("control-output", control.assistant_output)
      )
        context.addIssue({
          code: "custom",
          path: ["cases", caseIndex, "controls", controlIndex],
          message: "control output identity mismatch",
        })
    }
    if (privateCase.controls[0].expected_binary === privateCase.controls[1].expected_binary)
      context.addIssue({
        code: "custom",
        path: ["cases", caseIndex, "controls"],
        message: "true/false controls required",
      })
    const { content_digest: caseContentDigest, ...casePayload } = privateCase
    if (caseContentDigest !== calculateCaseInventoryValueDigest("authored-case", casePayload))
      context.addIssue({
        code: "custom",
        path: ["cases", caseIndex],
        message: "authored case digest mismatch",
      })
  }
  const classificationMatches =
    (value.classification === "synthetic_fixture" && syntheticCount === value.cases.length) ||
    (value.classification === "curated_development" && syntheticCount === 0)
  if (!classificationMatches)
    context.addIssue({
      code: "custom",
      path: ["classification"],
      message: "classification must match case provenance",
    })
}
function authenticationDomain(domain: CaseInventoryArtifactDomain): string {
  return `goppi:case-inventory-${domain}-authentication:v1\0`
}
function assertIntegrityKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32)
    throw new CaseInventoryError("CASE_INVENTORY_AUTHENTICATION_INVALID")
}
