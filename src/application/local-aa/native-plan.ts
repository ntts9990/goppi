import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import {
  assertGateStatement,
  assertNotRemovedGoppiDocumentWithPolicy,
} from "../../measurement/document-version.js"
import { calculateMeasurementPolicyDigest } from "../../measurement/policy.js"
import {
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "../live-execution/native-plan.js"
import { LocalAaPairPlanAuthoringV1Schema } from "./contracts.js"
import {
  checkNativeAaContent,
  nativeAaDigest,
  sealNativeAa,
  verifyNativeAa,
} from "./native-authentication.js"

const authoringObject = z
  .object({
    ...LocalAaPairPlanAuthoringV1Schema.unwrap().shape,
    schema: z.literal("goppi.local_aa_pair_plan_authoring.v2"),
    backend: z.literal("native"),
    runner: NativeRunnerSchema.refine(
      (runner) => runner.profile === "deterministic_node_conformance",
      "A/A requires deterministic conformance",
    ),
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
  })
  .strict()
export const LocalAaPairPlanAuthoringV2Schema = authoringObject.readonly()
export type LocalAaPairPlanAuthoringV2 = z.infer<typeof LocalAaPairPlanAuthoringV2Schema>
export const NativeAaPlanPayloadSchema = authoringObject
  .extend({
    schema: z.literal("goppi.local_aa_pair_plan.v2"),
    approved_draft: DigestSchema,
    authoring_reference: z.string().min(1),
    authoring_digest: DigestSchema,
    measurement_policy_digest: DigestSchema,
  })
  .strict()
  .readonly()
export const LocalAaPairPlanV2Schema = NativeAaPlanPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((plan, context) => {
    checkNativeAaContent(plan, "plan", context)
    const {
      schema: _schema,
      approved_draft: _draft,
      authoring_reference,
      authoring_digest: _authoring,
      measurement_policy_digest: _policy,
      content_digest: _digest,
      authentication_tag: _tag,
      ...shared
    } = plan
    const authoring = LocalAaPairPlanAuthoringV2Schema.parse({
      ...shared,
      schema: "goppi.local_aa_pair_plan_authoring.v2",
      approved_draft: authoring_reference,
    })
    if (
      plan.authoring_digest !== nativeAaDigest("plan-authoring", authoring) ||
      plan.measurement_policy_digest !== calculateMeasurementPolicyDigest(plan.measurement_policy)
    )
      context.addIssue({ code: "custom", message: "native A/A plan binding mismatch" })
  })
export type LocalAaPairPlanV2 = z.infer<typeof LocalAaPairPlanV2Schema>
export function createNativeAaPairPlan(input: {
  readonly forSelfImprovementGate?: boolean
  readonly authoring: unknown
  readonly approvedDraftDigest: string
  readonly integrityKey: Uint8Array
}): LocalAaPairPlanV2 {
  assertNotRemovedGoppiDocumentWithPolicy(input.authoring)
  assertGateStatement("lock", input.forSelfImprovementGate)
  const authoring = LocalAaPairPlanAuthoringV2Schema.parse(input.authoring)
  return sealNativeAa(
    LocalAaPairPlanV2Schema,
    "plan",
    NativeAaPlanPayloadSchema.parse({
      ...authoring,
      schema: "goppi.local_aa_pair_plan.v2",
      approved_draft: input.approvedDraftDigest,
      authoring_reference: authoring.approved_draft,
      authoring_digest: nativeAaDigest("plan-authoring", authoring),
      measurement_policy_digest: calculateMeasurementPolicyDigest(authoring.measurement_policy),
    }),
    input.integrityKey,
  )
}
export const verifyNativeAaPairPlan = (input: unknown, key: Uint8Array) => {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  return verifyNativeAa(LocalAaPairPlanV2Schema, "plan", input, key)
}
