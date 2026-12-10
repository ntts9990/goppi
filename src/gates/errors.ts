import type { TraceReportStage } from "../contracts/stage.js"
import type { EvaluationClassification } from "../lifecycle/classification.js"
import type { PatchLifecycleState } from "../lifecycle/state.js"
import type { AcceptanceReasonCode } from "./decision-contract.js"

export const GateEvaluationErrorCode = {
  invalidInput: "invalid_input",
  unsupportedStage: "unsupported_stage",
  policyDigestMismatch: "policy_digest_mismatch",
  duplicateClaim: "duplicate_claim",
  unexpectedClaim: "unexpected_claim",
  invalidLifecycle: "invalid_lifecycle",
} as const

export type GateEvaluationErrorCode =
  (typeof GateEvaluationErrorCode)[keyof typeof GateEvaluationErrorCode]

export type GateEvaluationErrorContext = Readonly<{
  stage?: TraceReportStage
  claim_id?: string
  expected_digest?: string
  actual_digest?: string
  current_state?: PatchLifecycleState
  required_state?: PatchLifecycleState
  attempted_classification?: EvaluationClassification
  reason_codes?: readonly AcceptanceReasonCode[]
}>

export type GateEvaluationErrorDetails = Readonly<{
  cause?: unknown
  context?: GateEvaluationErrorContext
}>

export class UnsupportedGateStageCause extends Error {
  readonly stage: TraceReportStage

  constructor(stage: TraceReportStage) {
    super(`gate evaluation does not support stage ${stage}`)
    this.name = "UnsupportedGateStageCause"
    this.stage = stage
  }
}

export class InvalidGateLifecycleCause extends Error {
  readonly current_state: PatchLifecycleState
  readonly attempted_classification: EvaluationClassification
  readonly reason_codes: readonly AcceptanceReasonCode[]

  constructor(
    currentState: PatchLifecycleState,
    attemptedClassification: EvaluationClassification,
    reasonCodes: readonly AcceptanceReasonCode[],
  ) {
    super(`acceptance cannot project ${attemptedClassification} from ${currentState}`)
    this.name = "InvalidGateLifecycleCause"
    this.current_state = currentState
    this.attempted_classification = attemptedClassification
    this.reason_codes = reasonCodes
  }
}

export class InvalidRegressionLifecycleCause extends Error {
  readonly current_state: PatchLifecycleState
  readonly required_state = "confirmed" as const

  constructor(currentState: PatchLifecycleState) {
    super(`regression assessment requires confirmed state, received ${currentState}`)
    this.name = "InvalidRegressionLifecycleCause"
    this.current_state = currentState
  }
}

export class GateEvaluationError extends Error {
  readonly code: GateEvaluationErrorCode
  readonly context: GateEvaluationErrorContext | undefined

  constructor(
    code: GateEvaluationErrorCode,
    message: string,
    details?: GateEvaluationErrorDetails,
  ) {
    const cause = details?.cause
    if (cause === undefined) {
      super(message)
    } else {
      super(message, { cause })
    }
    this.name = "GateEvaluationError"
    this.code = code
    this.context = details?.context
  }
}
