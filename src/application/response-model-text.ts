import {
  type BaselineResponseModel,
  REDACTED_RESPONSE_MODEL_NAME,
  type ResponseModelArm,
  type RunResponseModel,
} from "../contracts/response-model.js"

const SHOWN_NAMES = 5
const NAMES_ARE_NO_PROOF = "These names do not prove which model answered."

/**
 * A name as Markdown code. A report is Markdown, and a name can have the form of a web address,
 * which would become a link. The form of a stored name allows no backtick.
 */
const asCode = (name: string) => `\`${name}\``

/** The names of one arm, for example: `served-model-a` (23 of 24 answers), no name other than …. */
function armText(arm: ResponseModelArm | null): string {
  if (arm === null) return "not checked"
  const share = (answers: number) => `(${answers} of ${arm.answers_checked} answers)`
  const hidden = arm.other_names.length - SHOWN_NAMES
  return [
    ...arm.other_names
      .slice(0, SHOWN_NAMES)
      .map(
        ({ name, answers }) =>
          `${name === REDACTED_RESPONSE_MODEL_NAME ? "a name that Goppi does not show" : asCode(name)} ${share(answers)}`,
      ),
    ...(hidden > 0
      ? [
          `${arm.other_names_complete ? "" : "at least "}${hidden} more ${hidden === 1 ? "name" : "names"}`,
        ]
      : []),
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

/** The line about the model names of a baseline run, or none when no other name came. */
export function baselineResponseModelLines(
  model: BaselineResponseModel | undefined,
): readonly string[] {
  if (model === undefined || model.other_names.length === 0) return []
  return [
    `Response model names: the provider reported ${armText(model)}. The plan requested ${asCode(model.requested)}. ${NAMES_ARE_NO_PROOF}`,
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
