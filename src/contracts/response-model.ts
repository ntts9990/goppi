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
