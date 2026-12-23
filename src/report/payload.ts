import type { StageArtifact } from "../artifacts/contracts.js"
import type { EvidenceSignal } from "../evidence/measurement.js"
import type { ConditionAudit } from "../measurement/condition-audit.js"
import { aggregateCounts, confirmationReadiness, missingnessSensitivity } from "./aggregation.js"
import type { ReportRenderRequest } from "./contracts.js"
import type { ReportPayload } from "./model.js"
import {
  compareRedactedText,
  compareText,
  redactedText,
  redactProposal,
  uniqueRedactedText,
} from "./redaction.js"

type StagedSignal = Readonly<{ stage: string; signal: EvidenceSignal }>

export function buildPayload(request: ReportRenderRequest): ReportPayload {
  const artifacts = [...request.cycle.stage_artifacts]
  const stages = artifacts
    .map((artifact) => stageSummary(request.cycle.run_id, artifact))
    .sort(
      (left, right) =>
        compareText(left.stage, right.stage) ||
        compareText(left.artifact_digest, right.artifact_digest),
    )
  const evaluated = artifacts.filter(
    (artifact): artifact is Extract<StageArtifact, { status: "evaluated" }> =>
      artifact.status === "evaluated",
  )
  const signals = evaluated.flatMap((artifact) =>
    artifact.evidence.signals.map((signal) => ({ stage: artifact.stage, signal })),
  )
  const auditEntries = request.condition_audits
    .map((entry) => conditionAuditSummary(entry.stage_artifact_digest, entry.condition_audit))
    .sort((left, right) => compareText(left.stage_artifact_digest, right.stage_artifact_digest))
  const hardFailures = artifacts.flatMap((artifact) =>
    artifact.status === "evaluated" ? artifact.evidence.hard_failures : artifact.hard_failures,
  )
  const sourceLimitations = artifacts.flatMap((artifact) =>
    artifact.status === "evaluated" ? artifact.evidence.limitations : artifact.limitations,
  )
  const experimental = signals.some(({ signal }) => signal.kind === "sequential")
  const cost = signals.reduce(
    (total, item) => total + (item.signal.kind === "sequential" ? item.signal.cost_used : 0),
    0,
  )
  const reasons = stages.flatMap((stage) => stage.reason_codes)
  const regressionCandidate = signals.some(
    ({ signal }) => signal.claim_id === "non_regression" && signal.read === "fail",
  )
  return {
    schema: "goppi.review_report.v1",
    run: {
      run_id: request.cycle.run_id,
      result_digest: request.cycle.content_digest,
      status: request.cycle.status,
      classification: request.cycle.classification,
      lifecycle_state: request.cycle.lifecycle_state,
    },
    stages,
    condition_audit: {
      status: auditEntries.length === 0 ? "not_measured" : "measured",
      entries: auditEntries,
    },
    counts: aggregateCounts(evaluated),
    missingness_sensitivity: missingnessSensitivity(evaluated),
    confirmation_readiness: confirmationReadiness(evaluated),
    effects: effects(signals),
    reliability: reliability(signals),
    cost: { status: cost > 0 ? "measured" : "not_measured", provider_units: cost },
    time: stageExecutionTime(artifacts),
    hard_failures: [...new Set(hardFailures)].sort(compareText),
    limitations: uniqueRedactedText(sourceLimitations.map(redactedText).sort(compareRedactedText)),
    claim_reads: signals.map(claimRead).sort(compareClaimReads),
    gate: {
      classification: request.cycle.classification,
      lifecycle_state: request.cycle.lifecycle_state,
      regression_candidate: regressionCandidate,
      reasons: [...new Set(reasons)].sort(compareText),
    },
    proposal: redactProposal(request.proposal),
    experimental: experimental
      ? {
          status: "experimental_advisory",
          limitation: "experimental evidence is advisory only",
        }
      : { status: "stable_only" },
    authority: { human_review: "required", merge_authorized: false, revert_authorized: false },
    human_actions: [
      "Review the canonical JSON and each referenced sealed artifact before deciding on a patch.",
      "goppi did not merge, apply, revert, or authorize a repository change.",
    ],
  }
}

