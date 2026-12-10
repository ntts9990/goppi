import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { calculateCalibrationArtifactDigest } from "./digests.js"

export const CalibrationRoleSchema = z.enum(["positive", "null"])
const ImmutableGitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const VerifierPathSchema = z.string().min(1).refine(isCanonicalRepositoryPath, {
  message: "verifier path must be a canonical repository-relative path",
})

export const CalibrationSnapshotSchema = z
  .object({
    sha: ImmutableGitShaSchema,
    repository_digest: DigestSchema,
    tree_digest: DigestSchema,
    verifier_path: VerifierPathSchema,
    verifier_digest: DigestSchema,
    lockfile_digest: DigestSchema,
    toolchain_digest: DigestSchema,
    command_digest: DigestSchema,
    config_digest: DigestSchema,
  })
  .strict()
  .readonly()

const CalibrationCaseSchema = z
  .object({
    case_id: z.string().trim().min(1),
    role: CalibrationRoleSchema,
    base: CalibrationSnapshotSchema,
    head: CalibrationSnapshotSchema,
    relationship: z
      .object({
        kind: z.literal("first_parent"),
        authority: z.literal("unverified_metadata"),
        head_first_parent_sha: ImmutableGitShaSchema,
        evidence_digest: DigestSchema,
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((calibrationCase, context) => {
    if (calibrationCase.base.sha === calibrationCase.head.sha) {
      context.addIssue({ code: "custom", message: "base and head SHAs must differ" })
    }
    if (calibrationCase.relationship.head_first_parent_sha !== calibrationCase.base.sha) {
      context.addIssue({ code: "custom", message: "base SHA must be the sealed first parent" })
    }
    for (const field of SHARED_SNAPSHOT_FIELDS) {
      if (calibrationCase.base[field] !== calibrationCase.head[field]) {
        context.addIssue({ code: "custom", message: `${field} must match across arms` })
      }
    }
  })

const CalibrationPolicySchema = z
  .object({
    positive_cases: z.literal(8),
    null_cases: z.literal(4),
    repeats_per_arm: z.literal(2),
    inferential_repeat: z.literal(1),
  })
  .strict()
  .readonly()

const PlanShape = {
  schema: z.literal("goppi.historical_calibration_plan.v1"),
  policy: CalibrationPolicySchema,
  cases: z.array(CalibrationCaseSchema).min(1).readonly(),
} as const

export const HistoricalCalibrationPlanDraftSchema = z
  .object(PlanShape)
  .strict()
  .readonly()
  .superRefine(rejectDuplicateCaseIds)

export const HistoricalCalibrationPlanSchema = z
  .object({ ...PlanShape, content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine(rejectDuplicateCaseIds)
  .superRefine((plan, context) => {
    if (!isCanonicalCaseOrder(plan.cases)) {
      context.addIssue({ code: "custom", message: "case order must be canonical" })
    }
  })
  .superRefine((plan, context) => {
    const { content_digest: _ignored, ...withoutDigest } = plan
    if (plan.content_digest !== calculateCalibrationArtifactDigest("plan", withoutDigest)) {
      context.addIssue({ code: "custom", message: "plan digest does not match" })
    }
  })

const ReceiptShape = {
  schema: z.literal("goppi.historical_calibration_receipt.v1"),
  plan_digest: DigestSchema,
  case_id: z.string().trim().min(1),
  role: CalibrationRoleSchema,
  comparison: z.enum(["primary", "arm_swap", "baseline_self", "candidate_self"]),
  arm: z.enum(["baseline", "candidate"]),
  repeat_index: z.union([z.literal(1), z.literal(2)]),
  outcome: z.boolean(),
  snapshot: CalibrationSnapshotSchema,
} as const

export const HistoricalCalibrationReceiptDraftSchema = z
  .object({ ...ReceiptShape, content_digest: DigestSchema.optional() })
  .strict()
  .readonly()

export const HistoricalCalibrationReceiptSchema = z
  .object({ ...ReceiptShape, content_digest: DigestSchema })
  .strict()
  .readonly()

export type HistoricalCalibrationPlan = z.infer<typeof HistoricalCalibrationPlanSchema>
export type HistoricalCalibrationReceipt = z.infer<typeof HistoricalCalibrationReceiptSchema>
export type CalibrationSnapshot = z.infer<typeof CalibrationSnapshotSchema>

export const SHARED_SNAPSHOT_FIELDS = [
  "repository_digest",
  "verifier_path",
  "verifier_digest",
  "lockfile_digest",
  "toolchain_digest",
  "command_digest",
  "config_digest",
] as const satisfies readonly (keyof CalibrationSnapshot)[]

export const SNAPSHOT_FIELDS = [
  "sha",
  "repository_digest",
  "tree_digest",
  "verifier_path",
  "verifier_digest",
  "lockfile_digest",
  "toolchain_digest",
  "command_digest",
  "config_digest",
] as const satisfies readonly (keyof CalibrationSnapshot)[]

function rejectDuplicateCaseIds(
  plan: Readonly<{ cases: readonly Readonly<{ case_id: string }>[] }>,
  context: z.RefinementCtx,
): void {
  if (
    new Set(plan.cases.map((calibrationCase) => calibrationCase.case_id)).size !== plan.cases.length
  ) {
    context.addIssue({ code: "custom", message: "case IDs must be unique" })
  }
}

function isCanonicalCaseOrder(cases: readonly Readonly<{ case_id: string }>[]): boolean {
  return cases.every(
    (calibrationCase, index) =>
      index === 0 || (cases[index - 1]?.case_id ?? "") < calibrationCase.case_id,
  )
}

function isCanonicalRepositoryPath(value: string): boolean {
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    /^[a-z]:/iu.test(value) ||
    hasControlCharacter(value) ||
    value.normalize("NFC") !== value
  ) {
    return false
  }

  return value.split("/").every((segment) => {
    const normalized = segment.toLowerCase()
    return segment.length > 0 && segment !== "." && segment !== ".." && normalized !== ".git"
  })
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint !== undefined && (codePoint <= 31 || (codePoint >= 127 && codePoint <= 159))
  })
}
