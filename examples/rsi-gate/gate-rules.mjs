// The rules of the example RSI gate. The contract is docs/RSI_GATE_CONTRACT.md.
//
// This file has no dependency. It reads the rule vocabulary (the conclusion table, the conditions
// and their codes, the review facts, reason codes, their order, verdicts, exit codes, the Goppi
// classification table, the minimum number of pairs, the false pass table and the default values)
// from the contract schema, so the list has one place. The gate has two verdicts. It never
// approves and it never exits with 0. It calls no model and it uses no network.
//
// `rsi-gate.mjs` is the command. It always runs the gate; this file only gives the rules.
//
// The gate keeps no state and runs no tool. It judges the two files that it receives. The contract
// document lists the values that it cannot verify.
import { createHash } from "node:crypto"
import { readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

export const CONTRACT_SCHEMA_URL = new URL(
  "../../resources/rsi-gate/rsi_gate_result.v2.schema.json",
  import.meta.url,
)

const contract = JSON.parse(readFileSync(CONTRACT_SCHEMA_URL, "utf8"))
const definitions = contract.$defs
const constants = (name) => definitions[name].oneOf.map((entry) => entry.const)

/** The loop can see a setup rejection. It cannot see which sealed rule rejected a candidate. */
export const SETUP_REJECTION_REASONS = constants("setup_rejection_reason")
export const SEALED_REJECTION_REASONS = constants("sealed_rejection_reason")
export const REJECTION_REASONS = [...SETUP_REJECTION_REASONS, ...SEALED_REJECTION_REASONS]
export const REVIEW_REASONS = constants("review_reason")
export const SEALED_EVIDENCE_REJECTED = definitions.sealed_evidence_rejected.const
export const VERDICT_EXIT_CODES = Object.fromEntries(
  contract.oneOf.map(({ properties }) => [properties.verdict.const, properties.exit_code.const]),
)
const COMPARISON_EXIT_CODES = Object.fromEntries(
  definitions.comparison.oneOf.map(({ properties }) => [
    properties.classification.const,
    properties.quality_exit_code.const,
  ]),
)
/** Each reason of Goppi, its comparison result and the classifications that it can have. */
export const COMPARISON_REASONS = definitions.comparison_reasons.const
/** The rule that takes the result of Goppi and the result of the independent check. */
export const CONCLUSION_TABLE = definitions.conclusion_table.const
/** The required conditions and the rejection codes of each. */
export const CONDITION_RULES = definitions.condition_rules.const
/** What a person or the gate runner does after each baseline code. */
export const BASELINE_NEXT_STEPS = definitions.baseline_next_steps.const
/** The table that maps one output of Eosa to an independent check status and reasons. */
export const EOSA_OUTPUT_TABLE = definitions.eosa_output_table.const
/** The only measurement policy schema that the RSI gate accepts. */
export const REQUIRED_MEASUREMENT_POLICY_SCHEMA = "goppi.measurement_policy.v2"
/** Typed pre-call refusal code when a plan does not use `goppi.measurement_policy.v2`. */
export const PLAN_POLICY_UNSUPPORTED_CODE = "RSI_GATE_MEASUREMENT_POLICY_UNSUPPORTED"
/** The facts that add a review reason for the reviewer. No fact changes a verdict. */
export const REVIEW_FACTS = definitions.review_facts.const
export const INDEPENDENT_CHECK_ITEMS = constants("independent_check_item")
/** The one review code that the loop receives. */
const LOOP_REVIEW_REASON = definitions.loop_view.oneOf[1].properties.reason_codes.items.const
export const MINIMUM_PAIRS = definitions.minimum_pairs.const
export const DEFAULT_COMPARISON_DESIGN = definitions.default_comparison_design.const
export const DEFAULT_SIGNIFICANCE_BUDGET = definitions.default_significance_budget.const
/** The false pass probability of one call, for each design that the contract can count. */
export const FALSE_PASS_TABLE = definitions.false_pass_table.const
export const FALSE_PASS_ASSUMPTION = definitions.false_pass_assumption.const
/** The values that make one design. A call must use the registered value of each. */
const DESIGN_KEYS = definitions.comparison_design.required
/** The registered values of the independent check. A call must use the registered value of each. */
const CHECK_DESIGN_KEYS = definitions.independent_check_design.required
/** The values that the evidence must show. The minimum number of pairs is not a design value. */
const RECORDED_DESIGN_KEYS = [...DESIGN_KEYS, "minimum_pairs"]
const QUICK_CHECK_RESULT_SCHEMA = "goppi.quick_check_result.v1"

/**
 * Judges one gate call. The inputs are the texts of the two files, so that a text that is not
 * JSON is rejected here and the digests cover the exact bytes.
 *
 * The gate reads the call in two parts. The setup rules read the registration and the identity
 * and binding parts of the call; the loop can see their codes. The sealed rules read the evidence
 * part; the loop sees one code for all of them. So evidence that is not valid is a sealed
 * rejection, and the answer to the loop does not change with a detail of the sealed results.
 */
export function evaluateRsiGate({ registrationText, callText }) {
  const registration = parse(registrationText)
  const call = parse(callText)
  const reasons = new Set()
  if (holdsQuickCheckResult(call.value)) reasons.add("quick_check_not_evidence")
  const validRegistration = registrationValid(registration)
  const validCall = call.ok && conforms(definitions.call, call.value)
  if (!validRegistration || !validCall) reasons.add("gate_input_invalid")

  const setup =
    validRegistration && validCall ? judgeSetup(registration.value, call.value) : undefined
  // Without the nesting check, two deep values in one list could stop the gate before it answers,
  // and the loop could tell that from another rejection. The other parts compare no such values.
  const validEvidence =
    setup !== undefined &&
    nestingInLimit(call.value.evidence) &&
    conforms(definitions.call_evidence, call.value.evidence)
  if (setup !== undefined && !validEvidence) reasons.add("sealed_evidence_invalid")
  const sealed = validEvidence ? judgeSealed(registration.value, call.value) : undefined
  for (const reason of [...(setup?.reasons ?? []), ...(sealed?.reasons ?? [])]) reasons.add(reason)

  // The gate can read the quick check rule in each call that is JSON. It can read a setup
  // condition when the registration and the call are valid, and each other condition when the
  // evidence is also valid.
  const assessed = (rule) =>
    rule.condition === "sealed_gate_evidence"
      ? call.ok
      : readsEvidence(rule)
        ? sealed !== undefined
        : setup !== undefined
  const conditions = Object.fromEntries(
    CONDITION_RULES.map((rule) => [
      rule.condition,
      !assessed(rule)
        ? "not_assessed"
        : rule.rejection_codes.some((code) => reasons.has(code))
          ? "fail"
          : "pass",
    ]),
  )
  const rejections = REJECTION_REASONS.filter((reason) => reasons.has(reason))
  const verdict = rejections.length > 0 ? "rejected" : "human_review_required"
  const result = {
    schema: "goppi.rsi_gate_result.v2",
    loop_id: validRegistration ? registration.value.loop_id : null,
    verdict,
    exit_code: VERDICT_EXIT_CODES[verdict],
    reason_codes:
      verdict === "rejected" ? rejections : REVIEW_REASONS.filter((reason) => reasons.has(reason)),
    human_review: "required",
    merge_authorized: false,
    registration_digest: digestText(registrationText),
    call_digest: digestText(callText),
    candidate_change_digest: validCall ? call.value.candidate.change_digest : null,
    baseline: setup?.baseline ?? null,
    conditions,
    comparison_run: sealed?.comparison_run ?? null,
    comparison_result: sealed?.comparison_result ?? null,
    comparison_result_reason: sealed?.comparison_result_reason ?? null,
    independent_check: sealed?.independent_check ?? null,
    evidence: sealed?.evidence ?? {
      evidence_grade: null,
      control_strength: "unknown",
      grader_isolation: null,
      private_data_access: "unknown",
    },
    call_budget: setup?.call_budget ?? null,
    significance_budget: sealed?.significance_budget ?? null,
    confirmation: {
      status: "not_available",
      held_out_use: validRegistration ? heldOutUse(registration.value.held_out) : "not_assessed",
    },
  }
  // A result that does not agree with its own contract is a defect of this gate.
  if (!conforms(contract, result)) throw new Error("RSI_GATE_RESULT_INVALID")
  return result
}

/**
 * Checks the measurement policy of a plan before the gate runner reads the version in use, takes a
 * call from the call budget or starts a comparison. The RSI gate accepts only
 * `goppi.measurement_policy.v2`; plans with `goppi.measurement_policy.v3` or any other/missing
 * policy are refused immediately with zero calls.
 */
export function checkPlanPolicyBeforeComparison(plan) {
  const record = isRecord(plan)
  const rawPolicy =
    record && Object.hasOwn(plan, "measurement_policy") ? plan.measurement_policy : undefined
  const hasPolicyProp = rawPolicy !== undefined
  const rawObjectSchema =
    hasPolicyProp && isRecord(rawPolicy) && Object.hasOwn(rawPolicy, "schema")
      ? rawPolicy.schema
      : undefined
  const policyObjectValid = rawObjectSchema !== undefined
  const fromPolicyObject = policyObjectValid ? rawObjectSchema : undefined
  const fromField =
    record && Object.hasOwn(plan, "measurement_policy_schema")
      ? plan.measurement_policy_schema
      : undefined
  const invalidPolicyProp = hasPolicyProp && !policyObjectValid
  const conflict =
    !invalidPolicyProp &&
    fromPolicyObject !== undefined &&
    fromField !== undefined &&
    fromPolicyObject !== fromField
  const policySchema =
    invalidPolicyProp || conflict ? null : (fromPolicyObject ?? fromField ?? null)
  if (policySchema === REQUIRED_MEASUREMENT_POLICY_SCHEMA)
    return {
      proceed: true,
      exit_code: null,
      code: null,
      reason: null,
      policy_schema: REQUIRED_MEASUREMENT_POLICY_SCHEMA,
      loop_view: null,
      next_steps: [],
    }
  const recordedSchema =
    typeof policySchema === "string" && policySchema.length > 0 ? policySchema : null
  const reason = conflict
    ? `Plan declares conflicting measurement policies (${String(fromPolicyObject)} vs ${String(fromField)}); the RSI gate accepts only ${REQUIRED_MEASUREMENT_POLICY_SCHEMA}.`
    : recordedSchema !== null
      ? `Plan uses ${recordedSchema}; the RSI gate accepts only ${REQUIRED_MEASUREMENT_POLICY_SCHEMA}.`
      : `Plan measurement policy schema is missing or invalid; the RSI gate accepts only ${REQUIRED_MEASUREMENT_POLICY_SCHEMA}.`
  const nextSteps =
    recordedSchema === "goppi.measurement_policy.v3"
      ? [
          `Lock a ${REQUIRED_MEASUREMENT_POLICY_SCHEMA} plan with --for-self-improvement-gate for the RSI gate, or run goppi cycle and goppi run show outside the RSI gate for goppi.measurement_policy.v3.`,
        ]
      : [
          `Lock a ${REQUIRED_MEASUREMENT_POLICY_SCHEMA} plan with --for-self-improvement-gate before calling the RSI gate.`,
        ]
  return {
    proceed: false,
    exit_code: VERDICT_EXIT_CODES.rejected,
    code: PLAN_POLICY_UNSUPPORTED_CODE,
    reason,
    policy_schema: recordedSchema,
    loop_view: loopView({ verdict: "rejected", reason_codes: ["gate_input_invalid"] }),
    next_steps: nextSteps,
  }
}

/**
 * The check that a gate runner makes before it takes a call from the call budget. So a baseline
 * that is not the version in use costs no call and no comparison.
 *
 * `comparedDigest` is the baseline that the comparison will use, from the proposal record that the
 * plan names. `inUseDigest` is the version in use now. The rules are those of the gate. When
 * `proceed` is true, write `baseline` in the call as it is, and do not read the two values again.
 * Without `proceed`, no call was made: the loop receives `loop_view`, and a person receives
 * `next_steps`.
 *
 * A person can use the same check before they adopt a candidate that the gate sent to them.
 */
export function checkBaselineBeforeComparison({ registrationText, comparedDigest, inUseDigest }) {
  const registration = parse(registrationText)
  const baseline = {
    compared_digest: digestOrNull(comparedDigest),
    in_use_before_digest: digestOrNull(inUseDigest),
  }
  const reasons = registrationValid(registration)
    ? baselineReasons(registration.value.baseline_digest, {
        ...baseline,
        in_use_after_digest: baseline.in_use_before_digest,
      })
    : ["gate_input_invalid"]
  if (reasons.length === 0)
    return { proceed: true, exit_code: null, loop_view: null, next_steps: [], baseline }
  return {
    proceed: false,
    exit_code: VERDICT_EXIT_CODES.rejected,
    loop_view: loopView({ verdict: "rejected", reason_codes: reasons }),
    next_steps: baselineNextSteps(reasons),
    baseline,
  }
}

/** What to do after the baseline codes in a list of reason codes. */
export function baselineNextSteps(reasons) {
  return BASELINE_NEXT_STEPS.filter((entry) => reasons.includes(entry.reason_code)).map(
    (entry) => entry.next_step,
  )
}

/** A value that is not a digest is not known: null. The gate never reads it as a pass. */
export function digestOrNull(value) {
  return conforms(definitions.digest, value) ? value : null
}

function registrationValid({ ok, value }) {
  return ok && conforms(definitions.registration, value) && sealedSetConsistent(value)
}

/**
 * The baseline codes, in the order of the contract. No code means that the registered baseline,
 * the baseline of the comparison and the version in use at the two times are one version.
 */
function baselineReasons(registered, baseline) {
  const {
    compared_digest: compared,
    in_use_before_digest: before,
    in_use_after_digest: after,
  } = baseline
  const { reasons, fail } = collector()
  const known = (...values) => !values.includes(null)
  fail(!known(compared, before, after), "baseline_not_recorded")
  fail(known(compared) && compared !== registered, "baseline_mismatch")
  fail(known(before) && before !== registered, "baseline_outdated")
  fail(known(before, after) && after !== before, "baseline_changed_during_comparison")
  return reasons
}

/** A condition without a code, or with a sealed code, needs the evidence part of the call. */
function readsEvidence({ rejection_codes: codes }) {
  return codes.length === 0 || codes.some((code) => SEALED_REJECTION_REASONS.includes(code))
}

/**
 * The only data that the loop receives. A rejection shows the setup rules that failed, or one
 * code for all sealed rules. A human review answer has one code. So two candidates that differ
 * only in their sealed results get the same answer, and a loop learns one bit from each call at
 * most. The reasons of the independent check and the review facts stay with the reviewer.
 */
export function loopView(result) {
  const setup = result.reason_codes.filter((reason) => SETUP_REJECTION_REASONS.includes(reason))
  const view = {
    schema: "goppi.rsi_gate_loop_view.v2",
    verdict: result.verdict,
    reason_codes:
      result.verdict !== "rejected"
        ? [LOOP_REVIEW_REASON]
        : setup.length > 0
          ? setup
          : [SEALED_EVIDENCE_REJECTED],
  }
  if (!conforms(definitions.loop_view, view)) throw new Error("RSI_GATE_LOOP_VIEW_INVALID")
  return view
}

/**
 * A rule that the schema cannot say: each case of the sealed set occurs one time, and the
 * registered design does not read more pairs than the sealed set has cases.
 */
function sealedSetConsistent(registration) {
  const digests = registration.held_out.cases.map((heldOutCase) => heldOutCase.case_digest)
  return (
    new Set(digests).size === digests.length &&
    registration.comparison_design.pairs <= digests.length
  )
}

const collector = () => {
  const reasons = []
  return {
    reasons,
    fail: (failed, reason) => {
      if (failed) reasons.push(reason)
    },
  }
}

/** The setup rules. They read no result of the sealed comparison. */
function judgeSetup(registration, call) {
  const { reasons, fail } = collector()
  const binding = call.binding

  fail(
    registration.held_out.case_list_digest !== caseListDigest(registration.held_out.cases) ||
      binding.held_out_case_list_digest !== registration.held_out.case_list_digest,
    "held_out_seal_mismatch",
  )

  const registered = registration.evaluation_side
  const measured = binding.evaluation_side
  fail(call.loop_id !== registration.loop_id, "loop_mismatch")
  fail(measured.task_digest !== registered.task_digest, "task_changed")
  fail(measured.evaluator_digest !== registered.evaluator_digest, "evaluator_changed")
  fail(measured.gate_digest !== registered.gate_digest, "gate_changed")

  // The baseline and the version in use. A person or the gate runner writes them, not the loop.
  reasons.push(...baselineReasons(registration.baseline_digest, binding.baseline))

  // The call budget counts the calls that use the sealed set. It is not the significance budget.
  const budget = registration.call_budget
  const sealedCall = binding.sealed_call
  fail(
    sealedCall.budget_digest !== budget.budget_digest || sealedCall.max_calls !== budget.max_calls,
    "call_budget_mismatch",
  )
  fail(sealedCall.call_index > budget.max_calls, "call_budget_exhausted")

  fail(
    binding.measured_change_digest !== call.candidate.change_digest,
    "candidate_evidence_mismatch",
  )

  return {
    reasons,
    baseline: { registered_digest: registration.baseline_digest, ...binding.baseline },
    call_budget: { call_index: sealedCall.call_index, max_calls: budget.max_calls },
  }
}

/** The sealed rules. They read the evidence part of a call whose setup part is valid. */
function judgeSealed(registration, call) {
  const { reasons, fail } = collector()
  const evidence = call.evidence

  // The registration fixes the design, and the contract table gives its false pass probability.
  // So a call cannot give itself a smaller value, a cheaper design or an earlier call index: the
  // gate counts the same value for each call of the registration. The nominal alpha is recorded,
  // but it is not the value that the gate counts. The value is a maximum only when the cases are
  // independent, have equal probabilities, and the two arms ran separately.
  const design = registration.comparison_design
  const used = evidence.comparison_design
  const armsRunSeparately = used.arms_run_separately === true
  const callIndex = call.binding.sealed_call.call_index
  const callValue =
    FALSE_PASS_TABLE.find((row) => DESIGN_KEYS.every((key) => row[key] === design[key]))
      ?.max_false_pass_probability ?? null
  const spent = (calls) => (callValue === null ? null : Number((calls * callValue).toFixed(12)))
  const loopBudget = registration.significance_budget
  // The exit code 4 of Goppi does not show how strict its run was: a run can seal a large alpha and
  // a small minimum number of pairs. So the gate reads the sealed values and the real number of
  // pairs itself. A value that the run does not show (null) is a rejection.
  const recorded = (key) => used[key] !== null
  const requiredPairs = Math.max(MINIMUM_PAIRS, used.minimum_pairs ?? 0)
  fail(
    design.pairs < MINIMUM_PAIRS ||
      (recorded("minimum_pairs") && used.minimum_pairs < MINIMUM_PAIRS) ||
      (recorded("pairs") && used.pairs < requiredPairs),
    "pairs_below_minimum",
  )
  fail(!RECORDED_DESIGN_KEYS.every(recorded), "comparison_design_not_recorded")
  fail(
    DESIGN_KEYS.some((key) => recorded(key) && used[key] !== design[key]),
    "comparison_design_mismatch",
  )
  fail(
    !registration.held_out.cases_independent || used.independent_units !== design.pairs,
    "case_independence_not_declared",
  )
  fail(!armsRunSeparately, "arm_separation_not_declared")
  fail(callValue === null, "false_pass_probability_not_available")
  fail(
    callValue !== null && spent(callIndex) > loopBudget.loop_budget,
    "significance_budget_exceeded",
  )

  // The result of Goppi. The comparison result reads the paired counts of the stages and the
  // held-in screen. It is not the decision of Goppi: the classification and the hard failures carry
  // each other condition of the run. The gate uses only a combination that the contract lists.
  const goppi = evidence.comparison
  const improvementObserved = goppi.classification === "improvement_observed"
  const usable =
    Object.hasOwn(COMPARISON_EXIT_CODES, goppi.classification) &&
    COMPARISON_EXIT_CODES[goppi.classification] === goppi.quality_exit_code &&
    COMPARISON_REASONS.some(
      (entry) =>
        entry.comparison_result_reason === goppi.comparison_result_reason &&
        entry.comparison_result === goppi.comparison_result &&
        entry.classifications.includes(goppi.classification),
    )
  const comparisonResult = usable ? goppi.comparison_result : null
  fail(goppi.hard_failures.length > 0, "hard_failure")

  // The conclusion table takes the two results. The gate reads no other rule for them.
  const check = evidence.independent_check
  // With a better result, the row has only the code of the independent check. The gate reads
  // that row also when it cannot use the comparison, so that it adds only that code.
  const row = CONCLUSION_TABLE.find(
    (entry) =>
      entry.comparison_result === (comparisonResult ?? "better") &&
      entry.independent_check === check.status,
  )
  const review = []
  fail(!usable, "comparison_not_usable")
  fail(
    comparisonResult === "better" && !improvementObserved,
    "classification_not_improvement_observed",
  )
  if (row.verdict === "rejected") reasons.push(...row.reason_codes)
  else if (usable) review.push(...row.reason_codes)
  // The two results must be of one run. A check that read no record has no identity to compare.
  fail(
    check.record !== null &&
      (check.record.cycle_run_id !== goppi.run_id ||
        check.record.plan_digest !== goppi.plan_digest),
    "independent_check_record_mismatch",
  )
  // A large margin, another stage or another policy file can make a check pass. So the check must
  // use the registered values. A check without a finding can have no value (null). The evidence of
  // `passed` and `worsening_not_assessed` is not valid with a null here.
  const registeredCheckDesign = registration.independent_check_design
  fail(
    CHECK_DESIGN_KEYS.some(
      (key) => check.design[key] !== null && check.design[key] !== registeredCheckDesign[key],
    ),
    "independent_check_design_mismatch",
  )

  // A test that failed after the model opened an image, with a plan that does not declare images, can
  // fail because the model did not get the image. It then shows nothing about the harness.
  const imageFailures = evidence.unplanned_image_failures ?? { status: "not_known" }
  fail(
    imageFailures.status === "counted" && imageFailures.baseline + imageFailures.candidate > 0,
    "unplanned_image_failure",
  )
  fail(imageFailures.status === "not_known", "unplanned_image_failures_not_known")

  // Only `pass` passes. The gate reads a warning of Goppi as a regression.
  const regression = evidence.regression.read
  fail(regression !== "pass" && regression !== "not_measured", "regression_observed")
  fail(regression === "not_measured", "regression_not_measured")

  const {
    cost_usd: cost,
    cost_lower_bound: lowerBound,
    duration_seconds: duration,
  } = evidence.usage
  fail(cost === null || lowerBound || duration === null, "usage_not_measured")
  fail(cost !== null && cost > registration.limits.max_cost_usd, "cost_limit_exceeded")
  fail(
    duration !== null && duration > registration.limits.max_duration_seconds,
    "duration_limit_exceeded",
  )

  // Review reasons. They do not reject. They tell the reviewer what the evidence is.
  const controlled = evidence.evidence_grade === "controlled_execution"
  const privateDataAccess = evidence.private_data_access ?? "unknown"
  const reviewValues = {
    grader_isolation: evidence.grader_isolation,
    private_data_access: privateDataAccess,
    control_strength: controlled ? "controlled" : "low",
    significance_budget_basis: loopBudget.basis,
  }
  for (const fact of REVIEW_FACTS)
    if (fact.values.includes(reviewValues[fact.evidence])) review.push(fact.review_reason)
  reasons.push(...review)

  return {
    reasons,
    comparison_run: { run_id: goppi.run_id, plan_digest: goppi.plan_digest },
    comparison_result: comparisonResult,
    comparison_result_reason: usable ? goppi.comparison_result_reason : null,
    independent_check: {
      status: check.status,
      reasons: check.reasons,
      checked: INDEPENDENT_CHECK_ITEMS.filter((item) => check.checked.includes(item)),
      // A goal without a registered criterion was not checked also when the status is passed.
      not_checked: [
        ...INDEPENDENT_CHECK_ITEMS.filter((item) => !check.checked.includes(item)),
        ...check.goals_without_criterion,
      ],
      registered_design: registeredCheckDesign,
      design: check.design,
      record: check.record,
      checker_version: check.checker_version,
    },
    evidence: {
      evidence_grade: evidence.evidence_grade,
      control_strength: reviewValues.control_strength,
      grader_isolation: evidence.grader_isolation,
      private_data_access: privateDataAccess,
    },
    significance_budget: {
      loop_budget: loopBudget.loop_budget,
      basis: loopBudget.basis,
      aa_evidence_digest: loopBudget.aa_evidence_digest ?? null,
      assumption: FALSE_PASS_ASSUMPTION,
      method: design.method,
      minimum_meaningful_improvement: design.minimum_meaningful_improvement,
      nominal_alpha: design.nominal_alpha,
      pairs: design.pairs,
      independent_units: used.independent_units,
      arms_run_separately: armsRunSeparately,
      max_false_pass_probability: callValue,
      call_index: callIndex,
      spent_before: spent(callIndex - 1),
      spent_after: spent(callIndex),
    },
  }
}

/**
 * The digest of a held-out case list: SHA-256 of the case digests in ascending order, one on each
 * line. The registration keeps this value; the case texts stay in a private place.
 */
export function caseListDigest(cases) {
  const lines = cases.map((heldOutCase) => `${heldOutCase.case_digest}\n`).sort()
  return digestText(lines.join(""))
}

/**
 * A held-out case can support a later confirmation only if it was never public, or if it became
 * public after the training cutoff that the provider of the evaluated model states. A case from a
 * public commit that has no date is not known to meet either rule.
 */
export function heldOutUse(heldOut) {
  const cutoff = heldOut.model_training_cutoff
  const eligible = heldOut.cases.every((heldOutCase) =>
    heldOutCase.first_public_date === null
      ? heldOutCase.source_kind !== "public_commit" && !heldOutCase.repository_public
      : cutoff !== null && heldOutCase.first_public_date > cutoff,
  )
  return eligible ? "confirmation_eligible" : "exploration_only"
}

/** A quick check result is recognized by its schema name or its marker, at any depth. */
function holdsQuickCheckResult(value) {
  for (const { item } of nestedValues(value))
    if (item.schema === QUICK_CHECK_RESULT_SCHEMA || item.approval_evidence === false) return true
  return false
}

/** More levels than a valid registration or call has. */
const NESTING_LIMIT = 16

function nestingInLimit(value) {
  for (const { depth } of nestedValues(value)) if (depth > NESTING_LIMIT) return false
  return true
}

/** Each object and array in a value, with its depth. It uses no recursion, so depth has no limit. */
function* nestedValues(value) {
  const open = [{ item: value, depth: 1 }]
  while (open.length > 0) {
    const entry = open.pop()
    if (typeof entry.item !== "object" || entry.item === null) continue
    yield entry
    for (const item of Object.values(entry.item)) open.push({ item, depth: entry.depth + 1 })
  }
}

function parse(text) {
  if (typeof text !== "string") return { ok: false, value: undefined }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: undefined }
  }
}

