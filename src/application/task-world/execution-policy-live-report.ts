import { taskWorldDeclaredReportedCost } from "../../contracts/task-world-execution-v2.js"
import { printableText, shellSingleQuote } from "../../project/display-text.js"
import { TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES } from "../../runtime/task-world-pi-gateway-source.js"
import { guidedCliError } from "../cli-error.js"
import {
  type TaskWorldLiveGrantResult,
  type TaskWorldLiveHostCapability,
  type TaskWorldLivePolicyResult,
  type TaskWorldLiveViewStep,
  taskWorldLiveNextAction,
} from "./execution-policy-live.js"
import { displayTaskWorldTaskId } from "./task-service.js"

/**
 * One live policy or grant result as every host prints it: the exit status, the JSON (a result
 * object, or `goppi.cli_error.v2` for a refusal) and the text --human prints. Both carry the same facts and
 * the one next action of `taskWorldLiveNextAction`.
 */
export type TaskWorldLiveReport = Readonly<{ status: 0 | 3; json: string; text: string }>

type Refused =
  | Extract<TaskWorldLivePolicyResult, { state: "refused" }>
  | Extract<TaskWorldLiveGrantResult, { state: "refused" }>

export function taskWorldLivePolicyReport(
  result: TaskWorldLivePolicyResult,
  taskId: string,
  /** The task view's step read after a retired model's refusal, which that refusal names. */
  view: TaskWorldLiveViewStep | null,
): TaskWorldLiveReport {
  if (result.state === "refused") return refusalReport(result, taskId, view)
  const { policy } = result
  const limits = {
    max_gateway_requests: policy.max_gateway_requests,
    max_gateway_request_bytes: policy.max_gateway_request_bytes,
    max_output_tokens: policy.max_output_tokens,
    workload_timeout_ms: policy.workload_timeout_ms,
    exchange_budget_bytes: TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
    workspace: policy.workspace_limits,
  }
  const binding = policy.host_binding
  return {
    status: 0,
    json: JSON.stringify({
      state: result.state,
      publication: result.publication,
      attempt: result.attempt,
      task_id: policy.task_id,
      attempt_id: policy.attempt_id,
      policy_digest: policy.content_digest,
      provider: policy.provider,
      model: policy.model,
      endpoint: policy.endpoint,
      egress_authority: policy.egress_authority,
      credential_env: policy.gateway_credential_name,
      limits,
      declared_reported_cost: taskWorldDeclaredReportedCost(policy.max_reported_cost_usd),
      host_binding: binding,
      host_capability: result.host_capability,
      next_action: taskWorldLiveNextAction(result, null),
      policy,
    }),
    text: [
      `Live policy ${result.publication === "created" ? "recorded" : "already recorded"} for task ${displayTaskWorldTaskId(policy.task_id)}.`,
      `Policy digest: ${policy.content_digest}`,
      `Attempt: ${policy.attempt_id} (one fresh Pi attempt, provider ${policy.provider}, model ${policy.model} at ${policy.endpoint}, credential env ${policy.gateway_credential_name})`,
      `Limits: ${limits.max_gateway_requests} gateway requests of at most ${limits.max_gateway_request_bytes} bytes, each asking for at most ${limits.max_output_tokens} output tokens, and a ${limits.workload_timeout_ms} ms workload; every request and response together stay within this build's fixed exchange budget of ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES} bytes.`,
      `Workspace: initial ${limits.workspace.initial_bytes} bytes and ${limits.workspace.initial_entries} entries, runtime ${limits.workspace.runtime_bytes} bytes and ${limits.workspace.runtime_entries} entries.`,
      declaredReportedCostText(policy.max_reported_cost_usd),
      `Bound to operator UID ${binding.operator_uid} on host ${printableText(binding.host_identity)}, Docker context ${printableText(binding.docker_context_name)}, engine ${printableText(binding.docker_engine_id)}.`,
      `Host capability check: ${capabilityText(result.host_capability)}`,
      "No provider was contacted and no credential was read. Run without --human to print the full sealed policy and inspect it.",
      preparedAttemptText(result.attempt, policy.task_id),
    ].join("\n"),
  }
}

