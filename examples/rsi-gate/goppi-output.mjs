// Takes the values of one Goppi run into the evidence of a gate call. A gate runner can use it.
//
// The input is the output of `goppi gate --run ALIAS --json`. That output does not have three values
// that the gate reads. The caller gives them: `planDigest` from `goppi run show --run ALIAS --json`
// (`data.reservation.plan_digest`), `minimumPairs` from the sealed measurement policy of the plan,
// and `heldInPairs`, the complete pairs of the held-in stage, from the exported record.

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
