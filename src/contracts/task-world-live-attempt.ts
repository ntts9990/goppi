import { z } from "zod"

import {
  describeProviderError,
  type ProviderError,
  providerErrorOfStatus,
} from "./provider-error.js"

/**
 * The public outcome of one live policy attempt, in its policy's model, as its v6 journal seals it. Each
 * dimension is read from the one record that seals it and none is derived from another: provider
 * contact, model completion and the gateway's Q5 scan from the live ledger, the workspace quota
 * from the runtime `statfs` judgment and the collection from its record. `pending` means that
 * record is not written yet; it is never success. Metadata only: no key, prompt or provider bytes.
 */
const Token = z.string().regex(/^[A-Za-z0-9_.:-]{0,64}$/u)
const RequestNumber = z.number().int().min(1).max(100)
const Usage = z
  .object({
    pages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    entries: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .readonly()
const Pending = z
  .object({ state: z.literal("pending") })
  .strict()
  .readonly()

export const TaskWorldLiveProviderContactSchema = z.union([
  z
    .object({ state: z.literal("not_contacted") })
    .strict()
    .readonly(),
  z
    .object({
      state: z.literal("not_contacted"),
      reason: z.literal("ledger_absent_gateway_never_listened"),
    })
    .strict()
    .readonly(),
  z
    .object({
      state: z.literal("contact_unknown_after_forward"),
      request: RequestNumber,
      reason: Token,
    })
    .strict()
    .readonly(),
  z
    .object({
      state: z.literal("http_response_received"),
      request: RequestNumber,
      status: z.number().int().min(100).max(599),
    })
    .strict()
    .readonly(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["ledger_unavailable", "execution_evidence_invalid"]),
    })
    .strict()
    .readonly(),
  Pending,
])
export const TaskWorldLiveModelCompletionSchema = z.union([
  z
    .object({ state: z.literal("complete"), finish_reason: Token })
    .strict()
    .readonly(),
  z
    .object({ state: z.literal("incomplete"), reason: Token })
    .strict()
    .readonly(),
  z
    .object({ state: z.enum(["not_reached", "unknown", "pending"]) })
    .strict()
    .readonly(),
])
export const TaskWorldLiveQ5Schema = z
  .object({
    state: z.enum(["clean", "credential_withheld", "scan_failed", "not_run", "unknown", "pending"]),
  })
  .strict()
  .readonly()
export const TaskWorldLiveWorkspaceQuotaSchema = z.union([
  z
    .object({ state: z.enum(["not_measured", "pending", "unknown"]) })
    .strict()
    .readonly(),
  z
    .object({
      state: z.literal("unavailable"),
      cause: z.enum(["mount_mismatch", "measurement_failed", "holder_unusable"]),
    })
    .strict()
    .readonly(),
  z
    .object({ state: z.enum(["within_limit", "workspace_quota_exceeded"]), usage: Usage })
    .strict()
    .readonly(),
])
export const TaskWorldLiveCollectionSchema = z
  .object({
    state: z.enum(["pending", "accepted", "refused", "transport_failure", "lost", "unknown"]),
  })
  .strict()
  .readonly()
const ProgramSource = z.enum(["request_bound", "test_profile"]).nullable()

export const TaskWorldLiveAttemptSchema = z
  .object({
    provider_contact: TaskWorldLiveProviderContactSchema,
    model_completion: TaskWorldLiveModelCompletionSchema,
    q5: TaskWorldLiveQ5Schema,
    workspace_quota: TaskWorldLiveWorkspaceQuotaSchema,
    collection: TaskWorldLiveCollectionSchema,
    /** Where the gateway and relay programs came from; null before the container was checked. */
    programs: z.object({ gateway: ProgramSource, relay: ProgramSource }).strict().readonly(),
    /**
     * `live`: the request's own production programs ran. `test_profile_not_live_evidence`: an
     * internal test seam replaced them, so nothing here is evidence of a live provider attempt.
     * `not_started`: no program ran. `unknown`: the records could not be verified.
     */
    evidence: z.enum(["live", "test_profile_not_live_evidence", "not_started", "unknown"]),
  })
  .strict()
  .readonly()
export type TaskWorldLiveAttempt = z.infer<typeof TaskWorldLiveAttemptSchema>

/**
 * The model completion's reason when the gateway refused a request past the policy's request limit
 * after every forwarded turn completed: the agent's session ended there.
 */
export const TASK_WORLD_LIVE_REQUEST_LIMIT_REASON = "request_limit_reached"

/** The budgets a live attempt's gateway enforces, by the reason a patch is not sealable. */
export const TASK_WORLD_LIVE_BUDGETS = [
  TASK_WORLD_LIVE_REQUEST_LIMIT_REASON,
  "request_bytes_exceeded",
  "exchange_budget_exceeded",
] as const
export type TaskWorldLiveBudget = (typeof TASK_WORLD_LIVE_BUDGETS)[number]

/** Whether a reason code names a spent gateway budget. */
export function isTaskWorldLiveBudget(code: string | null): code is TaskWorldLiveBudget {
  return (TASK_WORLD_LIVE_BUDGETS as readonly (string | null)[]).includes(code)
}

/**
 * The budget a session the gateway cut ran out of, by its model completion's reason, or null: the
 * request limit, one request over the policy's byte limit (as received or once normalized), or the
 * attempt's fixed exchange budget, which a response passes alone (`oversize`) or with the rest. Any
 * other cut is no budget.
 */
