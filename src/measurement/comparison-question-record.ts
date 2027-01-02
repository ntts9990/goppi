import { z } from "zod"

import {
  COMPARISON_REFUSAL_MESSAGES as MESSAGES,
  type RefusalCode,
} from "../contracts/comparison-refusals.js"

export type { RefusalCode } from "../contracts/comparison-refusals.js"

import { classOf } from "./comparison-question-outcome.js"

// The rule text is COMPARISON_QUESTION_V1.md in ntts9990/eosa. This file has its sections "Inputs",
// "Form of a record", "Form of a value" and "Refused before the calculation", up to the conditions
// that need a calculation.

const MEANINGS = ["pass", "bad_event"]
export const CALCULATED_CLAIMS = ["target_improvement", "data_completeness"] as const
const DECIMAL_FIELDS = [
  "error_per_direction",
  "improvement_threshold",
  "margin",
  "harm_margin",
  "maximum_case_drop_rate",
] as const
const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{0,5}[1-9])?$/

// The programs read larger numbers differently.
const jsonNumber = z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)
const flag = z.boolean()
const flagOrUnknown = flag.nullable()
const text = z.string()

// The form of a record. A field is optional here only if a line of the refusal table says when it must
// be there, and its values are free only if a line says which ones are permitted. `null` is not the
// same as an absent field.
const Case = z.strictObject({ case: text, group: text.optional() })
const Cases = z
  .array(Case)
  .min(1)
  .refine((cases) => isUnique(cases.map((planned) => planned.case)), {
    message: "A planned case must be there one time",
  })
  .readonly()
const Slot = z.strictObject({
  case: text,
  arm: z.enum(["baseline", "candidate"]),
  repeat: z.int().min(0),
  outcome: text,
  run: text.min(1).nullable(),
})
const Slots = z.array(Slot).readonly()
// At the top of a goppi record without stages, check field names, JSON types, nulls and number bounds.
// Leave the arm name, repeat value and other slot requirements to the stage schemas.
const UnplacedCases = z.array(Case.partial()).readonly()
const UnplacedSlots = z
  .array(Slot.extend({ arm: text, repeat: jsonNumber, run: text.nullable() }).partial())
  .readonly()
const NotEvaluated = z.strictObject({
  state: z.enum(["closed", "not_run"]),
  cases: Cases,
  outcomes: Slots.optional(),
})
const Evaluated = z.strictObject({
  state: z.literal("evaluated"),
  cases: Cases,
  outcomes: Slots,
  other_claims_passed: flag,
})
const EvaluatedHeldIn = Evaluated.extend({ screen_passed: flag })
const StagesByName = z
  .object({
    held_in: z.discriminatedUnion("state", [EvaluatedHeldIn, NotEvaluated]).optional(),
    held_out: z.discriminatedUnion("state", [Evaluated, NotEvaluated]).optional(),
  })
  .catchall(z.unknown())
// The refusal table looks at the names of the stages. So a different name is not an unknown field.
// Zod removes the name `__proto__` without an error. This name must stay visible as a different name.
const Stages = z.preprocess(
  (stages: z.input<typeof StagesByName>) =>
    isObject(stages) && Object.hasOwn(stages, "__proto__")
      ? { ...stages, "(proto)": null }
      : stages,
  StagesByName,
)

type PlannedCase = z.output<typeof Cases>[number]
type StagesForm = Readonly<{ stages?: z.output<typeof Stages> | undefined }> &
  (
    | Readonly<{ source: "goppi" }>
    | Readonly<{
        source: "external" | "eosa"
        cases?: z.output<typeof Cases> | undefined
        outcomes?: z.output<typeof Slots> | undefined
      }>
  )

