import {
  type TaskWorldLiveAttempt,
  taskWorldLiveBudgetExhausted,
  taskWorldLiveModelCompletionLabel,
  taskWorldLiveModelTurnComplete,
  taskWorldLiveProviderContactLabel,
  taskWorldLiveProviderError,
  taskWorldLiveProviderErrorLines,
  taskWorldLiveWorkloadTimeoutReached,
} from "../../contracts/task-world-live-attempt.js"
import { printableJson, printableText } from "../../project/display-text.js"
import { guidedCliError } from "../cli-error.js"
import {
  type TaskWorldLiveGrantConsumption,
  taskWorldLiveBudgetGuidance,
  taskWorldLiveWorkloadTimeoutGuidance,
} from "./execution-attempt-live.js"
import type { TaskWorldLiveViewStep } from "./execution-policy-live.js"
import {
  HOST_CAUSE_TEXT,
  hostAuthorizationStateText,
  INPUT_CAUSE_TEXT,
} from "./execution-policy-live-report.js"
import type {
  TaskWorldLiveRecoveryResult,
  TaskWorldLiveRunRefusal,
  TaskWorldLiveRunResult,
} from "./execution-run-live.js"
import { displayTaskWorldTaskId } from "./task-service.js"

/**
 * One `goppi task run` result as every host prints it: the exit status, the stream, the JSON and
 * the text --human prints. A dispatched attempt is reported on standard output whatever its
 * outcome, since its journal is durable evidence; a refusal before any dispatch is a `goppi.cli_error.v2`
 * on standard error. Both name whether the grant is consumed, the provider contact and one next
 * action: the task view's own for any consumed grant or retired model's policy, so run, show,
 * result and MCP agree.
 */
export type TaskWorldLiveRunReport = Readonly<{
  status: 0 | 3
  stream: "stdout" | "stderr"
  json: string
  text: string
  /** Internal display hint; never added to the JSON result. */
  failure_reason?: string
  /** Internal display hint; never added to the JSON result. */
  provider_error?: string
}>

/** The next action of a refusal that consumed nothing: fix the named prerequisite, then rerun. */
export type TaskWorldLiveRunPrerequisiteAction =
  | "fix_grant_file"
  | "list_tasks"
  | "prepare_policy"
  | "check_task"
  | "seal_new_grant"
  | "create_new_task"
  | "use_another_account"
  | "run_on_policy_host"
  | "fix_host_prerequisite"
  | "inspect_host_state"
  | "reduce_task_files"
  | "prepare_attempt_root"
  | "configure_credential"
  | "run_again"
  | "preserve_evidence"

/**
 * The exit status by the provider failure-to-CLI oracle: 0 only when the attempt's durable
 * terminal record was read (a sealed receipt and final cleanup) for a completed run whose provider
 * turn completed (HTTP 2xx, complete model turn, clean Q5 scan). It never means the patch was
 * accepted or that a billed amount is known.
 */
export function taskWorldLiveRunStatus(result: TaskWorldLiveRunResult): 0 | 3 {
  const { attempt } = result
  return result.dispatch === "handed_to_owner" &&
    attempt.gate === "attempt_recorded" &&
    attempt.outcome === "completed" &&
    taskWorldLiveModelTurnComplete(attempt.live)
    ? 0
    : 3
}

/** The first observed reason a dispatched attempt missed the successful provider-turn row. */
export function taskWorldLiveRunFailureReason(result: TaskWorldLiveRunResult): string {
  if (result.executor_code !== null) return result.executor_code
  const attempt = result.attempt
  if (attempt.gate !== "attempt_recorded") return attempt.gate
  if (attempt.outcome !== "completed") return attempt.outcome ?? "outcome_unknown"
  const contact = attempt.live.provider_contact
  if (contact.state === "http_response_received") {
    if (contact.status < 200 || contact.status >= 300) return `http_${contact.status}`
  } else if (contact.state === "unknown") {
    return contact.reason
  } else if (contact.state === "contact_unknown_after_forward") {
    return contact.state
  } else return "provider_not_contacted"
  const completion = attempt.live.model_completion
  if (completion.state === "incomplete") return completion.reason
  if (completion.state !== "complete") return `model_${completion.state}`
  if (attempt.live.q5.state !== "clean") return attempt.live.q5.state
  return "run_incomplete"
}

