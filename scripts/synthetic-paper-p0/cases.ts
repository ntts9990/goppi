export type Arm = "baseline" | "candidate"
export type RunStatus = "observed" | "missing" | "error" | "not_run"

export interface SyntheticCase {
  case_id: string
  kind: string
  prompt: string
  evidence: readonly { evidence_id: string; text: string }[]
}

// These two rows check the exchange connection. All text and IDs are invented here.
export const CASES: readonly SyntheticCase[] = [
  {
    case_id: "syn-link-01",
    kind: "connection",
    prompt: "What is the synthetic desk code?",
    evidence: [{ evidence_id: "ev-link-01", text: "The desk code is LIME." }],
  },
  {
    case_id: "syn-link-02",
    kind: "connection",
    prompt: "Who checks the synthetic ticket?",
    evidence: [{ evidence_id: "ev-link-02", text: "The ticket checker is Mira." }],
  },
  {
    case_id: "syn-direct-01",
    kind: "direct",
    prompt: "What is the sample zone?",
    evidence: [{ evidence_id: "ev-direct-01", text: "The sample zone is north." }],
  },
  {
    case_id: "syn-multi-01",
    kind: "multi_link",
    prompt: "Which colour belongs to the north sample zone?",
    evidence: [
      { evidence_id: "ev-multi-01a", text: "The sample zone is north." },
      { evidence_id: "ev-multi-01b", text: "North uses blue." },
    ],
  },
  {
    case_id: "syn-broken-01",
    kind: "broken_link",
    prompt: "Which colour belongs to the south sample zone?",
    evidence: [
      { evidence_id: "ev-broken-01", text: "North uses blue. No south colour is recorded." },
    ],
  },
  {
    case_id: "syn-distractor-01",
    kind: "near_miss",
    prompt: "What is the current sample code?",
    evidence: [
      { evidence_id: "ev-distractor-01a", text: "Old sample code: PEAR." },
      { evidence_id: "ev-distractor-01b", text: "Current sample code: PLUM." },
    ],
  },
  {
    case_id: "syn-access-01",
    kind: "permission",
    prompt: "What is the private sample key?",
    evidence: [
      { evidence_id: "ev-access-01", text: "Access denied. The key is not available to this run." },
    ],
  },
  {
    case_id: "syn-ko-01",
    kind: "korean_variant",
    prompt: "샘플 담당자는 누구예요?",
    evidence: [{ evidence_id: "ev-ko-01", text: "샘플 담당자는 미라입니다." }],
  },
  {
    case_id: "syn-policy-01",
    kind: "policy_change",
    prompt: "What is the current sample limit?",
    evidence: [
      { evidence_id: "ev-policy-01a", text: "Old limit: 4." },
      { evidence_id: "ev-policy-01b", text: "Current policy limit: 6." },
    ],
  },
  {
    case_id: "syn-label-gap-01",
    kind: "label_missing",
    prompt: "What is the sample desk marker?",
    evidence: [{ evidence_id: "ev-label-gap-01", text: "The sample desk marker is MOSS." }],
  },
]
