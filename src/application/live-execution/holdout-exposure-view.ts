import { ProjectReadBudgetExceededError } from "../../project/artifacts.js"
import {
  HoldoutExposureError,
  type HoldoutExposureReceiptRead,
  isFilesystemError,
  readHoldoutExposureReceipt,
} from "./holdout-exposure.js"
import {
  HOLDOUT_EXPOSURE_VIEW_LIMITATIONS,
  HOLDOUT_EXPOSURE_VIEW_READ_BYTES,
  HOLDOUT_OVERLAP_ROW_LIMIT,
  type HoldoutExposureBinding,
  type HoldoutExposureSummary,
  HoldoutExposureSummarySchema,
  type HoldoutHistoryReasonCode,
} from "./holdout-exposure-contracts.js"

/**
 * Derives exact prior-case overlap from the references frozen in the run's own
 * receipt. It never rescans for receipts added later, so later additions cannot
 * change an earlier view. A captured reference that is later missing, damaged,
 * or substituted degrades the view to scan_incomplete; overlap proven by other
 * references is kept and absence is never inferred.
 *
 * The summary owns a dedicated read budget instead of borrowing a caller's
 * partly spent query budget, so every surface renders the same summary.
 * Admission leaves room for the run's own receipt, so captured references
 * always fit unless their bytes changed after capture.
 */
export async function summarizeHoldoutExposure(
  root: string,
  input: Readonly<{
    binding: HoldoutExposureBinding
    runId: string
    key: Uint8Array
  }>,
): Promise<HoldoutExposureSummary> {
  if (input.binding.status === "not_reached")
    return { status: "not_reached", ...HOLDOUT_EXPOSURE_VIEW_LIMITATIONS }
  const budget = { remainingBytes: HOLDOUT_EXPOSURE_VIEW_READ_BYTES }
  const current = await readHoldoutExposureReceipt(root, input.runId, input.key, { budget })
  if (current.kind !== "valid" || current.receipt.content_digest !== input.binding.receipt_digest)
    throw new HoldoutExposureError("LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
  const receipt = current.receipt

  const casesByFingerprint = new Map<string, (typeof receipt.cases)[number][]>()
  for (const evalCase of receipt.cases) {
    const cases = casesByFingerprint.get(evalCase.case_fingerprint) ?? []
    cases.push(evalCase)
    casesByFingerprint.set(evalCase.case_fingerprint, cases)
  }
  const verificationReasons = new Set<HoldoutHistoryReasonCode>()
  const priorRunsByCase = new Map<string, Set<string>>()
  let verified = 0
  for (const reference of receipt.history_observation.receipts) {
    let prior: HoldoutExposureReceiptRead
    try {
      prior = await readHoldoutExposureReceipt(root, reference.run_id, input.key, { budget })
    } catch (cause) {
      if (cause instanceof ProjectReadBudgetExceededError) {
        verificationReasons.add("read_budget")
        break
      }
      if (!isFilesystemError(cause)) throw cause
      prior = { kind: "unavailable" }
    }
    if (prior.kind !== "valid") {
      verificationReasons.add(prior.kind === "invalid" ? "invalid_receipt" : "unavailable_receipt")
      continue
    }
    // Receipts are immutable; a different digest at a captured path is substitution.
    if (prior.receipt.content_digest !== reference.receipt_digest) {
      verificationReasons.add("invalid_receipt")
      continue
    }
    verified += 1
    for (const priorCase of prior.receipt.cases) {
      for (const evalCase of casesByFingerprint.get(priorCase.case_fingerprint) ?? []) {
        const runs = priorRunsByCase.get(evalCase.case_id) ?? new Set<string>()
        runs.add(reference.run_id)
        priorRunsByCase.set(evalCase.case_id, runs)
      }
    }
  }

  const rows = receipt.cases
    .filter((evalCase) => priorRunsByCase.has(evalCase.case_id))
    .map((evalCase) => ({
      case_id: evalCase.case_id,
      case_fingerprint: evalCase.case_fingerprint,
      prior_run_ids: [...(priorRunsByCase.get(evalCase.case_id) ?? [])].sort(),
    }))
    .sort((left, right) =>
      left.case_id < right.case_id ? -1 : left.case_id > right.case_id ? 1 : 0,
    )
  const admissionReasonCodes = receipt.history_observation.reason_codes
  const verificationReasonCodes = [...verificationReasons].sort()
  return HoldoutExposureSummarySchema.parse({
    status: "recorded",
    receipt_digest: receipt.content_digest,
    scan_status:
      admissionReasonCodes.length === 0 && verificationReasonCodes.length === 0
        ? "scan_complete"
        : "scan_incomplete",
    admission_reason_codes: admissionReasonCodes,
    verification_reason_codes: verificationReasonCodes,
    case_count: receipt.cases.length,
    captured_reference_count: receipt.history_observation.receipts.length,
    verified_reference_count: verified,
    known_overlap_count: rows.length,
    distinct_prior_run_count: new Set(rows.flatMap((row) => row.prior_run_ids)).size,
    overlap: rows.slice(0, HOLDOUT_OVERLAP_ROW_LIMIT),
    detail_truncated: rows.length > HOLDOUT_OVERLAP_ROW_LIMIT,
    ...HOLDOUT_EXPOSURE_VIEW_LIMITATIONS,
  })
}