/** What a recorded policy's one attempt already holds, and the step it leaves. */
function preparedAttemptText(
  attempt: Extract<TaskWorldLivePolicyResult, { state: "recorded" }>["attempt"],
  taskId: string,
): string {
  switch (attempt) {
    case "claimed":
      return `This policy's one attempt was already claimed, so it is consumed. Read goppi task result --project <evidence-directory> --task ${taskId}; a new attempt needs a new task.`
    case "grant_consumed_claim_unrecorded":
      return "This account's host authorization records already consumed this policy's one attempt, though the project holds no claim, so no grant can run it. Treat the earlier grant as consumed, preserve the project and the host state, and create a new task only after diagnosis."
    case "unknown":
      return "The project's live records or this account's host authorization records for this policy's attempt cannot be verified, so no grant can be sealed or run from them now. Preserve the project and the host state for diagnosis; Goppi never repairs either."
    case "grant_recorded":
      return "A grant for this policy is already recorded in the project without its claim. Inspect the policy and that grant before anything else."
    case "available":
      return `Next: write a mode-0600 authorization file (schema goppi.task_world_execution_authorization_input.v1) and run goppi task grant --project <evidence-directory> --task ${taskId} --authorization-file <absolute-0600-json> --grant-out <new-file-in-a-0700-directory>, for example after mkdir -m 700 ~/goppi-authorizations.`
  }
}

/** The declaration's one sentence; `limits` and the Limits line hold only what is enforced. */
function declaredReportedCostText(max: number): string {
  return `Declared reported cost: ${max} USD. It is a declaration, not a limit: the live attempt does not measure reported cost or stop on it, and reported cost is not a provider billing cap.`
}

export function taskWorldLiveGrantReport(
  result: TaskWorldLiveGrantResult,
  taskId: string,
  /** The task view's step read after a retired model's refusal, which that refusal names. */
  view: TaskWorldLiveViewStep | null,
): TaskWorldLiveReport {
  if (result.state === "refused") return refusalReport(result, taskId, view)
  const { grant, policy } = result
  const path = printableText(result.grant_path)
  return {
    status: 0,
    json: JSON.stringify({
      state: result.state,
      task_id: grant.task_id,
      attempt_id: grant.attempt_id,
      grant_path: result.grant_path,
      grant_digest: grant.content_digest,
      authorization_id: grant.authorization_id,
      authorized_by: grant.authorized_by,
      authorized_at: grant.authorized_at,
      expires_at: grant.expires_at,
      max_gateway_requests: grant.max_gateway_requests,
      declared_reported_cost: taskWorldDeclaredReportedCost(grant.max_reported_cost_usd),
      provenance: grant.provenance,
      policy_digest: policy.content_digest,
      host_binding: grant.host_binding,
      next_action: taskWorldLiveNextAction(result, null),
    }),
    text: [
      `Grant declaration recorded for task ${displayTaskWorldTaskId(grant.task_id)}: ${path} (mode 0600).`,
      `Grant digest: ${grant.content_digest}`,
      `Authorization: ${grant.authorization_id} by ${printableText(grant.authorized_by)}, valid ${grant.authorized_at} to ${grant.expires_at}.`,
      `Bound policy: ${policy.content_digest}, attempt ${policy.attempt_id}, ${grant.max_gateway_requests} gateway requests.`,
      declaredReportedCostText(grant.max_reported_cost_usd),
      "This is your own declaration, not independent approval; nothing was consumed or dispatched, and the grant is bound to this account, host and Docker daemon.",
      `Next: inspect the policy and the grant file, then run goppi task run --project <evidence-directory> --task ${grant.task_id} --workspace-root <private-0700-directory> --grant-file ${path}. Keep the grant file unchanged; it authorizes at most one dispatch.`,
    ].join("\n"),
  }
}

/** A failure no refusal names: the evidence is preserved for diagnosis. */
export function taskWorldLiveFailureReport(
  action: "policy" | "grant",
  taskId: string,
): TaskWorldLiveReport {
  const code = action === "policy" ? "task_policy_failed" : "task_grant_failed"
  return {
    status: 3,
    json: guidedCliError({ error: { code, task_id: taskId, next_action: "preserve_evidence" } }),
    text: `Could not ${action === "policy" ? "prepare the live policy" : "seal the grant"} for task ${displayTaskWorldTaskId(taskId)}: ${code}. Preserve the project evidence.`,
  }
}

