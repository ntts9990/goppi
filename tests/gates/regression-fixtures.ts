import { sealPatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import { calculateEvidenceBundleV2Digest } from "../../src/evidence/evidence-digest.js"
import {
  type GateClaimRequirement,
  sealGateClaimPolicy,
} from "../../src/evidence/gate-claim-policy.js"
import { GateEvaluationError } from "../../src/gates/errors.js"
import { createPatchManifestV2Payload } from "../contracts/fixtures.js"
import { createVerifierBundle } from "../evidence/fixtures.js"

export const regressionReads = ["pass", "warn", "fail", "not_measured"] as const
export const regressionEffects = ["disqualifying", "validity"] as const

type RegressionScenario = Readonly<{
  effect: GateClaimRequirement["effect"]
  read: (typeof regressionReads)[number]
  hardFailure?: boolean
  missingSelectedClaim?: boolean
}>

export function createRegressionRequest(scenario: RegressionScenario) {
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
    baseline: createVerifierBundle("baseline", { stage: "held_out" }),
    candidate: createVerifierBundle("candidate", { stage: "held_out" }),
    observations: { tasks: 2, runs_per_task: 1, paired: 2, missing: 0 },
    signals,
    hard_failures: scenario.hardFailure ? ["write_outside_harness"] : [],
    limitations: [],
  })
  return {
    schema: "goppi.gate_evaluation_request.v1" as const,
    policy,
    evidence,
    current_state: "confirmed" as const,
  }
}

function createRequirements(): readonly GateClaimRequirement[] {
  return [
    { claim_id: "disqualifying-claim", effect: "disqualifying" },
    { claim_id: "validity-claim", effect: "validity" },
  ]
}

export function expectedRegressionAssessment(
  effect: GateClaimRequirement["effect"],
  read: (typeof regressionReads)[number],
) {
  if (effect === "disqualifying" && read === "fail") {
    return "revert_candidate"
  }
  return read === "pass" ? "stable" : "indeterminate"
}

export function resealRegressionEvidence(
  evidence: Parameters<typeof calculateEvidenceBundleV2Digest>[0] & {
    readonly content_digest: string
  },
) {
  const payload = { ...evidence }
  return { ...payload, content_digest: calculateEvidenceBundleV2Digest(payload) }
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
  throw new Error("expected a GateEvaluationError")
}
