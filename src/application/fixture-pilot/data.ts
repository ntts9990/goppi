import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { sealPatchManifestV2 } from "../../contracts/patch-manifest-v2.js"
import { calculateEvalsetDigest } from "../../evalset/digests.js"
import { createPrivateConfirmArtifact } from "../../evalset/private-confirm-contracts.js"
import { partitionEvalset } from "../../evalset/split.js"
import { sealGateClaimPolicy } from "../../evidence/gate-claim-policy.js"
import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
} from "../../proposals/digests.js"

export const FIXTURE_CASE_IDS = [
  "pilot-001",
  "pilot-002",
  "pilot-003",
  "pilot-004",
  "pilot-005",
  "pilot-006",
  "pilot-007",
  "pilot-008",
] as const

export const FIXTURE_REVIEWER = "fixture-human-reviewer"
/**
 * The fixed, published split salt of the synthetic pilot evaluation set. This fixture builds its
 * evaluation set in code and drafts it through the raw path, which takes only a synthetic fixture;
 * its split is public by design.
 */
const PUBLIC_SYNTHETIC_PILOT_SPLIT_SALT = "synthetic-phase-zero-pilot-v1"
export const FIXTURE_DECIDED_AT = "2026-08-27T00:00:00.000Z"
export const FIXTURE_ATTESTATION_KEY = Buffer.from("goppi-synthetic-fixture-attestation-v1")
export const FIXTURE_LEDGER_DIGEST = digest("fixture-ledger")

export const FIXTURE_MEASUREMENT_POLICY = {
  schema: "goppi.measurement_policy.v2",
  profile: "stable",
  expected_repeats: 1,
  stable_claims: [
    "catastrophe_absence",
    "target_improvement",
    "non_regression",
    "confirmation_readiness",
    "evaluation_reliability",
    "data_completeness",
    "selection_validity",
  ],
  primary_metric: {
    kind: "paired_binary_task_success_rate",
    success_source: "independent_verifier",
    analysis_unit: "case",
    contrast: "candidate_minus_baseline",
  },
  primary_inference_repeat_index: 0,
  confirmation: { mode: "disabled" },
  fixed_horizon: {
    alpha: 0.05,
    minimum_meaningful_improvement: 0.05,
    non_inferiority_margin: 0.99,
    minimum_pairs: 1,
  },
  completeness: { maximum_case_drop_rate: 0 },
  aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
} as const

export function createFixtureEvalset() {
  const cases = FIXTURE_CASE_IDS.map((caseId) => ({
    case_id: caseId,
    family: "synthetic-phase-zero-replay",
    instruction: `Complete the public synthetic replay task ${caseId}.`,
    verifier: {
      verifier_id: "synthetic-replay-verifier-v1",
      verifier_digest: digest("synthetic-verifier", caseId),
      outcome: "binary" as const,
      deterministic: true as const,
    },
    budget: {
      max_steps: 12,
      max_tokens: 6_000,
      max_cost_usd: 2,
      timeout_ms: 30_000,
    },
    source: {
      kind: "synthetic" as const,
      reference: `synthetic-pilot/${caseId}`,
      content_digest: digest("synthetic-source", caseId),
    },
    content_digest: digest("synthetic-case", caseId),
  }))
  const payload = {
    schema: "goppi.evalset.v1" as const,
    evalset_id: "synthetic-phase-zero-pilot-v1",
    created_at: "2026-08-27T00:00:00Z",
    purpose: "development" as const,
    classification: "synthetic_fixture" as const,
    reporting: { benchmark_claims: "prohibited" as const },
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: PUBLIC_SYNTHETIC_PILOT_SPLIT_SALT,
      confirm_fraction: 0.5,
    },
    cases,
  }
  return { ...payload, content_digest: calculateEvalsetDigest(payload) }
}

export function createFixturePrivateConfirm() {
  const evalset = createFixtureEvalset()
  const partition = partitionEvalset(evalset)
  return createPrivateConfirmArtifact({
    evalset_digest: evalset.content_digest,
    confirm_cases: partition.confirm.map((evalCase) => ({
      case_id: evalCase.case_id,
      instruction: `synthetic-private-confirm:${evalCase.case_id}:instruction`,
      verifier_body: `synthetic-private-confirm:${evalCase.case_id}:verifier`,
      content_digest: digest("synthetic-private-confirm", evalCase.case_id),
    })),
  })
}

