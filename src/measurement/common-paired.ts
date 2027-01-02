import { z } from "zod"

export const COMMON_PAIRED_INPUT_SCHEMA = "goppi_eosa.paired_binary_common_input.v1" as const
export const COMMON_PAIRED_POLICY_SCHEMA = "goppi_eosa.paired_binary_common_policy.v1" as const
export const COMMON_PAIRED_RESULT_SCHEMA = "goppi_eosa.paired_binary_common_result.v1" as const
/** Only a result with two or more reasons has this version. Eosa uses v2 for another option. */
export const COMMON_PAIRED_REASONS_RESULT_SCHEMA =
  "goppi_eosa.paired_binary_common_result.v3" as const
export const COMMON_PAIRED_METHOD = "paired_case_mean_percentile_sign_flip.v1" as const

const identifier = z
  .string()
  .min(1)
  .refine((value) => value.isWellFormed())
const Observed = z
  .object({ status: z.literal("observed"), value: z.union([z.literal(0), z.literal(1)]) })
  .strict()
const Missing = z
  .object({
    status: z.literal("missing"),
    reason: z.enum([
      "infra",
      "verifier_infra",
      "exhausted_retries",
      "not_started",
      "verifier",
      "unknown",
      "abstained",
    ]),
  })
  .strict()
const EndpointFailure = z
  .object({
    status: z.literal("endpoint_failure"),
    reason: z.enum(["agent_timeout", "agent_budget", "agent_answer"]),
  })
  .strict()
const Arm = z.discriminatedUnion("status", [Observed, Missing, EndpointFailure])

export const CommonPairedInputSchema = z
  .object({
    schema: z.literal(COMMON_PAIRED_INPUT_SCHEMA),
    stage: z.enum(["same_batch", "held_in", "held_out"]),
    split: z.enum(["explore", "confirm"]),
    primary_repeat_index: z.literal(0),
    additional_repeat_slots_excluded: z.number().int().nonnegative().safe(),
    cases: z
      .array(z.object({ case_id: identifier, baseline: Arm, candidate: Arm }).strict())
      .min(1)
      .max(10_000),
  })
  .strict()

const run = identifier.nullable()
const ExternalArm = z.discriminatedUnion("status", [
  Observed.extend({ run }),
  Missing.extend({ run, reason: Missing.shape.reason.or(z.literal("unplanned_image")) }),
  EndpointFailure.extend({
    run,
    reason: EndpointFailure.shape.reason.or(z.literal("agent_build")),
  }),
])

/** External grades have no sealed session order or independently identified runner. */
export const ExternalPairedInputSchema = CommonPairedInputSchema.extend({
  schema: z.literal("goppi_eosa.paired_binary_common_input.v2"),
  source: z.literal("external"),
  one_means: z.literal("pass"),
  mixed_order_kept: z.boolean().nullable(),
  cases: z
    .array(z.strictObject({ case_id: identifier, baseline: ExternalArm, candidate: ExternalArm }))
    .min(1)
    .max(10000),
}).refine(
  (input) =>
    input.split === (input.stage === "held_out" ? "confirm" : "explore") &&
    new Set(input.cases.map((item) => item.case_id)).size === input.cases.length &&
    input.cases.every(
      ({ baseline, candidate }) => baseline.run === null || baseline.run !== candidate.run,
    ),
)

export const CommonPairedPolicySchema = z
  .object({
    schema: z.literal(COMMON_PAIRED_POLICY_SCHEMA),
    method: z.literal(COMMON_PAIRED_METHOD),
    alpha: z
      .number()
      .finite()
      .gt(0)
      .lt(0.5)
      .refine((value) => value / 2 > 0 && 1 - value / 2 < 1 && 1 - value < 1),
    case_order: z.literal("utf8_bytewise_ascending"),
    independent_units: z.boolean(),
    sign_flip_invariance: z.boolean(),
    fixed_sample: z.boolean(),
    pre_outcome_uniform_sampling: z.boolean(),
    bootstrap_replicates: z.number().int().min(64).max(10_000),
    bootstrap_indices: z.array(z.array(z.number().int().nonnegative().safe())),
    sign_flip_iterations: z.number().int().min(64).max(10_000).optional(),
    sign_vectors: z.array(z.array(z.union([z.literal(-1), z.literal(1)]))).optional(),
    max_work: z.number().int().min(1).max(1_000_000),
  })
  .strict()

