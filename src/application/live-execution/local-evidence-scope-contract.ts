import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { DevelopmentStageSchema } from "../../contracts/stage.js"

const MeasuredCoverageSchema = z
  .object({
    status: z.literal("measured"),
    unit: z.literal("case_arm_repeat"),
    planned: z.number().int().positive().max(10_000),
    checked: z.number().int().nonnegative().max(10_000),
  })
  .strict()
  .readonly()

const CoverageSchema = z.union([
  MeasuredCoverageSchema,
  z
    .object({ status: z.literal("not_measured"), unit: z.literal("case_arm_repeat") })
    .strict()
    .readonly(),
])

const ScopeReasonSchema = z.enum([
  "historical_source_not_captured",
  "closed_stage",
  "legacy_shared_process",
  "unsupported_profile",
  "unsupported_stage",
  "unsupported_method",
  "scope_read_budget_exceeded",
  "scope_unit_limit",
  "scope_time_limit",
  "incomplete_scored_source",
  "result_not_authenticated",
])

export const LocalStageEvidenceScopeSchema = z
  .object({
    stage: DevelopmentStageSchema,
    artifact_digest: DigestSchema,
    source_binding: z.enum(["checked", "not_captured", "unavailable"]),
    evidence_kind: z.literal("isolated_json_comparison").optional(),
    coverage: CoverageSchema,
    scorer_attempt_separation: z.enum(["distinct_docker_attempts_observed", "not_established"]),
    reason_codes: z.array(ScopeReasonSchema).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((scope, context) => {
    const coverage = scope.coverage
    if (coverage.status === "measured" && coverage.checked > coverage.planned)
      context.addIssue({ code: "custom", path: ["coverage"], message: "checked exceeds planned" })
    if (scope.source_binding === "checked") {
      if (
        coverage.status !== "measured" ||
        (coverage.status === "measured" && coverage.checked !== coverage.planned) ||
        scope.evidence_kind !== "isolated_json_comparison" ||
        scope.scorer_attempt_separation !== "distinct_docker_attempts_observed" ||
        scope.reason_codes.length !== 0
      )
        context.addIssue({ code: "custom", message: "checked scope requires complete sources" })
      return
    }
    if (
      scope.evidence_kind !== undefined ||
      scope.scorer_attempt_separation !== "not_established" ||
      scope.reason_codes.length === 0 ||
      (scope.source_binding === "not_captured" &&
        coverage.status === "measured" &&
        coverage.checked !== 0)
    )
      context.addIssue({ code: "custom", message: "unverified source cannot claim method" })
  })
export type LocalStageEvidenceScope = z.infer<typeof LocalStageEvidenceScopeSchema>

export const LocalEvidenceScopeSchema = z
  .object({
    schema: z.literal("goppi.local_evidence_scope.v1"),
    subject: z
      .object({
        run_id: DigestSchema,
        reservation_digest: DigestSchema,
        cycle_digest: DigestSchema,
        result_payload_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    result_authentication: z.enum(["checked", "not_checked"]),
    stages: z.array(LocalStageEvidenceScopeSchema).max(3).readonly(),
    producer_origin: z.literal("not_established"),
    limits: z
      .object({
        verifier_validity: z.literal("not_established"),
        statistical_independence: z.literal("not_established"),
        operator_independence: z.literal("not_established"),
        container_identity_separation: z.literal("not_compared"),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((scope, context) => {
    if (new Set(scope.stages.map((stage) => stage.stage)).size !== scope.stages.length)
      context.addIssue({ code: "custom", path: ["stages"], message: "duplicate stage" })
    if (
      scope.result_authentication !== "checked" &&
      scope.stages.some((stage) => stage.source_binding === "checked")
    )
      context.addIssue({ code: "custom", message: "unauthenticated result cannot claim sources" })
  })
export type LocalEvidenceScope = z.infer<typeof LocalEvidenceScopeSchema>
