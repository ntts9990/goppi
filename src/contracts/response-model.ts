import { z } from "zod"

/** How many different names an attempt record keeps. `other_name_count` still counts all of them. */
export const RESPONSE_MODEL_NAME_LIMIT = 16
/** What stands for a name that Goppi does not store. Two of them can be two different names. */
export const REDACTED_RESPONSE_MODEL_NAME = "redacted"

const CountSchema = z.number().int().nonnegative()
const ResponseModelNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/u)

/**
 * The model names that the provider reported in the completed messages of one attempt, where they
 * are not the name that the plan requested. Pi reports a name only when it is another name, so a
 * provider that sent the requested name and a provider that sent no name look the same here. A name
 * is what the provider says. It does not prove which model answered.
 */
export const ResponseModelRecordSchema = z
  .object({
    completed_messages: CountSchema.min(1),
    other_name_messages: CountSchema,
    other_name_count: CountSchema,
    other_names: z.array(ResponseModelNameSchema).max(RESPONSE_MODEL_NAME_LIMIT).readonly(),
  })
  .strict()
  .readonly()
  .refine((record) => {
    const visible = record.other_names.filter((name) => name !== REDACTED_RESPONSE_MODEL_NAME)
    return (
      record.other_name_messages <= record.completed_messages &&
      record.other_name_count <= record.other_name_messages &&
      (record.other_name_count === 0) === (record.other_name_messages === 0) &&
      record.other_names.length === Math.min(record.other_name_count, RESPONSE_MODEL_NAME_LIMIT) &&
      new Set(visible).size === visible.length
    )
  }, "the counts of the response model names contradict each other")

export type ResponseModelRecord = z.infer<typeof ResponseModelRecordSchema>

/** The names of one arm. `redacted` is one entry, which can stand for more than one name. */
export const ResponseModelArmSchema = z
  .object({
    answers_checked: CountSchema.min(1),
    /** Answers in which at least one message had no other name. */
    no_other_name_answers: CountSchema,
    other_names: z
      .array(z.object({ name: ResponseModelNameSchema, answers: CountSchema.min(1) }).strict())
      .readonly(),
    /** False when an attempt had more names than its record keeps. */
    other_names_complete: z.boolean(),
  })
  .strict()
  .readonly()

export type ResponseModelArm = z.infer<typeof ResponseModelArmSchema>

export const RunResponseModelSchema = z
  .object({
    requested: z.string().min(1),
    /**
     * `different` only when it is certain. `equal`: the two arms had the same other names.
     * `no_other_name`: no other name came in either arm; Goppi cannot tell if the provider reported
     * the requested name or no name. `not_checked`: an arm has no answer or an unchecked one.
     */
    name_sets: z.enum(["not_checked", "different", "not_comparable", "equal", "no_other_name"]),
    /** Whether one arm certainly had more than one name. */
    names_mixed: z.boolean(),
    baseline: ResponseModelArmSchema.nullable(),
    candidate: ResponseModelArmSchema.nullable(),
  })
  .strict()
  .readonly()

export type RunResponseModel = z.infer<typeof RunResponseModelSchema>

export const BaselineResponseModelSchema = z
  .object({ requested: z.string().min(1), ...ResponseModelArmSchema.unwrap().shape })
  .strict()
  .readonly()

export type BaselineResponseModel = z.infer<typeof BaselineResponseModelSchema>

type Records = readonly (ResponseModelRecord | undefined)[]

/**
 * The names of one arm, from the attempt that gave each answer. `null` when an answer was not
 * checked, because a name in it could change each statement about the arm.
 */
export function responseModelArm(records: Records): ResponseModelArm | null {
  const checked = records.filter((record) => record !== undefined)
  if (checked.length === 0 || checked.length < records.length) return null
  const answers = new Map<string, number>()
  for (const record of checked)
    for (const name of new Set(record.other_names)) answers.set(name, (answers.get(name) ?? 0) + 1)
  return {
    answers_checked: checked.length,
    no_other_name_answers: checked.filter(
      (record) => record.other_name_messages < record.completed_messages,
    ).length,
    // Attempts are stored under random identifiers, so the order they come in says nothing.
    other_names: [...answers]
      .map(([name, count]) => ({ name, answers: count }))
      .sort((left, right) => (left.name < right.name ? -1 : 1)),
    other_names_complete: checked.every(
      (record) => record.other_name_count === record.other_names.length,
    ),
  }
}