const Locked = z.strictObject({
  one_means: text.optional(),
  /** The values of the input, if the caller read it together with the plan or the policy. */
  one_means_of_input: text.optional(),
  violation_value: jsonNumber.optional(),
  question: text.optional(),
  error_per_direction: text.optional(),
  improvement_threshold: text.optional(),
  margin: text.optional(),
  harm_margin: text.optional(),
  missing_outcomes: text.optional(),
  minimum_pairs: jsonNumber.optional(),
  third_arm: flag,
  has_groups: flag,
  independence_declared: flagOrUnknown,
  mixed_order_kept: flagOrUnknown,
})
const RecordForm = z
  .discriminatedUnion("source", [
    Locked.extend({
      source: z.literal("goppi"),
      screen_requires: z
        .array(text)
        .refine(isUnique, { message: "A claim must be there one time" })
        .readonly(),
      maximum_case_drop_rate: text.optional(),
      stages: Stages.optional(),
      cases: UnplacedCases.optional(),
      outcomes: UnplacedSlots.optional(),
    }).refine(
      (record) =>
        stagesOf(record).every(({ outcomes = [] }) =>
          outcomes.every(
            ({ run, arm, outcome }) => run !== null || classOf(outcome, arm) === "blank",
          ),
        ),
      {
        path: ["stages"],
        message: "Goppi knows the run of each slot with an outcome that is not a blank",
      },
    ),
    Locked.extend({
      source: z.enum(["external", "eosa"]),
      cases: Cases.optional(),
      outcomes: Slots.optional(),
      stages: Stages.optional(),
    }).refine(
      ({ cases, outcomes, stages }) =>
        stages !== undefined || (cases !== undefined && outcomes !== undefined),
      { message: "A record of one stage needs cases and outcomes" },
    ),
  ])
  .refine(
    ({ cases, outcomes, stages }) =>
      stages === undefined || (cases === undefined && outcomes === undefined),
    { message: "If there are stages, the cases and the outcomes are inside each stage" },
  )
  .refine(
    (record) =>
      !isPolicyRecord(record) ||
      (record.source === "eosa" &&
        record.margin === undefined &&
        record.improvement_threshold === undefined),
    {
      path: ["harm_margin"],
      message:
        "A record with harm_margin alone is of eosa, without margin and improvement_threshold",
    },
  )
  .refine((record) => record.has_groups || !casesOf(record).some(hasGroup), {
    message: "A plan without groups must not have a case with a group",
  })

const RecordFormWithRateRequirement = RecordForm.refine(
  (record) =>
    record.source !== "goppi" ||
    record.maximum_case_drop_rate === undefined ||
    record.screen_requires.includes("data_completeness"),
  {
    path: ["maximum_case_drop_rate"],
    message: "This field has no effect without the claim data_completeness",
  },
)

type RecordForm = z.output<typeof RecordForm>
export type RecordedStage = Readonly<
  z.output<typeof EvaluatedHeldIn> | z.output<typeof Evaluated> | z.output<typeof NotEvaluated>
>
export type RecordedSlot = z.output<typeof Slots>[number]

/** The form of a record. The refusal table has more conditions for its values. */
export type ComparisonRecordInput = Readonly<z.input<typeof RecordForm>>

// The values that the lines of the refusal table permit, with the fields of each question.
const LockedQuestion = z.discriminatedUnion("question", [
  z.object({ question: z.literal("non_regression"), margin: text }),
  z.object({
    question: z.literal("improvement"),
    minimum_pairs: z.number(),
    screen_requires: z.array(z.enum(CALCULATED_CLAIMS)).readonly().default([]),
    maximum_case_drop_rate: text.optional(),
  }),
])
const LockedValues = z.object({
  error_per_direction: text,
  improvement_threshold: text,
  missing_outcomes: z.enum(["count_against_candidate", "refuse"]),
})

/** A record that no line before the calculation refuses. */
export type ComparisonRecord = Readonly<
  z.output<typeof LockedValues> & {
    locked: Readonly<z.output<typeof LockedQuestion>>
    source: RecordForm["source"]
    is_independent: boolean
    is_mixed_order_kept: boolean
    /** One stage, or `held_in` and `held_out`. */
    stages: readonly [RecordedStage] | readonly [RecordedStage, RecordedStage]
  }
>

export type Refusal = Readonly<{ kind: "refused"; code: RefusalCode; message: string }>
const STAGE_NAMES = ["held_in", "held_out"] as const
type StageName = (typeof STAGE_NAMES)[number]
const RequiredClaims = z.array(text).refine(isUnique, { message: "A claim must be there one time" })
/** The names of the claims that a plan requires for each stage. A record does not have them. */
type RequiredClaims = Readonly<Record<StageName, readonly string[]>>

type Line = readonly [RefusalCode, (record: RecordForm, required: RequiredClaims) => boolean]

