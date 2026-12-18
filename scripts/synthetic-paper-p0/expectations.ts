// The exporter loads this module at startup. runPlan does not import it.
// The CLI passes these values to validatePlan after runPlan returns.
export type Expectation =
  | {
      case_id: string
      status: "available"
      response: string
      evidence_ids: readonly string[]
      reason: null
    }
  | {
      case_id: string
      status: "missing"
      response: null
      evidence_ids: readonly []
      reason: "label_missing"
    }

export const EXPECTATIONS: readonly Expectation[] = [
  {
    case_id: "syn-link-01",
    status: "available",
    response: "LIME",
    evidence_ids: ["ev-link-01"],
    reason: null,
  },
  {
    case_id: "syn-link-02",
    status: "available",
    response: "Mira",
    evidence_ids: ["ev-link-02"],
    reason: null,
  },
  {
    case_id: "syn-direct-01",
    status: "available",
    response: "north",
    evidence_ids: ["ev-direct-01"],
    reason: null,
  },
  {
    case_id: "syn-multi-01",
    status: "available",
    response: "blue",
    evidence_ids: ["ev-multi-01a", "ev-multi-01b"],
    reason: null,
  },
  {
    case_id: "syn-broken-01",
    status: "available",
    response: "unknown",
    evidence_ids: ["ev-broken-01"],
    reason: null,
  },
  {
    case_id: "syn-distractor-01",
    status: "available",
    response: "PLUM",
    evidence_ids: ["ev-distractor-01b"],
    reason: null,
  },
  {
    case_id: "syn-access-01",
    status: "available",
    response: "unavailable",
    evidence_ids: ["ev-access-01"],
    reason: null,
  },
  {
    case_id: "syn-ko-01",
    status: "available",
    response: "미라",
    evidence_ids: ["ev-ko-01"],
    reason: null,
  },
  {
    case_id: "syn-policy-01",
    status: "available",
    response: "6",
    evidence_ids: ["ev-policy-01b"],
    reason: null,
  },
  {
    case_id: "syn-label-gap-01",
    status: "missing",
    response: null,
    evidence_ids: [],
    reason: "label_missing",
  },
]