export type CommonPairedInput = z.infer<typeof CommonPairedInputSchema>
export type CommonPairedPolicy = z.infer<typeof CommonPairedPolicySchema>

export class CommonPairedInputError extends Error {
  readonly name = "CommonPairedInputError"
  constructor(
    readonly code:
      | "COMMON_PAIRED_INPUT_INVALID"
      | "COMMON_PAIRED_RESULT_UNSUPPORTED" = "COMMON_PAIRED_INPUT_INVALID",
  ) {
    super(code)
  }
}

function requireValid(condition: boolean): void {
  if (!condition) throw new CommonPairedInputError()
}

export function calculateCommonPaired(inputValue: unknown, policyValue: unknown) {
  const inputParsed = z
    .union([CommonPairedInputSchema, ExternalPairedInputSchema])
    .safeParse(inputValue)
  const policyParsed = CommonPairedPolicySchema.safeParse(policyValue)
  if (!inputParsed.success || !policyParsed.success) throw new CommonPairedInputError()
  const input = inputParsed.data
  const policy = policyParsed.data
  requireValid(input.split === (input.stage === "held_out" ? "confirm" : "explore"))
  const n = input.cases.length
  const seen = new Set<string>()
  for (const item of input.cases) {
    requireValid(!seen.has(item.case_id))
    seen.add(item.case_id)
    // These v2 reasons cannot be carried by either v1 or v3 statistics reports.
    for (const arm of [item.baseline, item.candidate]) {
      if (
        arm.status !== "observed" &&
        (arm.reason === "agent_build" || arm.reason === "unplanned_image")
      )
        throw new CommonPairedInputError("COMMON_PAIRED_RESULT_UNSUPPORTED")
    }
  }
  requireValid(policy.bootstrap_indices.length === policy.bootstrap_replicates)
  requireValid(
    policy.bootstrap_indices.every((row) => row.length === n && row.every((index) => index < n)),
  )
  if (n <= 12) {
    requireValid(policy.sign_flip_iterations === undefined && policy.sign_vectors === undefined)
  } else {
    requireValid(policy.sign_flip_iterations !== undefined && policy.sign_vectors !== undefined)
    requireValid(policy.sign_vectors?.length === policy.sign_flip_iterations)
    requireValid(policy.sign_vectors?.every((row) => row.length === n) === true)
  }
  const testWork = n <= 12 ? 2 ** n * n : (policy.sign_flip_iterations ?? 0) * n
  requireValid(policy.bootstrap_replicates * n + testWork <= policy.max_work)

  const cases = [...input.cases].sort((a, b) =>
    Buffer.compare(Buffer.from(a.case_id), Buffer.from(b.case_id)),
  )
  const transitions = { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 }
  const unavailable = new Map<
    string,
    { source_status: "missing" | "endpoint_failure"; reason: string; count: number }
  >()
  let observedZero = 0
  let observedOne = 0
  let missingSlots = 0
  let endpointSlots = 0
  const differences: number[] = []
  for (const item of cases) {
    for (const arm of [item.baseline, item.candidate]) {
      if (arm.status === "observed") {
        if (arm.value === 0) observedZero += 1
        else observedOne += 1
      } else {
        if (arm.status === "missing") missingSlots += 1
        else endpointSlots += 1
        const key = `${arm.status}:${arm.reason}`
        const prior = unavailable.get(key)
        unavailable.set(key, {
          source_status: arm.status,
          reason: arm.reason,
          count: (prior?.count ?? 0) + 1,
        })
      }
    }
    if (item.baseline.status !== "observed" || item.candidate.status !== "observed") continue
    const transition =
      `${item.baseline.value === 0 ? "fail" : "pass"}_${item.candidate.value === 0 ? "fail" : "pass"}` as keyof typeof transitions
    transitions[transition] += 1
    differences.push(item.candidate.value - item.baseline.value)
  }
  const complete = differences.length
  const reasons = blockingReasons(n, complete, policy)
  const reason = reasons[0] ?? null
  const measured = reason === null
  const orderedUnavailable = [...unavailable.values()].sort((a, b) => {
    const status = Buffer.compare(Buffer.from(a.source_status), Buffer.from(b.source_status))
    return status === 0 ? Buffer.compare(Buffer.from(a.reason), Buffer.from(b.reason)) : status
  })
  const effect = measured ? sum(differences) / n : null
  const directionalCount = transitions.fail_pass - transitions.pass_fail
  const direction = measured
    ? directionalCount > 0
      ? "positive"
      : directionalCount < 0
        ? "negative"
        : "zero"
    : null
  const interval = measured ? percentileInterval(differences, policy) : null
  const test = measured ? signFlipTest(differences, policy) : null
  return {
    schema: reasons.length > 1 ? COMMON_PAIRED_REASONS_RESULT_SCHEMA : COMMON_PAIRED_RESULT_SCHEMA,
    method: COMMON_PAIRED_METHOD,
    state: measured ? "measured" : "not_measured",
    reason,
    ...(reasons.length > 1 ? { reasons } : {}),
    stage: input.stage,
    split: input.split,
    primary_repeat_index: 0,
    counts: {
      planned_cases: n,
      complete_cases: complete,
      missing_cases: n - complete,
      planned_slots: 2 * n,
      observed_zero_slots: observedZero,
      observed_one_slots: observedOne,
      endpoint_failure_slots: endpointSlots,
      missing_slots: missingSlots,
      additional_repeat_slots_excluded: input.additional_repeat_slots_excluded,
    },
    transitions,
    unavailable_by_reason: orderedUnavailable,
    effect,
    direction,
    interval,
    test,
    human_review: "required",
    merge_authorized: false,
    execution_authorized: false,
  } as const
}