// The lines are in the order of the table, and each one has the condition of its line only.
// RECORD_FORM_INVALID comes before all of them. The last two lines of the table need a calculation.
const POLICY_LINES: readonly Line[] = [
  [
    "OUTCOME_MEANING_REQUIRED",
    (record) =>
      !isOneOf(record.one_means, MEANINGS) ||
      (record.one_means_of_input === undefined
        ? isPolicyRecord(record)
        : !isOneOf(record.one_means_of_input, MEANINGS)),
  ],
  [
    "OUTCOME_MEANING_MISMATCH",
    ({ one_means, one_means_of_input = one_means, violation_value }) =>
      one_means_of_input !== one_means ||
      (violation_value !== undefined && violation_value !== (one_means === "pass" ? 0 : 1)),
  ],
  [
    "COMPARISON_NEEDS_PASS_OUTCOMES",
    (record) =>
      record.one_means === "bad_event" &&
      (record.question !== undefined || record.harm_margin !== undefined),
  ],
  [
    "HARM_MARGIN_WITH_QUESTION",
    (record) => record.harm_margin !== undefined && record.question !== undefined,
  ],
  [
    "QUESTION_REQUIRED",
    (record) =>
      !isPolicyRecord(record) && !isOneOf(record.question, ["improvement", "non_regression"]),
  ],
  ["CONTROL_ARM_NOT_ALLOWED", (record) => isNonRegression(record) && record.third_arm],
  ["DECIMAL_TEXT", (record) => wrongDecimal(record) !== undefined],
  [
    "ERROR_INVALID",
    (record) =>
      isNonRegression(record) || isPolicyRecord(record)
        ? record.error_per_direction !== "0.05"
        : !isInRange(record.error_per_direction, (error) => error >= 0.000001 && error <= 0.05),
  ],
  [
    "IMPROVEMENT_THRESHOLD_INVALID",
    (record) =>
      !isPolicyRecord(record) &&
      !isInRange(record.improvement_threshold, (threshold) =>
        isNonRegression(record) ? threshold <= 0.05 : threshold < 1,
      ),
  ],
  ["MARGIN_REQUIRED", (record) => isNonRegression(record) && record.margin === undefined],
  [
    "MARGIN_NOT_ALLOWED",
    (record) => record.question === "improvement" && record.margin !== undefined,
  ],
  [
    "MARGIN_TOO_LARGE",
    ({ margin = "0", harm_margin = "0" }) => Number(margin) > 0.2 || Number(harm_margin) > 0.2,
  ],
  [
    "MISSING_OUTCOMES_INVALID",
    (record) => !isOneOf(record.missing_outcomes, ["count_against_candidate", "refuse"]),
  ],
  [
    "MINIMUM_PAIRS_INVALID",
    (record) =>
      record.question !== "improvement"
        ? record.minimum_pairs !== undefined
        : !Number.isInteger(record.minimum_pairs) || Number(record.minimum_pairs) < 1,
  ],
]
const STAGE_LINES: readonly Line[] = [
  [
    "STAGES_REQUIRED",
    ({ source, stages }) =>
      source === "goppi" &&
      (stages?.held_in === undefined ||
        stages.held_out === undefined ||
        Object.keys(stages).length !== 2),
  ],
  ["STAGES_NOT_ALLOWED", ({ source, stages }) => source !== "goppi" && stages !== undefined],
]
function validCaseDropRate(value: string | undefined) {
  return isInRange(value, (rate) => rate < 1)
}
const CLAIM_LINES: readonly Line[] = [
  ["SCREEN_CLAIM_NOT_ALLOWED", (record) => wrongScreenClaims(record).length > 0],
  // Only the lock gives the required claims.
  [
    "REQUIRED_CLAIM_NOT_ALLOWED",
    (record, required) => wrongRequiredClaims(record, required).length > 0,
  ],
  [
    "CASE_DROP_RATE_INVALID",
    (record) =>
      record.source === "goppi" &&
      record.screen_requires.includes("data_completeness") &&
      !validCaseDropRate(record.maximum_case_drop_rate),
  ],
]
const LINES: readonly Line[] = [
  ...POLICY_LINES,
  ...STAGE_LINES,
  ...CLAIM_LINES,
  [
    "OUTCOMES_WITHOUT_EVALUATION",
    (record) =>
      stagesOf(record).some(
        ({ state, outcomes }) => state !== "evaluated" && outcomes !== undefined,
      ),
  ],
  [
    "GROUP_REQUIRED",
    (record) => record.has_groups && !casesOf(record).every((planned) => hasGroup(planned)),
  ],
  [
    "CASE_IN_TWO_STAGES",
    // The form refuses a name that is there two times in one stage. A group can be in the two stages.
    (record) => !isUnique(casesOf(record).map((planned) => planned.case)),
  ],
  [
    "CASE_NOT_PLANNED",
    (record) =>
      stagesOf(record).some(({ cases, outcomes = [] }) => {
        const planned = new Set(cases.map((entry) => entry.case))
        return outcomes.some((slot) => !planned.has(slot.case))
      }),
  ],
  [
    "SLOT_RECORDED_TWICE",
    (record) =>
      stagesOf(record).some(
        ({ outcomes = [] }) =>
          !isUnique(outcomes.map((slot) => JSON.stringify([slot.case, slot.arm, slot.repeat]))),
      ),
  ],
  [
    "ONE_RUN_FOR_TWO_ARMS",
    (record) =>
      stagesOf(record).some(({ outcomes = [] }) => {
        const runs = (arm: RecordedSlot["arm"]) =>
          outcomes
            .filter((slot) => slot.arm === arm && slot.run !== null)
            .map((slot) => JSON.stringify([slot.case, slot.run]))
        const baseline = new Set(runs("baseline"))
        return runs("candidate").some((run) => baseline.has(run))
      }),
  ],
]

