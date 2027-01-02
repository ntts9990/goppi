// Takes the values of one Goppi run into the evidence of a gate call. A gate runner can use it.
//
// The input is the output of `goppi gate --run ALIAS --json`. That output does not have three values
// that the gate reads. The caller gives them: `planDigest` from `goppi run show --run ALIAS --json`
// (`data.reservation.plan_digest`), `minimumPairs` from the sealed measurement policy of the plan,
// and `heldInPairs`, the complete pairs of the held-in stage, from the exported record.

/** The runners for which Goppi counts no images. */
const RUNNERS_WITHOUT_IMAGE_COUNT = ["synthetic_conformance", "claude_code_2_1_341_native"]
/** The one runner whose images Goppi counts. */
const RUNNER_WITH_IMAGE_COUNT = "pi_1_8_0"

/**
 * The failed tests after an image, only when the other values of the same output agree with the
 * number. An output of an earlier Goppi does not have the number. The gate rejects `not_known`.
 */
function unplannedImageFailures(view) {
  const failures = view.unplanned_image_failures
  const delivery = view.image_delivery
  const declaresImages = JSON.stringify(view.input_types) === '["text","image"]'
  const fields = (value) =>
    typeof value === "object" && value !== null ? Object.keys(value).toSorted().join() : ""
  // Such a test needs an attempt with an image. No image record means no such attempt.
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0
  const attempts = (arm) => delivery?.[arm]?.attempts_with_images ?? 0
  const agrees = (arm) =>
    isCount(failures[arm]) && isCount(attempts(arm)) && failures[arm] <= attempts(arm)
  if (
    failures?.status === "counted" &&
    fields(failures) === "baseline,candidate,status" &&
    view.profile === RUNNER_WITH_IMAGE_COUNT &&
    view.input_types === undefined &&
    (delivery === undefined || attempts("baseline") > 0 || attempts("candidate") > 0) &&
    agrees("baseline") &&
    agrees("candidate")
  )
    return { status: "counted", baseline: failures.baseline, candidate: failures.candidate }
  if (
    failures?.status === "not_applicable" &&
    fields(failures) === "status" &&
    (view.profile === RUNNER_WITH_IMAGE_COUNT
      ? declaresImages
      : RUNNERS_WITHOUT_IMAGE_COUNT.includes(view.profile) && delivery === undefined)
  )
    return { status: "not_applicable" }
  return { status: "not_known" }
}

/**
 * Copies each value as Goppi gave it. A value that the run does not show becomes `null`, and the
 * gate rejects a call that has `null` here. For measurement policy v1, Goppi shows no pass rule, no
 * criterion and no nominal alpha. The function decides nothing: the gate reads each value.
 */
export function evidenceFromGoppiOutput(
  output,
  {
    planDigest = null,
    minimumPairs = null,
    heldInPairs = null,
    independentUnits = null,
    armsRunSeparately = false,
  },
) {
  const view = output?.data
  if (view?.schema !== "goppi.local_run_view.v6" || !Array.isArray(view.hard_failures))
    throw new TypeError("RSI_GATE_GOPPI_OUTPUT_UNKNOWN")
  return {
    comparison: {
      run_id: view.run_id,
      plan_digest: planDigest,
      classification: view.classification,
      quality_exit_code: view.quality_exit_code,
      comparison_result: view.comparison_result,
      comparison_result_reason: view.comparison_result_reason,
      hard_failures: [...view.hard_failures],
    },
    unplanned_image_failures: unplannedImageFailures(view),
    comparison_design: {
      method: view.criteria?.method ?? null,
      minimum_meaningful_improvement: view.criteria?.minimum_meaningful_improvement ?? null,
      nominal_alpha: view.criteria?.alpha ?? null,
      minimum_pairs: minimumPairs,
      pairs: heldInPairs,
      independent_units: independentUnits,
      arms_run_separately: armsRunSeparately,
    },
  }
}