/** The one next action of a refusal before the claim, which consumed nothing. */
export function taskWorldLiveRunPrerequisiteAction(
  refusal: TaskWorldLiveRunRefusal,
  /** A mismatch Docker answered with the same digest's references is the sealed pin's spelling. */
  reportedRepoDigests?: readonly string[],
  /** Host state not confirmed within the store's wait limit is read again, not inspected. */
  cause?: string,
): TaskWorldLiveRunPrerequisiteAction {
  if (refusal === "authorization_state_unknown" && cause === "publication_unsettled")
    return "run_again"
  if (
    (refusal === "pi_image_mismatch" || refusal === "gateway_image_mismatch") &&
    reportedRepoDigests !== undefined
  )
    return "create_new_task"
  switch (refusal) {
    case "grant_file_invalid":
    case "grant_invalid":
      return "fix_grant_file"
    case "task_not_found":
      return "list_tasks"
    case "policy_missing":
      return "prepare_policy"
    case "policy_model_retired":
      return "create_new_task"
    case "task_not_ready":
      return "check_task"
    case "grant_not_yet_valid":
    case "grant_expired":
      return "seal_new_grant"
    case "grant_conflict":
    case "grant_already_claimed":
    case "attempt_conflict":
      return "create_new_task"
    case "candidate_identity_unsupported":
      return "use_another_account"
    case "host_binding_mismatch":
      return "run_on_policy_host"
    case "host_unsupported":
    case "docker_unavailable":
    case "pi_image_unavailable":
    case "pi_image_mismatch":
    case "gateway_image_unavailable":
    case "gateway_image_mismatch":
    case "pi_version_mismatch":
    case "pi_version_unobserved":
    case "pi_version_probe_exhausted":
    case "pi_version_unavailable":
      return "fix_host_prerequisite"
    case "authorization_state_unknown":
      return "inspect_host_state"
    case "workspace_roster_refused":
      return "reduce_task_files"
    case "attempt_root_invalid":
      return "prepare_attempt_root"
    case "credential_missing":
    case "credential_invalid":
      return "configure_credential"
    case "interrupted":
      return "run_again"
    case "execution_evidence_invalid":
    case "claim_unrecorded_after_consumption":
    case "claim_outcome_unknown":
    case "attempt_inputs_unavailable":
      return "preserve_evidence"
  }
}

/**
 * The consumption as every report prints it: `grant_consumption` names the judgment, and
 * `grant_consumed` is true or false only when it is known, null when it is not.
 */
function consumptionFields(consumption: TaskWorldLiveGrantConsumption) {
  return {
    grant_consumption: consumption,
    grant_consumed: consumption === "unknown" ? null : consumption === "consumed",
  }
}

function executorDetailField(
  result: Pick<TaskWorldLiveRunResult, "executor_detail">,
): Readonly<{ executor_detail?: string }> {
  return result.executor_detail === undefined ? {} : { executor_detail: result.executor_detail }
}

/** The pod owner's unavailable answer with its fixed detail code, or nothing when it concluded. */
function executorAnswerText(
  result: Pick<TaskWorldLiveRunResult, "executor_code" | "executor_detail">,
): string {
  if (result.executor_code === null) return ""
  const detail = result.executor_detail === undefined ? "" : ` (${result.executor_detail})`
  return `; the pod owner answered ${result.executor_code}${detail}`
}

