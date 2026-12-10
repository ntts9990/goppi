import type { StageArtifact } from "../../artifacts/contracts.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import type { EvaluationClassification } from "../../lifecycle/classification.js"
import type { PatchLifecycleState } from "../../lifecycle/state.js"
import { CYCLE_STAGES } from "./contracts.js"

export type CycleMachineState = Readonly<{
  readonly position: number
  readonly lifecycle: PatchLifecycleState
  readonly previous_artifact_digest?: string
  readonly artifacts: readonly StageArtifact[]
}>

export type CycleAdvance =
  | Readonly<{ readonly kind: "continue"; readonly state: CycleMachineState }>
  | Readonly<{
      readonly kind: "terminal"
      readonly classification: EvaluationClassification
      readonly state: CycleMachineState
    }>

export function initialCycleState(lifecycle: PatchLifecycleState): CycleMachineState {
  return { position: 0, lifecycle, artifacts: [] }
}

export function currentCycleStage(state: CycleMachineState): DevelopmentStage | undefined {
  return CYCLE_STAGES[state.position]
}

export function advanceCycle(state: CycleMachineState, artifact: StageArtifact): CycleAdvance {
  const nextState: CycleMachineState = {
    position: state.position + 1,
    lifecycle: artifact.next_state,
    previous_artifact_digest: artifact.content_digest,
    artifacts: [...state.artifacts, artifact],
  }
  if (artifact.status === "closed") {
    return { kind: "terminal", classification: artifact.classification, state: nextState }
  }
  if (
    artifact.decision.classification === "rejected" ||
    artifact.decision.classification === "indeterminate"
  ) {
    return { kind: "terminal", classification: artifact.decision.classification, state: nextState }
  }
  if (artifact.stage === "held_out") {
    return { kind: "terminal", classification: artifact.decision.classification, state: nextState }
  }
  return { kind: "continue", state: nextState }
}

export function stageClassification(artifact: StageArtifact): EvaluationClassification {
  if (artifact.status === "evaluated") return artifact.decision.classification
  return artifact.classification
}