function refusalReport(
  result: Refused,
  taskId: string,
  view: TaskWorldLiveViewStep | null,
): TaskWorldLiveReport {
  const { state: _state, refusal, ...detail } = result
  return {
    status: 3,
    json: guidedCliError({
      error: {
        code: refusal,
        task_id: taskId,
        ...detail,
        next_action: taskWorldLiveNextAction(result, view),
      },
    }),
    text: refusalText(result, taskId, view),
  }
}

function capabilityText(capability: TaskWorldLiveHostCapability): string {
  if (capability.state === "not_checked") return "not run."
  if (capability.state === "interrupted")
    return `interrupted after ${capability.duration_ms ?? 0} ms; its probe resources were ${capability.cleanup === "unconfirmed" ? "not confirmed removed" : "removed"}.${resourcesText(capability)}`
  return `${capability.state} in ${capability.duration_ms ?? 0} ms.${resourcesText(capability)}`
}

function resourcesText(capability: TaskWorldLiveHostCapability): string {
  return capability.resources === undefined
    ? ""
    : ` Their removal was not confirmed: remove Docker container ${capability.resources.holder} and volume ${capability.resources.volume} yourself.`
}

/** Each private input file condition, as the file owner names it, with its fix. */
export const INPUT_CAUSE_TEXT: Readonly<Record<string, string>> = {
  path_not_absolute: "pass an absolute path without . or .. segments",
  missing: "the file does not exist",
  link: "the path is a symbolic link; pass the file itself",
  not_regular: "it is not a regular file",
  hardlinked: "the file has another hard link; copy it to a new file",
  not_owner: "the file must be owned by you",
  mode_not_private: "run chmod 600 on it",
  empty: "the file is empty",
  too_large: "the file is larger than the command reads",
  changed: "the file changed while it was read; run the command again",
  not_utf8: "the file is not UTF-8 text",
  json_invalid: "the file is not valid JSON",
  unreadable: "the file could not be read",
  schema_invalid: "its fields do not match the schema",
  input_types_unsupported:
    "goppi task sends only text to the model and does not use input_types; remove it, and give the task no image that the model must see",
  provider_unsupported: "provider must be openai_compatible",
  endpoint_invalid: "endpoint must be a canonical HTTPS base URL on a public DNS hostname",
  model_invalid: "model must be a non-empty safe model identifier",
  credential_env_invalid:
    "credential_env must be a valid non-reserved uppercase environment variable name",
  allowed_new_path_selected: "an allowed new path is already a selected file",
  allowed_new_path_duplicate: "an allowed new path is listed twice",
}

/** Each grant path condition with a fix the operator can run as written. */
const GRANT_PATH_TEXT: Readonly<Record<string, string>> = {
  path_not_absolute: "pass an absolute path without . or .. segments",
  parent_missing:
    'its directory does not exist: run mkdir -m 700 ~/goppi-authorizations and pass --grant-out "$HOME/goppi-authorizations/<task-id>-grant.json"',
  path_not_canonical:
    "a directory on the path is a symbolic link (on macOS /tmp is /private/tmp): pass the path pwd -P prints for that directory",
  directory_not_private:
    'its directory must be yours with mode 0700: run mkdir -m 700 ~/goppi-authorizations and pass a new file there such as "$HOME/goppi-authorizations/<task-id>-grant.json"',
  path_overlaps_task_evidence:
    "it is inside, or a directory that contains, the evidence project, source repository or task workspace: keep the grant apart from them, for example in ~/goppi-authorizations",
  target_is_link: "a symbolic link stands at that path: choose a new file name",
  target_is_directory: "a directory stands at that path: choose a new file name",
  file_exists:
    "a file already stands at that path; Goppi never replaces it: choose a new file name",
  not_created:
    "the file could not be created there: use a new file in a directory you own with mode 0700",
}

