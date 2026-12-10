import type { VerifierEvidenceBundle } from "../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { sealPatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import type { DevelopmentStage } from "../../src/contracts/stage.js"
import {
  assembleEvidence,
  type EvidenceAssemblyInput,
} from "../../src/evidence/assemble-evidence.js"
import type { EvidenceBundleV2 } from "../../src/evidence/evidence-contract.js"
import { type GateClaimPolicy, sealGateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import { createPatchManifestV2Payload, DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"

const DIGEST_C = `sha256:${"c".repeat(64)}`
const DIGEST_D = `sha256:${"d".repeat(64)}`
const DIGEST_E = `sha256:${"e".repeat(64)}`
const DIGEST_F = `sha256:${"f".repeat(64)}`

export function createPolicy(): GateClaimPolicy {
  return sealGateClaimPolicy({
    schema: "goppi.gate_claim_policy.v1",
    required_claims: {
      same_batch: [{ claim_id: "catastrophe_absence", effect: "disqualifying" }],
      held_in: [
        { claim_id: "target_improvement", effect: "disqualifying" },
        { claim_id: "evaluation_reliability", effect: "validity" },
      ],
      held_out: [
        { claim_id: "non_regression", effect: "disqualifying" },
        { claim_id: "evaluation_reliability", effect: "validity" },
      ],
    },
  })
}

export function createVerifierBundle(
  role: "baseline" | "candidate",
  overrides: Readonly<{
    stage?: DevelopmentStage
    variantId?: string
    caseIds?: readonly string[]
    configHash?: string
    evalsetDigest?: string
    splitPolicyDigest?: string
    assignmentDigest?: string
    harnessVersion?: string
    manifest?: ReturnType<typeof createPatchManifestV2Payload>["parent"]["manifest"]
  }> = {},
): VerifierEvidenceBundle {
  const patch = createPatchManifestV2Payload()
  const harness = role === "baseline" ? patch.parent : patch.candidate
  const traceDigest = role === "baseline" ? DIGEST_C : DIGEST_D
  const provenance = {
    schema: "goppi.verifier_evidence.v1" as const,
    trace_digest: traceDigest,
    evalset_digest: overrides.evalsetDigest ?? DIGEST_E,
    split_policy_digest: overrides.splitPolicyDigest ?? DIGEST_F,
    assignment_digest: overrides.assignmentDigest ?? DIGEST_B,
    outcomes: (overrides.caseIds ?? ["case-001", "case-002"]).map((caseId, index) => ({
      schema: "goppi.verifier_outcome.v1" as const,
      case_id: caseId,
      run_id: `${role}-run-${index + 1}`,
      variant_id: overrides.variantId ?? role,
      split: overrides.stage ?? "held_out",
      agent: {
        version: overrides.harnessVersion ?? harness.harness_version,
        manifest: overrides.manifest ?? harness.manifest,
      },
      config_hash: overrides.configHash ?? DIGEST_A,
      verifier: { verifier_id: "fixture-verifier", verifier_digest: DIGEST_B },
      trace_digest: traceDigest,
      evalset_digest: overrides.evalsetDigest ?? DIGEST_E,
      split_policy_digest: overrides.splitPolicyDigest ?? DIGEST_F,
      assignment_digest: overrides.assignmentDigest ?? DIGEST_B,
      outcome: { kind: "binary" as const, value: true },
    })),
  }
  return {
    ...provenance,
    content_digest: calculateVerifierEvidenceDigest(provenance),
  }
}

export function createAssemblyInput(): EvidenceAssemblyInput {
  return {
    patch: sealPatchManifestV2(createPatchManifestV2Payload()),
    policy: createPolicy(),
    baseline: createVerifierBundle("baseline"),
    candidate: createVerifierBundle("candidate"),
    observations: { tasks: 2, runs_per_task: 1, paired: 2, missing: 0 },
    signals: [
      {
        kind: "interval",
        claim_id: "non_regression",
        read: "pass",
        method: "future_interval_method_v99",
        estimand: "paired outcome difference",
        estimate: 0.05,
        interval: { level: 0.9, low: -0.01, high: 0.1 },
      },
      {
        kind: "reliability",
        claim_id: "evaluation_reliability",
        read: "pass",
        method: "future_reliability_method_v42",
        score: 0.91,
      },
    ],
    hard_failures: [],
    limitations: [],
  }
}

export function createSequentialEvidence(): EvidenceBundleV2 {
  const input = createAssemblyInput()
  const reliability = input.signals.find((signal) => signal.kind === "reliability")
  if (reliability === undefined) {
    throw new Error("fixture must contain a reliability signal")
  }
  return assembleEvidence({
    ...input,
    signals: [
      {
        kind: "sequential",
        claim_id: "non_regression",
        read: "pass",
        method: "future_sequential_method_v7",
        e_value: 4,
        null_id: "future-null",
        stop_reason: "complete",
        observations_used: 2,
        cost_used: 1.5,
      },
      reliability,
    ],
  })
}

export const fixtureDigests = { DIGEST_A, DIGEST_B, DIGEST_C, DIGEST_D, DIGEST_E, DIGEST_F }
