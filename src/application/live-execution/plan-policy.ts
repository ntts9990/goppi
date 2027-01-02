import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  ComparisonGatePayloadSchema,
  type GateClaimPolicyPayload,
  GateClaimPolicyPayloadSchema,
} from "../../evidence/gate-claim-policy.js"
import { comparisonCasesNeeded, type EnoughCases } from "../../measurement/comparison-question.js"
import {
  COMPARISON_EXCHANGE_MAX_ROWS,
  type ComparisonPlanLockRefusalCode,
  materializeAuthoringDefaults,
  validateComparisonPlanLock,
} from "../../measurement/comparison-question-plan-lock.js"
import { comparisonPolicyProblem, refusal } from "../../measurement/comparison-question-record.js"
import {
  assertGateStatement,
  COMPARISON_POLICY_SCHEMA_V2,
  COMPARISON_POLICY_SCHEMA_V3,
} from "../../measurement/document-version.js"
import {
  type MeasurementPolicy,
  MeasurementPolicySchema,
  type MeasurementPolicyV2,
} from "../../measurement/policy.js"
import {
  ProjectReadBudgetExceededError,
  type ReadProjectFileOptions,
  readProjectFile,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import type { ArmSchedule, ArmScheduleStageCases } from "./arm-schedule.js"

export class PlanPolicyError extends Error {
  constructor(
    readonly code: ComparisonPlanLockRefusalCode,
    message: string,
    readonly remediation = message,
  ) {
    super(message)
    this.name = "PlanPolicyError"
  }
}

type PolicyPlan = Readonly<{
  measurement_policy: MeasurementPolicy
  independence_declared?: boolean | null | undefined
  gate_policy: GateClaimPolicyPayload
  repeats: number
}>
type StoredPlan = PolicyPlan &
  Readonly<{ schema: string; content_digest: string; arm_schedule: ArmSchedule }>
export type GateStatement = Readonly<{ forSelfImprovementGate?: boolean }>

function claimsOf(gate: GateClaimPolicyPayload) {
  const { held_in, held_out } = gate.required_claims
  return {
    held_in: held_in.map((item) => item.claim_id),
    held_out: held_out.map((item) => item.claim_id),
  }
}

/** Apply producer defaults only on authoring input. A stored document must already contain them. */
export const AuthoringMeasurementPolicySchema = z.preprocess((value) => {
  if (
    !value ||
    typeof value !== "object" ||
    !("schema" in value) ||
    value.schema !== COMPARISON_POLICY_SCHEMA_V3
  )
    return value
  const { schema, ...fields } = value
  return { schema, ...materializeAuthoringDefaults(fields) }
}, MeasurementPolicySchema)

/** Check versions before parsing a worksheet, preserving the comparison table's refusal codes. */
export function checkPolicyAuthoring(input: unknown, statement: GateStatement) {
  if (!input || typeof input !== "object" || !("measurement_policy" in input)) return
  const policy = input.measurement_policy
  const { schema, ...fields } =
    policy && typeof policy === "object" && "schema" in policy ? policy : { schema: undefined }
  if (schema !== COMPARISON_POLICY_SCHEMA_V3) {
    const checked = validateComparisonPlanLock({
      policy_schema: schema,
      stated_for_the_gate: statement.forSelfImprovementGate,
      repeats: undefined,
    })
    if (checked.kind === "refused")
      throw new PlanPolicyError(checked.code, checked.message, checked.remediation)
    return
  }
  const gate = ComparisonGatePayloadSchema.safeParse(
    "gate_policy" in input ? input.gate_policy : undefined,
  )
  if (!gate.success) {
    const invalid = refusal(
      "RECORD_FORM_INVALID",
      " Supply unique claim IDs in each gate stage. Lists may be empty.",
    )
    throw new PlanPolicyError(invalid.code, invalid.message)
  }
  const problem = comparisonPolicyProblem(materializeAuthoringDefaults(fields), claimsOf(gate.data))
  if (problem) throw new PlanPolicyError(problem.code, problem.message)
  if (!AuthoringMeasurementPolicySchema.safeParse(policy).success) {
    const invalid = refusal("RECORD_FORM_INVALID")
    throw new PlanPolicyError(invalid.code, invalid.message)
  }
}

export function normalizeComparisonDeclaration<T extends PolicyPlan>(plan: T): T {
  return plan.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V3
    ? { ...plan, independence_declared: plan.independence_declared ?? null }
    : plan
}

export function validatePlanPolicy(plan: PolicyPlan, context: z.RefinementCtx) {
  const { measurement_policy: policy, gate_policy: gate } = plan
  if (policy.schema === COMPARISON_POLICY_SCHEMA_V3) {
    const { schema: _schema, ...fields } = policy
    const problem = comparisonPolicyProblem(fields, claimsOf(gate))
    if (problem)
      context.addIssue({
        code: "custom",
        message: problem.message,
        params: { comparison: problem.code },
        path: ["gate_policy"],
      })
    return
  }
  if (Object.hasOwn(plan, "independence_declared"))
    context.addIssue({
      code: "custom",
      path: ["independence_declared"],
      message: "independence_declared requires measurement_policy.v3",
    })
  if (plan.repeats !== policy.expected_repeats)
    context.addIssue({
      code: "custom",
      message: "repeat count must match measurement policy",
      path: ["measurement_policy", "expected_repeats"],
    })
  const legacy = GateClaimPolicyPayloadSchema.safeParse({
    schema: gate.schema,
    required_claims: gate.required_claims,
  })
  if (!legacy.success)
    context.addIssue({
      code: "custom",
      message: "gate stages must have required claims",
      path: ["gate_policy", "required_claims"],
    })
  else if (
    !legacy.data.required_claims.held_out.some(
      (claim) => claim.claim_id === "confirmation_readiness" && claim.effect === "validity",
    )
  )
    context.addIssue({
      code: "custom",
      message: "held-out confirmation readiness must remain a validity requirement",
      path: ["gate_policy", "required_claims", "held_out"],
    })
}

function comparisonStructure(plan: PolicyPlan, cases: ArmScheduleStageCases) {
  const claims = claimsOf(plan.gate_policy)
  const stage = (name: "held_in" | "held_out") => ({
    cases: cases[name].map((id) => ({ case: id })),
    required_claims: claims[name],
  })
  return {
    third_arm: false,
    has_groups: false,
    independence_declared: plan.independence_declared ?? null,
    stages: { held_in: stage("held_in"), held_out: stage("held_out") },
  }
}

export function checkComparisonLock(plan: PolicyPlan, cases: ArmScheduleStageCases) {
  const { schema, ...fields } = plan.measurement_policy
  if (schema !== COMPARISON_POLICY_SCHEMA_V3) return
  const check = validateComparisonPlanLock({
    policy_schema: schema,
    policy_fields: fields,
    repeats: plan.repeats,
    same_batch_cases: cases.same_batch.length,
    plan: comparisonStructure(plan, cases),
  })
  if (check.kind === "refused") throw new PlanPolicyError(check.code, check.message)
  return check.kind === "locked" ? check : undefined
}

function scheduledCases(plan: StoredPlan): ArmScheduleStageCases | undefined {
  const [same, heldIn, heldOut] = plan.arm_schedule.stages
  if (!same || !heldIn || !heldOut) return
  return {
    same_batch: same.case_ids,
    held_in: heldIn.case_ids,
    held_out: heldOut.case_ids,
  }
}

export function sealedComparisonLock(plan: StoredPlan) {
  const cases = scheduledCases(plan)
  return cases && checkComparisonLock(plan, cases)
}

/**
 * Tells the author of a comparison which result its number of cases cannot give, and which number can.
 * It is empty if the number is enough. The plan and the lock do not have this text.
 */
export function comparisonCaseLimitations(plan: StoredPlan): readonly string[] {
  const { schema, ...fields } = plan.measurement_policy
  const scheduled = scheduledCases(plan)
  if (schema !== COMPARISON_POLICY_SCHEMA_V3 || !("question" in fields) || !scheduled) return []
  const isImprovement = fields.question === "improvement"
  // The exchange has a row for each arm and repeat. `same_batch` and `held_in` have the same cases.
  const pairs = COMPARISON_EXCHANGE_MAX_ROWS / 2 / plan.repeats
  const largest = isImprovement
    ? (pairs - scheduled.held_out.length) / 2
    : pairs - scheduled.same_batch.length - scheduled.held_in.length
  const { stage, cases, enough } = comparisonCasesNeeded(
    { ...fields, ...comparisonStructure(plan, scheduled), source: "goppi" },
    Math.floor(largest),
  )
  if (enough === null) return []
  const limitation = isImprovement
    ? "This number cannot give better, even if every case improves."
    : "If no case changes, this number cannot give not_worse."
  const advice =
    enough.length > 0
      ? `${isImprovement ? "That" : "With no change, not_worse"} needs ${caseRanges(stage, enough)}. This is a minimum, not a recommended number. More repeats do not replace cases.`
      : "margin" in fields && fields.margin === "0"
        ? "The margin is 0, so more cases do not change this. Only improved cases can give not_worse."
        : `With the repeats and the other cases of this plan, no number of ${stage} cases within the exchange row limit is enough.`
  const planned = `This plan has ${cases} ${stage} ${cases === 1 ? "case" : "cases"}.`
  return [`${planned} ${limitation} ${advice}`]
}

/** For example `at least 15 held_out cases`, or `196 to 200 held_out cases, or 230 or more`. */
function caseRanges(stage: string, [first, second]: readonly EnoughCases[]): string {
  if (first === undefined) return ""
  if (first.to === null) return `at least ${first.from} ${stage} cases`
  const range = first.from === first.to ? `${first.from}` : `${first.from} to ${first.to}`
  return `${range} ${stage} cases${second === undefined ? "" : `, or ${second.from} or more`}`
}

export function gateRecord(plan: { content_digest: string }) {
  return {
    schema: "goppi.self_improvement_gate_lock.v1",
    plan_digest: plan.content_digest,
    stated_for_the_gate: true,
  }
}
function gatePath(backend: "native" | "docker", digest: string) {
  return `.goppi/${backend}-plans/${digest.slice(7)}.gate.json`
}

export async function hasGateRecord(
  root: string,
  planDigest: string,
  path: string,
  options: ReadProjectFileOptions = {},
) {
  const record = await readProjectFile(root, path, { ...options, maxBytes: 1024 }).catch(
    (cause) => {
      if (cause instanceof ProjectReadBudgetExceededError) throw cause
      return undefined
    },
  )
  return record === canonicalJson(gateRecord({ content_digest: planDigest })) + "\n"
}

export async function hasReservationGate(
  root: string,
  reservation: Readonly<{
    backend: "native" | "docker"
    plan_digest: string
    for_self_improvement_gate?: true | undefined
  }>,
  options: ReadProjectFileOptions,
) {
  return (
    reservation.for_self_improvement_gate === true &&
    (await hasGateRecord(
      root,
      reservation.plan_digest,
      gatePath(reservation.backend, reservation.plan_digest),
      options,
    ))
  )
}
export async function storePlanLock(
  root: string,
  path: string,
  plan: StoredPlan,
  statement: GateStatement,
) {
  const gate = plan.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V2
  if (gate) checkPolicyAuthoring(plan, statement)
  else sealedComparisonLock(plan)
  const publication = await writeImmutableProjectJson(root, path, plan)
  if (!gate) return
  const sidecar = gatePath(
    plan.schema === "goppi.local_native_cycle_plan.v2" ? "native" : "docker",
    plan.content_digest,
  )
  // Only the first publisher may record the purpose. A crash between writes fails closed.
  if (publication === "created") await writeImmutableProjectJson(root, sidecar, gateRecord(plan))
  else if (!(await hasGateRecord(root, plan.content_digest, sidecar)))
    throw new PlanPolicyError(
      "VERSION_ONLY_FOR_THE_GATE",
      "This existing plan has no valid self-improvement gate record. Start a new test with a new plan ID.",
    )
}

export async function checkExecutionPolicy(
  root: string,
  plan: StoredPlan,
  statement: GateStatement,
  action: "start" | "continue" | "validate",
  options: ReadProjectFileOptions = {},
) {
  if (plan.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V3) {
    if (!sealedComparisonLock(plan))
      throw new PlanPolicyError("RECORD_FORM_INVALID", "Invalid comparison schedule.")
    return
  }
  const locked = await hasGateRecord(
    root,
    plan.content_digest,
    gatePath(
      plan.schema === "goppi.local_native_cycle_plan.v2" ? "native" : "docker",
      plan.content_digest,
    ),
    options,
  )
  if (action === "validate" && locked) return
  assertGateStatement(
    action === "validate" ? "start" : action,
    statement.forSelfImprovementGate,
    locked,
  )
}

export type GatePlan<T> = T & Readonly<{ measurement_policy: MeasurementPolicyV2 }>
export function assertGatePlan<T extends Pick<PolicyPlan, "measurement_policy">>(
  plan: T,
): asserts plan is GatePlan<T> {
  if (plan.measurement_policy.schema !== COMPARISON_POLICY_SCHEMA_V2)
    throw new TypeError(
      "This gate summary requires measurement policy v2. Use goppi run show for a comparison.",
    )
}
