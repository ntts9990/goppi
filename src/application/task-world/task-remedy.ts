import { taskWorldLiveBudgetExhausted } from "../../contracts/task-world-live-attempt.js"
import { isKoreanLocale } from "../cli-error.js"
import {
  ATTEMPT_STEP_REMEDIES,
  ENDED_TEST_REMEDIES,
  EVALUATE_DOCKER_REMEDIES,
  EVALUATE_REMEDIES,
  FINISHED_ATTEMPT_REMEDIES,
  GRANT_FILE_REMEDIES,
  GRANT_UNKNOWN_REMEDY,
  HOST_REMEDIES,
  HOST_STATE_REMEDIES,
  HTTP_REMEDIES,
  PRIVATE_HOST_STATE_REMEDY,
  PROVIDER_CONTACT_REMEDIES,
  RECORD_NEEDED_REMEDY,
  REPORTED_IMAGE_REMEDIES,
  type RemedyText,
  ROSTER_REMEDIES,
  RUN_DOCKER_REMEDIES,
  RUN_FALLBACK_REMEDY,
  RUN_GATE_REMEDIES,
  RUN_OUTCOME_REMEDIES,
  RUN_PROVIDER_REMEDIES,
  RUN_REFUSAL_REMEDIES,
  SHARED_REMEDIES,
  UNNAMED_HOST_STATE_REMEDY,
} from "./task-remedy-text.js"

/** What the short output knows about a failure, read from the command's JSON result. */
export type TaskFailure = Readonly<{
  action: "run" | "evaluate" | "check"
  /** The code on the `ERROR:` line. */
  code: string
  /** The command answered with a CLI error; otherwise with a result, such as a dispatched run. */
  refused: boolean
  cause?: string | null | undefined
  nextAction?: string | null | undefined
  grantConsumption?: string | null | undefined
  /** The host state directory a refusal names, relative to the account's home. */
  location?: string | null | undefined
  /** Docker named other references for the pinned image. */
  reportedImage?: boolean
  /** The recorded end of a dispatched attempt. */
  outcome?: string | null | undefined
  /** Why the model's turn is incomplete, as the gateway recorded it. */
  completionReason?: string | null | undefined
  /** Why the contact with the provider is unknown, as the gateway recorded it. */
  contactReason?: string | null | undefined
  /** The HTTP status of the provider's last answer. */
  providerStatus?: number | null | undefined
  /** The state of the acceptance test an evaluation answered with. */
  acceptanceRun?: string | null | undefined
  /** The full record could not be saved, so no sentence may send the person to it. */
  recordUnavailable?: boolean
}>

type Table = Readonly<Record<string, RemedyText>>

/** The next step of the person, as one line without its label. It holds only fixed text. */
export function taskRemedy(failure: TaskFailure): string {
  const text = remedyText(failure)
  return isKoreanLocale() ? text.ko : text.en
}

export function taskRemedyLine(remedy: string): string {
  return `${isKoreanLocale() ? "고칠 방법" : "Fix"}: ${remedy}`
}

/** Evaluation codes whose own sentence says to evaluate again, which a final test never answers. */
const REPEATS_EVALUATION: ReadonlySet<string> = new Set([
  "interrupted_sigint",
  "interrupted_sigterm",
  "evaluation_incomplete",
  "aborted",
])

function remedyText(failure: TaskFailure): RemedyText {
  if (failure.action === "evaluate" && REPEATS_EVALUATION.has(failure.code.toLowerCase())) {
    const ended = find(ENDED_TEST_REMEDIES, failure.acceptanceRun)
    if (ended !== null) return ended
  }
  const shared = find(SHARED_REMEDIES[failure.action], failure.code)
  if (shared !== null) return shared
  switch (failure.action) {
    case "run":
      return runRemedy(failure)
    case "evaluate":
      return evaluateText(failure.code) ?? EVALUATE_REMEDIES.evaluation_incomplete
    case "check":
      return SHARED_REMEDIES.check.output_invalid
  }
}

/** Refusals after which the task view's step for the attempt does not replace the sentence. */
const KEEPS_OWN_REMEDY: ReadonlySet<string> = new Set([
  "claim_unrecorded_after_consumption",
  "attempt_inputs_unavailable",
  "claim_outcome_unknown",
  "execution_evidence_invalid",
  "task_run_failed",
])

function runRemedy(failure: TaskFailure): RemedyText {
  if (!failure.refused) return dispatchedRunRemedy(failure)
  const own = find(RUN_REFUSAL_REMEDIES, failure.code)
  return own === null ? RUN_FALLBACK_REMEDY : refusedRunRemedy(failure, own)
}

