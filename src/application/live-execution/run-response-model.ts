import { normalizeSafeIdentifier } from "../../binding/safe-identifier.js"
import {
  type RunResponseModel,
  type RunSelectedModel,
  runResponseModel,
  runSelectedModel,
  type SelectedModel,
  type SelectedModelRecord,
} from "../../contracts/response-model.js"
import { hasCompletedMessage, lastAnsweredAttempts } from "./answered-attempts.js"
import { type SelectedModelRecords, selectedModelAnswerKey } from "./paired-trajectory-source.js"
import { type PiModelRunner, stopsOnSelectedModelChange } from "./pi-declared-model.js"
import { isPiRunnerProfile } from "./pi-profile-descriptor.js"
import type { LocalReceiptObservation, LocalRunResult } from "./run-store.js"

/** The model names of a paired run, from the last answered attempt of each case, arm and repeat. */
export function projectRunResponseModel(
  result: Pick<LocalRunResult, "observations">,
  runner: Readonly<{ profile: string; model?: string }>,
): RunResponseModel | undefined {
  if (runner.model === undefined) return undefined
  const answered = lastAnsweredAttempts(result.observations)
  const records = (arm: "baseline" | "candidate") =>
    answered.filter(({ variant }) => variant === arm).map(({ response_model }) => response_model)
  return runResponseModel(runner.model, {
    baseline: records("baseline"),
    candidate: records("candidate"),
  })
}

/** Goppi 0.0.3 and earlier wrote no provider in a plan, and started Pi only with this one. */
const PROVIDER_OF_A_PLAN_WITHOUT_ONE = "zai"

/**
 * The last runner attempt for each stage, arm, case and repeat that either completed a message or
 * recorded a per-attempt selected model (for example, an attempt that errored or stopped after a
 * model change).
 */
function lastSelectedModelAttempts(
  observations: readonly LocalReceiptObservation[],
): readonly LocalReceiptObservation[] {
  const last = new Map<string, LocalReceiptObservation>()
  for (const attempt of observations) {
    if (
      attempt.operation !== "runner" ||
      (!hasCompletedMessage(attempt) && attempt.selected_model === undefined)
    )
      continue
    const unit = JSON.stringify([
      attempt.stage,
      attempt.variant,
      attempt.case_id,
      "repeat_index" in attempt ? attempt.repeat_index : 0,
    ])
    const earlier = last.get(unit)
    const started = (item: LocalReceiptObservation) =>
      item.receipt.observed_started_at === null ? 0 : Date.parse(item.receipt.observed_started_at)
    if (earlier === undefined || started(earlier) <= started(attempt)) last.set(unit, attempt)
  }
  return [...last.values()]
}

/**
 * Whether reading stored trajectory files can still add selected-model records for this run.
 * New runs record `selected_model` on each attempt directly and need no trajectory read.
 */
export function needsTrajectorySelectedModels(
  result: Pick<LocalRunResult, "backend" | "observations">,
  runner: Readonly<{ profile: string; model?: string }>,
): boolean {
  if (
    result.backend !== "native" ||
    runner.model === undefined ||
    !isPiRunnerProfile(runner.profile)
  )
    return false
  return lastAnsweredAttempts(result.observations).some(
    (attempt) => attempt.selected_model === undefined,
  )
}

/**
 * The models that the harness selected in a paired run of Pi. Prefers the per-attempt record stored
 * directly on each runner observation, falling back to stored trajectory records for older runs.
 * The plan's names go through the rule for stored names, so both sides are hidden in the same way.
 */
export function projectRunSelectedModel(
  result: Pick<LocalRunResult, "backend" | "observations">,
  runner: PiModelRunner & Readonly<{ profile: string; model?: string }>,
  records: SelectedModelRecords,
): RunSelectedModel | undefined {
  if (runner.model === undefined || !isPiRunnerProfile(runner.profile)) return undefined
  const safe = ({ provider, model }: SelectedModel): SelectedModel => ({
    provider: normalizeSafeIdentifier(provider),
    model: normalizeSafeIdentifier(model),
  })
  const safeRecord = (record: SelectedModelRecord): SelectedModelRecord => ({
    ...record,
    models: record.models.map((entry) => ({
      ...safe(entry),
      messages: entry.messages,
      ...(entry.plan_match === undefined ? {} : { plan_match: entry.plan_match }),
    })),
  })
  const recorded = lastSelectedModelAttempts(result.observations)
  const answers = (arm: "baseline" | "candidate") => {
    const ofArm = recorded.filter(({ variant }) => variant === arm)
    const started = result.observations.filter(
      ({ operation, variant }) => operation === "runner" && variant === arm,
    )
    return {
      answers: ofArm.map((attempt) =>
        attempt.selected_model !== undefined
          ? safeRecord(attempt.selected_model)
          : records.get(selectedModelAnswerKey(attempt))?.map(safe),
      ),
      attemptsWithoutAnswer: started.length - ofArm.length,
    }
  }
  return runSelectedModel({
    backend: result.backend === "native" ? "native" : "docker",
    plan: safe({
      provider: runner.provider ?? PROVIDER_OF_A_PLAN_WITHOUT_ONE,
      model: runner.model,
    }),
    costFromPlanPrices: stopsOnSelectedModelChange(runner),
    baseline: answers("baseline"),
    candidate: answers("candidate"),
  })
}
