import {
  type BaselineResponseModel,
  type BaselineSelectedModel,
  REDACTED_RESPONSE_MODEL_NAME,
  type ResponseModelArm,
  type RunResponseModel,
  type RunSelectedModel,
  type SelectedModel,
  type SelectedModelArm,
} from "../contracts/response-model.js"

const SHOWN_NAMES = 5
const NAMES_ARE_NO_PROOF = "These names do not prove which model answered."

/**
 * A name as Markdown code. A report is Markdown, and a name can have the form of a web address,
 * which would become a link. The form of a stored name allows no backtick.
 */
const asCode = (name: string) => `\`${name}\``

/** The first entries of a list, and how many more there are. */
function shownFirst(entries: readonly string[], complete: boolean, noun: string): string[] {
  const hidden = entries.length - SHOWN_NAMES
  return [
    ...entries.slice(0, SHOWN_NAMES),
    ...(hidden > 0
      ? [`${complete ? "" : "at least "}${hidden} more ${noun}${hidden === 1 ? "" : "s"}`]
      : []),
  ]
}

/** The names of one arm, for example: `served-model-a` (23 of 24 answers), no name other than …. */
function armText(arm: ResponseModelArm | null): string {
  if (arm === null) return "not checked"
  const share = (answers: number) => `(${answers} of ${arm.answers_checked} answers)`
  return [
    ...shownFirst(
      arm.other_names.map(
        ({ name, answers }) =>
          `${name === REDACTED_RESPONSE_MODEL_NAME ? "a name that Goppi does not show" : asCode(name)} ${share(answers)}`,
      ),
      arm.other_names_complete,
      "name",
    ),
    ...(arm.no_other_name_answers > 0
      ? [`no name other than the requested model ${share(arm.no_other_name_answers)}`]
      : []),
  ].join(", ")
}

/**
 * The line about the model names of a paired run, or none when there is nothing to warn about.
 * The two cases that can explain the comparison result come first: different names, then more than
 * one name in an arm, also when Goppi cannot compare the names or checked only that arm.
 * `nameEqualSets` adds the line for one other name that both arms had, which is no warning.
 */
export function runResponseModelLines(
  model: RunResponseModel | undefined,
  options: Readonly<{ nameEqualSets?: boolean }> = {},
): readonly string[] {
  if (model === undefined) return []
  const { requested, baseline, candidate, name_sets } = model
  const arms = `The provider reported for the baseline: ${armText(baseline)}; for the candidate: ${armText(candidate)}.`
  if (name_sets === "different" || model.names_mixed)
    return [
      `Response model names: ${name_sets === "different" ? "different" : "mixed"}. ${arms} If different models answered, the comparison result can come from the model and not from your change. ${NAMES_ARE_NO_PROOF}`,
    ]
  if (name_sets === "not_comparable")
    return [
      `Response model names: not comparable. The provider reported a name that Goppi does not show (baseline: ${hiddenAnswers(baseline)}; candidate: ${hiddenAnswers(candidate)}). Goppi cannot tell if the two arms had the same name.`,
    ]
  return options.nameEqualSets === true && name_sets === "equal"
    ? [
        `Response model names: the same in both arms. ${arms} The plan requested ${asCode(requested)}. ${NAMES_ARE_NO_PROOF}`,
      ]
    : []
}

function hiddenAnswers(arm: ResponseModelArm | null): string {
  const hidden = arm?.other_names.find(({ name }) => name === REDACTED_RESPONSE_MODEL_NAME)
  return `${hidden?.answers ?? 0} of ${arm?.answers_checked ?? 0} answers`
}

const isHidden = ({ provider, model }: SelectedModel) =>
  provider === REDACTED_RESPONSE_MODEL_NAME || model === REDACTED_RESPONSE_MODEL_NAME
const modelText = (selected: SelectedModel) =>
  isHidden(selected)
    ? "a model that Goppi does not show"
    : asCode(`${selected.provider}/${selected.model}`)

/** The answers and attempts of one arm whose model Goppi cannot tell, or none. */
function unknownShare(arm: SelectedModelArm): readonly string[] {
  const { answers, unknown_answers, attempts_without_answer: attempts } = arm
  const parts = [
    ...(unknown_answers > 0 ? [`${unknown_answers} of ${answers} answers`] : []),
    ...(attempts > 0
      ? [`${attempts} ${attempts === 1 ? "attempt" : "attempts"} without an answer`]
      : []),
  ]
  return parts.length === 0 ? [] : [parts.join(" and ")]
}