const AUTHORIZATION_CAUSE_TEXT: Readonly<Record<string, string>> = {
  max_gateway_requests_not_policy: "max_gateway_requests must equal the policy's",
  max_reported_cost_above_policy: "max_reported_cost_usd must not exceed the policy's",
  expired: "expires_at has passed",
  lifetime_over_24_hours: "expires_at must be within 24 hours",
}

export const HOST_CAUSE_TEXT: Readonly<Record<string, string>> = {
  platform_unsupported: "this platform or account has no supported host state (macOS or Linux)",
  docker_unavailable:
    "the Docker CLI could not report its context and engine; start Docker or pass --docker",
  engine_api_refused:
    "the Docker Engine API of the active context is refused; it must be a local unix:// socket owned by root or you, at API 1.44 or later",
  engine_api_unavailable: "the Docker Engine API of the active context did not answer usably",
  workspace_volume_unavailable:
    "Docker could not create the tmpfs workspace volume with the exact live mount options",
  workspace_holder_unavailable: "the workspace holder did not start on the pinned gateway image",
  workspace_mount_mismatch: "the workspace volume did not read back as the live mount",
  docker_daemon_changed: "the Docker daemon changed during the check",
}

/**
 * Why this account's host authorization state was refused, at its account-home-relative location,
 * and for `host_state_unsafe` the chmod for the usual case: a ~/.local or ~/.local/state that
 * umask 002 left group-writable. The command is a line of its own, last in the output, so a copy of
 * that line runs nothing else; `beforeCommand` is text that belongs to the refusal sentence. Unlike
 * `goppi setup codex`, this store accepts no group write, even for the account's own group.
 */
export function hostAuthorizationStateText(
  cause: string | undefined,
  location: string | undefined,
  beforeCommand = "",
): string {
  const refused = `Refused: this account's host authorization state cannot be trusted${cause === undefined ? "" : ` (${printableText(cause)})`}${location === undefined ? "" : ` at ~/${printableText(location)}`}.`
  const unchanged = "Goppi never repairs or replaces it."
  if (cause !== "host_state_unsafe" || location === undefined)
    return `${refused} Inspect it; ${unchanged}${beforeCommand}`
  return `${refused} Each directory from your home to the authorizations directory must be a real directory you own that neither its group nor other users can write, and the authorizations directory and its key/ and records/ directories must be mode 0700. ${unchanged}${beforeCommand} The store is under your account's home directory from the password database, so run this as yourself with HOME unchanged (not under sudo -E). If this directory is group- or other-writable, run:\nchmod go-w ~/${shellSingleQuote(location)}`
}

function imageField(refusal: `${"pi" | "gateway"}_image_${"unavailable" | "mismatch"}`): string {
  return refusal.startsWith("pi_") ? "pi_image_repo_digest" : "gateway_image_repo_digest"
}

