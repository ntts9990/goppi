import type { VerifierEvidenceBundle } from "../binding/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { DevelopmentStage } from "../contracts/stage.js"
import type { EvidenceSignal } from "../evidence/measurement.js"
import { plannedDisposition } from "./planned-disposition.js"
import { calculateMeasurementPolicyDigest, type MeasurementPolicy } from "./policy.js"
import { measureStableBinary } from "./provider.js"
import { type MeasurementReceipt, sealMeasurementReceipt } from "./receipts.js"
import {
  buildStageRepeatRegistry,
  type CompletedRepeatEvidence,
  calculateRepeatSetDigest,
  verifyRepeatedEvidenceIdentity,
} from "./repeat-evidence.js"

const REQUEST_DOMAIN = "goppi:measurement-request:v1"
const OUTPUT_DOMAIN = "goppi:measurement-output:v1"
const CONDITION_DOMAIN = "goppi:paired-condition:v1"

export type SealedMeasurementRequest = Readonly<{
  readonly runId: string
  readonly stage: DevelopmentStage
  readonly stageInputDigest: string
  readonly projectConfigDigest: string
  readonly expectedCaseIds: readonly string[]
  readonly baseline: VerifierEvidenceBundle
  readonly candidate: VerifierEvidenceBundle
  readonly policy: MeasurementPolicy
  readonly requiredClaimIds: ReadonlySet<string>
}>

export type RepeatedSealedMeasurementRequest = Readonly<{
  readonly runId: string
  readonly stage: DevelopmentStage
  readonly stageInputDigest: string
  readonly projectConfigDigest: string
  readonly expectedCaseIds: readonly string[]
  readonly repeats: readonly CompletedRepeatEvidence[]
  readonly policy: MeasurementPolicy
  readonly requiredClaimIds: ReadonlySet<string>
}>

export function measureSealedStage(
  request: SealedMeasurementRequest | RepeatedSealedMeasurementRequest,
): MeasurementReceipt {
  if ("repeats" in request && request.repeats.length !== request.policy.expected_repeats) {
    throw new TypeError("repeated evidence count must match the sealed measurement policy")
  }
  if (
    "repeats" in request &&
    !verifyRepeatedEvidenceIdentity(request.repeats, {
      runId: request.runId,
      stage: request.stage,
      stageInputDigest: request.stageInputDigest,
      expectedRepeats: request.policy.expected_repeats,
    })
  ) {
    throw new TypeError("repeated evidence identity does not match the sealed stage")
  }
  const measurementRequest = buildMeasurementRequest(request)
  const result = measureStableBinary({
    stage: request.stage,
    expected_case_ids: request.expectedCaseIds,
    hard_failures: [],
    candidate_predeclared: true,
    request: measurementRequest,
  })
  const requestDigest = digest(REQUEST_DOMAIN, measurementRequest)
  const outputDigest = digest(OUTPUT_DOMAIN, result.measurement)
  const primary = "repeats" in request ? request.repeats[0] : request
  if (primary === undefined) {
    throw new TypeError("repeated measurement requires primary repeat evidence")
  }
  const repeatFields =
    "repeats" in request
      ? (() => {
          const repeats = buildStageRepeatRegistry(request.repeats)
          return { repeats, repeat_set_digest: calculateRepeatSetDigest(repeats) }
        })()
      : undefined
  return sealMeasurementReceipt({
    schema:
      repeatFields === undefined ? "goppi.measurement_receipt.v1" : "goppi.measurement_receipt.v2",
    run_id: request.runId,
    stage: request.stage,
    stage_input_digest: request.stageInputDigest,
    baseline_evidence_digest: primary.baseline.content_digest,
    candidate_evidence_digest: primary.candidate.content_digest,
    project_config_digest: request.projectConfigDigest,
    measurement_policy_digest: calculateMeasurementPolicyDigest(request.policy),
    measurement_request_digest: requestDigest,
    measurement_output_digest: outputDigest,
    observations: result.observations,
    accounting: result.accounting,
    missingness_sensitivity: result.missingness_sensitivity,
    confirmation_readiness: result.confirmation_readiness,
    signals: bindSignalsToOutput(
      result.signals.filter((signal) => request.requiredClaimIds.has(signal.claim_id)),
      outputDigest,
    ),
    limitations: result.limitations,
    ...(repeatFields ?? {}),
  })
}