/** The same policy and claim checks before the approved cases are available.
 * A standalone policy has no gate. Check a supplied rate, but require it only with the gate. */
export function comparisonPolicyProblem(
  fields: JsonObject,
  claims?: RequiredClaims,
): Refusal | undefined {
  const required = claims ?? { held_in: [], held_out: [] }
  const value = {
    ...fields,
    source: "goppi",
    third_arm: false,
    has_groups: false,
    independence_declared: null,
    ...fieldsOfRecord({ source: "goppi" }, required.held_in),
  }
  const form = (claims === undefined ? RecordForm : RecordFormWithRateRequirement).safeParse(value)
  if (!form.success) return refusal("RECORD_FORM_INVALID", formAdvice(value, form.error))
  const record = form.data
  const line = [...POLICY_LINES, ...CLAIM_LINES].find(([, applies]) => applies(record, required))
  if (line) return refusal(line[0], lineAdvice(line[0], record, required))
  if (
    claims === undefined &&
    record.source === "goppi" &&
    record.maximum_case_drop_rate !== undefined &&
    !validCaseDropRate(record.maximum_case_drop_rate)
  )
    return refusal("CASE_DROP_RATE_INVALID")
  return undefined
}

/**
 * Check a record before the calculation. The form comes first. Then the first line of the table that
 * applies gives the code.
 */
export function readComparisonRecord(value: unknown): ComparisonRecord | Refusal {
  return readChecked(value, { held_in: [], held_out: [] })
}

/**
 * The same check at the lock. A plan has no facts of the run and no outcomes. Each stage of a plan has
 * its `required_claims`, and the ones of `held_in` give the `screen_requires` of the record.
 */
export function readComparisonPlan(value: unknown): ComparisonRecord | Refusal {
  const required = { held_in: [] as readonly string[], held_out: [] as readonly string[] }
  if (!isObject(value)) return readChecked(value, required)
  const wrong = ["mixed_order_kept", "outcomes", "screen_requires"].find((name) =>
    Object.hasOwn(value, name),
  )
  if (wrong !== undefined) return notInPlan(wrong)
  const { stages, ...plan } = value
  // A missing held_in waives the claim requirement for the rate. Its type is still checked.
  const skipRateRequirement =
    plan.source === "goppi" &&
    (stages === undefined || (isObject(stages) && !Object.hasOwn(stages, "held_in")))
  if (!isObject(stages))
    return readChecked(
      {
        ...plan,
        ...fieldsOfRecord(plan, []),
        ...(stages === undefined ? { outcomes: [] } : { stages }),
      },
      required,
      skipRateRequirement,
    )
  // This rule does not read the stage `same_batch`, and nobody looks at the content of another stage.
  const { same_batch: _notRead, ...others } = stages
  const recorded: Record<string, unknown> = { ...others }
  for (const name of STAGE_NAMES) {
    const stage = stages[name]
    if (!isObject(stage)) continue
    const fact = ["state", "outcomes"].find((field) => Object.hasOwn(stage, field))
    if (fact !== undefined) return notInPlan(`stages.${name}.${fact}`)
    const { required_claims, ...planned } = stage
    const claims = RequiredClaims.safeParse(required_claims)
    if (!claims.success)
      return refusal(
        "RECORD_FORM_INVALID",
        ` \`stages.${name}.required_claims\` must be a list of different names. It can be empty.`,
      )
    required[name] = claims.data
    recorded[name] = { ...planned, state: "not_run" }
  }
  return readChecked(
    { ...plan, ...fieldsOfRecord(plan, required.held_in), stages: recorded },
    required,
    skipRateRequirement,
  )
}