function stageExecutionTime(artifacts: readonly StageArtifact[]): ReportPayload["time"] {
  if (
    artifacts.length === 0 ||
    artifacts.some((artifact) => artifact.status !== "evaluated") ||
    artifacts.some((artifact) => artifact.execution_time === undefined)
  ) {
    return {
      status: "not_measured",
      limitation: "execution duration is not present in sealed stage evidence",
    }
  }
  const entries = artifacts
    .map((artifact) => {
      const time = artifact.execution_time
      if (time === undefined) throw new TypeError("missing sealed stage execution time")
      return { stage: artifact.stage, elapsed_us: time.elapsed_us }
    })
    .sort((left, right) => compareText(left.stage, right.stage))
  const total = entries.reduce((sum, entry) => sum + entry.elapsed_us, 0)
  if (!Number.isSafeInteger(total)) {
    return {
      status: "not_measured",
      limitation: "execution duration is not present in sealed stage evidence",
    }
  }
  return {
    status: "measured",
    source: "local_monotonic_clock",
    boundary: "execute_stage_call",
    unit: "microseconds",
    elapsed_us: total,
    entries,
  }
}

function effects(signals: readonly StagedSignal[]): ReportPayload["effects"] {
  return signals
    .flatMap(({ stage, signal }) =>
      signal.kind === "interval"
        ? [
            {
              stage,
              claim_digest: redactedText(signal.claim_id).source_digest,
              read: signal.read,
              estimate: signal.estimate,
              interval: signal.interval,
            },
          ]
        : [],
    )
    .sort(compareStageClaims)
}

function reliability(signals: readonly StagedSignal[]): ReportPayload["reliability"] {
  return signals
    .flatMap(({ stage, signal }) =>
      signal.kind === "reliability"
        ? [
            {
              stage,
              claim_digest: redactedText(signal.claim_id).source_digest,
              read: signal.read,
              score: signal.score,
            },
          ]
        : [],
    )
    .sort(compareStageClaims)
}

function stageSummary(runId: string, artifact: StageArtifact): ReportPayload["stages"][number] {
  const common = {
    stage: artifact.stage,
    stage_input_digest: artifact.stage_input_digest,
    artifact_digest: artifact.content_digest,
    artifact_reference: `goppi://runs/${runId}/artifacts/${artifact.content_digest}`,
    status: artifact.status,
  }
  return artifact.status === "evaluated"
    ? {
        ...common,
        classification: artifact.decision.classification,
        evidence_digest: artifact.evidence.content_digest,
        decision_digest: artifact.decision.content_digest,
        reason_codes: artifact.decision.reason_codes,
      }
    : {
        ...common,
        classification: artifact.classification,
        reason_codes: artifact.reason_codes,
      }
}

function conditionAuditSummary(stageArtifactDigest: string, audit: ConditionAudit) {
  return {
    stage_artifact_digest: stageArtifactDigest,
    status: audit.status,
    expected_pairs: audit.expected_pairs,
    audited_pairs: audit.audited_pairs,
    mismatched_pairs: audit.mismatched_pairs.length,
  } as const
}

function claimRead(item: StagedSignal): ReportPayload["claim_reads"][number] {
  return {
    stage: item.stage,
    claim_digest: redactedText(item.signal.claim_id).source_digest,
    read: item.signal.read,
    kind: item.signal.kind,
    method_digest: redactedText(item.signal.method).source_digest,
  }
}

function compareClaimReads(
  left: ReportPayload["claim_reads"][number],
  right: ReportPayload["claim_reads"][number],
): number {
  return (
    compareText(left.stage, right.stage) ||
    compareText(left.claim_digest, right.claim_digest) ||
    compareText(left.kind, right.kind) ||
    compareText(left.method_digest, right.method_digest)
  )
}

function compareStageClaims(
  left: Readonly<{ stage: string; claim_digest: string }>,
  right: Readonly<{ stage: string; claim_digest: string }>,
): number {
  return compareText(left.stage, right.stage) || compareText(left.claim_digest, right.claim_digest)
}