export function taskWorldLiveRunReport(
  result: TaskWorldLiveRunResult,
  /** The task view's step after the run, which a consumed grant or a retired model follows. */
  view: TaskWorldLiveViewStep | null,
): TaskWorldLiveRunReport {
  const status = taskWorldLiveRunStatus(result)
  // A consumed grant or a retired model follows the task view, and a retired model whose view could
  // not be read preserves the records; anything else names the prerequisite to fix. A consumption
  // that is unknown is never sent to `run_again`, nor, where the records that hold its claim could
  // not be verified, to `run_on_policy_host`; where those records decided it and only the presented
  // grant's seal fails, the grant file is what to fix.
  const prerequisite =
    result.refusal === null
      ? "preserve_evidence"
      : taskWorldLiveRunPrerequisiteAction(
          result.refusal,
          result.reported_repo_digests,
          result.cause,
        )
  const ownStep =
    result.refusal === "policy_model_retired"
      ? "preserve_evidence"
      : result.grant_consumption === "unknown" &&
          (prerequisite === "run_again" ||
            (prerequisite === "run_on_policy_host" && result.grant_records !== "not_here"))
        ? "preserve_evidence"
        : result.grant_consumption === "not_consumed" &&
            prerequisite === "run_on_policy_host" &&
            result.presented_grant !== "claimable"
          ? "fix_grant_file"
          : prerequisite
  const step =
    (result.grant_consumption === "consumed" || result.refusal === "policy_model_retired") &&
    view !== null
      ? { next: view.next_action, line: `Next: ${view.next_action}. ${view.sentence}` }
      : {
          next: ownStep,
          line: nextText(
            ownStep,
            result.task_id,
            result.attempt.records?.policy.gateway_credential_name,
          ),
        }
  const next = step.next
  const nextLine = step.line
  const { attempt } = result
  const dimensions = liveDimensions(attempt.live)
  const providerError = taskWorldLiveProviderError(attempt.live)
  if (result.dispatch === "refused") {
    const { refusal } = result
    return {
      status,
      stream: "stderr",
      json: guidedCliError({
        error: {
          code: refusal ?? "task_run_failed",
          task_id: result.task_id,
          attempt_id: result.attempt_id,
          ...detail(result),
          ...consumptionFields(result.grant_consumption),
          provider_contact: attempt.live.provider_contact,
          next_action: next,
        },
      }),
      text: [refusalText(result), grantText(result), nextLine].join("\n"),
    }
  }
  return {
    status,
    stream: "stdout",
    ...(status === 3 ? { failure_reason: taskWorldLiveRunFailureReason(result) } : {}),
    ...(providerError === null
      ? {}
      : {
          provider_error: `${providerError.kind} (${providerError.status_code === null ? "no status code" : `status code ${providerError.status_code}`})`,
        }),
    json: printableJson({
      state: "handed_to_owner",
      task_id: result.task_id,
      attempt_id: result.attempt_id,
      ...consumptionFields(result.grant_consumption),
      ...dimensions,
      attempt: {
        gate: attempt.gate,
        outcome: attempt.outcome,
        exit_code: attempt.exit_code,
        cleanup: attempt.cleanup,
        binding_check: attempt.binding_check,
        executor_code: result.executor_code,
        ...executorDetailField(result),
      },
      next_action: next,
      limits: {
        exit_status: "zero_means_terminal_record_read_with_complete_provider_turn",
        acceptance: "not_established",
        cost: "not_measured",
      },
    }),
    text: [
      `Task ${displayTaskWorldTaskId(result.task_id)}: live attempt ${result.attempt_id ?? "none"} after the claim: gate ${attempt.gate}; outcome ${attempt.outcome ?? "none"}; exit ${attempt.exit_code ?? "none"}; cleanup ${attempt.cleanup}${executorAnswerText(result)}.`,
      `Provider contact: ${taskWorldLiveProviderContactLabel(attempt.live.provider_contact)}. Model completion: ${taskWorldLiveModelCompletionLabel(attempt.live.model_completion)}. Q5 scan: ${attempt.live.q5.state}. Workspace quota: ${attempt.live.workspace_quota.state}. Collection: ${attempt.live.collection.state}.`,
      ...taskWorldLiveProviderErrorLines(attempt.live),
      ...liveLimitGuidance(attempt.live),
      evidenceText(attempt.live),
      grantText(result),
      `Exit ${status}: ${status === 0 ? "the durable terminal record of a completed run was read with HTTP 2xx, a complete model turn and a clean credential scan" : "no durable terminal record of a completed run with HTTP 2xx, a complete model turn and a clean credential scan was read"}. The workspace quota and collection are reported, not judged here. Neither establishes acceptance of the patch or a billed amount; this attempt measures no cost.`,
      nextLine,
    ].join("\n"),
  }
}