function notInPlan(field: string): Refusal {
  return refusal("RECORD_FORM_INVALID", ` A plan has no \`${field}\`.`)
}

/** The fields that the lock adds to a plan. Only goppi has a screen. */
function fieldsOfRecord({ source }: JsonObject, claims: readonly string[]): JsonObject {
  const screen_requires = claims.filter((claim) => isOneOf(claim, CALCULATED_CLAIMS))
  return { mixed_order_kept: null, ...(source === "goppi" ? { screen_requires } : {}) }
}

function readChecked(
  value: unknown,
  required: RequiredClaims,
  skipRateRequirement = false,
): ComparisonRecord | Refusal {
  const schema = skipRateRequirement ? RecordForm : RecordFormWithRateRequirement
  const form = schema.safeParse(value)
  if (!form.success) return refusal("RECORD_FORM_INVALID", formAdvice(value, form.error))
  const record = form.data
  const line = LINES.find(([, applies]) => applies(record, required))
  if (line !== undefined) {
    const [code] = line
    return refusal(code, lineAdvice(code, record, required))
  }
  // The rule text does not have this code. It is only in goppi: the harm margin alone is a section for
  // eosa, and each input must end with a result or a refusal.
  if (isPolicyRecord(record)) return refusal("HARM_MARGIN_ONLY_IN_EOSA")
  const [first, second] = stagesOf(record)
  if (first === undefined) return refusal("STAGES_REQUIRED")
  return {
    ...LockedValues.parse(record),
    locked: LockedQuestion.parse(record),
    source: record.source,
    is_independent: record.independence_declared === true,
    is_mixed_order_kept: record.mixed_order_kept === true,
    stages: second === undefined ? [first] : [first, second],
  }
}

export function refusal(code: RefusalCode, advice = ""): Refusal {
  return { kind: "refused", code, message: `${MESSAGES[code]}${advice}` }
}

/** The one stage, or `held_in` and then `held_out`. */
function stagesOf(record: StagesForm): readonly RecordedStage[] {
  const { stages } = record
  if (stages !== undefined)
    return [stages.held_in, stages.held_out].filter((stage) => stage !== undefined)
  if (record.source === "goppi") return []
  const { cases, outcomes } = record
  if (cases === undefined || outcomes === undefined) return []
  // The record of one stage has no other claims.
  return [{ state: "evaluated", cases, outcomes, other_claims_passed: true }]
}

function casesOf(record: StagesForm): readonly PlannedCase[] {
  return stagesOf(record).flatMap(({ cases }) => cases)
}

function hasGroup({ group }: PlannedCase): boolean {
  return group !== undefined
}

/** A record with `harm_margin` and without `question`. */
function isPolicyRecord({
  harm_margin,
  question,
}: Readonly<{ harm_margin?: string | undefined; question?: string | undefined }>): boolean {
  return harm_margin !== undefined && question === undefined
}

function isNonRegression({ question }: RecordForm): boolean {
  return question === "non_regression"
}

/** The text has six digits or fewer after the point, so a comparison of the numbers is exact. */
function isInRange(value: string | undefined, isPermitted: (value: number) => boolean): boolean {
  return value !== undefined && isPermitted(Number(value))
}

type DecimalField = Readonly<{ field: string; value: unknown }>

function decimalFields(record: object): readonly DecimalField[] {
  return DECIMAL_FIELDS.map((field) => ({ field, value: Reflect.get(record, field) }))
}

function wrongDecimal(record: RecordForm): DecimalField | undefined {
  return decimalFields(record).find(
    ({ value }) => typeof value === "string" && !DECIMAL_TEXT.test(value),
  )
}

/** Name the field and show the form to write, if the value has one. */
type WrongClaim = Readonly<{ stage: StageName; claim: string; why: string }>