/** Every reason that blocks the result, in the priority order of the common policy. */
function blockingReasons(planned: number, complete: number, policy: CommonPairedPolicy) {
  const checks = [
    ["insufficient_cases", planned === 1],
    ["primary_unavailable", complete !== planned],
    ["independent_units_unasserted", !policy.independent_units],
    ["sign_flip_invariance_unasserted", !policy.sign_flip_invariance],
    ["fixed_sample_unasserted", !policy.fixed_sample],
    ["pre_outcome_uniform_sampling_unasserted", !policy.pre_outcome_uniform_sampling],
  ] as const
  return checks.filter(([, blocks]) => blocks).map(([reason]) => reason)
}

function percentileInterval(differences: readonly number[], policy: CommonPairedPolicy) {
  const means = policy.bootstrap_indices.map(
    (row) => sum(row.map((index) => differences[index] ?? 0)) / differences.length,
  )
  means.sort((a, b) => a - b)
  const quantile = (probability: number) => {
    const position = (means.length - 1) * probability
    const low = Math.floor(position)
    const high = Math.ceil(position)
    const lowValue = means[low] ?? 0
    const highValue = means[high] ?? 0
    return lowValue + (highValue - lowValue) * (position - low)
  }
  return {
    method: "percentile_linear_v1",
    level: 1 - policy.alpha,
    low: quantile(policy.alpha / 2),
    high: quantile(1 - policy.alpha / 2),
    replicates: policy.bootstrap_replicates,
  } as const
}

function signFlipTest(differences: readonly number[], policy: CommonPairedPolicy) {
  const n = differences.length
  const observed = Math.abs(sum(differences))
  let extreme = 0
  let total: number
  if (n <= 12) {
    total = 2 ** n
    for (let mask = 0; mask < total; mask += 1) {
      let signed = 0
      for (let index = 0; index < n; index += 1) {
        signed += ((mask & (1 << index)) === 0 ? -1 : 1) * (differences[index] ?? 0)
      }
      if (Math.abs(signed) >= observed) extreme += 1
    }
  } else {
    const vectors = policy.sign_vectors ?? []
    total = vectors.length
    for (const signs of vectors) {
      let signed = 0
      for (let index = 0; index < n; index += 1)
        signed += (signs[index] ?? 0) * (differences[index] ?? 0)
      if (Math.abs(signed) >= observed) extreme += 1
    }
  }
  const pValue = n <= 12 ? extreme / total : (extreme + 1) / (total + 1)
  return {
    method: "sign_flip_abs_sum_v1",
    alternative: "two_sided",
    mode: n <= 12 ? "exact" : "supplied_monte_carlo",
    extreme,
    total,
    p_value: pValue,
    test_decision: pValue <= policy.alpha ? "reject_null" : "retain_null",
  } as const
}

function sum(values: readonly number[]): number {
  let total = 0
  for (const value of values) total += value
  return total
}