function refusedRunRemedy(failure: TaskFailure, own: RemedyText): RemedyText {
  const { code, cause, nextAction } = failure
  // An earlier run used the grant, so fixing this refusal and repeating the command cannot work.
  if (
    !KEEPS_OWN_REMEDY.has(code) &&
    (failure.grantConsumption === "consumed" || code === "grant_already_claimed")
  )
    return (
      find(ATTEMPT_STEP_REMEDIES, nextAction) ??
      find(FINISHED_ATTEMPT_REMEDIES, nextAction) ??
      RUN_REFUSAL_REMEDIES.grant_already_claimed
    )
  if (
    nextAction === "preserve_evidence" &&
    (code === "interrupted" ||
      code === "host_binding_mismatch" ||
      cause === "publication_unsettled")
  )
    return GRANT_UNKNOWN_REMEDY
  if (code === "host_binding_mismatch" && nextAction === "fix_grant_file")
    return RUN_REFUSAL_REMEDIES.grant_invalid
  if (failure.reportedImage === true) {
    const reported = find(REPORTED_IMAGE_REMEDIES, code)
    if (reported !== null) return failure.recordUnavailable ? RECORD_NEEDED_REMEDY : reported
  }
  if (code === "authorization_state_unknown") {
    const directory = failure.location?.split("/").at(-1)
    if (cause === "host_state_unsafe") {
      // `.` is the home directory itself.
      if (directory === undefined || directory === ".") return UNNAMED_HOST_STATE_REMEDY
      if (failure.recordUnavailable) return RECORD_NEEDED_REMEDY
      if (PRIVATE_HOST_DIRECTORIES.has(directory)) return PRIVATE_HOST_STATE_REMEDY
    }
    // What stands beside the account's key stops every task, unlike what stands beside a record.
    if (cause === "publication_residue" && directory === "key")
      return HOST_STATE_REMEDIES.key_unavailable
  }
  return find(REFUSAL_CAUSES[code] ?? {}, cause) ?? own
}

/** The host state directories that must have mode 700; those above them only refuse other writers. */
const PRIVATE_HOST_DIRECTORIES: ReadonlySet<string> = new Set(["authorizations", "key", "records"])

const REFUSAL_CAUSES: Readonly<Record<string, Table>> = {
  grant_file_invalid: GRANT_FILE_REMEDIES,
  host_unsupported: HOST_REMEDIES,
  authorization_state_unknown: HOST_STATE_REMEDIES,
  workspace_roster_refused: ROSTER_REMEDIES,
}

function dispatchedRunRemedy(failure: TaskFailure): RemedyText {
  const { code, nextAction, outcome } = failure
  // These two name recovery themselves, and one of them that the attempt may still spend.
  const namesRecovery =
    nextAction === "recover_attempt" &&
    (code === "STOP_UNCONFIRMED" || code === "CONCLUSION_PENDING")
  const step = namesRecovery ? null : find(ATTEMPT_STEP_REMEDIES, nextAction)
  if (step !== null) return step
  // An answer with the key in it matters more than its status: the key must be replaced.
  if (!namesRecovery && failure.completionReason === "credential_withheld")
    return RUN_PROVIDER_REMEDIES.credential_withheld
  // A spent gateway budget ended the attempt first, whatever end it then took, as evaluation says.
  if (code === outcome && failure.completionReason != null) {
    const budget = taskWorldLiveBudgetExhausted({
      state: "incomplete",
      reason: failure.completionReason,
    })
    if (budget !== null) return EVALUATE_REMEDIES[budget]
    if (failure.completionReason === "deadline") return RUN_PROVIDER_REMEDIES.deadline
    // After a provider error the gateway answers no request, so the agent could only wait.
    if (code === "timeout") return providerRemedy(failure) ?? RUN_OUTCOME_REMEDIES.timeout
  }
  // The code says only how far the contact came; the gateway's reason says what stopped it.
  if (code === "contact_unknown_after_forward")
    return providerRemedy(failure) ?? RUN_PROVIDER_REMEDIES.contact_unknown_after_forward
  if (code === "provider_not_contacted") {
    const rejected = find(RUN_PROVIDER_REMEDIES, failure.completionReason)
    if (rejected !== null) return rejected
  }
  // `timeout` ends an attempt, or only the provider's answer in an attempt that completed.
  const ended = outcome === "completed" ? null : find(RUN_OUTCOME_REMEDIES, code)
  return (
    ended ??
    find(RUN_DOCKER_REMEDIES, code) ??
    find(RUN_GATE_REMEDIES, code) ??
    find(RUN_PROVIDER_REMEDIES, code) ??
    httpRemedy(code) ??
    RUN_FALLBACK_REMEDY
  )
}

/** The provider error a dispatched attempt recorded, whatever its code says. */
function providerRemedy(failure: TaskFailure): RemedyText | null {
  const { contactReason, completionReason, providerStatus } = failure
  if (contactReason != null)
    return (
      find(PROVIDER_CONTACT_REMEDIES, contactReason) ??
      RUN_PROVIDER_REMEDIES.contact_unknown_after_forward
    )
  if (providerStatus != null && (providerStatus < 200 || providerStatus > 299))
    return httpRemedy(`http_${providerStatus}`)
  return find(RUN_PROVIDER_REMEDIES, completionReason)
}

function httpRemedy(code: string): RemedyText | null {
  const status = /^http_([1-9][0-9]{2})$/u.exec(code)?.[1]
  if (status === undefined) return null
  return find(HTTP_REMEDIES, status) ?? find(HTTP_REMEDIES, `${status[0]}xx`) ?? HTTP_REMEDIES.other
}

function evaluateText(code: string): RemedyText | null {
  return find(EVALUATE_REMEDIES, code) ?? find(EVALUATE_DOCKER_REMEDIES, code.toLowerCase())
}

/** Own entries only: a code is text from a result, and may be a name every object inherits. */
function find(table: Table, key: string | null | undefined): RemedyText | null {
  return key != null && Object.hasOwn(table, key) ? (table[key] ?? null) : null
}
