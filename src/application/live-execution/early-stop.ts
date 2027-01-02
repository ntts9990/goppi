import { z } from "zod"

import { REDACTED_RESPONSE_MODEL_NAME, type SelectedModel } from "../../contracts/response-model.js"
import { RUNNER_STOP_LIMITATION_END } from "../../runner/runner-report.js"

/**
 * Why the session loop ended before every planned session ran. Each cause is a stop the loop
 * returns as a result; a cancel signal, a detected credential leak and a broken invariant are
 * thrown instead and have no cause here.
 */
export const EARLY_STOP_CAUSES = [
  "cost_unknown",
  "rollout_budget",
  "transport_streak",
  "transport_total",
  "transport_outage",
  "transport_wait_ceiling",
  "transport_probe_unavailable",
  "instruction_unrepresentable",
  "runner_unavailable",
  "runner_stop",
  "selected_model_changed",
  "verifier_unavailable",
] as const
export const EarlyStopCauseSchema = z.enum(EARLY_STOP_CAUSES)
export type EarlyStopCause = z.infer<typeof EarlyStopCauseSchema>

/**
 * The limitation a stop records. Stop receipts sealed since 0.0.3 carry these exact strings, and
 * `goppi aa` compares the two `unavailable` ones, so a text here is a stored format: change the
 * guidance below instead.
 */
export const COST_UNKNOWN_LIMITATION =
  "Prior paid runner usage is unavailable; no fresh attempt started."
export const ROLLOUT_BUDGET_LIMITATION =
  "The approved rollout budget was exhausted before all stage attempts."
export const INSTRUCTION_UNREPRESENTABLE_LIMITATION =
  "The approved instruction cannot be represented by the runner. Pi text must not begin with @, contain NUL, or exceed 131071 UTF-8 bytes."
export const TRANSPORT_PROBE_UNAVAILABLE_LIMITATION =
  "Transport failure ended this stage without an endpoint connectivity probe: no explicit endpoint was declared on the runner, so Goppi did not guess a provider host to probe."
export const RUNNER_UNAVAILABLE_LIMITATION = "runner unavailable"
export const VERIFIER_UNAVAILABLE_LIMITATION = "verifier unavailable"

/** A transport limitation carries numbers, so it is known by how it starts and what it names. */
const TRANSPORT_STREAK = [
  "The runner endpoint answered connectivity probes but still failed at transport level on ",
  " consecutive attempts (agent_transport); waiting cannot clear a fault the probe does not see, so no fresh attempt started.",
] as const
const TRANSPORT_TOTAL = [
  "The run reached the plan's limit of ",
  " transport failures in total (agent_transport); each one is an attempt whose real spend may be unreported, so no fresh attempt started.",
] as const
const TRANSPORT_OUTAGE = [
  "The runner endpoint stayed unreachable after a transport failure (agent_transport): ",
  "s of wall time exhausted the plan's per-outage transport wait budget of ",
] as const
const TRANSPORT_CEILING = [
  "The run spent ",
  "s of wall time waiting for the runner endpoint across its transport failures (agent_transport), which reached the plan's whole-run transport wait ceiling of ",
] as const
const SELECTED_MODEL_CHANGED_PREFIX =
  "A harness extension selected another model than the plan declares ("
const SELECTED_MODEL_CHANGED_SUFFIX =
  "); Goppi calculates cost from the plan's token prices and cannot keep the spending limit for another model, so no later session started."

function formatLimitationModel(selected: SelectedModel): string {
  return selected.provider === REDACTED_RESPONSE_MODEL_NAME ||
    selected.model === REDACTED_RESPONSE_MODEL_NAME
    ? "a model that Goppi does not show"
    : `${selected.provider}/${selected.model}`
}

export function selectedModelChangedLimitation(
  plan: SelectedModel,
  detected: readonly SelectedModel[],
): string {
  const unique = [...new Set(detected.map(formatLimitationModel))]
  const observed = unique.length === 0 ? "a model that Goppi does not show" : unique.join(", ")
  return `${SELECTED_MODEL_CHANGED_PREFIX}${observed} instead of ${formatLimitationModel(plan)}${SELECTED_MODEL_CHANGED_SUFFIX}`
}

export function isSelectedModelChangedLimitation(limitation: string): boolean {
  return (
    limitation.startsWith(SELECTED_MODEL_CHANGED_PREFIX) &&
    limitation.endsWith(SELECTED_MODEL_CHANGED_SUFFIX)
  )
}

