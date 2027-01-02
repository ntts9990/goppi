import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { assertNotRemovedGoppiDocumentWithPolicy } from "../../measurement/document-version.js"
import * as docker from "./contracts.js"
import { LocalAaError } from "./errors.js"
import { nativeAaDigest } from "./native-authentication.js"
import * as evidence from "./native-evidence.js"
import * as plan from "./native-plan.js"
import * as result from "./native-result.js"

export const LocalAaPairPlanAuthoringSchema = z.union([
  docker.LocalAaPairPlanAuthoringV1Schema,
  plan.LocalAaPairPlanAuthoringV2Schema,
])
export type LocalAaPairPlanAuthoring = z.infer<typeof LocalAaPairPlanAuthoringSchema>
export const LocalAaPairPlanSchema = z.union([
  docker.LocalAaPairPlanV1Schema,
  plan.LocalAaPairPlanV2Schema,
])
export type LocalAaPairPlan = z.infer<typeof LocalAaPairPlanSchema>
export const LocalAaPairEnrollmentSchema = z.union([
  docker.LocalAaPairEnrollmentV1Schema,
  evidence.LocalAaPairEnrollmentV2Schema,
])
export type LocalAaPairEnrollment = z.infer<typeof LocalAaPairEnrollmentSchema>
export const LocalAaProcessObservationSchema = z.union([
  docker.LocalAaProcessObservationV1Schema,
  evidence.LocalAaProcessObservationV2Schema,
])
export type LocalAaProcessObservation = z.infer<typeof LocalAaProcessObservationSchema>
export const LocalAaParsedOutcomeSchema = z.union([
  docker.LocalAaParsedOutcomeV1Schema,
  evidence.LocalAaParsedOutcomeV2Schema,
])
export type LocalAaParsedOutcome = z.infer<typeof LocalAaParsedOutcomeSchema>
export const LocalAaPairResultSchema = z.union([
  docker.LocalAaPairResultV1Schema,
  result.LocalAaPairResultV2Schema,
])
export type LocalAaPairResult = z.infer<typeof LocalAaPairResultSchema>
export const LocalAaPairCompletionSchema = z.union([
  docker.LocalAaPairCompletionV1Schema,
  result.LocalAaPairCompletionV2Schema,
])
export type LocalAaPairCompletion = z.infer<typeof LocalAaPairCompletionSchema>
export const LocalAaPairSummarySchema = z.union([
  docker.LocalAaPairSummaryV1Schema,
  result.LocalAaPairSummaryV2Schema,
])
export type LocalAaPairSummary = z.infer<typeof LocalAaPairSummarySchema>
export type LocalAaExecutionAssurance =
  | docker.LocalAaExecutionAssuranceV1
  | result.LocalAaExecutionAssuranceV2