/** The claims that a plan with this question can require for the stage. The list is closed. */
function possibleClaims(question: string | undefined, stage: StageName): readonly string[] {
  return question === "improvement" && stage === "held_in" ? CALCULATED_CLAIMS : []
}

/** Why a plan with this question cannot require the claim for the stage. `null` if it can. */
function claimProblem(question: string | undefined, stage: StageName, claim: string) {
  if (possibleClaims(question, stage).includes(claim)) return null
  switch (claim) {
    case "target_improvement":
      return question === "improvement"
        ? "The comparison looks for the improvement in `held_in` only."
        : "An improvement is not the question of `non_regression`."
    case "data_completeness":
      return "`missing_outcomes` already says what a missing outcome does."
    case "non_regression":
      return "The question asks it. It is not a claim of a stage."
    case "confirmation_readiness":
      return "No run of goppi measures it yet: confirmation is disabled."
    case "catastrophe_absence":
      return "No run of goppi measures it yet. A recorded critical failure counts without this claim."
    case "selection_validity":
    case "evaluation_reliability":
      return "No run of goppi measures it yet."
    default:
      return "There is no claim with this name."
  }
}

function wrongClaims(record: RecordForm, stage: StageName, claims: readonly string[]) {
  return claims.flatMap((claim): WrongClaim[] => {
    const why = claimProblem(record.question, stage, claim)
    return why === null ? [] : [{ stage, claim, why }]
  })
}

function wrongScreenClaims(record: RecordForm): readonly WrongClaim[] {
  return record.source === "goppi" ? wrongClaims(record, "held_in", record.screen_requires) : []
}

function wrongRequiredClaims(record: RecordForm, required: RequiredClaims): readonly WrongClaim[] {
  return STAGE_NAMES.flatMap((stage) => wrongClaims(record, stage, required[stage]))
}

/** What to change, in the words of the author. */
function lineAdvice(code: RefusalCode, record: RecordForm, required: RequiredClaims) {
  if (code === "DECIMAL_TEXT") return decimalAdvice(wrongDecimal(record))
  if (code === "SCREEN_CLAIM_NOT_ALLOWED") return claimAdvice(record, wrongScreenClaims(record))
  if (code === "REQUIRED_CLAIM_NOT_ALLOWED")
    return claimAdvice(record, wrongRequiredClaims(record, required))
  return ""
}

function claimAdvice({ question }: RecordForm, wrong: readonly WrongClaim[]): string {
  const removed = wrong.map(
    ({ stage, claim, why }) => ` Remove \`${claim}\`, required for \`${stage}\`. ${why}`,
  )
  const possible = [...new Set(wrong.map(({ stage }) => stage))].map((stage) => {
    const names = possibleClaims(question, stage).map((name) => `\`${name}\``)
    return names.length === 0
      ? ` No claim is possible for \`${stage}\`: leave its list empty.`
      : ` Possible for \`${stage}\`: ${names.join(", ")}.`
  })
  return [...removed, ...possible].join("")
}

function decimalAdvice(wrong: DecimalField | undefined): string {
  if (wrong === undefined) return ""
  const [, whole = "", fraction = ""] = /^(\d*)\.?(\d*)$/.exec(String(wrong.value)) ?? []
  const digits = fraction.replace(/0+$/, "")
  const integer = whole.replace(/^0+(?=\d)/, "") || "0"
  const isPossible = whole + fraction !== "" && digits.length <= 6
  const shortest = digits === "" ? integer : `${integer}.${digits}`
  return ` Field: \`${wrong.field}\`.${isPossible ? ` Write "${shortest}".` : ""}`
}

/** A number without quotation marks is a frequent error. So its message shows the text to write. */
function formAdvice(value: unknown, { issues }: z.ZodError): string {
  const fields = isObject(value) ? decimalFields(value) : []
  const number = fields.find((entry) => typeof entry.value === "number")
  if (number !== undefined) return decimalAdvice(number)
  const [issue] = issues
  return issue === undefined ? "" : ` At \`${issue.path.join(".")}\`: ${issue.message}.`
}

type JsonObject = Readonly<Record<string, unknown>> & {
  readonly source?: unknown
  readonly stages?: unknown
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isOneOf(value: string | undefined, values: readonly string[]): boolean {
  return value !== undefined && values.includes(value)
}

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}