export function transportStreakLimitation(limit: number): string {
  return `${TRANSPORT_STREAK[0]}${limit}${TRANSPORT_STREAK[1]}`
}

export function transportTotalLimitation(limit: number): string {
  return `${TRANSPORT_TOTAL[0]}${limit}${TRANSPORT_TOTAL[1]}`
}

export function transportOutageLimitation(
  wait: Readonly<{ probes: readonly unknown[]; waited_seconds: number; budget_seconds: number }>,
): string {
  return `${TRANSPORT_OUTAGE[0]}${wait.probes.length} connectivity probes over ${wait.waited_seconds}${TRANSPORT_OUTAGE[1]}${wait.budget_seconds}s, so no fresh attempt started.`
}

export function transportCeilingLimitation(waitedSeconds: number, ceilingSeconds: number): string {
  return `${TRANSPORT_CEILING[0]}${waitedSeconds}${TRANSPORT_CEILING[1]}${ceilingSeconds}s, so no fresh attempt started.`
}

const FIXED_LIMITATIONS: ReadonlyMap<string, EarlyStopCause> = new Map([
  [COST_UNKNOWN_LIMITATION, "cost_unknown"],
  [ROLLOUT_BUDGET_LIMITATION, "rollout_budget"],
  [INSTRUCTION_UNREPRESENTABLE_LIMITATION, "instruction_unrepresentable"],
  [TRANSPORT_PROBE_UNAVAILABLE_LIMITATION, "transport_probe_unavailable"],
  [RUNNER_UNAVAILABLE_LIMITATION, "runner_unavailable"],
  [VERIFIER_UNAVAILABLE_LIMITATION, "verifier_unavailable"],
])
const TRANSPORT_LIMITATIONS: readonly (readonly [readonly [string, string], EarlyStopCause])[] = [
  [TRANSPORT_STREAK, "transport_streak"],
  [TRANSPORT_TOTAL, "transport_total"],
  [TRANSPORT_OUTAGE, "transport_outage"],
  [TRANSPORT_CEILING, "transport_wait_ceiling"],
]

/**
 * The cause a stored limitation names, for a stop receipt that was sealed without one. A text
 * goppi did not write for an early stop has no cause.
 */
export function earlyStopCauseOfLimitation(limitation: string): EarlyStopCause | undefined {
  return (
    FIXED_LIMITATIONS.get(limitation) ??
    TRANSPORT_LIMITATIONS.find(
      ([[start, named]]) => limitation.startsWith(start) && limitation.includes(named),
    )?.[1] ??
    (limitation.endsWith(RUNNER_STOP_LIMITATION_END)
      ? "runner_stop"
      : isSelectedModelChangedLimitation(limitation)
        ? "selected_model_changed"
        : undefined)
  )
}

const NEW_RUN =
  "start a new run under a new alias with its own approval; goppi does not continue this one"
const COSTS_AGAIN = "A new run starts every selected session again and costs money again."

const GUIDANCE: Readonly<
  Record<EarlyStopCause, Readonly<{ explanation: string; next_step: string }>>
