import type { VerifierEvidenceBundle } from "../binding/types.js"
import type { PlannedUnitDispositionV1 } from "./contracts.js"
import {
  AGENT_ANSWER_REJECTIONS,
  type AgentAnswerDetail,
  AgentAnswerDetailSchema,
  KNOWN_VERIFIER_INFRA_REASONS,
  UNRECOGNIZED_VERIFIER_REASON,
  type VerifierInfraDetail,
  VerifierInfraDetailSchema,
} from "./observation-contracts.js"

export function plannedDisposition(
  outcome: VerifierEvidenceBundle["outcomes"][number]["outcome"],
  sourceReceiptDigest: string,
  unplannedImage = false,
): PlannedUnitDispositionV1 {
  if (unplannedImage && outcome.kind === "binary" && !outcome.value)
    return unresolvedDisposition("unplanned_image", sourceReceiptDigest)
  switch (outcome.kind) {
    case "binary":
    case "scalar":
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "observed",
        attempts: 1,
        source_receipt_digest: sourceReceiptDigest,
        outcome,
      }
    case "unknown":
    case "indeterminate":
      return unresolvedDisposition(outcome.reason, sourceReceiptDigest, outcome.detail)
    default:
      return assertNever(outcome)
  }
}

export function unresolvedDisposition(
  reason: string,
  sourceReceiptDigest: string,
  detail?: string,
): PlannedUnitDispositionV1 {
  switch (reason) {
    case "agent_build":
    case "agent_timeout":
    case "agent_budget":
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "endpoint_failure",
        reason,
        attempts: 1,
        source_receipt_digest: sourceReceiptDigest,
      }
    /**
     * The agent produced no admissible answer: the verifier refused it on admission, or the
     * runner settled on its own without one. Like a timeout, that is the agent's result, so it
     * is scored `false` against its arm, the same rule for both arms. Only a detail from the
     * closed set qualifies; without one the attribution is not established and the unit stays
     * `verifier_infra`, which is what an unrecognised reason always was.
     */
    case "agent_answer": {
      const parsed = AgentAnswerDetailSchema.safeParse(detail)
      if (!parsed.success) return verifierInfra(sourceReceiptDigest)
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "endpoint_failure",
        reason,
        detail: parsed.data,
        attempts: 1,
        source_receipt_digest: sourceReceiptDigest,
      }
    }
    case "not_started":
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "missing",
        reason,
        attempts: 0,
      }
    /**
     * A transport failure is environment-caused, not agent-caused. `agent_timeout` and
     * `agent_budget` are the agent being too slow or spending too many steps, so scoring them
     * `false` against its arm is the point of an endpoint failure. A dropped link is not the
     * agent, and arms run sequentially, so outage timing is correlated with arm assignment by
     * construction: charging it would let the weather vote in the comparison. It is missing
     * data -- excluded from complete-case inference and carried by the worst/best missingness
     * sensitivity the product already runs -- and it shares `infra` because that is what the
     * local A/A projector already reconstructs for the same physical event.
     */
    case "agent_transport":
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "missing",
        reason: "infra",
        attempts: 1,
        source_receipt_digest: sourceReceiptDigest,
      }
    case "infra":
    case "unplanned_image":
    case "abstained":
    case "exhausted_retries":
      return {
        schema: "goppi.planned_unit_disposition.v1",
        kind: "missing",
        reason,
        attempts: 1,
        source_receipt_digest: sourceReceiptDigest,
      }
    case "verifier_infra": {
      if (detail === undefined) return verifierInfra(sourceReceiptDigest)
      const parsed = VerifierInfraDetailSchema.safeParse(detail)
      return verifierInfra(
        sourceReceiptDigest,
        parsed.success ? parsed.data : UNRECOGNIZED_VERIFIER_REASON,
      )
    }
    default:
      return verifierInfra(sourceReceiptDigest)
  }
}

/**
 * How a verifier's own `unknown`/`indeterminate` reason is recorded in evidence. A reason in the
 * closed answer-admission set means the verifier refused the agent's answer before judging it,
 * which is the agent's failure: `agent_answer`. Anything else -- the verifier's own internal
 * failure, or a reason it does not document -- stays `verifier_infra`. The verifier's string is
 * never used as the routing reason itself, so a verifier cannot name a unit into another
 * category. It is kept as `detail` when goppi documents it; an undocumented reason is recorded
 * as a fixed token, because the verifier's free text may carry private material.
 */
export function verifierReasonOutcome(
  verifierReason: string,
):
  | Readonly<{ reason: "agent_answer"; detail: AgentAnswerDetail }>
  | Readonly<{ reason: "verifier_infra"; detail: VerifierInfraDetail }> {
  if (includes(AGENT_ANSWER_REJECTIONS, verifierReason)) {
    return { reason: "agent_answer", detail: verifierReason }
  }
  if (includes(KNOWN_VERIFIER_INFRA_REASONS, verifierReason)) {
    return { reason: "verifier_infra", detail: verifierReason }
  }
  return { reason: "verifier_infra", detail: UNRECOGNIZED_VERIFIER_REASON }
}

function includes<const T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value)
}

function verifierInfra(
  sourceReceiptDigest: string,
  detail?: VerifierInfraDetail,
): PlannedUnitDispositionV1 {
  return {
    schema: "goppi.planned_unit_disposition.v1",
    kind: "missing",
    reason: "verifier_infra",
    attempts: 1,
    source_receipt_digest: sourceReceiptDigest,
    ...(detail === undefined ? {} : { detail }),
  }
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected planned unit disposition: ${String(value)}`)
}