function digestText(text) {
  return typeof text === "string"
    ? `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
    : null
}

const ANNOTATIONS = new Set(["$schema", "$id", "$defs", "title", "description"])

/**
 * Checks a value against the part of JSON Schema 2020-12 that the contract schema uses. A keyword
 * that this function does not know is an error, so that a schema change cannot weaken the check
 * without a change here.
 */
export function conforms(schema, value) {
  // Read first, so that a list that is too long costs no time for the other keywords.
  if (Array.isArray(value) && value.length > (schema.maxItems ?? Number.POSITIVE_INFINITY))
    return false
  return Object.entries(schema).every(([keyword, rule]) => {
    switch (keyword) {
      case "$ref":
        return conforms(definitions[rule.replace("#/$defs/", "")], value)
      case "type":
        return typeOf(value) === rule || (rule === "number" && typeOf(value) === "integer")
      case "const":
        return same(value, rule)
      case "enum":
        return rule.some((allowed) => same(value, allowed))
      case "pattern":
        return typeof value !== "string" || new RegExp(rule, "u").test(value)
      case "minLength":
        return typeof value !== "string" || [...value].length >= rule
      case "maxLength":
        return typeof value !== "string" || [...value].length <= rule
      case "minimum":
        return typeof value !== "number" || value >= rule
      case "maximum":
        return typeof value !== "number" || value <= rule
      case "exclusiveMinimum":
        return typeof value !== "number" || value > rule
      case "exclusiveMaximum":
        return typeof value !== "number" || value < rule
      case "required":
        return !isRecord(value) || rule.every((name) => Object.hasOwn(value, name))
      case "properties":
        return (
          !isRecord(value) ||
          Object.entries(rule).every(
            ([name, property]) => !Object.hasOwn(value, name) || conforms(property, value[name]),
          )
        )
      case "additionalProperties":
        // `false` allows no other property. A schema applies to each other property.
        return (
          !isRecord(value) ||
          Object.entries(value).every(
            ([name, item]) =>
              Object.hasOwn(schema.properties ?? {}, name) ||
              (rule !== false && conforms(rule, item)),
          )
        )
      case "items":
        return !Array.isArray(value) || value.every((item) => conforms(rule, item))
      case "contains":
        return !Array.isArray(value) || value.some((item) => conforms(rule, item))
      case "minItems":
        return !Array.isArray(value) || value.length >= rule
      case "maxItems":
        return !Array.isArray(value) || value.length <= rule
      case "uniqueItems":
        return (
          !Array.isArray(value) ||
          value.every((item, index) => value.findIndex((other) => same(other, item)) === index)
        )
      case "oneOf":
        return rule.filter((option) => conforms(option, value)).length === 1
      case "allOf":
        return rule.every((option) => conforms(option, value))
      case "anyOf":
        return rule.some((option) => conforms(option, value))
      default:
        if (ANNOTATIONS.has(keyword)) return true
        throw new Error("RSI_GATE_SCHEMA_KEYWORD_UNSUPPORTED")
    }
  })
}

/** A number that is not finite (JSON text such as 1e999) has no JSON type, so no schema accepts it. */
function typeOf(value) {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value !== "number") return typeof value
  if (!Number.isFinite(value)) return "not_finite"
  return Number.isInteger(value) ? "integer" : "number"
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function same(left, right) {
  if (left === right) return true
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
  )
}

function readText(path) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

const COMMAND_OPTIONS = ["--registration", "--call", "--result"]

/** The three paths of the command, or `undefined` when the arguments are not exactly those. */
function commandPaths(argv) {
  if (argv.length !== COMMAND_OPTIONS.length * 2) return undefined
  const paths = {}
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]
    if (!COMMAND_OPTIONS.includes(name) || Object.hasOwn(paths, name)) return undefined
    paths[name] = resolve(argv[index + 1])
  }
  // The result path must not be an input: the gate removes an earlier result before it judges.
  return ["--registration", "--call"].some((name) => sameFile(paths["--result"], paths[name]))
    ? undefined
    : paths
}

/**
 * Two paths can name one file: through a symbolic link, through a hard link, or with other letter
 * case on some file systems. The path comparison is for a file that does not exist.
 */
function sameFile(left, right) {
  if (realPlace(left) === realPlace(right)) return true
  const [one, other] = [fileIdentity(left), fileIdentity(right)]
  return one !== undefined && one === other
}

/** The device and the file number, or `undefined` for a file that the gate cannot find. */
function fileIdentity(path) {
  try {
    const { dev, ino } = statSync(path, { bigint: true })
    return `${dev}:${ino}`
  } catch {
    return undefined
  }
}

/** The place of a file with each symbolic link resolved. The file itself can be absent. */
function realPlace(path) {
  for (const resolved of [
    () => realpathSync(path),
    () => join(realpathSync(dirname(path)), basename(path)),
  ])
    try {
      return resolved()
    } catch {
      // The next one needs less of the path.
    }
  return path
}

/**
 * `node rsi-gate.mjs --registration FILE --call FILE --result FILE`
 *
 * Each of the three options is necessary, one time. Standard output has the loop view only. The
 * result file has the full result for the reviewer; keep it where the loop cannot read it. The
 * gate removes an earlier result file first, and it writes the loop view only after the new
 * result file is written. So a human review answer always has its record, and a result file never
 * belongs to an earlier call. Exit code 4 is the only code that sends a candidate to a person.
 * Each other code is a rejection.
 */
export function runGateCommand(argv) {
  const paths = commandPaths(argv)
  if (paths === undefined) {
    process.stderr.write(
      "goppi rsi gate: use --registration FILE --call FILE --result FILE. The candidate is rejected.\n",
    )
    const rejected = evaluateRsiGate({ registrationText: undefined, callText: undefined })
    process.stdout.write(`${JSON.stringify(loopView(rejected))}\n`)
    return rejected.exit_code
  }
  rmSync(paths["--result"], { force: true })
  const result = evaluateRsiGate({
    registrationText: readText(paths["--registration"]),
    callText: readText(paths["--call"]),
  })
  const view = loopView(result)
  writeFileSync(paths["--result"], `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" })
  process.stdout.write(`${JSON.stringify(view)}\n`)
  return result.exit_code
}
