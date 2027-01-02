import type { z } from "zod"
import type { ClosedStageReasonSchema } from "../artifacts/contracts.js"
import type { AcceptanceReasonCode } from "../gates/decision-contract.js"

/**
 * A stage that closed before it was evaluated carries one of these instead of a gate decision.
 * Both vocabularies reach a stage's `reason_codes`, so both need an explanation.
 */
type ClosedStageReason = z.infer<typeof ClosedStageReasonSchema>

/**
 * A reviewer-facing explanation of one stage reason code.
 *
 * The sealed payload keeps the raw codes; this is presentation only, so adding or
 * editing an explanation never changes a report digest.
 */
export type ReasonExplanation = Readonly<{
  /** Why the stage carries this code, stated in reviewer terms rather than as an enum. */
  basis: string
  /** Whether supplying or repairing the named evidence and evaluating again could change it. */
  retryable: boolean
  /** The next step a human can take. Never an instruction to merge, apply or revert. */
  nextAction: string
}>

/**
 * Explanations are written per stage, never per run: a single run routinely carries
 * `stage_screened` on one stage and `stage_confirmed` on another, so run-level wording
 * would contradict itself.
 *
 * A code that belongs to both vocabularies below (today only `hard_failure`) must be worded
 * so it holds for an evaluated stage and a closed stage alike.
 *
 * `RegressionReasonCode` (src/gates/regression-contract.ts) is deliberately absent: it lives on
 * the separate regression assessment and never reaches a stage's `reason_codes`. Routing it here
 * later means adding its record, not silently inheriting these entries.
 */
const ACCEPTANCE_REASON_EXPLANATIONS: Readonly<Record<AcceptanceReasonCode, ReasonExplanation>> = {
  hard_failure: {
    basis: "the stage carries a hard failure, so its evidence cannot support adoption",
    retryable: true,
    nextAction:
      "read the hard failures listed below; repair the condition they name, then evaluate a new run alias",
  },
  disqualifying_claim_failed: {
    basis: "a claim that disqualifies adoption read fail; the evidence is present and it failed",
    retryable: false,
    nextAction:
      "do not adopt the change on this evidence; investigate the failing claim in the change itself",
  },
  validity_claim_failed: {
    basis: "a validity claim read fail, so the comparison itself does not hold",
    retryable: true,
    nextAction:
      "repair the validity condition the claim names, such as the paired design or the assignment, then evaluate a new run alias",
  },
  missing_required_claim: {
    basis: "a claim the policy requires produced no read at all",
    retryable: true,
    nextAction: "supply the evidence that claim needs and evaluate a new run alias",
  },
  claim_warn: {
    basis: "a claim read warn, which is weaker than the pass the policy expects",
    retryable: true,
    nextAction:
      "collect further evidence for the warned claim before deciding; a warn is not a pass",
  },
  claim_not_measured: {
    basis: "a claim was never measured, so no read exists for it",
    retryable: true,
    nextAction: "measure the claim and evaluate a new run alias; an absent read is not a pass",
  },
  stage_screened: {
    basis: "this stage was screened rather than independently confirmed",
    retryable: false,
    nextAction:
      "decide as a human whether the screening evidence is enough, or evaluate the held-out confirmation stage if you need independent confirmation before adopting",
  },
  stage_confirmed: {
    basis: "this stage met its declared confirmation criteria",
    retryable: false,
    nextAction:
      "review the sealed evidence and decide as a human; this report does not authorize a merge",
  },
  lifecycle_ineligible: {
    basis: "the run's lifecycle state does not permit this transition",
    retryable: false,
    nextAction: "check the lifecycle state above; further evidence will not change this reason",
  },
}

/**
 * Reasons a stage can carry when it closed before evaluation. `hard_failure` belongs to both
 * vocabularies and is stated once, above, in wording that holds for either origin.
 */
const CLOSED_STAGE_REASON_EXPLANATIONS: Readonly<
  Record<Exclude<ClosedStageReason, AcceptanceReasonCode>, ReasonExplanation>
> = {
  partial_stage: {
    basis:
      "the stage closed before every planned unit completed, so its evidence covers only part of the plan",
    retryable: true,
    nextAction:
      "compare the planned and complete pair counts above, address what stopped the run, then evaluate a new run alias",
  },
  budget_stop: {
    basis:
      "a declared budget for rollouts, tokens, cost or time was reached, so the remaining units were never run",
    retryable: true,
    // The stop says nothing about the change, so this leaves the limit to a person, as the `Next:`
    // line of a budget stop does.
    nextAction:
      "review the recorded attempts and the reported cost; the same sealed plan has the same limit, so a person must decide whether to start a new run and which limit it has",
  },
}

const REASON_EXPLANATIONS: Readonly<Record<string, ReasonExplanation>> = {
  ...ACCEPTANCE_REASON_EXPLANATIONS,
  ...CLOSED_STAGE_REASON_EXPLANATIONS,
}

/**
 * Returns the explanation for a reason code a stage can carry, or `undefined` when this version
 * publishes none. `Object.hasOwn` keeps inherited object keys such as `toString` from resolving
 * to something that is not an explanation.
 */
export function explainStageReason(code: string): ReasonExplanation | undefined {
  return Object.hasOwn(REASON_EXPLANATIONS, code) ? REASON_EXPLANATIONS[code] : undefined
}

/** Every reason code this module explains. Used by the exhaustiveness test. */
export function explainedStageReasonCodes(): readonly string[] {
  return Object.keys(REASON_EXPLANATIONS)
}
