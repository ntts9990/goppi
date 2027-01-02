import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  ComparisonGatePayloadSchema,
  ComparisonGateSchema,
  sealGateClaimPolicy,
} from "../../evidence/gate-claim-policy.js"
import {
  type AnalysisPlan,
  AnalysisPlanSchema,
  analysisPlanUsesRepeatMean,
  calculateAnalysisPlanDigest,
} from "../../measurement/analysis-plan.js"
import {
  assertNotRemovedGoppiDocumentWithPolicy,
  COMPARISON_POLICY_SCHEMA_V3,
} from "../../measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  MeasurementPolicySchema,
} from "../../measurement/policy.js"
import { type ReadProjectFileOptions, readProjectFile } from "../../project/artifacts.js"
import {
  ArmScheduleError,
  ArmScheduleSchema,
  type ArmScheduleStageCases,
  calculateArmScheduleSeed,
  createArmSchedule,
} from "./arm-schedule.js"
import {
  NativeAuthoringRunnerSchema,
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"
import { assertPiModelDeclaration } from "./pi-declared-model.js"
import {
  AuthoringMeasurementPolicySchema,
  checkComparisonLock,
  checkPolicyAuthoring,
  type GateStatement,
  normalizeComparisonDeclaration,
  storePlanLock,
  validatePlanPolicy,
} from "./plan-policy.js"

export {
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"

/** The authoring version that seals a per-case arm order, and the one goppi writes for new work. */
export const SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA = "goppi.local_native_cycle_plan_authoring.v2"

/**
 * The version whose sealed plan carries `arm_schedule`: the two sessions of a case run one after
 * the other and the sealed schedule decides which arm starts. The author writes no order.
 */
const authoringObject = z
  .object({
    schema: z.literal(SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA),
    backend: z.literal("native"),
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    proposal: z.string().min(1),
    runner: NativeAuthoringRunnerSchema,
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
    repeats: z.number().int().min(1).max(100),
    measurement_policy: AuthoringMeasurementPolicySchema,
    independence_declared: z.boolean().nullish(),
    gate_policy: ComparisonGatePayloadSchema,
    holdout_exposure: z
      .object({ mode: z.literal("local_receipt_v1") })
      .strict()
      .readonly()
      .optional(),
    /** Sealed with the plan, before any stage runs; omitted plans keep their earlier digest. */
    analysis_plan: AnalysisPlanSchema.optional(),
  })
  .strict()
function validatePolicy(
  value: {
    readonly repeats: number
    readonly measurement_policy: z.infer<typeof MeasurementPolicySchema>
    readonly holdout_exposure?: Readonly<{ readonly mode: string }> | undefined
    readonly gate_policy: z.infer<typeof ComparisonGatePayloadSchema>
    readonly analysis_plan?: AnalysisPlan | undefined
  },
  context: z.RefinementCtx,
) {
  if (value.analysis_plan !== undefined)
    validateAnalysisPlanDesign(value.analysis_plan, value, context)
  validatePlanPolicy(value, context)
}
/**
 * A native cycle compares one baseline and one candidate per planned case, graded by the single
 * deterministic verifier the plan seals, so the selection input must declare that design.
 */
function validateAnalysisPlanDesign(
  analysis: AnalysisPlan,
  value: Readonly<{ repeats: number }>,
  context: z.RefinementCtx,
) {
  const { structure, counts } = analysis.selection_input
  const issue = (message: string, path: readonly (string | number)[]) =>
    context.addIssue({ code: "custom", message, path: ["analysis_plan", ...path] })
  if (structure.arms !== 2 || structure.pairing !== "paired_by_case")
    issue("a native cycle has two arms paired by case", ["selection_input", "structure"])
  if (!structure.planned_inventory)
    issue("a native cycle runs a planned case inventory", [
      "selection_input",
      "structure",
      "planned_inventory",
    ])
  if (counts.judges !== 1)
    issue("a native cycle has one deterministic verifier", ["selection_input", "counts", "judges"])
  if (counts.runs !== value.repeats)
    issue("runs must equal the planned repeat count", ["selection_input", "counts", "runs"])
  if (value.repeats < 2 && analysisPlanUsesRepeatMean(analysis))
    issue("a repeat mean needs at least two repeats", ["primary_specification"])
}
export const LocalNativeCyclePlanAuthoringSchema = authoringObject
  .transform((plan) => normalizeComparisonDeclaration(plan))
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
/** Everything a v2 plan seals except its schedule: the content the schedule seed is taken from. */
const scheduledContentSchema = authoringObject
  .extend({
    schema: z.literal("goppi.local_native_cycle_plan.v2"),
    approved_draft: DigestSchema,
    proposal: DigestSchema,
    runner: NativeRunnerSchema,
    measurement_policy: MeasurementPolicySchema,
    gate_policy: ComparisonGateSchema,
    measurement_policy_digest: DigestSchema,
    gate_policy_digest: DigestSchema,
    analysis_plan_digest: DigestSchema.optional(),
  })
  .strict()
const scheduledPayloadSchema = scheduledContentSchema.extend({ arm_schedule: ArmScheduleSchema })
function validatePlanIdentity(
  plan: z.output<typeof scheduledPayloadSchema> & Readonly<{ content_digest: string }>,
  context: z.RefinementCtx,
): void {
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
    plan.measurement_policy_digest !== calculateMeasurementPolicyDigest(plan.measurement_policy) ||
    plan.gate_policy_digest !== plan.gate_policy.content_digest ||
    plan.analysis_plan_digest !==
      (plan.analysis_plan === undefined
        ? undefined
        : calculateAnalysisPlanDigest(plan.analysis_plan))
  )
    context.addIssue({ code: "custom", message: "native plan identity mismatch" })
}
export const LocalNativeCyclePlanSchema = scheduledPayloadSchema
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((plan, context) => {
    validatePlanIdentity(plan, context)
    if (containsUndefined(plan)) return
    // The sealed seed must follow from the other plan content, and the table must cover each repeat.
    const { content_digest: _digest, arm_schedule: schedule, ...content } = plan
    if (
      schedule.seed !== calculateArmScheduleSeed(content) ||
      schedule.stages.some((stage) => stage.repeats.length !== plan.repeats)
    )
      context.addIssue({
        code: "custom",
        message: "arm schedule does not follow from the plan content",
        path: ["arm_schedule"],
      })
  })
export type LocalNativeCyclePlan = z.infer<typeof LocalNativeCyclePlanSchema>
export class NativePlanError extends Error {
  constructor(readonly code: "NATIVE_GUARANTEE_UNSUPPORTED" | "NATIVE_PLAN_DIGEST_MISMATCH") {
    super(code)
    this.name = "NativePlanError"
  }
}
/**
 * Every native plan seals an arm schedule from the case IDs of each stage, in the run order of the
 * approved partition, and from the other plan content.
 */
export function createLocalNativeCyclePlan(
  input: unknown,
  resolved: GateStatement &
    Readonly<{
      approvedDraftDigest: string
      proposalDigest: string
      stageCases?: ArmScheduleStageCases
    }>,
): LocalNativeCyclePlan {
  assertNativePlanDocumentVersions(input)
  checkPolicyAuthoring(input, resolved)
  const authoring = parseLocalNativeCyclePlanAuthoring(input)
  assertPiModelDeclaration(authoring.runner)
  if (resolved.stageCases === undefined) throw new ArmScheduleError("ARM_SCHEDULE_CASES_REQUIRED")
  checkComparisonLock(authoring, resolved.stageCases)
  const gate = sealGateClaimPolicy(
    authoring.gate_policy,
    authoring.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V3,
  )
  const unscheduled = {
    ...authoring,
    approved_draft: resolved.approvedDraftDigest,
    proposal: resolved.proposalDigest,
    gate_policy: gate,
    measurement_policy_digest: calculateMeasurementPolicyDigest(authoring.measurement_policy),
    gate_policy_digest: gate.content_digest,
    ...(authoring.analysis_plan === undefined
      ? {}
      : { analysis_plan_digest: calculateAnalysisPlanDigest(authoring.analysis_plan) }),
  }
  // The seed covers the plan as it is stored, defaults included, so parse before hashing.
  const content = scheduledContentSchema.parse({
    ...unscheduled,
    schema: "goppi.local_native_cycle_plan.v2",
  })
  const payload = scheduledPayloadSchema.parse({
    ...content,
    arm_schedule: createArmSchedule({
      seed: calculateArmScheduleSeed(content),
      repeats: authoring.repeats,
      stageCases: resolved.stageCases,
    }),
  })
  return LocalNativeCyclePlanSchema.parse({ ...payload, content_digest: planDigest(payload) })
}
export async function storeLocalNativeCyclePlan(
  root: string,
  input: unknown,
  statement: GateStatement = {},
): Promise<LocalNativeCyclePlan> {
  assertNativePlanDocumentVersions(input)
  const plan = LocalNativeCyclePlanSchema.parse(input)
  await storePlanLock(root, planPath(plan.content_digest), plan, statement)
  return plan
}
export async function loadLocalNativeCyclePlan(
  root: string,
  digest: string,
  options: ReadProjectFileOptions = {},
): Promise<LocalNativeCyclePlan> {
  const raw: unknown = JSON.parse(await readProjectFile(root, planPath(digest), options))
  assertNativePlanDocumentVersions(raw)
  const plan = LocalNativeCyclePlanSchema.parse(raw)
  if (plan.content_digest !== digest) throw new NativePlanError("NATIVE_PLAN_DIGEST_MISMATCH")
  return plan
}
function planPath(digest: string): string {
  return `.goppi/native-plans/${DigestSchema.parse(digest).slice(7)}.json`
}
const PLAN_DIGEST_DOMAINS = {
  "goppi.local_native_cycle_plan.v2": "goppi:local-native-cycle-plan:v2",
} as const satisfies Readonly<Record<LocalNativeCyclePlan["schema"], string>>
function planDigest(payload: Readonly<{ schema: LocalNativeCyclePlan["schema"] }>): string {
  return calculateLengthPrefixedSha256([
    PLAN_DIGEST_DOMAINS[payload.schema],
    canonicalJson(payload),
  ])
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
  assertNativePlanDocumentVersions(input)
  rejectUnsupportedGuarantees(input)
  return LocalNativeCyclePlanAuthoringSchema.parse(input)
}

function assertNativePlanDocumentVersions(document: unknown): void {
  assertNotRemovedGoppiDocumentWithPolicy(document)
}