/** What to do about a gateway budget the attempt spent, if it spent one. */
function liveLimitGuidance(live: TaskWorldLiveAttempt): string[] {
  const budget = taskWorldLiveBudgetExhausted(live.model_completion)
  if (budget !== null) return [taskWorldLiveBudgetGuidance(budget)]
  return taskWorldLiveWorkloadTimeoutReached(live.model_completion)
    ? [taskWorldLiveWorkloadTimeoutGuidance()]
    : []
}

function liveDimensions(live: TaskWorldLiveAttempt) {
  return {
    provider_contact: live.provider_contact,
    model_completion: live.model_completion,
    q5: live.q5,
    workspace_quota: live.workspace_quota,
    collection: live.collection,
    programs: live.programs,
    evidence: live.evidence,
  }
}

function detail(result: TaskWorldLiveRunResult) {
  return {
    ...(result.cause === undefined ? {} : { cause: result.cause }),
    ...(result.docker_code === undefined ? {} : { docker_code: result.docker_code }),
    ...(result.location === undefined ? {} : { location: result.location }),
    ...(result.reported_repo_digests === undefined
      ? {}
      : { reported_repo_digests: result.reported_repo_digests }),
  }
}

function evidenceText(live: TaskWorldLiveAttempt): string {
  switch (live.evidence) {
    case "live":
      return "The gateway and relay ran the request's own programs."
    case "test_profile_not_live_evidence":
      return "An internal test profile replaced the gateway or relay program: this attempt is not evidence of a live provider attempt."
    case "not_started":
      return "No gateway or relay program was checked."
    case "unknown":
      return "The live records could not be verified, so nothing about provider contact is known."
  }
}

/**
 * Refusals after which the same grant can run once its named prerequisite is fixed. Each is named
 * only for a presented grant the judgment covers (`claimable`) judged `not_consumed`,
 * which only the host records its claim is acquired in can show; anywhere else it is `unknown`.
 */
const GRANT_STAYS_USABLE: ReadonlySet<TaskWorldLiveRunPrerequisiteAction> = new Set([
  "fix_grant_file",
  "check_task",
  "run_on_policy_host",
  "fix_host_prerequisite",
  "reduce_task_files",
  "prepare_attempt_root",
  "configure_credential",
  "run_again",
])

function grantText(result: TaskWorldLiveRunResult): string {
  switch (result.grant_consumption) {
    case "unknown":
      // No record here can settle it, so this run's own refusal is all that is known.
      return result.grant_records === "not_here"
        ? "This run consumed nothing and contacted no provider. Whether the grant was already consumed is unknown here: only the host records of the account, host and host key it was sealed with can show that."
        : "Whether the grant was consumed is unknown: treat it as consumed and never count on it. Only the host records where the policy was sealed can show it unconsumed; never delete, replace or restore host authorization state (its key or records) to retry."
    case "consumed":
      return result.dispatch === "refused" &&
        result.refusal !== "claim_unrecorded_after_consumption"
        ? "This policy's one attempt is already consumed; this grant never authorizes another dispatch."
        : "The grant is consumed: this policy's one attempt can never be dispatched again, whatever happened above."
    case "not_consumed":
      // Only a grant that can claim this attempt was judged; any other file never was.
      if (result.presented_grant === "unread")
        return "No provider was contacted and this policy's attempt was not consumed; the grant file was not read."
      if (result.presented_grant !== "claimable")
        return "No provider was contacted and this policy's attempt was not consumed; the grant file holds no grant that can claim it."
      return result.refusal !== null &&
        GRANT_STAYS_USABLE.has(
          taskWorldLiveRunPrerequisiteAction(
            result.refusal,
            result.reported_repo_digests,
            result.cause,
          ),
        )
        ? "The grant was not consumed and no provider was contacted; it stays usable until it expires."
        : "The grant was not consumed and no provider was contacted."
  }
}