/** Compares the names of the two arms. The order of the arms does not change the result. */
export function compareResponseModelNames(
  baseline: ResponseModelArm | null,
  candidate: ResponseModelArm | null,
): RunResponseModel["name_sets"] {
  if (baseline === null || candidate === null) return "not_checked"
  if (baseline.no_other_name_answers > 0 !== candidate.no_other_name_answers > 0) return "different"
  if (baseline.other_names.length === 0 && candidate.other_names.length === 0)
    return "no_other_name"
  const names = (arm: ResponseModelArm) => new Set(arm.other_names.map(({ name }) => name))
  // A cut list can hide a name, so a name is certainly missing only from a complete list.
  const certainlyMissing = (from: ResponseModelArm, present: ResponseModelArm) =>
    from.other_names_complete && [...names(present)].some((name) => !names(from).has(name))
  if (certainlyMissing(candidate, baseline) || certainlyMissing(baseline, candidate))
    return "different"
  return baseline.other_names_complete &&
    candidate.other_names_complete &&
    !names(baseline).has(REDACTED_RESPONSE_MODEL_NAME)
    ? "equal"
    : "not_comparable"
}

/** Whether these attempts certainly had more than one name; "no other name" counts as one. */
export function responseModelNamesMixed(records: Records): boolean {
  const arm = responseModelArm(records)
  if (arm === null) return false
  return (
    arm.other_names.length + Number(arm.no_other_name_answers > 0) > 1 ||
    records.some((record) => record !== undefined && record.other_name_count > 1)
  )
}

/** The model names of a paired run. `undefined`: neither arm was checked. */
export function runResponseModel(
  requested: string,
  records: Readonly<{ baseline: Records; candidate: Records }>,
): RunResponseModel | undefined {
  const baseline = responseModelArm(records.baseline)
  const candidate = responseModelArm(records.candidate)
  if (baseline === null && candidate === null) return undefined
  return {
    requested,
    name_sets: compareResponseModelNames(baseline, candidate),
    names_mixed:
      responseModelNamesMixed(records.baseline) || responseModelNamesMixed(records.candidate),
    baseline,
    candidate,
  }
}

/** A model as Pi names it. Each part is `redacted` when Goppi does not store the real one. */
const SelectedModelSchema = z
  .object({ provider: ResponseModelNameSchema, model: ResponseModelNameSchema })
  .strict()
  .readonly()

export type SelectedModel = z.infer<typeof SelectedModelSchema>

/**
 * The models that Pi named in the assistant messages of one attempt. Each part is normalized as a
 * safe identifier (`redacted` when Goppi does not store it). Distinct models are counted before
 * redaction, so two different hidden models count as two (`model_count`).
 */