export function verifyLocalAaPairPlan(input: unknown, key: Uint8Array): LocalAaPairPlan {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  const value = LocalAaPairPlanSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_pair_plan.v1":
      return docker.verifyLocalAaPairPlan(value, key)
    case "goppi.local_aa_pair_plan.v2":
      return plan.verifyNativeAaPairPlan(value, key)
    default:
      return assertNever(value)
  }
}
export function verifyLocalAaPairEnrollment(
  input: unknown,
  key: Uint8Array,
): LocalAaPairEnrollment {
  const value = LocalAaPairEnrollmentSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_pair_enrollment.v1":
      return docker.verifyLocalAaPairEnrollment(value, key)
    case "goppi.local_aa_pair_enrollment.v2":
      return evidence.verifyNativeAaEnrollment(value, key)
    default:
      return assertNever(value)
  }
}
export function verifyLocalAaProcessObservation(
  input: unknown,
  key: Uint8Array,
): LocalAaProcessObservation {
  const value = LocalAaProcessObservationSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_process_observation.v1":
      return docker.verifyLocalAaProcessObservation(value, key)
    case "goppi.local_aa_process_observation.v2":
      return evidence.verifyNativeAaObservation(value, key)
    default:
      return assertNever(value)
  }
}
export function verifyLocalAaParsedOutcome(input: unknown, key: Uint8Array): LocalAaParsedOutcome {
  const value = LocalAaParsedOutcomeSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_parsed_outcome.v1":
      return docker.verifyLocalAaParsedOutcome(value, key)
    case "goppi.local_aa_parsed_outcome.v2":
      return evidence.verifyNativeAaOutcome(value, key)
    default:
      return assertNever(value)
  }
}
export function verifyLocalAaPairResult(input: unknown, key: Uint8Array): LocalAaPairResult {
  const value = LocalAaPairResultSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_pair_result.v1":
      return docker.verifyLocalAaPairResult(value, key)
    case "goppi.local_aa_pair_result.v2":
      return result.verifyNativeAaResult(value, key)
    default:
      return assertNever(value)
  }
}
export function verifyLocalAaPairCompletion(
  input: unknown,
  key: Uint8Array,
): LocalAaPairCompletion {
  const value = LocalAaPairCompletionSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_pair_completion.v1":
      return docker.verifyLocalAaPairCompletion(value, key)
    case "goppi.local_aa_pair_completion.v2":
      return result.verifyNativeAaCompletion(value, key)
    default:
      return assertNever(value)
  }
}
export function calculateLocalAaAuthoringDigest(input: unknown): string {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  const value = LocalAaPairPlanAuthoringSchema.parse(input)
  switch (value.schema) {
    case "goppi.local_aa_pair_plan_authoring.v1":
      return docker.calculateLocalAaAuthoringDigest(value)
    case "goppi.local_aa_pair_plan_authoring.v2":
      return nativeAaDigest("plan-authoring", value)
    default:
      return assertNever(value)
  }
}
export function createLocalAaPairPlan(
  input: Parameters<typeof docker.createLocalAaPairPlan>[0],
): LocalAaPairPlan {
  assertNotRemovedGoppiDocumentWithPolicy(input.authoring)
  const value = LocalAaPairPlanAuthoringSchema.parse(input.authoring)
  switch (value.schema) {
    case "goppi.local_aa_pair_plan_authoring.v1":
      return docker.createLocalAaPairPlan(input)
    case "goppi.local_aa_pair_plan_authoring.v2":
      return plan.createNativeAaPairPlan(input)
    default:
      return assertNever(value)
  }
}
export function createLocalAaPairSummary(
  resultInput: unknown,
  completionInput: unknown,
): LocalAaPairSummary {
  const value = LocalAaPairResultSchema.parse(resultInput)
  const completion = LocalAaPairCompletionSchema.parse(completionInput)
  if (
    completion.alias !== value.alias ||
    completion.aa_run_id !== value.aa_run_id ||
    completion.plan_digest !== value.plan_digest ||
    completion.enrollment_digest !== value.enrollment_digest ||
    completion.result_digest !== value.content_digest
  )
    throw new LocalAaError("LOCAL_AA_COMMITTED_RESULT_INVALID")
  switch (value.schema) {
    case "goppi.local_aa_pair_result.v1":
      return docker.createLocalAaPairSummary(value, completion)
    case "goppi.local_aa_pair_result.v2": {
      if (completion.schema !== "goppi.local_aa_pair_completion.v2")
        throw new LocalAaError("LOCAL_AA_COMMITTED_RESULT_INVALID")
      const root = `.goppi/aa-pairs/${value.alias}`
      return result.LocalAaPairSummaryV2Schema.parse({
        schema: "goppi.local_aa_pair_summary.v2",
        backend: "native",
        alias: value.alias,
        aa_run_id: value.aa_run_id,
        status: value.status,
        terminal_reason: value.terminal_reason,
        result_digest: value.content_digest,
        completion_digest: completion.content_digest,
        planned_pairs: value.projection.planned_pairs,
        complete_pairs: value.projection.complete_pairs,
        missing_pairs: value.projection.missing_pairs,
        paired_counts: value.projection.paired_counts,
        ...(value.projection.descriptive_interval === undefined
          ? {}
          : { descriptive_interval: value.projection.descriptive_interval }),
        target_improvement: {
          read: value.projection.target_improvement.read,
          minimum_pairs: value.projection.target_improvement.minimum_pairs,
          minimum_meaningful_improvement:
            value.projection.target_improvement.minimum_meaningful_improvement,
        },
        execution_assurance: value.execution_assurance,
        limitations: value.limitations,
        private_data_access: "possible",
        artifacts: {
          plan: `${root}/plan.json`,
          enrollment: `${root}/enrollment.json`,
          result: `${root}/result.json`,
          completion: `${root}/completed.json`,
        },
      })
    }
    default:
      return assertNever(value)
  }
}
export function serializeLocalAaPairSummary(input: unknown): string {
  return `${canonicalJson(LocalAaPairSummarySchema.parse(input))}\n`
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected A/A backend: ${JSON.stringify(value)}`)
}