function buildMeasurementRequest(
  request: SealedMeasurementRequest | RepeatedSealedMeasurementRequest,
) {
  const repeatEvidence =
    "repeats" in request
      ? request.repeats
      : [{ repeat_index: 0, baseline: request.baseline, candidate: request.candidate }]
  const observations = repeatEvidence.flatMap((repeat) => {
    const baselineByCase = new Map(
      repeat.baseline.outcomes.map((outcome) => [outcome.case_id, outcome]),
    )
    const candidateByCase = new Map(
      repeat.candidate.outcomes.map((outcome) => [outcome.case_id, outcome]),
    )
    return request.expectedCaseIds.flatMap((caseId) => {
      const baseline = baselineByCase.get(caseId)
      const candidate = candidateByCase.get(caseId)
      if (baseline === undefined || candidate === undefined) return []
      const conditionDigest = digest(CONDITION_DOMAIN, {
        case_id: caseId,
        stage: request.stage,
        config_hash: request.projectConfigDigest,
        verifier_digest: baseline.verifier.verifier_digest,
        candidate_verifier_digest: candidate.verifier.verifier_digest,
      })
      return [
        observation(
          "baseline",
          repeat.repeat_index,
          baseline,
          conditionDigest,
          repeat.baseline.content_digest,
        ),
        observation(
          "candidate",
          repeat.repeat_index,
          candidate,
          conditionDigest,
          repeat.candidate.content_digest,
        ),
      ]
    })
  })
  const primary = repeatEvidence[0]
  const baselineVersion = primary?.baseline.outcomes[0]?.agent.version
  const candidateVersion = primary?.candidate.outcomes[0]?.agent.version
  return {
    input: {
      schema: "goppi.measurement_input.v1" as const,
      profile: "stable" as const,
      expected_repeats: repeatEvidence.length,
      variants: {
        baseline: { config_digest: baselineVersion },
        candidate: { config_digest: candidateVersion },
      },
      observations,
    },
    policy: request.policy,
  }
}

function observation(
  variant: "baseline" | "candidate",
  repeatIndex: number,
  outcome: VerifierEvidenceBundle["outcomes"][number],
  conditionDigest: string,
  sourceReceiptDigest: string,
) {
  return {
    case_id: outcome.case_id,
    repeat_index: repeatIndex,
    variant,
    config_digest: outcome.agent.version,
    condition_digest: conditionDigest,
    outcome: plannedDisposition(outcome.outcome, sourceReceiptDigest),
  }
}

function bindSignalsToOutput(
  signals: readonly EvidenceSignal[],
  outputDigest: string,
): readonly EvidenceSignal[] {
  return signals.map((signal) => bindSignalToOutput(signal, outputDigest)).sort(compareSignals)
}

function bindSignalToOutput(signal: EvidenceSignal, outputDigest: string): EvidenceSignal {
  switch (signal.kind) {
    case "interval":
    case "sequential":
    case "reliability":
      return {
        ...signal,
        method: `goppi.measurement_output.v1:${outputDigest}:${signal.method}`,
      }
    case "advisory":
      return signal
    default:
      return assertNever(signal)
  }
}

function digest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(value)])
}

function compareSignals(left: EvidenceSignal, right: EvidenceSignal): number {
  return left.claim_id < right.claim_id ? -1 : left.claim_id > right.claim_id ? 1 : 0
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected verifier outcome: ${String(value)}`)
}