export function createFixturePolicy() {
  return sealGateClaimPolicy({
    schema: "goppi.gate_claim_policy.v1",
    required_claims: {
      same_batch: [{ claim_id: "catastrophe_absence", effect: "disqualifying" }],
      held_in: [{ claim_id: "target_improvement", effect: "disqualifying" }],
      held_out: [
        { claim_id: "confirmation_readiness", effect: "validity" },
        { claim_id: "non_regression", effect: "validity" },
      ],
    },
  })
}

export function createFixturePatch() {
  const parentManifest = fixtureManifest(digest("baseline-skills"))
  const candidateManifest = fixtureManifest(digest("candidate-skills"))
  return sealPatchManifestV2({
    schema: "goppi.patch_manifest.v2",
    patch_id: "synthetic-fixture-patch-v1",
    created_at: "2026-08-27T00:00:00Z",
    parent: { harness_version: digest("baseline-harness"), manifest: parentManifest },
    candidate: { harness_version: digest("candidate-harness"), manifest: candidateManifest },
    attribution: { mode: "single_component", component: "skills" },
    evidence_refs: [{ kind: "trace", digest: digest("fixture-source-trace") }],
    root_cause: {
      component: "skills",
      hypothesis: "The synthetic baseline omits a required verification step.",
      evidence_refs: [digest("fixture-source-trace")],
    },
    changes: [
      {
        component: "skills",
        path: "harness/skills/verification/SKILL.md",
        operation: "modify",
        before_digest: parentManifest.skills,
        after_digest: candidateManifest.skills,
      },
    ],
    prediction: {
      benefit: "The synthetic held-in verification cases should improve.",
      regressions: [{ risk: "Verification can add latency.", case_ids: ["pilot-001"] }],
    },
    constraints: { write_scope: "harness_only", rollout_budget: { max_runs: 20, max_cost_usd: 0 } },
  })
}

export function createFixtureProposalRequest(evidenceDigest: string) {
  const content = [
    "# Verification",
    "<!-- GOPPI:EVOLVE:verification:START -->",
    "Report completion when the task is done.",
    "<!-- GOPPI:EVOLVE:verification:END -->",
    "",
  ].join("\n")
  const componentFiles = [
    { path: "harness/skills/verification/SKILL.md", digest: calculateHarnessFileDigest(content) },
  ] as const
  const manifest = fixtureManifest(calculateComponentSnapshotDigest(componentFiles))
  return {
    schema: "goppi.proposal_request.v1",
    proposal_id: "synthetic-fixture-proposal-v1",
    created_at: "2026-08-27T00:00:00Z",
    parent: { harness_version: digest("proposal-parent"), manifest },
    failure_summary: {
      schema: "goppi.redacted_failure_summary.v1",
      summary_id: "synthetic-held-in-baseline-gap",
      evidence_strength: "strong",
      failure_code: "verification_omitted",
      hypothesis: "The synthetic baseline omitted a required verification step.",
      attributions: [{ component: "skills", evidence_refs: [evidenceDigest] }],
      evidence_refs: [{ kind: "evidence", digest: evidenceDigest }],
      redaction: { status: "redacted", confirm_material: false, solution_material: false },
    },
    target: {
      component: "skills",
      path: "harness/skills/verification/SKILL.md",
      content,
      component_files: componentFiles,
      evolve_blocks: [
        {
          id: "verification",
          start_marker: "<!-- GOPPI:EVOLVE:verification:START -->",
          end_marker: "<!-- GOPPI:EVOLVE:verification:END -->",
        },
      ],
    },
    limits: { max_runs: 20, max_cost_usd: 25 },
  }
}

function fixtureManifest(skills: string) {
  const shared = digest("fixture-manifest-shared")
  return {
    system_prompt: shared,
    tool_descriptions: shared,
    tool_implementations: shared,
    middleware: shared,
    skills,
    subagents: shared,
    memory: shared,
  }
}

function digest(...parts: readonly string[]): string {
  return calculateLengthPrefixedSha256(["goppi:fixture-pilot:v1", ...parts])
}
