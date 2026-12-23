import type { LocalReceiptObservation } from "./run-store.js"

type AttemptAccounting = Readonly<{
  usage?: unknown
  runner_usage?: unknown
  unknown_cost?: Readonly<{ completed_assistant_messages: number }> | undefined
  runner_unknown_cost?: Readonly<{ completed_assistant_messages: number }> | undefined
}>

/**
 * Whether at least one model message of this runner attempt was completed. An attempt records its
 * usage only then, and otherwise an unknown cost that counts the completed messages. It also reads
 * the records of Goppi 0.0.5 and earlier, and the runner receipt of a baseline run.
 */
export function hasCompletedMessage(attempt: AttemptAccounting): boolean {
  if (attempt.usage !== undefined || attempt.runner_usage !== undefined) return true
  const unknown = attempt.unknown_cost ?? attempt.runner_unknown_cost
  return unknown !== undefined && unknown.completed_assistant_messages > 0
}

/** One answer of a paired run: a case of one stage, run once by one arm in one repeat. */
type AnswerUnit = Pick<LocalReceiptObservation, "stage" | "variant" | "case_id"> &
  Readonly<{ repeat_index?: number }>

type RunnerAttempt = AnswerUnit &
  AttemptAccounting &
  Pick<LocalReceiptObservation, "operation"> &
  Readonly<{ receipt: Readonly<{ observed_started_at: string | null }> }>

/**
 * The last runner attempt with a completed model message, for each stage, arm, case and repeat. It
 * counts with or without a score. A unit without such an attempt is not in the result, so a reader
 * that needs all planned answers takes their number from the plan.
 *
 * The order of the stored attempts says nothing: they are sorted by their identifier. Today a unit
 * has one runner attempt at most, because the unit gives the identifier.
 */
export function lastAnsweredAttempts<T extends RunnerAttempt>(
  attempts: readonly T[],
): readonly T[] {
  const last = new Map<string, T>()
  for (const attempt of attempts) {
    if (attempt.operation !== "runner" || !hasCompletedMessage(attempt)) continue
    const unit = JSON.stringify([
      attempt.stage,
      attempt.variant,
      attempt.case_id,
      attempt.repeat_index ?? 0,
    ])
    const earlier = last.get(unit)
    if (earlier === undefined || startedAt(earlier) <= startedAt(attempt)) last.set(unit, attempt)
  }
  return [...last.values()]
}

/** An attempt without a start time counts as the earliest one. */
function startedAt({ receipt }: RunnerAttempt): number {
  return receipt.observed_started_at === null ? 0 : Date.parse(receipt.observed_started_at)
}
