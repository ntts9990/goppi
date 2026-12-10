import type { z } from "zod"

import type { HarnessManifest } from "../../contracts/common.js"
import type { ClaudePreviewRunner } from "./native-claude-preview.js"
import type {
  NativeResourcesSchema,
  NativeRunnerSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"

/**
 * The authenticated baseline reads paired-cycle authoring needs. A rejection means the source
 * refused the requested baseline; callers report that refusal with the rejection as its cause.
 * selectRecordedFailureCases is the one exception: it rethrows an admissionCheck exception
 * unchanged, so the caller still recognizes its own limit.
 */
export type BaselineFailureSource = Readonly<{
  loadControlSource: (
    input: Readonly<{ projectRoot: string; alias: string }>,
  ) => Promise<BaselineControlView>
  loadFailureProjection: (
    input: Readonly<{ projectRoot: string; alias: string; caseId: string }>,
  ) => Promise<BaselineFailureView>
  selectRecordedFailureCases: (
    input: Readonly<{ projectRoot: string; alias: string; admissionCheck?: () => void }>,
  ) => Promise<RecordedFailureSelection>
}>

/** Literal runner profiles from their owners, so a mistyped comparison does not compile. */
type RunnerProfile = (z.infer<typeof NativeRunnerSchema> | ClaudePreviewRunner)["profile"]

/** The sealed baseline control fields a paired plan binds to, discriminated by record schema. */
export type BaselineControlView = Readonly<{
  plan: Readonly<{
    content_digest: string
    approved_draft: string
    runner: Readonly<{ profile: RunnerProfile }>
    verifier: z.infer<typeof NativeVerifierSchema>
    resources: z.infer<typeof NativeResourcesSchema>
  }>
  preparation: Readonly<{
    content_digest: string
    approved: Readonly<{ draft_digest: string; evalset_digest: string; assignment_digest: string }>
    harness: Readonly<{ harness_version: string; manifest: HarnessManifest }>
  }> &
    (
      | Readonly<{ schema: "goppi.baseline_discovery_preparation.v1" }>
      | Readonly<{
          schema: "goppi.baseline_discovery_preparation.v2"
          runner_material: Readonly<{ profile: RunnerProfile }>
        }>
    )
  result: Readonly<{ content_digest: string; preparation_digest: string; plan_digest: string }> &
    (
      | Readonly<{ schema: "goppi.baseline_discovery_result.v1" }>
      | Readonly<{ schema: "goppi.baseline_discovery_result.v2"; runner_profile: RunnerProfile }>
    )
}>

/** One authenticated binary-false explore observation; each field enters the evidence digest. */
export type BaselineFailureView = Readonly<{
  source_result_digest: string
  run_id: string
  preparation_digest: string
  evalset_digest: string
  split_policy_digest: string
  assignment_digest: string
  harness_version: string
  harness_manifest: HarnessManifest
  snapshot_source_digest: string
  case_id: string
  verifier_id: string
  verifier_digest: string
  observation_id: string
  observation_manifest_digest: string
  receipt_artifact_digest: string
  verifier_result_artifact_digest: string
  outcome: "binary_false"
}>

/** Recorded bundle claims; only a selected case's failure projection authenticates artifacts. */
export type RecordedFailureSelection =
  | Readonly<{ kind: "unindexed" | "none" }>
  | Readonly<{ kind: "one"; case_id: string }>
  | Readonly<{ kind: "choice"; case_ids: readonly string[] }>