export function taskWorldLiveBudgetExhausted(
  completion: TaskWorldLiveAttempt["model_completion"],
): TaskWorldLiveBudget | null {
  if (completion.state !== "incomplete") return null
  switch (completion.reason) {
    case TASK_WORLD_LIVE_REQUEST_LIMIT_REASON:
      return TASK_WORLD_LIVE_REQUEST_LIMIT_REASON
    case "request_bytes":
    case "normalized_request_bytes":
      return "request_bytes_exceeded"
    case "exchange_budget_exceeded":
    case "oversize":
      return "exchange_budget_exceeded"
    default:
      return null
  }
}

/** Whether the gateway reached the task's configured workload deadline. */
export function taskWorldLiveWorkloadTimeoutReached(
  completion: TaskWorldLiveAttempt["model_completion"],
): boolean {
  return completion.state === "incomplete" && completion.reason === "deadline"
}

/** The model completion for a one-line reading: its state, and an incomplete one's reason. */
export function taskWorldLiveModelCompletionLabel(
  completion: TaskWorldLiveAttempt["model_completion"],
): string {
  return completion.state === "incomplete" ? `incomplete(${completion.reason})` : completion.state
}

/** The outcome of a policy attempt with no v6 journal: nothing can have been forwarded. */
export const TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED: TaskWorldLiveAttempt = Object.freeze({
  provider_contact: Object.freeze({ state: "not_contacted" as const }),
  model_completion: Object.freeze({ state: "not_reached" as const }),
  q5: Object.freeze({ state: "not_run" as const }),
  workspace_quota: Object.freeze({ state: "not_measured" as const }),
  collection: Object.freeze({ state: "pending" as const }),
  programs: Object.freeze({ gateway: null, relay: null }),
  evidence: "not_started" as const,
})

/** The outcome when the live records cannot be verified: nothing is known, not even contact. */
export const TASK_WORLD_LIVE_ATTEMPT_UNKNOWN: TaskWorldLiveAttempt = Object.freeze({
  provider_contact: Object.freeze({
    state: "unknown" as const,
    reason: "execution_evidence_invalid" as const,
  }),
  model_completion: Object.freeze({ state: "unknown" as const }),
  q5: Object.freeze({ state: "unknown" as const }),
  workspace_quota: Object.freeze({ state: "unknown" as const }),
  collection: Object.freeze({ state: "unknown" as const }),
  programs: Object.freeze({ gateway: null, relay: null }),
  evidence: "unknown" as const,
})

/**
 * The provider dimension's verdict for a one-line reading: `not_contacted` by state alone, since
 * its reasons vary; a received status otherwise; and every uncertain state as itself.
 */
export function taskWorldLiveProviderContactLabel(
  contact: TaskWorldLiveAttempt["provider_contact"],
): string {
  return contact.state === "http_response_received"
    ? `http_response_received(${contact.status})`
    : contact.state
}

/** The gateway's reasons for an answer that arrived with status 2xx but is no complete model answer. */
const INCOMPLETE_ANSWER_REASONS: ReadonlySet<string> = new Set([
  "truncated",
  "unsupported_content_encoding",
  "malformed_stream",
  "missing_terminal_event",
  "missing_finish_reason",
  "provider_finish_reason",
])
/** The gateway's reasons for a request it forwarded without an answer. */
const FAILED_CONNECTION_REASONS: ReadonlySet<string> = new Set([
  "relay_connect_failed",
  "tunnel_refused",
  "tls_failed",
  "send_failed",
  "closed_before_headers",
])

/**
 * The provider error of a live attempt as a fixed kind and the HTTP status, or null when the
 * attempt names none. It reads the status and the gateway's own reason, never the provider's text.
 * An error inside an answer with status 2xx has no status code of its own: it is an incomplete
 * response. A limit of Goppi, such as a budget or the deadline, is no provider error.
 */
export function taskWorldLiveProviderError(attempt: TaskWorldLiveAttempt): ProviderError | null {
  const contact = attempt.provider_contact
  const withoutStatus = (reason: string): ProviderError | null =>
    reason === "timeout"
      ? { kind: "timeout", status_code: null }
      : INCOMPLETE_ANSWER_REASONS.has(reason)
        ? { kind: "incomplete_response", status_code: null }
        : FAILED_CONNECTION_REASONS.has(reason)
          ? { kind: "connection_failed", status_code: null }
          : reason === "http_status" || reason === "unexpected_upgrade"
            ? { kind: "unknown", status_code: null }
            : null
  if (contact.state === "contact_unknown_after_forward") return withoutStatus(contact.reason)
  if (contact.state !== "http_response_received") return null
  return (
    providerErrorOfStatus(contact.status) ??
    (attempt.model_completion.state === "incomplete"
      ? withoutStatus(attempt.model_completion.reason)
      : null)
  )
}

/** The sentence that names a live attempt's provider error, or none. */
export function taskWorldLiveProviderErrorLines(attempt: TaskWorldLiveAttempt): readonly string[] {
  const error = taskWorldLiveProviderError(attempt)
  return error === null ? [] : [`Provider error: ${describeProviderError(error)}.`]
}

/**
 * Whether the live attempt reached the PRD's one success row: HTTP 2xx, a complete model turn and
 * a clean Q5 scan. It says nothing about the patch, its acceptance or any billed amount.
 */
export function taskWorldLiveModelTurnComplete(attempt: TaskWorldLiveAttempt): boolean {
  return (
    attempt.provider_contact.state === "http_response_received" &&
    attempt.provider_contact.status >= 200 &&
    attempt.provider_contact.status < 300 &&
    attempt.model_completion.state === "complete" &&
    attempt.q5.state === "clean"
  )
}