function selectedArmText(arm: SelectedModelArm): string {
  if (arm.answers === 0 && arm.attempts_without_answer === 0) return "no answer"
  const share = (answers: number) => `(${answers} of ${arm.answers} answers)`
  return [
    ...shownFirst(
      arm.other_models.map((other) => `${modelText(other)} ${share(other.answers)}`),
      arm.other_models_complete,
      "model",
    ),
    ...(arm.plan_model_answers > 0
      ? [`the model of the plan ${share(arm.plan_model_answers)}`]
      : []),
    ...unknownShare(arm).map((unknown) => `Goppi cannot tell (${unknown})`),
  ].join(", ")
}

/** Why names are missing. It must be true for each way in which a case can end or a record can fail. */
const missingNamesText = (requested: SelectedModel) =>
  isHidden(requested)
    ? "Goppi does not store the model name of this plan, so it cannot compare the names."
    : "Goppi has no model names for a stage of a version if one of its cases did not end normally (a limit, a provider error or an interruption), or if the record is missing, damaged or too large."

/**
 * The lines about the models that the harness selected: when one certainly was not the model of the
 * plan, or when names are missing in a native run. `effect` is what the view shows about the two
 * arms. Without it, there is nothing that a model can explain, and only an arm without any name has
 * a line. The lines stand below those of `runResponseModelLines` and do not repeat their warning.
 */
export function runSelectedModelLines(
  selected: RunSelectedModel | undefined,
  context: Readonly<{
    effect: "comparison result" | "observed change" | undefined
    responseModel?: RunResponseModel | undefined
  }>,
): readonly string[] {
  if (selected === undefined || selected.status === "plan_model") return []
  const { baseline, candidate, requested, cost_can_be_wrong: cost } = selected
  const { effect, responseModel } = context
  const unknown = [
    ...unknownShare(baseline).map((share) => `the baseline (${share})`),
    ...unknownShare(candidate).map((share) => `the candidate (${share})`),
  ]
  if (selected.status === "cannot_tell") {
    const nameless = [baseline, candidate].some(
      (arm) => arm.unknown_answers === arm.answers && arm.answers + arm.attempts_without_answer > 0,
    )
    if (selected.backend !== "native" || (effect === undefined && !nameless)) return []
    const risks = [
      effect === undefined
        ? "another model can have answered"
        : `the ${effect} can come from the model`,
      ...(cost === "not_seen" ? [] : ["the cost can be wrong"]),
    ]
    const advice = isHidden(requested)
      ? "make sure that both versions use the same model"
      : "correct the cause (`goppi run show --include-attempts` counts how the attempts ended), then compare again"
    return [
      `Selected models: cannot tell for ${unknown.join(" and ")}. ${missingNamesText(requested)} If your harness never selects a model, ignore this line. If it can, ${risks.join(", and ")}: ${advice}.`,
    ]
  }
  const oneOtherModel = selected.model_sets === "equal" && !selected.models_mixed
  const warned = responseModel?.name_sets === "different" || responseModel?.names_mixed === true
  const comparison = oneOtherModel
    ? `both versions used the same other model, so the ${effect} says nothing about the model of the plan. To test the model of the plan, make both versions use it, then compare again.`
    : `${warned ? "" : `the ${effect} can come from the model and not from your change. `}If the model is the change that you test, this is expected. If not, make both versions use one and the same model, then compare again.`
  return [
    `Selected models: not the model of the plan. The harness selected for the baseline: ${selectedArmText(baseline)}; for the candidate: ${selectedArmText(candidate)}. The model of the plan is ${modelText(requested)}.`,
    ...(effect === undefined || unknown.length === 0
      ? []
      : [`Selected models, missing names: ${missingNamesText(requested)}`]),
    ...(effect === undefined ? [] : [`Selected models and comparison: ${comparison}`]),
    ...(cost === "not_seen"
      ? []
      : [
          "Selected models and cost: Goppi calculated the cost with the token prices of the plan, so the cost can be wrong, and the real cost can be above the cost cap.",
        ]),
  ]
}

