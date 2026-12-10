import type { StageArtifact } from "../artifacts/contracts.js"
import type { ReportCounts, ReportPayload } from "./model.js"
import { compareText } from "./redaction.js"

type EvaluatedStage = Extract<StageArtifact, { status: "evaluated" }>

export function aggregateCounts(artifacts: readonly EvaluatedStage[]): ReportCounts {
  const accounting = artifacts.map((artifact) => artifact.measurement_receipt.accounting)
  const agentAnswer = sum(
    accounting,
    (value) => value.endpoint_failures.by_reason.agent_answer ?? 0,
  )
  return {
    evaluated_stages: artifacts.length,
    stage_case_units: sum(accounting, (value) => value.unique_cases),
    unique_cases:
      accounting.length === 1
        ? { status: "measured", value: accounting[0]?.unique_cases ?? 0 }
        : {
            status: "not_measured",
            limitation:
              accounting.length === 0
                ? "no evaluated stage supplied case accounting"
                : "case identities are unavailable for cross-stage deduplication",
          },
    planned_primary_pairs: sum(accounting, (value) => value.planned_primary_pairs),
    primary_complete_pairs: sum(accounting, (value) => value.primary_complete_pairs),
    all_complete_pairs: sum(accounting, (value) => value.all_complete_pairs),
    variant_attempts: aggregateVariantAttempts(accounting),
    missing_units: {
      total: sum(accounting, (value) => value.missing_units.total),
      baseline: sum(accounting, (value) => value.missing_units.baseline),
      candidate: sum(accounting, (value) => value.missing_units.candidate),
      by_reason: {
        infra: sum(accounting, (value) => value.missing_units.by_reason.infra),
        verifier_infra: sum(accounting, (value) => value.missing_units.by_reason.verifier_infra),
        exhausted_retries: sum(
          accounting,
          (value) => value.missing_units.by_reason.exhausted_retries,
        ),
        not_started: sum(accounting, (value) => value.missing_units.by_reason.not_started),
      },
    },
    endpoint_failures: {
      total: sum(accounting, (value) => value.endpoint_failures.total),
      baseline: sum(accounting, (value) => value.endpoint_failures.baseline),
      candidate: sum(accounting, (value) => value.endpoint_failures.candidate),
      by_reason: {
        agent_timeout: sum(accounting, (value) => value.endpoint_failures.by_reason.agent_timeout),
        agent_budget: sum(accounting, (value) => value.endpoint_failures.by_reason.agent_budget),
        ...(agentAnswer === 0 ? {} : { agent_answer: agentAnswer }),
      },
    },
  }
}

function aggregateVariantAttempts(
  accounting: readonly EvaluatedStage["measurement_receipt"]["accounting"][],
): ReportCounts["variant_attempts"] {
  if (accounting.length === 0) {
    return {
      status: "not_measured",
      limitation: "no evaluated stage supplied attempt accounting",
    }
  }
  let total = 0
  for (const item of accounting) {
    const attempts = item.variant_attempts
    if (attempts === null) {
      return {
        status: "not_measured",
        limitation: "one or more evaluated stages did not measure variant attempts",
      }
    }
    total += attempts
  }
  return { status: "measured", value: total }
}

export function missingnessSensitivity(
  artifacts: readonly EvaluatedStage[],
): ReportPayload["missingness_sensitivity"] {
  const entries = artifacts
    .map((artifact) => ({
      stage: artifact.stage,
      result: artifact.measurement_receipt.missingness_sensitivity,
    }))
    .sort((left, right) => compareText(left.stage, right.stage))
  return { status: entries.length === 0 ? "not_measured" : "measured", entries }
}

export function confirmationReadiness(
  artifacts: readonly EvaluatedStage[],
): ReportPayload["confirmation_readiness"] {
  const entries = artifacts
    .map((artifact) => ({
      stage: artifact.stage,
      result: artifact.measurement_receipt.confirmation_readiness,
    }))
    .sort((left, right) => compareText(left.stage, right.stage))
  return { status: entries.length === 0 ? "not_measured" : "measured", entries }
}

function sum<T>(values: readonly T[], select: (value: T) => number): number {
  return values.reduce((total, value) => total + select(value), 0)
}
