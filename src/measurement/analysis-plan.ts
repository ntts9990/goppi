import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"

/**
 * The analysis plan a native cycle plan seals before any stage runs: the shape-only statistics
 * selection input that Eosa reads, the test families, one primary specification and the robustness
 * options. Nothing in it is a result value, and it grants no approval.
 */
export const ANALYSIS_PLAN_SCHEMA = "goppi.analysis_plan.v1" as const
export const STATISTICS_SELECTION_INPUT_SCHEMA = "statistics_selection_input.v1" as const
const ANALYSIS_PLAN_DIGEST_DOMAIN = "goppi:analysis-plan:v1"

const PlanIdentifierSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, "use a lowercase identifier of at most 64 characters")

export const AnalysisGoalSchema = z.enum([
  "compare_versions",
  "violation_rate",
  "judge_reliability",
  "dimension_structure",
  "case_difficulty",
  "adjusted_effect",
  "judge_validity",
  "review_routing",
])

/** Eosa's count and arm bounds for `statistics_selection_input.v1`. */
const MAX_COUNT = 10_000
const MAX_ARMS = 64
const CountSchema = z.number().int().min(1).max(MAX_COUNT)

/**
 * Eosa's closed `statistics_selection_input.v1` declaration, copied field for field, with the
 * cross-field checks of Eosa's declaration parser. It carries the design as planned; Eosa refuses
 * any result value in it.
 */
