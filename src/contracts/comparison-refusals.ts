export const COMPARISON_REFUSAL_MESSAGES = {
  OUTCOME_MEANING_REQUIRED: "Write what the value 1 means in `one_means`: `pass` or `bad_event`.",
  OUTCOME_MEANING_MISMATCH:
    "`one_means` must be the same in the plan and in the input. It is `pass` with a `violation_value` of 0, and `bad_event` with 1.",
  COMPARISON_NEEDS_PASS_OUTCOMES:
    "This version compares two versions only if 1 means that the task was done. For a bad event, use a limit on the number of bad events: `violation_rate.max_violations`.",
  HARM_MARGIN_WITH_QUESTION: "Use `question` or `harm_margin`, not the two together.",
  QUESTION_REQUIRED: "Write the `question`: `improvement` or `non_regression`.",
  HARM_MARGIN_ONLY_IN_EOSA:
    "Goppi gives no result for `harm_margin` alone. Use eosa, or write a `question`.",
  CONTROL_ARM_NOT_ALLOWED: "The question `non_regression` does not permit a third arm.",
  DECIMAL_TEXT: "Write the value as decimal text in the shortest form.",
  ERROR_INVALID:
    "`error_per_direction` must be `0.05` for `non_regression`, and from `0.000001` to `0.05` for `improvement`.",
  IMPROVEMENT_THRESHOLD_INVALID:
    "`improvement_threshold` must be from `0` to `0.05` for `non_regression`, and from `0` to below `1` for `improvement`.",
  MARGIN_REQUIRED: "The question `non_regression` needs a `margin`, from `0` to `0.2`.",
  MARGIN_NOT_ALLOWED: "The question `improvement` does not permit a `margin`.",
  MARGIN_TOO_LARGE: "The margin must not be above `0.2`.",
  MISSING_OUTCOMES_INVALID:
    "Write `missing_outcomes`: `count_against_candidate` or `refuse`. A record always has it.",
  MINIMUM_PAIRS_INVALID:
    "`minimum_pairs` must be an integer of 1 or more, and only the question `improvement` permits it.",
  STAGES_REQUIRED:
    "A plan or a record of goppi has exactly the two stages `held_in` and `held_out`.",
  STAGES_NOT_ALLOWED: "Only a record of goppi has stages.",
  SCREEN_CLAIM_NOT_ALLOWED:
    "The plan requires a claim that is not possible for the screen of `held_in`.",
  REQUIRED_CLAIM_NOT_ALLOWED:
    "The plan requires a claim that this comparison cannot measure there.",
  CASE_DROP_RATE_INVALID:
    "`maximum_case_drop_rate` must be from `0` to below `1` if `held_in` requires `data_completeness`. If not, remove it.",
  OUTCOMES_WITHOUT_EVALUATION: "A stage that is `not_run` or `closed` must not have outcomes.",
  RECORD_FORM_INVALID:
    "The record does not have the necessary form. Write each decimal value as text in quotation marks.",
  GROUP_REQUIRED: "The plan has groups, so each planned case needs a group.",
  CASE_IN_TWO_STAGES:
    "The plan has the same case in `held_in` and in `held_out`. Use each case in one stage.",
  CASE_NOT_PLANNED: "The record has a case that the plan does not have.",
  SLOT_RECORDED_TWICE: "The record has two outcomes for the same slot and the same repeat.",
  ONE_RUN_FOR_TWO_ARMS: "The two versions must not have the same run in a case.",
  DECLINE_NOT_REACHABLE:
    "There are too few planned units: no result can show that the candidate got worse.",
  SCREEN_DOES_NOT_AGREE: "The recorded mark of the screen is not the calculated one.",
} as const

export type RefusalCode = keyof typeof COMPARISON_REFUSAL_MESSAGES
export const COMPARISON_LOCK_INPUT_CODES = [
  ...(Object.keys(COMPARISON_REFUSAL_MESSAGES) as RefusalCode[]),
  "EXCHANGE_ROW_LIMIT_EXCEEDED",
] as const