> = {
  cost_unknown: {
    explanation:
      "A session ended without a usable cost report, so its cost is unknown. goppi stopped before the next session because it could not bound that cost, or because the counted maximum and the next session's limit did not fit inside the approved spending limit.",
    next_step: `Check the provider's usage record for what this run really cost. A person must decide whether to start a new run and which limit it has. To get a complete result, ${NEW_RUN}. ${COSTS_AGAIN}`,
  },
  rollout_budget: {
    explanation:
      "The approved rollout budget, its session count or its reported-cost limit, was used up before every planned session ran.",
    // The limit did its work, so this does not advise a larger one: `nextAction` in run-view.ts and
    // `runFailure` print beside it and leave the same decision to a person.
    next_step:
      "Review the recorded attempts and the reported cost. A person must decide whether to start a new run and which limit it has. A new run needs a new alias and its own approval; goppi does not continue this one.",
  },
  transport_streak: {
    explanation:
      "The runner endpoint failed at transport level on consecutive sessions while connectivity probes still answered, so waiting could not clear the fault.",
    next_step: `Check the endpoint, the model name and the credential outside goppi, then ${NEW_RUN}.`,
  },
  transport_total: {
    explanation:
      "The run reached the plan's limit of transport failures in total. Each one is a session whose real cost may be unreported.",
    next_step: `Check the provider connection and the provider's usage record, then ${NEW_RUN}.`,
  },
  transport_outage: {
    explanation:
      "After a transport failure the runner endpoint stayed unreachable for the plan's whole per-outage wait.",
    next_step: `Check the network path and the provider's status, then ${NEW_RUN}.`,
  },
  transport_wait_ceiling: {
    explanation:
      "The time this run spent waiting for the runner endpoint reached the plan's whole-run wait ceiling.",
    next_step: `Check the network path and the provider's status, then ${NEW_RUN}.`,
  },
  transport_probe_unavailable: {
    explanation:
      "A transport failure ended the stage, and the runner declares no endpoint that goppi could probe before another session.",
    next_step: `If this runner accepts an endpoint, declare it in the plan; otherwise check the provider connection. Then ${NEW_RUN}.`,
  },
  instruction_unrepresentable: {
    explanation:
      "An approved task instruction cannot be passed to the runner. Pi text must not begin with @, contain NUL, or exceed 131071 UTF-8 bytes.",
    next_step:
      "Correct the instruction in a new evalset draft, have it approved, and start a new run from the new plan.",
  },
  runner_unavailable: {
    explanation: "The runner process could not be started or its result could not be recorded.",
    next_step: `Check the local runner command, Docker or executable access, and storage. The last session can have reached the provider, so check the provider's usage record too. Then ${NEW_RUN}.`,
  },
  runner_stop: {
    explanation:
      "An attempt showed that the installed command line tool or its provider cannot serve this run, so goppi started no further session. The answer of that attempt is not used.",
    next_step: `Correct the cause that this result names for that attempt, then ${NEW_RUN}. ${COSTS_AGAIN}`,
  },
  selected_model_changed: {
    explanation:
      "A harness extension selected a model or provider other than the one this plan declares. Because this plan uses declared token prices to track spending, goppi cannot keep the approved cost limit for another model and started no further session. The answer of that attempt is not used.",
    next_step: `Remove or fix the model change in the harness so it uses the model of the plan, or declare the other model and its token prices in a new plan, then ${NEW_RUN}. ${COSTS_AGAIN}`,
  },
  verifier_unavailable: {
    explanation:
      "The verifier process could not be started or its result could not be recorded, so grading stopped.",
    next_step: `Check the local verifier command, Docker or executable access, and storage, then ${NEW_RUN}.`,
  },
}

/**
 * Why the grading of a stopped run's finished sessions ended before each of them had a verdict.
 * The stop itself is a fact by then: none of these changes it or loses it.
 */
export const GRADING_ENDS = [
  "cancelled",
  "cancelled_cleanup_pending",
  "grader_error",
  "verifier_unavailable",
] as const
export const GradingEndSchema = z.enum(GRADING_ENDS)
export type GradingEnd = z.infer<typeof GradingEndSchema>

const GRADING_END_NOTES: Readonly<Record<GradingEnd, string>> = {
  cancelled:
    "A signal ended the grading before every finished session had a verdict. The run had already stopped, so its result is kept.",
  cancelled_cleanup_pending:
    "A signal ended the grading before every finished session had a verdict. The run had already stopped, so its result is kept. goppi could not confirm that the last verifier process ended: check for a verifier process or container that still runs.",
  grader_error:
    "An error ended the grading before every finished session had a verdict. Check the local verifier command, Docker or executable access, and storage, and check for a verifier process or container that still runs.",
  verifier_unavailable:
    "The verifier process could not be started or its result could not be recorded, so grading ended before every finished session had a verdict.",
}

export function gradingEndNote(end: GradingEnd): string {
  return GRADING_END_NOTES[end]
}

/** Why the run stopped and what a person can do, in words fixed for each cause. */
export const EarlyStopGuidanceSchema = z
  .object({
    cause: EarlyStopCauseSchema,
    explanation: z.string().min(1),
    next_step: z.string().min(1),
    /** Set when the grading of the finished sessions was cut off. */
    grading_ended_by: GradingEndSchema.optional(),
  })
  .strict()
  .readonly()
export type EarlyStopGuidance = z.infer<typeof EarlyStopGuidanceSchema>

export function earlyStopGuidance(cause: EarlyStopCause): EarlyStopGuidance {
  return { cause, ...GUIDANCE[cause] }
}

/** Said wherever grades of a stopped run are shown beside the reason for the stop. */
export const FINISHED_SESSIONS_GRADED_NOTE =
  "The grades of sessions that finished before the stop are kept. A session that did not run, gave no result or could not be graded stays missing; it is not counted as a pass or a failure."
