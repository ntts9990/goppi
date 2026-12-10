import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  GateClaimPolicyPayloadSchema,
  GateClaimPolicySchema,
  sealGateClaimPolicy,
} from "../../evidence/gate-claim-policy.js"
import {
  calculateMeasurementPolicyDigest,
  MeasurementPolicyV1Schema,
  MeasurementPolicyV2Schema,
} from "../../measurement/policy.js"
import { type ReadProjectFileOptions, readProjectFile } from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import {
  NativeAuthoringRunnerSchema,
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"

export {
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"

const authoringObject = z
  .object({
    schema: z.literal("goppi.local_native_cycle_plan_authoring.v1"),
    backend: z.literal("native"),
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    proposal: z.string().min(1),
    runner: NativeAuthoringRunnerSchema,
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
    repeats: z.number().int().min(1).max(100),
    measurement_policy: z
      .union([MeasurementPolicyV1Schema, MeasurementPolicyV2Schema])
      .refine((policy) => policy.profile === "stable", {
        message: "local native cycle requires stable measurement",
      }),
    gate_policy: GateClaimPolicyPayloadSchema,
    holdout_exposure: z
      .object({ mode: z.literal("local_receipt_v1") })
      .strict()
      .readonly()
      .optional(),
  })
  .strict()
function validatePolicy(
  value: {
    readonly repeats: number
    readonly measurement_policy: { readonly expected_repeats: number; readonly schema: string }
    readonly holdout_exposure?: Readonly<{ readonly mode: string }> | undefined
    readonly gate_policy: z.infer<typeof GateClaimPolicyPayloadSchema>
  },
  context: z.RefinementCtx,
) {
  if (
    value.holdout_exposure !== undefined &&
    value.measurement_policy.schema !== "goppi.measurement_policy.v2"
  )
    context.addIssue({ code: "custom", message: "holdout exposure requires measurement policy v2" })
  if (value.repeats !== value.measurement_policy.expected_repeats)
    context.addIssue({
      code: "custom",
      message: "repeat count must match measurement policy",
      path: ["measurement_policy", "expected_repeats"],
    })
  if (
    !value.gate_policy.required_claims.held_out.some(
      (claim) => claim.claim_id === "confirmation_readiness" && claim.effect === "validity",
    )
  )
    context.addIssue({
      code: "custom",
      message: "held-out confirmation readiness must remain a validity requirement",
      path: ["gate_policy", "required_claims", "held_out"],
    })
}
export const LocalNativeCyclePlanAuthoringSchema = authoringObject
  .readonly()
  .superRefine((value, context) => {
    validatePolicy(value, context)
    if (containsUndefined(value))
      context.addIssue({
        code: "custom",
        message: "optional fields must be omitted rather than undefined",
      })
  })
export type LocalNativeCyclePlanAuthoring = z.infer<typeof LocalNativeCyclePlanAuthoringSchema>
const payloadSchema = authoringObject
  .extend({
    schema: z.literal("goppi.local_native_cycle_plan.v1"),
    approved_draft: DigestSchema,
    proposal: DigestSchema,
    runner: NativeRunnerSchema,
    gate_policy: GateClaimPolicySchema,
    measurement_policy_digest: DigestSchema,
    gate_policy_digest: DigestSchema,
  })
  .strict()
export const LocalNativeCyclePlanSchema = payloadSchema
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((plan, context) => {
    validatePolicy(plan, context)
    if (containsUndefined(plan)) {
      context.addIssue({
        code: "custom",
        message: "optional fields must be omitted rather than undefined",
      })
      return
    }
    const { content_digest, ...payload } = plan
    if (
      content_digest !== planDigest(payload) ||
      plan.measurement_policy_digest !==
        calculateMeasurementPolicyDigest(plan.measurement_policy) ||
      plan.gate_policy_digest !== plan.gate_policy.content_digest
    )
      context.addIssue({ code: "custom", message: "native plan identity mismatch" })
  })
export type LocalNativeCyclePlan = z.infer<typeof LocalNativeCyclePlanSchema>
export class NativePlanError extends Error {
  constructor(readonly code: "NATIVE_GUARANTEE_UNSUPPORTED" | "NATIVE_PLAN_DIGEST_MISMATCH") {
    super(code)
    this.name = "NativePlanError"
  }
}
export function createLocalNativeCyclePlan(
  input: unknown,
  resolved: Readonly<{ approvedDraftDigest: string; proposalDigest: string }>,
): LocalNativeCyclePlan {
  const authoring = parseLocalNativeCyclePlanAuthoring(input)
  const gate = sealGateClaimPolicy(authoring.gate_policy)
  const payload = payloadSchema.parse({
    ...authoring,
    schema: "goppi.local_native_cycle_plan.v1",
    approved_draft: resolved.approvedDraftDigest,
    proposal: resolved.proposalDigest,
    gate_policy: gate,
    measurement_policy_digest: calculateMeasurementPolicyDigest(authoring.measurement_policy),
    gate_policy_digest: gate.content_digest,
  })
  return LocalNativeCyclePlanSchema.parse({ ...payload, content_digest: planDigest(payload) })
}
export async function storeLocalNativeCyclePlan(
  root: string,
  input: unknown,
): Promise<LocalNativeCyclePlan> {
  const plan = LocalNativeCyclePlanSchema.parse(input)
  await writeImmutableProjectJson(root, planPath(plan.content_digest), plan)
  return plan
}
export async function loadLocalNativeCyclePlan(
  root: string,
  digest: string,
  options: ReadProjectFileOptions = {},
): Promise<LocalNativeCyclePlan> {
  const plan = LocalNativeCyclePlanSchema.parse(
    JSON.parse(await readProjectFile(root, planPath(digest), options)),
  )
  if (plan.content_digest !== digest) throw new NativePlanError("NATIVE_PLAN_DIGEST_MISMATCH")
  return plan
}
function planPath(digest: string): string {
  return `.goppi/native-plans/${DigestSchema.parse(digest).slice(7)}.json`
}
function planDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:local-native-cycle-plan:v1", canonicalJson(payload)])
}
function rejectUnsupportedGuarantees(value: unknown): void {
  if (typeof value !== "object" || value === null) return
  for (const [key, entry] of Object.entries(value)) {
    if (
      [
        "memory_bytes",
        "cpu_count",
        "pids",
        "network",
        "network_isolation",
        "tmpfs_bytes",
        "work_tmpfs_bytes",
        "docker_cli_timeout_ms",
        "image_repo_digest",
      ].includes(key)
    )
      throw new NativePlanError("NATIVE_GUARANTEE_UNSUPPORTED")
    rejectUnsupportedGuarantees(entry)
  }
}

function containsUndefined(value: unknown): boolean {
  if (value === undefined) return true
  return typeof value === "object" && value !== null && Object.values(value).some(containsUndefined)
}

export function parseLocalNativeCyclePlanAuthoring(input: unknown): LocalNativeCyclePlanAuthoring {
  rejectUnsupportedGuarantees(input)
  return LocalNativeCyclePlanAuthoringSchema.parse(input)
}