export const StatisticsSelectionInputSchema = z
  .object({
    schema: z.literal(STATISTICS_SELECTION_INPUT_SCHEMA),
    goals: z.array(AnalysisGoalSchema).min(1).max(8).readonly(),
    measurement: z
      .object({
        kind: z.enum(["binary", "ordinal", "continuous", "cost_time"]),
        levels: z.number().int().min(2).max(100).nullable(),
      })
      .strict()
      .readonly(),
    structure: z
      .object({
        arms: z.number().int().min(1).max(MAX_ARMS),
        pairing: z.enum(["paired_by_case", "unpaired"]),
        unit_of_analysis: z.enum(["case", "repeat"]),
        independent_units: z.boolean(),
        planned_inventory: z.boolean(),
      })
      .strict()
      .readonly(),
    counts: z
      .object({
        planned_cases: CountSchema,
        complete_cases: z.number().int().min(0).max(MAX_COUNT),
        unavailable_slots: z
          .number()
          .int()
          .min(0)
          .max(MAX_COUNT * MAX_ARMS),
        runs: CountSchema,
        judges: CountSchema,
        dimensions: CountSchema,
        agent_configs: CountSchema,
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((input, context) => {
    if (new Set(input.goals).size !== input.goals.length)
      context.addIssue({ code: "custom", message: "goals must be unique", path: ["goals"] })
    if ((input.measurement.kind === "ordinal") !== (input.measurement.levels !== null))
      context.addIssue({
        code: "custom",
        message: "levels is an integer for ordinal measurement and null otherwise",
        path: ["measurement", "levels"],
      })
    const { counts, structure } = input
    if (structure.pairing === "paired_by_case" && structure.arms < 2)
      context.addIssue({
        code: "custom",
        message: "pairing by case needs at least two arms",
        path: ["structure", "arms"],
      })
    if (counts.complete_cases > counts.planned_cases) {
      context.addIssue({
        code: "custom",
        message: "complete cases cannot exceed planned cases",
        path: ["counts", "complete_cases"],
      })
      return
    }
    // Each incomplete case lacks at least one arm, and a complete case lacks none.
    const incomplete = counts.planned_cases - counts.complete_cases
    if (
      counts.unavailable_slots < incomplete ||
      counts.unavailable_slots > incomplete * structure.arms
    )
      context.addIssue({
        code: "custom",
        message:
          "unavailable slots must be at least the incomplete cases and at most the incomplete cases times arms",
        path: ["counts", "unavailable_slots"],
      })
  })
export type StatisticsSelectionInput = z.infer<typeof StatisticsSelectionInputSchema>

const RepeatSelectionSchema = z.enum(["primary_repeat", "repeat_mean"])
const MissingHandlingSchema = z.enum(["complete_case", "worst_case", "best_case"])
const InfrastructureFailureSchema = z.enum(["as_missing", "as_failure"])

const HypothesisSchema = z
  .object({
    hypothesis_id: PlanIdentifierSchema,
    goal: AnalysisGoalSchema,
    stage: DevelopmentStageSchema,
  })
  .strict()
  .readonly()

/** Hypotheses tested together; Holm's step-down procedure controls their family-wise error. */
const TestFamilySchema = z
  .object({
    family_id: PlanIdentifierSchema,
    multiplicity_adjustment: z.literal("holm"),
    alpha: z.number().gt(0).max(0.5),
    hypotheses: z.array(HypothesisSchema).min(1).max(32).readonly(),
  })
  .strict()
  .readonly()

/** The one specification the conclusion reads; every other choice is a robustness option. */
const PrimarySpecificationSchema = z
  .object({
    hypothesis_id: PlanIdentifierSchema,
    repeat_selection: RepeatSelectionSchema,
    missing_handling: MissingHandlingSchema,
    infrastructure_failure: InfrastructureFailureSchema,
  })
  .strict()
  .readonly()

/**
 * The chosen value is named `choice`, because Eosa refuses a `value` key at any depth of a
 * declaration as a result value.
 */
const robustnessOption = <D extends string, C extends z.ZodType>(dimension: D, choice: C) =>
  z
    .object({
      option_id: PlanIdentifierSchema,
      dimension: z.literal(dimension),
      choice,
      /** A harm finding must also hold under this option before a conclusion can be `reject`. */
      robustness_required: z.boolean(),
    })
    .strict()
    .readonly()

/** One preregistered departure from the primary specification, along one dimension. */
const RobustnessOptionSchema = z.discriminatedUnion("dimension", [
  robustnessOption("repeat_selection", RepeatSelectionSchema),
  robustnessOption("missing_handling", MissingHandlingSchema),
  robustnessOption("infrastructure_failure", InfrastructureFailureSchema),
  robustnessOption("stage", DevelopmentStageSchema),
])

export const AnalysisPlanSchema = z
  .object({
    schema: z.literal(ANALYSIS_PLAN_SCHEMA),
    selection_input: StatisticsSelectionInputSchema,
    test_families: z.array(TestFamilySchema).min(1).max(16).readonly(),
    primary_specification: PrimarySpecificationSchema,
    robustness_options: z.array(RobustnessOptionSchema).max(16).readonly(),
  })
  .strict()
  .readonly()
  .superRefine(validateAnalysisPlan)
export type AnalysisPlan = z.infer<typeof AnalysisPlanSchema>

function validateAnalysisPlan(plan: z.output<typeof AnalysisPlanSchema>, context: z.RefinementCtx) {
  const familyIds = plan.test_families.map((family) => family.family_id)
  if (new Set(familyIds).size !== familyIds.length)
    context.addIssue({
      code: "custom",
      message: "family IDs must be unique",
      path: ["test_families"],
    })
  const hypotheses = plan.test_families.flatMap((family) => family.hypotheses)
  if (new Set(hypotheses.map((item) => item.hypothesis_id)).size !== hypotheses.length)
    context.addIssue({
      code: "custom",
      message: "hypothesis IDs must be unique across families",
      path: ["test_families"],
    })
  if (hypotheses.length > 32)
    context.addIssue({
      code: "custom",
      message: "a plan has at most 32 hypotheses",
      path: ["test_families"],
    })
  if (hypotheses.some((item) => !plan.selection_input.goals.includes(item.goal)))
    context.addIssue({
      code: "custom",
      message: "each hypothesis goal must be one of the declared goals",
      path: ["test_families"],
    })
  const primary = plan.primary_specification
  const primaryHypothesis = hypotheses.find((item) => item.hypothesis_id === primary.hypothesis_id)
  if (primaryHypothesis === undefined)
    context.addIssue({
      code: "custom",
      message: "the primary specification must name a planned hypothesis",
      path: ["primary_specification", "hypothesis_id"],
    })
  const optionIds = plan.robustness_options.map((option) => option.option_id)
  if (new Set(optionIds).size !== optionIds.length)
    context.addIssue({
      code: "custom",
      message: "option IDs must be unique",
      path: ["robustness_options"],
    })
  const choices = plan.robustness_options.map((option) => `${option.dimension}\0${option.choice}`)
  if (new Set(choices).size !== choices.length)
    context.addIssue({
      code: "custom",
      message: "each robustness choice is listed once",
      path: ["robustness_options"],
    })
  plan.robustness_options.forEach((option, index) => {
    const primaryValue =
      option.dimension === "stage" ? primaryHypothesis?.stage : primary[option.dimension]
    if (option.choice === primaryValue)
      context.addIssue({
        code: "custom",
        message: "a robustness option must differ from the primary specification",
        path: ["robustness_options", index, "choice"],
      })
  })
}

/** Whether the plan reads a mean over repeats anywhere, which needs at least two repeats. */
export function analysisPlanUsesRepeatMean(plan: AnalysisPlan): boolean {
  return (
    plan.primary_specification.repeat_selection === "repeat_mean" ||
    plan.robustness_options.some(
      (option) => option.dimension === "repeat_selection" && option.choice === "repeat_mean",
    )
  )
}

/** The domain-separated digest that seals an analysis plan inside its cycle plan. */
export function calculateAnalysisPlanDigest(plan: AnalysisPlan): string {
  return calculateLengthPrefixedSha256([ANALYSIS_PLAN_DIGEST_DOMAIN, canonicalJson(plan)])
}