function refusalText(result: TaskWorldLiveRunResult): string {
  const task = `task ${displayTaskWorldTaskId(result.task_id)}`
  const cause = result.cause === undefined ? "" : ` (${printableText(result.cause)})`
  const host = `${HOST_CAUSE_TEXT[result.cause ?? ""] ?? "a host prerequisite failed"}${result.docker_code === undefined ? "" : ` (${printableText(result.docker_code)})`}`
  switch (result.refusal) {
    case "grant_file_invalid":
      return `Refused: the grant file cannot be used${cause}: ${INPUT_CAUSE_TEXT[result.cause ?? ""] ?? "fix it"}. Pass the absolute path of the mode-0600 file goppi task grant created, unchanged.`
    case "grant_invalid":
      return `Refused: the grant file does not hold a sealed grant for the live policy of ${task}. Pass the file goppi task grant created for it, unchanged.`
    case "task_not_found":
      return `Refused: ${task} was not found. Run goppi task list.`
    case "policy_missing":
      return `Refused: ${task} has no live policy. Run goppi task policy first.`
    case "policy_model_retired":
      return `Refused: the stored live policy of ${task} uses a retired provider; this run claimed, probed and started nothing.`
    case "task_not_ready":
      return `Refused: ${task} is not ready (workspace, file review or calibration). Run goppi task check.`
    case "grant_not_yet_valid":
      return "Refused: the grant is not valid yet."
    case "grant_expired":
      return "Refused: the grant has expired."
    case "grant_conflict":
      return `Refused: the policy attempt of ${task} already has another grant or claim.`
    case "grant_already_claimed":
      return `Refused: this grant was already claimed for ${task}; a grant authorizes at most one dispatch.`
    case "attempt_conflict":
      return `Refused: the policy attempt of ${task} already has Docker attempt state or an attempt copy.`
    case "candidate_identity_unsupported":
      return "Refused: this account has the dedicated candidate UID 61000. Run Goppi under another account."
    case "host_binding_mismatch":
      return `Refused: the live policy and grant of ${task} are bound to another account, host, Docker daemon or host key than this run observed.`
    case "host_unsupported":
      return `Refused: this host cannot run a live attempt: ${host}.`
    case "authorization_state_unknown":
      // Nothing was judged, so neither the inspection advice nor the chmod line applies.
      return result.cause === "publication_unsettled"
        ? `Refused: Goppi could not confirm this account's host authorization state${result.location === undefined ? "" : ` at ~/${printableText(result.location)}`} within its wait limit (about 10 seconds), so it judged nothing${cause}. This does not show that another run took place or that anything there is damaged. Run the same command again only once this account's host records show the grant unused; see "Task Pi foreign-host recovery limit" in docs/OPERATIONS_RUNBOOK.md for what to check and preserve.`
        : hostAuthorizationStateText(result.cause, result.location)
    case "workspace_roster_refused":
      return `Refused: the files of ${task} cannot seed the live workspace${cause}.`
    case "attempt_root_invalid":
      return "Refused: --workspace-root must be an existing directory you own with mode 0700, given by its real path, apart from the evidence project, source repository and task workspace."
    case "credential_missing":
      return "Refused: no provider credential is configured."
    case "credential_invalid":
      return "Refused: the configured provider credential is malformed or too short to scan for leaks."
    case "docker_unavailable":
      return "Refused: the Docker executable could not be resolved or did not answer."
    case "pi_image_unavailable":
    case "gateway_image_unavailable":
      return `Refused: the policy's pinned ${result.refusal === "pi_image_unavailable" ? "Pi" : "gateway"} image is not present locally; nothing is pulled.`
    case "pi_image_mismatch":
    case "gateway_image_mismatch":
      return result.reported_repo_digests === undefined
        ? `Refused: the local ${result.refusal === "pi_image_mismatch" ? "Pi" : "gateway"} image does not match the digest the policy pins.`
        : `Refused: Docker does not list the policy's pinned ${result.refusal === "pi_image_mismatch" ? "Pi" : "gateway"} reference for its image; it lists the same digest as ${result.reported_repo_digests.map(printableText).join(", ")}. A sealed policy cannot change: pin that form in the policy file of a new task.`
    case "pi_version_mismatch":
    case "pi_version_unobserved":
    case "pi_version_probe_exhausted":
    case "pi_version_unavailable":
      return `Refused: the pinned Pi image's version could not be confirmed (${result.refusal}).`
    case "interrupted":
      return "Interrupted before the grant was claimed; nothing was consumed or dispatched."
    case "execution_evidence_invalid":
      return `Refused: the stored live records of ${task} could not be verified.`
    case "claim_unrecorded_after_consumption":
      return `Refused after the claim: this account's host records consumed the grant, but the project claim was not recorded${cause}.`
    case "claim_outcome_unknown":
      return `The claim did not finish${cause}: its host records may exist, so the grant is treated as consumed.`
    case "attempt_inputs_unavailable":
      return `Refused after the claim: the private attempt copy or its request could not be prepared${cause}. No pod was created and no provider was contacted.`
    case null:
      return `Task ${displayTaskWorldTaskId(result.task_id)}: no refusal.`
  }
}

