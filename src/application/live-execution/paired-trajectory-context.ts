import {
  calculatePairedTrajectoryRosterDigest,
  type PairedTrajectorySourceContext,
  PairedTrajectorySourceContextSchema,
} from "../../binding/paired-trajectory.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { HarnessManifest } from "../../contracts/common.js"

export function createPairedTrajectorySourceContext(
  input: Readonly<{
    planDigest: string
    executionIdentityDigest: string
    approvedDraftDigest: string
    evalsetDigest: string
    splitPolicyDigest: string
    assignmentDigest: string
    configDigest: string
    runnerProfile: "pi_1_3_0" | "pi_1_5_0"
    runnerModel: string
    runnerBaseIdentityDigest: string
    verifier: Readonly<{
      protocol: "json_stdio_v2"
      executable: Readonly<{ path: string; content_digest: string }>
      profile_identity_digest: string
      argv: readonly string[]
    }>
    baselineSnapshotDigest: string
    candidateSnapshotDigest: string
    harness: Readonly<{ harnessVersion: string; manifest: HarnessManifest }>
    primaryPolicyDigest: string
    rolloutBudget: unknown
    declaredRepeats: number
    caseIds: readonly string[]
  }>,
): PairedTrajectorySourceContext {
  return PairedTrajectorySourceContextSchema.parse({
    plan_digest: input.planDigest,
    execution_identity_digest: input.executionIdentityDigest,
    approved_draft_digest: input.approvedDraftDigest,
    evalset_digest: input.evalsetDigest,
    split_policy_digest: input.splitPolicyDigest,
    assignment_digest: input.assignmentDigest,
    config_digest: input.configDigest,
    runner_profile: input.runnerProfile,
    runner_model: input.runnerModel,
    runner_base_identity_digest: input.runnerBaseIdentityDigest,
    verifier_profile_identity_digest: input.verifier.profile_identity_digest,
    verifier_runtime_digest: calculateLengthPrefixedSha256([
      "goppi:paired-trajectory-verifier-runtime:v1",
      input.verifier.protocol,
      input.verifier.executable.content_digest,
      input.verifier.executable.path,
      input.verifier.profile_identity_digest,
      canonicalJson(input.verifier.argv),
    ]),
    baseline_snapshot_digest: input.baselineSnapshotDigest,
    candidate_snapshot_digest: input.candidateSnapshotDigest,
    harness_identity_digest: calculateLengthPrefixedSha256([
      "goppi:paired-trajectory-harness-identity:v1",
      canonicalJson(input.harness),
    ]),
    primary_policy_digest: input.primaryPolicyDigest,
    budget_policy_digest: calculateLengthPrefixedSha256([
      "goppi:paired-trajectory-budget-policy:v1",
      canonicalJson(input.rolloutBudget),
    ]),
    declared_repeats: input.declaredRepeats,
    roster_count: input.caseIds.length,
    roster_digest: calculatePairedTrajectoryRosterDigest(input.caseIds),
  })
}
