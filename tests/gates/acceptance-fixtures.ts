import { sealPatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import type { DevelopmentStage } from "../../src/contracts/stage.js"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import { calculateEvidenceBundleV2Digest } from "../../src/evidence/evidence-digest.js"
import {
  type GateClaimRequirement,
  sealGateClaimPolicy,
} from "../../src/evidence/gate-claim-policy.js"
import { GateEvaluationError } from "../../src/gates/errors.js"
import type { PatchLifecycleState } from "../../src/lifecycle/state.js"
import { createPatchManifestV2Payload } from "../contracts/fixtures.js"
import { createVerifierBundle } from "../evidence/fixtures.js"

const stages = ["same_batch", "held_in", "held_out"] as const
const effects = ["disqualifying", "validity"] as const
const reads = ["pass", "warn", "fail", "not_measured"] as const
const hardFailureOptions = [false, true] as const
const states = ["proposed", "screened"] as const

export const acceptanceScenarios = stages.flatMap((stage) =>
  effects.flatMap((effect) =>
    reads.flatMap((read) =>
      hardFailureOptions.flatMap((hardFailure) =>
        states.map((state) => ({ stage, effect, read, hardFailure, state })),
      ),
    ),
  ),
)

type AcceptanceScenario = Readonly<{
  stage: DevelopmentStage
  effect: GateClaimRequirement["effect"]
  read: "pass" | "warn" | "fail" | "not_measured"
  hardFailure: boolean
  state: PatchLifecycleState
  missingSelectedClaim?: boolean
}>

export function createAcceptanceRequest(scenario: AcceptanceScenario) {
  const requirements = createRequirements()
  const policy = sealGateClaimPolicy({
    schema: "goppi.gate_claim_policy.v1",
    required_claims: {
      same_batch: requirements,
      held_in: requirements,
      held_out: requirements,
    },
  })
  const signals = requirements
    .filter(
      (requirement) => !(scenario.missingSelectedClaim && requirement.effect === scenario.effect),
    )
    .map((requirement) => ({
      kind: "reliability" as const,
      claim_id: requirement.claim_id,
      read: requirement.effect === scenario.effect ? scenario.read : ("pass" as const),
      method: "opaque-method",
      score: 0.5,
    }))
  const evidence = assembleEvidence({
    patch: sealPatchManifestV2(createPatchManifestV2Payload()),
    policy,
    baseline: createVerifierBundle("baseline", { stage: scenario.stage }),
    candidate: createVerifierBundle("candidate", { stage: scenario.stage }),
    observations: { tasks: 2, runs_per_task: 1, paired: 2, missing: 0 },
    signals,
    hard_failures: scenario.hardFailure ? ["write_outside_harness"] : [],
    limitations: [],
  })
  return {
    schema: "goppi.gate_evaluation_request.v1" as const,
    policy,
    evidence,
    current_state: scenario.state,
  }
}

function createRequirements(): readonly GateClaimRequirement[] {
  return [
    { claim_id: "disqualifying-claim", effect: "disqualifying" },
    { claim_id: "validity-claim", effect: "validity" },
  ]
}

export function expectedAcceptanceDecision(scenario: AcceptanceScenario) {
  if (scenario.hardFailure || (scenario.effect === "disqualifying" && scenario.read === "fail")) {
    return { classification: "rejected", next_state: "rejected" }
  }
  if (scenario.read !== "pass") {
    return { classification: "indeterminate", next_state: scenario.state }
  }
  if (scenario.stage === "held_out") {
    return scenario.state === "screened"
      ? { classification: "confirmed", next_state: "confirmed" }
      : { classification: "indeterminate", next_state: "proposed" }
  }
  return { classification: "screened", next_state: "screened" }
}

export function expectedAcceptanceReasons(scenario: AcceptanceScenario) {
  const measurementReason =
    scenario.read === "warn"
      ? "claim_warn"
      : scenario.read === "not_measured"
        ? "claim_not_measured"
        : scenario.read === "fail" && scenario.effect === "disqualifying"
          ? "disqualifying_claim_failed"
          : scenario.read === "fail"
            ? "validity_claim_failed"
            : undefined
  const reasons = [scenario.hardFailure ? "hard_failure" : undefined, measurementReason].filter(
    (reason) => reason !== undefined,
  )
  if (reasons.length > 0) {
    return reasons
  }
  if (scenario.stage === "held_out" && scenario.state === "proposed") {
    return ["lifecycle_ineligible"]
  }
  return [scenario.stage === "held_out" ? "stage_confirmed" : "stage_screened"]
}

export function resealAcceptanceEvidence(
  payload: Omit<ReturnType<typeof createAcceptanceRequest>["evidence"], "content_digest"> & {
    readonly content_digest?: string
  },
) {
  const { content_digest: _digest, ...body } = payload
  return { ...body, content_digest: calculateEvidenceBundleV2Digest(body) }
}

export function captureGateError(invoke: () => unknown): GateEvaluationError {
  try {
    invoke()
  } catch (error) {
    if (error instanceof GateEvaluationError) {
      return error
    }
    throw error
  }
  throw new Error("expected gate evaluation to fail")
}