/** The sentence of a prerequisite action, which only a run that consumed nothing names. */
function nextText(
  next: TaskWorldLiveRunPrerequisiteAction,
  taskId: string,
  credentialEnvName?: string,
): string {
  const sentence = ((): string => {
    switch (next) {
      case "configure_credential": {
        const envLabel =
          credentialEnvName === undefined
            ? "the policy's declared credential environment variable"
            : credentialEnvName
        return `Set ${envLabel} in the environment of goppi task run, or in the evidence project's protected .env file (mode 0600), then run the same command again. No option takes the key.`
      }
      case "fix_host_prerequisite":
        return "Fix the named host prerequisite, then run the same command again."
      case "fix_grant_file":
        return "Pass the unchanged grant file goppi task grant created, then run again."
      case "seal_new_grant":
        return `Seal a new grant with goppi task grant --project <evidence-directory> --task ${taskId} --authorization-file <absolute-0600-json> --grant-out <new-file-in-a-0700-directory>, then run with it.`
      case "prepare_policy":
        return "Run goppi task policy for this task first."
      case "check_task":
        return "Run goppi task check and fix what it names."
      case "list_tasks":
        return "Run goppi task list."
      case "create_new_task":
        return "A new attempt needs a new task."
      case "use_another_account":
        return "Run Goppi under another account."
      case "run_on_policy_host":
        return "Run it under the account, host, Docker daemon and host key the policy was sealed with."
      case "inspect_host_state":
        return "Inspect this account's host authorization state; Goppi never repairs it."
      case "reduce_task_files":
        return "Create a task with fewer or smaller files."
      case "prepare_attempt_root":
        return "Run mkdir -m 700 on a new directory apart from the project, source and task workspace, and pass the path pwd -P prints for it."
      case "run_again":
        return "Run the same command again."
      case "preserve_evidence":
        return "Preserve the project evidence and this account's host state for diagnosis."
    }
  })()
  return `Next: ${next}. ${sentence}`
}