export const SelectedModelRecordSchema = z
  .object({
    messages: CountSchema.min(1),
    model_count: CountSchema.min(1),
    models: z
      .array(
        SelectedModelSchema.unwrap()
          .extend({
            messages: CountSchema.min(1),
            /** Raw comparison against the plan before redaction, when known at capture time. */
            plan_match: z.enum(["plan", "other"]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(RESPONSE_MODEL_NAME_LIMIT)
      .readonly(),
    /** Present only when a raw message differed from the plan's provider or model before redaction. */
    other_than_plan: z.literal(true).optional(),
  })
  .strict()
  .readonly()
  .refine((record) => {
    const visible = record.models.filter((item) => !isHiddenModel(item))
    const planTagged = record.models.filter((item) => item.plan_match === "plan")
    const otherTagged = record.models.some((item) => item.plan_match === "other")
    const totalKept = record.models.reduce((sum, item) => sum + item.messages, 0)
    return (
      record.model_count <= record.messages &&
      record.models.length === Math.min(record.model_count, RESPONSE_MODEL_NAME_LIMIT) &&
      totalKept <= record.messages &&
      (record.model_count > RESPONSE_MODEL_NAME_LIMIT || totalKept === record.messages) &&
      new Set(visible.map(selectedModelKey)).size === visible.length &&
      planTagged.length <= 1 &&
      (!otherTagged || record.other_than_plan === true)
    )
  }, "the counts of the selected models contradict each other")

export type SelectedModelRecord = z.infer<typeof SelectedModelRecordSchema>

/** The models that the harness selected in one arm. An answer can count in more than one field. */
const SelectedModelArmSchema = z
  .object({
    answers: CountSchema,
    /** Answers in which at least one message used the model of the plan. */
    plan_model_answers: CountSchema,
    /** Answers in which Goppi cannot tell the model of at least one message. */
    unknown_answers: CountSchema,
    /** Started attempts without a finished message. Goppi has no model name of them. */
    attempts_without_answer: CountSchema,
    other_models: z
      .array(
        SelectedModelSchema.unwrap()
          .extend({ answers: CountSchema.min(1), messages: CountSchema.min(1) })
          .strict(),
      )
      .max(RESPONSE_MODEL_NAME_LIMIT)
      .readonly(),
    /** False when the arm had more other models than this list keeps. */
    other_models_complete: z.boolean(),
  })
  .strict()
  .readonly()

export type SelectedModelArm = z.infer<typeof SelectedModelArmSchema>

export const RunSelectedModelSchema = z
  .object({
    /**
     * Current Pi 1.8.0 runs on both backends store per-attempt selected models; older Docker runs
     * stored no model names, so their answers are unknown.
     */
    backend: z.enum(["native", "docker"]),
    requested: SelectedModelSchema,
    /**
     * `plan_model`: each message of each started attempt names the model of the plan. `other_model`:
     * at least one message certainly does not. `cannot_tell`: neither is certain. Pi writes the names,
     * and an extension can change them or the request, so `plan_model` does not prove the model.
     */
    status: z.enum(["plan_model", "other_model", "cannot_tell"]),
    /** `different` only when it is certain. The model of the plan counts as one model here. */
    model_sets: z.enum(["different", "equal", "not_comparable"]),
    /** Whether one arm certainly had more than one model. */
    models_mixed: z.boolean(),
    /** Whether the cost comes from the token prices of the plan although a model was not its model. */
    cost_can_be_wrong: z.enum(["yes", "not_seen", "cannot_tell"]),
    baseline: SelectedModelArmSchema,
    candidate: SelectedModelArmSchema,
  })
  .strict()
  .readonly()

export type RunSelectedModel = z.infer<typeof RunSelectedModelSchema>

export const BaselineSelectedModelSchema = z
  .object({
    requested: SelectedModelSchema,
    status: z.enum(["plan_model", "other_model", "cannot_tell"]),
    cost_can_be_wrong: z.enum(["yes", "not_seen", "cannot_tell"]),
    ...SelectedModelArmSchema.unwrap().shape,
  })
  .strict()
  .readonly()

export type BaselineSelectedModel = z.infer<typeof BaselineSelectedModelSchema>

/**
 * The model of each message of one answer: a stored per-attempt record, a list of message models
 * from a stored trajectory, or `undefined` when Goppi has no record of it.
 */
export type SelectedModelAnswer = SelectedModelRecord | readonly SelectedModel[] | undefined

const selectedModelKey = ({ provider, model }: SelectedModel) => JSON.stringify([provider, model])
const isHiddenModel = ({ provider, model }: SelectedModel) =>
  provider === REDACTED_RESPONSE_MODEL_NAME || model === REDACTED_RESPONSE_MODEL_NAME

/** Two parts that are both `redacted` can be different, so only a visible difference is certain. */
function comparedWithPlan(plan: SelectedModel, used: SelectedModel): "plan" | "other" | "unknown" {
  if (plan.provider !== used.provider || plan.model !== used.model) return "other"
  return isHiddenModel(plan) ? "unknown" : "plan"
}

/** The answers of one arm, and the number of started attempts that gave no answer. */
export type SelectedModelArmInput = Readonly<{
  answers: readonly SelectedModelAnswer[]
  attemptsWithoutAnswer: number
}>

function isSelectedModelRecord(answer: SelectedModelAnswer): answer is SelectedModelRecord {
  return answer !== undefined && !Array.isArray(answer)
}

/** Compares a stored per-attempt model entry with `plan`, falling back to its pre-redaction match. */
function comparedRecordEntry(
  plan: SelectedModel,
  used: SelectedModelRecord["models"][number],
): "plan" | "other" | "unknown" {
  const byName = comparedWithPlan(plan, used)
  if (byName !== "unknown") return byName
  return used.plan_match ?? "unknown"
}

/** Whether a per-attempt record certainly contains a model or provider other than `plan`. */
export function recordHasOtherSelectedModel(
  plan: SelectedModel,
  record: SelectedModelRecord,
): boolean {
  return (
    record.other_than_plan === true ||
    record.models.some((used) => comparedRecordEntry(plan, used) === "other")
  )
}

/** The other models in a per-attempt record, or one hidden entry when only `other_than_plan` proved it. */
export function recordOtherSelectedModels(
  plan: SelectedModel,
  record: SelectedModelRecord,
): readonly SelectedModel[] {
  const explicit = record.models.filter((used) => comparedRecordEntry(plan, used) === "other")
  if (explicit.length > 0) return explicit.map(({ provider, model }) => ({ provider, model }))
  if (record.other_than_plan === true) {
    const hidden = record.models.filter((used) => isHiddenModel(used))
    const fallback = hidden.length > 0 ? hidden.slice(0, 1) : record.models.slice(0, 1)
    return fallback.map(({ provider, model }) => ({ provider, model }))
  }
  return []
}

export function selectedModelArm(
  plan: SelectedModel,
  { answers, attemptsWithoutAnswer }: SelectedModelArmInput,
): SelectedModelArm {
  const others = new Map<string, SelectedModel & { answers: number; messages: number }>()
  let planModelAnswers = 0
  let unknownAnswers = 0
  let cutRecord = false
  for (const answer of answers) {
    if (isSelectedModelRecord(answer)) {
      if (answer.model_count > answer.models.length) cutRecord = true
      const entries = answer.models
      const compared = entries.map((used) => comparedRecordEntry(plan, used))
      // When an untagged single-model attempt proved a raw mismatch (`model_count === 1`), that
      // sole entry is certainly another model. When multiple models were used without per-entry
      // tags, keep ambiguous hidden entries unknown instead of over-counting them as `other`.
      const soleOther =
        answer.other_than_plan === true &&
        answer.model_count === 1 &&
        entries.length === 1 &&
        compared[0] === "unknown"
      const effective: readonly ("plan" | "other" | "unknown")[] = soleOther ? ["other"] : compared
      if (effective.length === 0 || effective.includes("unknown")) unknownAnswers += 1
      if (effective.includes("plan")) planModelAnswers += 1
      const seen = new Set<string>()
      for (const [index, used] of entries.entries()) {
        if (effective[index] !== "other") continue
        const model = { provider: used.provider, model: used.model }
        const key = selectedModelKey(model)
        const other = others.get(key) ?? { ...model, answers: 0, messages: 0 }
        other.messages += used.messages
        if (!seen.has(key)) other.answers += 1
        seen.add(key)
        others.set(key, other)
      }
      continue
    }
    const messages = answer ?? []
    const compared = messages.map((used) => comparedWithPlan(plan, used))
    if (compared.length === 0 || compared.includes("unknown")) unknownAnswers += 1
    if (compared.includes("plan")) planModelAnswers += 1
    const seen = new Set<string>()
    for (const [index, used] of messages.entries()) {
      if (compared[index] !== "other") continue
      const key = selectedModelKey(used)
      const other = others.get(key) ?? { ...used, answers: 0, messages: 0 }
      other.messages += 1
      if (!seen.has(key)) other.answers += 1
      seen.add(key)
      others.set(key, other)
    }
  }
  const sorted = [...others.entries()]
    .sort(([left, a], [right, b]) => b.answers - a.answers || (left < right ? -1 : 1))
    .map(([, other]) => other)
  return {
    answers: answers.length,
    plan_model_answers: planModelAnswers,
    unknown_answers: unknownAnswers,
    attempts_without_answer: attemptsWithoutAnswer,
    other_models: sorted.slice(0, RESPONSE_MODEL_NAME_LIMIT),
    other_models_complete: !cutRecord && sorted.length <= RESPONSE_MODEL_NAME_LIMIT,
  }
}

/** A request without an answer can cost money too, so it is as unknown as an answer without a name. */
const hasUnknownModel = (arm: SelectedModelArm) =>
  arm.unknown_answers > 0 || arm.attempts_without_answer > 0

function compareSelectedModels(
  baseline: SelectedModelArm,
  candidate: SelectedModelArm,
): RunSelectedModel["model_sets"] {
  const models = (arm: SelectedModelArm) =>
    new Set([
      ...arm.other_models.map(selectedModelKey),
      ...(arm.plan_model_answers > 0 ? ["plan"] : []),
    ])
  // An unknown model or a cut list can hide a model, so only a complete arm certainly has none.
  const complete = (arm: SelectedModelArm) =>
    arm.answers > 0 && !hasUnknownModel(arm) && arm.other_models_complete
  const certainlyMissing = (from: SelectedModelArm, present: SelectedModelArm) =>
    complete(from) && [...models(present)].some((model) => !models(from).has(model))
  if (certainlyMissing(candidate, baseline) || certainlyMissing(baseline, candidate))
    return "different"
  return complete(baseline) && complete(candidate) && !baseline.other_models.some(isHiddenModel)
    ? "equal"
    : "not_comparable"
}

/** Whether any stored per-attempt record in `answers` proved an out-of-plan model before redaction. */
const hasRawOtherThanPlan = (answers: readonly SelectedModelAnswer[]) =>
  answers.some((answer) => isSelectedModelRecord(answer) && answer.other_than_plan === true)

/** Whether any stored per-attempt record in `answers` observed more than one raw model. */
const hasRawMixedModels = (answers: readonly SelectedModelAnswer[]) =>
  answers.some((answer) => isSelectedModelRecord(answer) && answer.model_count > 1)

/** The models that the harness selected in a paired run. `undefined`: no attempt started. */
export function runSelectedModel(
  input: Readonly<{
    backend: RunSelectedModel["backend"]
    plan: SelectedModel
    /** Whether the plan declares token prices. Goppi then uses them for each model. */
    costFromPlanPrices: boolean
    baseline: SelectedModelArmInput
    candidate: SelectedModelArmInput
  }>,
): RunSelectedModel | undefined {
  const { backend, plan, costFromPlanPrices } = input
  const baseline = selectedModelArm(plan, input.baseline)
  const candidate = selectedModelArm(plan, input.candidate)
  const arms = [baseline, candidate]
  const inputs = [input.baseline.answers, input.candidate.answers]
  if (arms.every((arm) => arm.answers + arm.attempts_without_answer === 0)) return undefined
  const status =
    arms.some((arm) => arm.other_models.length > 0) || inputs.some(hasRawOtherThanPlan)
      ? "other_model"
      : arms.some(hasUnknownModel)
        ? "cannot_tell"
        : "plan_model"
  return {
    backend,
    requested: plan,
    status,
    model_sets: compareSelectedModels(baseline, candidate),
    models_mixed:
      arms.some((arm) => arm.other_models.length + Number(arm.plan_model_answers > 0) > 1) ||
      inputs.some(hasRawMixedModels),
    cost_can_be_wrong:
      !costFromPlanPrices || status === "plan_model"
        ? "not_seen"
        : status === "other_model"
          ? "yes"
          : "cannot_tell",
    baseline,
    candidate,
  }
}

/** The models that the harness selected in a baseline run. `undefined`: no attempt started. */
export function baselineSelectedModel(
  input: Readonly<{
    plan: SelectedModel
    costFromPlanPrices: boolean
    arm: SelectedModelArmInput
  }>,
): BaselineSelectedModel | undefined {
  const arm = selectedModelArm(input.plan, input.arm)
  if (arm.answers + arm.attempts_without_answer === 0) return undefined
  const status =
    arm.other_models.length > 0 || hasRawOtherThanPlan(input.arm.answers)
      ? "other_model"
      : hasUnknownModel(arm)
        ? "cannot_tell"
        : "plan_model"
  return {
    requested: input.plan,
    status,
    cost_can_be_wrong:
      !input.costFromPlanPrices || status === "plan_model"
        ? "not_seen"
        : status === "other_model"
          ? "yes"
          : "cannot_tell",
    ...arm,
  }
}
