import { canonicalJson } from "../content-addressing/canonical-json.js"
import { frozenCopy } from "../contracts/frozen-copy.js"
import {
  canonicalContentAuthenticationMatches,
  canonicalContentAuthenticationTag,
} from "../project/authenticated-content.js"
import { QUICK_CHECK_RESULT_SCHEMA } from "./quick-check-result.js"

const GATE_EVIDENCE_AUTH_DOMAIN = "goppi:gate-evidence-admission:v1\0"
const KEY_BYTES = 32

export type GateEvidenceAdmissionErrorCode =
  | "KEY_INVALID"
  | "EVIDENCE_INVALID"
  | "QUICK_CHECK_NOT_EVIDENCE"
  | "EVIDENCE_UNAUTHENTICATED"

export class GateEvidenceAdmissionError extends Error {
  readonly name = "GateEvidenceAdmissionError"
  constructor(readonly code: GateEvidenceAdmissionErrorCode) {
    super(code)
  }
}

/**
 * The evaluator's tag for a record it measured on the sealed set, kept beside the record. This
 * reads no gate schema: any canonical JSON record that holds no quick check result can be tagged.
 */
export function issueGateEvidenceTag(evidence: unknown, key: Uint8Array): string {
  return canonicalContentAuthenticationTag(
    GATE_EVIDENCE_AUTH_DOMAIN,
    admissibleRecord(evidence, key),
    key,
  )
}

/**
 * Refuses anything but the exact record the evaluator tagged, and returns the record it checked,
 * frozen. A gate reads that one, never its input: an object with a getter can change after the check.
 *
 * A quick check result is refused twice over. While its schema name or its marker is present,
 * anywhere in the record, it is recognized and refused by name. With both removed or altered
 * nothing tells it from other JSON, and it is refused because it has no tag: quick checks run
 * without the key, and the tag of another record does not fit.
 *
 * That second refusal is as strong as the secrecy of the key. Whoever can read the key can tag a
 * disguised quick check, and so can an evaluator that tags records it did not measure. A key the
 * agent can read, such as one in the project it edits, therefore protects only against mistakes.
 * A quick check result written inside a string is not recognized. The tag says who vouches for
 * these bytes, not that they are new or belong to the current candidate: the gate checks that.
 */
export function assertGateEvidence(evidence: unknown, tag: unknown, key: Uint8Array): unknown {
  const record = admissibleRecord(evidence, key)
  if (!canonicalContentAuthenticationMatches(GATE_EVIDENCE_AUTH_DOMAIN, record, key, tag))
    throw new GateEvidenceAdmissionError("EVIDENCE_UNAUTHENTICATED")
  return typeof record === "object" && record !== null ? frozenCopy(record) : record
}

/** The record's own canonical content, so what is judged is what the tag covers. */
function admissibleRecord(evidence: unknown, key: Uint8Array): unknown {
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES)
    throw new GateEvidenceAdmissionError("KEY_INVALID")
  let record: unknown
  try {
    record = JSON.parse(canonicalJson(evidence)) as unknown
  } catch {
    throw new GateEvidenceAdmissionError("EVIDENCE_INVALID")
  }
  if (holdsQuickCheckResult(record))
    throw new GateEvidenceAdmissionError("QUICK_CHECK_NOT_EVIDENCE")
  return record
}

function holdsQuickCheckResult(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  return (
    Reflect.get(value, "schema") === QUICK_CHECK_RESULT_SCHEMA ||
    Reflect.get(value, "approval_evidence") === false ||
    Object.values(value).some(holdsQuickCheckResult)
  )
}
