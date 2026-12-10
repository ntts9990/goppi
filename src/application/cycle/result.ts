import type { StageArtifact } from "../../artifacts/contracts.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import type { EvaluationClassification } from "../../lifecycle/classification.js"
import type { PatchLifecycleState } from "../../lifecycle/state.js"
import { authority } from "./stage-artifacts.js"
import { type CycleMachineState, currentCycleStage } from "./state-machine.js"

const RESULT_DIGEST_DOMAIN = "goppi:manual-cycle-result:v1"
const RESULT_V2_DIGEST_DOMAIN = "goppi:manual-cycle-result:v2"

export type ManualCycleResultV1 = Readonly<{
  readonly schema: "goppi.manual_cycle_result.v1"
  readonly run_id: string
  readonly status: "completed" | "paused" | "stopped"
  readonly classification: EvaluationClassification
  readonly lifecycle_state: PatchLifecycleState
  readonly next_stage?: DevelopmentStage
  readonly max_iterations: 1
  readonly stage_artifacts: readonly StageArtifact[]
  readonly human_review: "required"
  readonly merge_authorized: false
  readonly revert_authorized: false
  readonly content_digest: string
}>

export type ManualCycleResultV2 = Omit<ManualCycleResultV1, "schema" | "content_digest"> &
  Readonly<{
    readonly schema: "goppi.manual_cycle_result.v2"
    readonly expected_repeats: number
    readonly content_digest: string
  }>

export type ManualCycleResult = ManualCycleResultV1 | ManualCycleResultV2

export function sealCycleResult(
  requestedStatus: "paused" | "stoppedOrCompleted",
  classification: EvaluationClassification,
  machine: CycleMachineState,
  runId: string,
  expectedRepeats = 1,
): ManualCycleResult {
  const status: ManualCycleResult["status"] =
    requestedStatus === "paused"
      ? "paused"
      : classification === "confirmed"
        ? "completed"
        : "stopped"
  const nextStage = status === "paused" ? currentCycleStage(machine) : undefined
  const common = {
    run_id: runId,
    status,
    classification,
    lifecycle_state: machine.lifecycle,
    ...(nextStage === undefined ? {} : { next_stage: nextStage }),
    max_iterations: 1 as const,
    stage_artifacts: machine.artifacts,
    ...authority(),
  }
  if (expectedRepeats > 1) {
    const payload = {
      schema: "goppi.manual_cycle_result.v2" as const,
      ...common,
      expected_repeats: expectedRepeats,
    }
    return {
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        RESULT_V2_DIGEST_DOMAIN,
        canonicalJson(payload),
      ]),
    }
  }
  const payload = { schema: "goppi.manual_cycle_result.v1" as const, ...common }
  return {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([RESULT_DIGEST_DOMAIN, canonicalJson(payload)]),
  }
}