function refusalText(result: Refused, taskId: string, view: TaskWorldLiveViewStep | null): string {
  const task = `task ${displayTaskWorldTaskId(taskId)}`
  const cause = result.cause === undefined ? "" : ` (${result.cause})`
  const capability =
    "host_capability" in result && result.host_capability.state !== "not_checked"
      ? ` Host capability check: ${capabilityText(result.host_capability)}`
      : ""
  const text = ((): string => {
    switch (result.refusal) {
      case "task_not_found":
        return `Task ${displayTaskWorldTaskId(taskId)} was not found. Run goppi task list.`
      case "task_not_ready":
        return `Refused: ${task} is not ready (workspace, file review or calibration). Run goppi task check.`
      case "acceptance_not_ready":
        return `Refused: ${task} has no sealed acceptance test whose controls matched locally. See goppi task test --help.`
      case "policy_input_invalid":
        return `Refused: the policy file cannot be used${cause}: ${INPUT_CAUSE_TEXT[result.cause ?? ""] ?? "fix it"}. Use an absolute regular file owned by you with mode 0600 and schema goppi.task_world_execution_policy_input.v2.`
      case "authorization_input_invalid":
        return `Refused: the authorization file cannot be used${cause}: ${INPUT_CAUSE_TEXT[result.cause ?? ""] ?? AUTHORIZATION_CAUSE_TEXT[result.cause ?? ""] ?? "fix it"}. Use an absolute regular file owned by you with mode 0600 and schema goppi.task_world_execution_authorization_input.v1, the policy's request limit, a declared reported cost no higher than the policy's and an expiry within 24 hours.`
      case "policy_conflict":
        return `Refused: ${task} already reserved its one attempt or external submission under another policy. Create a new task for a different policy.`
      case "execution_evidence_invalid":
        return `Refused: the stored live records of ${task} could not be verified. Preserve the project directory for diagnosis.`
      case "workspace_roster_refused":
        return `Refused: the files of ${task} cannot seed the live workspace${cause}; it holds at most 64 MiB in 4 KiB pages and 5,000 entries including directories. Create a task with fewer or smaller files.`
      case "candidate_identity_unsupported":
        return "Refused: this account has the dedicated candidate UID 61000. Run Goppi under another account."
      case "host_unsupported":
        return `Refused: this host cannot run a live attempt: ${HOST_CAUSE_TEXT[result.cause ?? ""] ?? "unsupported"}${result.docker_code === undefined ? "" : ` (${result.docker_code})`}. Fix it and run the command again; nothing was sealed.`
      case "pi_image_unavailable":
      case "gateway_image_unavailable":
        return `Refused: the ${imageField(result.refusal)} of the policy file names no image present locally; nothing is pulled and nothing was sealed. Make the image present under that exact repo@sha256 reference, then run goppi task policy again.`
      case "pi_image_mismatch":
      case "gateway_image_mismatch":
        return `Refused: Docker does not list the ${imageField(result.refusal)} of the policy file for its image, so task run could never start it; nothing was sealed. ${
          result.reported_repo_digests === undefined
            ? "Docker lists no repo@sha256 reference for this image, as for a locally built one: pin an image pulled from a registry by the reference docker image inspect lists under RepoDigests"
            : `Docker lists this image as ${result.reported_repo_digests.map(printableText).join(", ")}; put one of them in the policy file`
        } and run goppi task policy again.`
      case "authorization_state_unknown":
        // Nothing was judged, so neither the inspection advice nor the chmod line applies.
        return result.cause === "publication_unsettled"
          ? `Refused: Goppi could not confirm this account's host authorization state${result.location === undefined ? "" : ` at ~/${printableText(result.location)}`} within its wait limit (about 10 seconds), so it judged nothing${cause}. This does not show that another command took place or that anything there is damaged. Run the same command again.${capability}`
          : hostAuthorizationStateText(result.cause, result.location, capability)
      case "interrupted":
        return "Interrupted before the policy was sealed; nothing was recorded. Run goppi task policy again."
      case "policy_missing":
        return `Refused: ${task} has no live policy. Run goppi task policy first.`
      case "policy_model_retired":
        return `Refused: the stored live policy of ${task} uses a retired provider. No new attempt or grant starts. ${view === null ? "Preserve the project evidence." : `Next: ${view.next_action}. ${view.sentence}`}`
      case "host_binding_mismatch":
        return "host_capability" in result
          ? `Refused: the live policy of ${task} was prepared under another account, host, Docker daemon or host key. Run goppi task policy again only there; a different policy needs a new task.`
          : `Refused: the live policy of ${task} is bound to another account or host, or its MAC does not verify under this account's host key. Seal the grant where the policy was prepared.`
      case "grant_conflict":
      case "grant_already_claimed":
        return `Refused: the policy attempt of ${task} already has another grant or a claim, so a new grant could never run. Create a new task.`
      case "policy_attempt_consumed":
        return `Refused: this account's host authorization records already consumed the policy attempt of ${task}, though the project holds no claim, so a new grant could never run. Treat the earlier grant as consumed, preserve the project and the host state, and create a new task only after diagnosis.`
      case "grant_out_exists":
      case "grant_out_invalid":
        return `Refused: the grant file cannot be created at --grant-out${cause}: ${GRANT_PATH_TEXT[result.cause ?? ""] ?? GRANT_PATH_TEXT["not_created"]}.`
    }
  })()
  // The host state refusal places the capability sentence before its command line.
  return result.refusal === "authorization_state_unknown" ? text : `${text}${capability}`
}