/** The line about the model names of a baseline run, or none when no other name came. */
export function baselineResponseModelLines(
  model: BaselineResponseModel | undefined,
): readonly string[] {
  if (model === undefined || model.other_names.length === 0) return []
  return [
    `Response model names: the provider reported ${armText(model)}. The plan requested ${asCode(model.requested)}. ${NAMES_ARE_NO_PROOF}`,
  ]
}

/** Why names are missing in a single-arm baseline run. */
const baselineMissingNamesText = (requested: SelectedModel) =>
  isHidden(requested)
    ? "Goppi does not store the model name of this plan, so it cannot compare the names."
    : "Goppi has no model names for an attempt that ended before recording an assistant message (a limit, a provider error or an interruption)."

/** The lines about the models that the harness selected in a baseline run, or none when all matched the plan. */
export function baselineSelectedModelLines(
  selected: BaselineSelectedModel | undefined,
): readonly string[] {
  if (selected === undefined || selected.status === "plan_model") return []
  if (selected.status === "cannot_tell") {
    const unknown = unknownShare(selected)
    if (unknown.length === 0) return []
    return [
      `Selected models: cannot tell for ${unknown.join(" and ")}. ${baselineMissingNamesText(selected.requested)} If your harness never selects a model, ignore this line.`,
    ]
  }
  return [
    `Selected models: not the model of the plan. The harness selected ${selectedArmText(selected)}. The model of the plan is ${modelText(selected.requested)}.`,
    ...(selected.cost_can_be_wrong === "not_seen"
      ? []
      : [
          "Selected models and cost: Goppi calculated the cost with the token prices of the plan, so the cost can be wrong, and the real cost can be above the cost cap.",
        ]),
  ]
}

/** Why a paired run with a confirmed selected-model change is not exported to eosa. */
export function selectedModelExportRefusalReason({
  requested,
  model_sets,
  models_mixed,
  baseline,
  candidate,
}: RunSelectedModel): string {
  const bothSameOther = model_sets === "equal" && !models_mixed
  const fact = bothSameOther
    ? "The harness selected another model than the plan declares in both arms."
    : "The harness selected another model than the plan declares in this run."
  return `${fact} Baseline: ${selectedArmText(baseline)}. Candidate: ${selectedArmText(candidate)}. The model of the plan is ${modelText(requested)}. The exported files name only the model of the plan and have no field for another selected model, so Goppi refuses this export.`
}

export function selectedModelExportRemediation(alias: string): string {
  return `Make both versions use the model of the plan, then make a new run with a new alias. To read this run, use: goppi report --run ${alias} --human`
}

/** Warning printed when an export proceeds on a record whose selected models could not be confirmed. */
export function selectedModelExportWarningLines(
  selected: RunSelectedModel | undefined,
): readonly string[] {
  if (selected === undefined || selected.status !== "cannot_tell") return []
  const unknown = [
    ...unknownShare(selected.baseline).map((share) => `the baseline (${share})`),
    ...unknownShare(selected.candidate).map((share) => `the candidate (${share})`),
  ]
  const scope = unknown.length === 0 ? "this run" : unknown.join(" and ")
  return [
    `Warning: Selected models: cannot tell for ${scope}. ${missingNamesText(selected.requested)} The exported files name only the model of the plan and do not confirm which model the harness selected. Tell the person who reads them.`,
  ]
}

/** What a person must add to an exchange whose files cannot carry the names. */
export const RESPONSE_MODEL_EXPORT_NOTE =
  "Note: the exported files do not have the response model names. Tell the person who reads them."

/** Why a paired run with different names, or with more than one name in an arm, is not exported. */
export function responseModelExportRefusalReason({
  name_sets,
  baseline,
  candidate,
}: RunResponseModel): string {
  const fact =
    name_sets === "different"
      ? "The provider reported different model names for the two arms."
      : "The provider reported more than one model name in this run."
  return `${fact} Baseline: ${armText(baseline)}. Candidate: ${armText(candidate)}. The exported files have no field for this fact, so a reader could take a difference between the models for an effect of your change.`
}

export function responseModelExportRemediation(alias: string): string {
  return `Select a model name that the provider does not replace, then make a new run with a new alias. To read this run, use: goppi report --run ${alias} --human`
}