/** A failure no refusal names; whether the grant was consumed is then unknown. */
export function taskWorldLiveRunFailureReport(taskId: string): TaskWorldLiveRunReport {
  return {
    status: 3,
    stream: "stderr",
    json: guidedCliError({
      error: {
        code: "task_run_failed",
        task_id: taskId,
        ...consumptionFields("unknown"),
        next_action: "preserve_evidence",
      },
    }),
    text: `Could not run the live attempt of task ${displayTaskWorldTaskId(taskId)}: task_run_failed. Whether the grant was consumed is unknown; treat it as consumed and preserve the project evidence.`,
  }
}

/**
 * One `goppi task recover` of a live attempt: always on standard output, 0 once the attempt is
 * recorded (as for a fixture attempt's recovery), 3 otherwise, with the same dimensions and the
 * task view's one next action.
 */
export function taskWorldLiveRecoveryReport(
  result: TaskWorldLiveRecoveryResult,
  view: TaskWorldLiveViewStep | null,
): TaskWorldLiveRunReport {
  const { attempt } = result
  const next = view?.next_action ?? "preserve_evidence"
  const live = attempt.live
  const task = `Task ${displayTaskWorldTaskId(result.task_id)}: live attempt ${result.attempt_id ?? "none"}`
  const outcome = (() => {
    switch (result.refusal) {
      case "execution_evidence_invalid":
        return `${task}: its live records could not be verified, so nothing was recovered.`
      case "attempt_not_journaled":
        return `${task} has no Docker journal (${attempt.gate}); nothing was recovered or started.`
      case "attempt_owner_alive":
        return `${task} is unfinished and a process with its owner PID recorded on this host still exists, so nothing was stopped.`
      case "attempt_owner_other_host":
        return `${task} is unfinished and its owner was recorded on another host, so nothing was stopped here. Recover it on that host.`
      case null:
        if (result.recovery === "refused") {
          const reason =
            result.executor_detail === "GATEWAY_NOT_OWNED"
              ? "A container with the reserved gateway name did not match the attempt's ownership. Goppi left it untouched."
              : "Goppi could not confirm whether a gateway container holding the API key remains."
          return `${task}: cleanup ${attempt.cleanup}${executorAnswerText(result)}. ${reason}`
        }
        return `${task} ${result.recovery === "recovered" ? "recovered" : "was already recorded"}: gate ${attempt.gate}; outcome ${attempt.outcome ?? "none"}; cleanup ${attempt.cleanup}${executorAnswerText(result)}.`
    }
  })()
  return {
    status: result.recovery !== "refused" && attempt.gate === "attempt_recorded" ? 0 : 3,
    stream: "stdout",
    json: printableJson({
      state: result.recovery,
      task_id: result.task_id,
      attempt_id: result.attempt_id,
      refusal: result.refusal,
      ...consumptionFields(result.grant_consumption),
      ...liveDimensions(live),
      attempt: {
        gate: attempt.gate,
        outcome: attempt.outcome,
        exit_code: attempt.exit_code,
        cleanup: attempt.cleanup,
        binding_check: attempt.binding_check,
        executor_code: result.executor_code,
        ...executorDetailField(result),
      },
      next_action: next,
    }),
    text: [
      outcome,
      `Provider contact: ${taskWorldLiveProviderContactLabel(live.provider_contact)}. Model completion: ${taskWorldLiveModelCompletionLabel(live.model_completion)}. Q5 scan: ${live.q5.state}. Workspace quota: ${live.workspace_quota.state}. Collection: ${live.collection.state}.`,
      ...taskWorldLiveProviderErrorLines(live),
      ...liveLimitGuidance(live),
      "Recovery never restarts Pi, the gateway or the relay, never contacts a provider and never makes the grant usable again; an exchange forwarded without a known answer stays contact_unknown_after_forward.",
      view === null ? `Next: ${next}.` : `Next: ${next}. ${view.sentence}`,
    ].join("\n"),
  }
}
