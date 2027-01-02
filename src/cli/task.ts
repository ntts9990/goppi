import { randomBytes } from "node:crypto"
import { z } from "zod"
import { agentResultText } from "../application/agent-result.js"
import { callAgentToolForCli } from "../application/agent-surface/tools.js"
import {
  evaluateTaskWorldAttemptForHosts,
  readTaskWorldTaskPrivateResultForHosts,
  readTaskWorldTaskResultForHosts,
  recoverTaskWorldAttemptForHosts,
  TASK_WORLD_CLAIM_SETTLE_MS,
} from "../application/assembly/task-world.js"
import { guidedCliError } from "../application/command-presentation.js"
import { TaskWorldCandidateScopeError } from "../application/task-world/candidate-scope.js"
import { TaskWorldDraftError } from "../application/task-world/draft.js"
import {
  createTaskWorldTask,
  describeTaskWorldAttemptLimits,
  describeTaskWorldTaskList,
  describeTaskWorldTaskListFailure,
  describeTaskWorldTaskLookupFailure,
  describeTaskWorldTaskView,
  displayTaskWorldTaskId,
  hasTaskWorldTask,
  listTaskWorldTasks,
  readTaskWorldFileManifest,
  readTaskWorldTask,
  recordTaskWorldFileReview,
  resumeTaskWorldTask,
  TaskWorldTaskError,
} from "../application/task-world/task-service.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  type TaskWorldPiAttemptResult,
} from "../contracts/task-world-execution.js"
import { TaskWorldTaskIdSchema, type TaskWorldTaskView } from "../contracts/task-world-task.js"
import { printableText } from "../project/display-text.js"
import { readPrivateJsonInput } from "./private-json-input.js"
import { runHoldingTerminalSignals, type TaskSignalSource } from "./signal-cancellation.js"
import { compactTaskOutput } from "./task-compact-output.js"
import {
  runTaskGrantCli,
  runTaskPolicyCli,
  runTaskRunCli,
  type TaskWorldLiveHostDependencies,
} from "./task-live.js"
import { runTaskSubmitCli } from "./task-submit.js"
import { runTaskTestCli } from "./task-test.js"
import type { WorldCliContext } from "./world.js"
import {
  draftRequestFromOptions,
  SOURCE_ROOT_HELP,
  SOURCE_ROOT_USAGE,
  takeSourceRootOptions,
} from "./world-draft-options.js"

/**
 * A task command's terminal. `signalSource` replaces the process signals in tests, and `live`
 * replaces the account's host authorization store and the Docker host probe of task policy and
 * task grant, so tests never touch this account's host state.
 */
export type TaskCliContext = WorldCliContext &
  Readonly<{
    signalSource?: TaskSignalSource
    live?: TaskWorldLiveHostDependencies
    fullText?: (text: string) => void
    failureReason?: (reason: string) => void
    providerError?: (error: string) => void
    signalNotice?: (text: string) => void
  }>

const USAGE = [
  `Usage: goppi task create [--repo <source-repo>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  "       --include <base-file-or-directory/> [--include <more>]... --scope-digest <sha256:digest>",
  "       --project <separate-evidence-directory> --workspace-root <separate-directory> [--task <opaque-id>] [--human]",
  "       goppi task show --project <evidence-directory> --task <id> [--human|--json-envelope [--paths-offset <n>]]",
  "       goppi task list --project <evidence-directory> [--limit <1-100>] [--cursor <task-id>] [--human|--json-envelope]",
  "       goppi task check --project <evidence-directory> --task <id> [--human|--json-envelope [--paths-offset <n>]]",
  "       goppi task files --project <evidence-directory> --task <id> [--human]",
  "       goppi task review --project <evidence-directory> --task <id> --manifest <sha256:digest>",
  "       --decision <acceptable|hold> --review-file <private-absolute-json-path> [--human]",
  "       goppi task resume --project <evidence-directory> --task <id> [--human]",
  "       goppi task policy --project <evidence-directory> --task <id> --policy-file <private-absolute-json-path> [--docker <executable>] [--human]",
  "       goppi task grant --project <evidence-directory> --task <id> --authorization-file <private-absolute-json-path> --grant-out <new-absolute-json-path> [--human]",
  "       goppi task run --project <evidence-directory> --task <id> --workspace-root <private-0700-directory> --grant-file <private-absolute-grant-path> [--docker <executable>] [--human]",
  "       goppi task submit --project <evidence-directory> --task <id> --test <test-id> --workspace <edited-directory>",
  "       [--allowed-new-path <relative-path>]... [--producer-label <label>] [--human]",
  "       goppi task recover --project <evidence-directory> --task <id> [--docker <executable>] [--human]",
  "       goppi task recover --project <evidence-directory> --task <id> [--docker <executable>] [--human]",
  "       goppi task evaluate --project <evidence-directory> --task <id> --workspace-root <evaluator-only-directory> [--docker <executable>] [--human]",
  "       goppi task result --project <evidence-directory> --task <id> [--private|--human|--json-envelope [--paths-offset <n>]]",
  "       goppi task test --help    Author, review, and seal a private acceptance test before calibration",
  "",
  "Create records a task ID before making a selected base workspace. Show reads its stored state; check also inspects current workspace bytes and Git history.",
  "The source repository, evidence project and workspace-root directories must already exist and be separate. A task workspace is created below workspace-root.",
  "Check remains blocked until file review, independent acceptance and an execution policy or external submission are separately completed. Show and check also report the execution gate: policy, the one-use grant claim, the policy's single Docker attempt, or the sealed external submission; under another account, host or host key than a live policy's, an attempt the project has not claimed is decided_on_policy_host unless its recorded grant has expired. Task run starts the optional live Pi attempt; task submit seals a locally prepared external patch without a model key; task evaluate starts the sealed acceptance test.",
  "Recover finishes an attempt whose owner stopped: it stops its containers, records the outcome, collects the gateway ledger (for a live attempt also the relay, and the workspace when this process started its holder) and cleans up. It never restarts Pi, the gateway or the relay and calls no provider; an outcome after a start stays unknown, and a live exchange forwarded without a known answer stays contact_unknown_after_forward. It refuses while a process with the recorded owner PID exists on this host or when the owner was recorded on another host. Exit 0 means the attempt is recorded.",
  "Policy prepares the task's one live attempt against an explicitly declared provider. It reads a mode-0600 JSON file with schema goppi.task_world_execution_policy_input.v2: test_id, pi_image_repo_digest, gateway_image_repo_digest (the relay and workspace holder use it too; nothing is pulled), provider (openai_compatible), endpoint (a canonical HTTPS base URL), model (the provider's model identifier you select), credential_env (the uppercase environment variable name that holds the key at run time; no default and no built-in key name), allowed_new_paths, the limits the attempt enforces (max_gateway_requests, max_gateway_request_bytes, max_output_tokens as the most any one request may ask for, and workload_timeout_ms) and max_reported_cost_usd, a declaration rather than a limit: the live attempt does not measure reported cost or stop on it, and reported cost is not a provider billing cap. It refuses a task that is not ready or already reserved its attempt under a fixture or another live policy or an external submission, files that do not fit the live workspace (64 MiB in 4 KiB pages and 5,000 entries including directories), the candidate UID 61000 as operator, and a host that fails its no-provider capability check: the Docker context's local Engine API socket, API version and engine ID, then both pinned images, refused before anything is made when one is not present locally or Docker does not list it under exactly that repo@sha256 reference, then a tmpfs workspace volume made, measured and removed. It computes every digest itself, binds your UID, host and Docker daemon under your account's host key, and contacts no provider. Running it again with the same file on the same account, host and daemon answers the recorded policy (publication existing) and what its one attempt already holds. Exit 0 means the policy is recorded, 3 a refusal, and 130 or 143 that Ctrl-C or SIGTERM arrived.",
  "Grant reads a mode-0600 JSON file with schema goppi.task_world_execution_authorization_input.v1: operator_label, expires_at (within 24 hours), max_gateway_requests (the policy's), max_reported_cost_usd (a declaration at most the policy's, never measured), accepts_unverified_local_review true and reported_cost_is_not_provider_billing_cap true. It creates the sealed one-use grant as a new mode-0600 file at --grant-out and never replaces one. The --grant-out directory must already exist, be yours with mode 0700 and have no symbolic link on its path (on macOS /tmp is a link to /private/tmp), apart from (neither inside nor containing) the evidence project, source repository and task workspace: for example run mkdir -m 700 ~/goppi-authorizations and pass a new file in it. Exit 0 means your declaration is recorded, not independent approval, and 3 a refusal; nothing is consumed. No option takes a key or grant bytes.",
  `Run starts the task's one live attempt in the model the policy names, against the endpoint the policy declares, with the grant file task grant created. Before it claims anything it checks the grant and policy against this account, host and Docker daemon, the task's readiness, the --workspace-root directory (yours, mode 0700, apart from the project, source and task workspace), that the policy's declared credential environment variable is set in its environment or in the evidence project's mode-0600 .env file (never as an option), the no-provider host capability check, the pinned images and the Pi version; a refusal there consumes nothing and contacts no provider. Then it claims the grant in this account's host records and in the project, so the grant is consumed whatever follows. A run whose claim finds the grant or the policy's attempt taken since its own checks waits without printing up to ${TASK_WORLD_CLAIM_SETTLE_MS / 1_000} seconds for that run's attempt to show itself, then refuses as a run started then would be refused: usually grant_already_claimed, or grant_conflict for another grant. The winner copies the reviewed files into a private attempt copy and runs Pi as UID 61000 without a network against a gateway that alone holds the key and reaches only the policy's declared host:port through a CONNECT relay. With --human, it prints three lines, and a fourth line with the remedy for an error. Read the private record file for provider contact, model completion, credential scan, workspace quota, grant consumption and next action. grant_consumption is consumed, not_consumed, or unknown, which you must treat as consumed: never count on such a grant, and never delete, replace or restore host authorization state to retry. Exit 0 means a durable terminal record of a completed run with HTTP 2xx, a complete model turn and a clean credential scan was read; it never means acceptance or a billed amount. 3 is anything else; 130 or 143 means Ctrl-C or SIGTERM arrived and the attempt was settled first. A fixture-provider rehearsal exists only in the application API used by tests.`,
  "Submit seals a locally prepared external workspace patch without calling a model, reading any API key, using Docker, or consuming a grant. Give the edited directory with --workspace, the calibrated sealed test with --test, and every new path the patch adds with --allowed-new-path; modified or deleted files must already be among the task's selected files. It reuses the task's immutable base files, its current file review and the sealed calibrated acceptance test; it cannot change them. The patch is sealed as producer external_local_submission, attribution unattributed, producer authenticity operator_declared_unverified, and it never authorizes merge. The same workspace submitted again answers the recorded submission; a different one is refused (submission_conflict), as is a task that already has an execution policy. Exit 0 means the patch is sealed, not accepted: run goppi task evaluate to execute the acceptance test without a model or network.",
  "Evaluate seals a recorded attempt's patch (or reads the sealed external submission) and runs the sealed acceptance test once in local read-only Docker without network, a model, a provider or a grant. A live attempt's patch is its collected workspace's delta and needs a complete provider turn (HTTP 2xx, a complete model turn and a clean credential scan) and a workspace collected within quota. Pass an existing owner-only evaluator directory apart from the project, source, task workspace and Pi attempt copy; a resumed run needs the root it started with. A started run is final even if interrupted: its verdict is then unknown and it is never rerun. With --human, read the private record file for the full result. Exit 0 means the run is recorded, not accepted; an accept stays local and unverified and grants no merge.",
  "Result reads the task's view, attempt evidence, patch seal, acceptance verdict, limits and next action without Docker or writes, even after the source and workspaces are gone. Exit 0 means it was read. Result --private prints evaluator-only verified candidate output bytes as base64; it is local disclosure, not authentication, and cannot be combined with other output flags. Show and result print the same public text with --human. With --human, check prints three summary lines, and a fourth line with the remedy for an error, and saves the full text in a private record file; for a task that does not exist, it saves no record. With --json-envelope the agent result MCP goppi_get_task returns (goppi.agent_result.v1), its changed paths 100 to a page from --paths-offset; list does the same for goppi_list_tasks.",
  "Files lists the selected file paths and hashes for operator review; open every listed workspace file yourself. Review reads a mode-0600 JSON file with schema goppi.task_world_file_review_input.v1, reviewer_label and reason, then stores one immutable caller declaration for that manifest. Reviewer identity and content safety are not independently verified; review never authorizes candidate access.",
  "Resume verifies an intact workspace after an interrupted create, even if the source is gone. A partial or missing workspace is left intact for inspection.",
  "Create generates an opaque task ID. --task retries only an existing ID; list recovers IDs after interrupted output. Generated IDs do not encode the private reference fix.",
  "Start with goppi world select-files, inspect its operator-only output, and pass its content_digest as --scope-digest.",
  `Create only: ${SOURCE_ROOT_HELP}`,
  "",
].join("\n")
const OPTIONS = new Set([
  "--repo",
  "--fix",
  "--problem",
  "--action",
  "--expected",
  "--include",
  "--scope-digest",
  "--project",
  "--workspace-root",
  "--task",
  "--limit",
  "--cursor",
  "--manifest",
  "--decision",
  "--review-file",
  "--docker",
  "--paths-offset",
  "--policy-file",
  "--authorization-file",
  "--grant-out",
  "--grant-file",
  "--test",
  "--workspace",
  "--producer-label",
])
const REPEATABLE_OPTIONS = new Set(["--include", "--allowed-new-path"])
const TASK_ACTIONS: ReadonlySet<string> = new Set([
  "create",
  "show",
  "list",
  "check",
  "files",
  "review",
  "resume",
  "policy",
  "grant",
  "run",
  "submit",
  "recover",
  "evaluate",
  "result",
])

export async function runTaskCli(
  argv: readonly string[],
  context: TaskCliContext,
): Promise<0 | 3 | 130 | 143> {
  if (
    argv.includes("--human") &&
    !(argv.length === 2 && argv[1] === "--help") &&
    (argv[0] === "run" || argv[0] === "evaluate" || argv[0] === "check")
  ) {
    const validFormat =
      argv.filter((argument) => argument === "--human").length === 1 &&
      !argv.includes("--json-envelope") &&
      !argv.includes("--help")
    return compactTaskOutput(argv[0], context, (capture) =>
      runTaskCliCore(
        validFormat ? argv.filter((argument) => argument !== "--human") : argv,
        capture,
      ),
    )
  }
  return runTaskCliCore(argv, context)
}

async function runTaskCliCore(
  argv: readonly string[],
  context: TaskCliContext,
): Promise<0 | 3 | 130 | 143> {
  if (argv[0] === "test") return runTaskTestCli(argv.slice(1), context)
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    context.stdout(USAGE)
    return 0
  }
  const action = argv[0]
  if (action === undefined || !TASK_ACTIONS.has(action))
    return usageError(context, argv.includes("--human"))
  if (argv.length === 2 && argv[1] === "--help") {
    context.stdout(USAGE)
    return 0
  }
  const taken = takeSourceRootOptions(argv.slice(1))
  const parsed = taken === null ? null : parseOptions(taken.argv)
  if (taken === null || parsed === null) return usageError(context, argv.includes("--human"))
  const { sourceRoots } = taken
  const { values, includes, human, envelope, privateView, allowedNewPaths } = parsed
  const pathsOffset = values.get("--paths-offset")
  if (
    values.get("--project") === undefined ||
    (action !== "create" && sourceRoots.length !== 0) ||
    (!["recover", "evaluate", "policy", "run"].includes(action) && values.has("--docker")) ||
    (envelope && !["list", "show", "check", "result"].includes(action)) ||
    (privateView && (action !== "result" || human || envelope || pathsOffset !== undefined)) ||
    (allowedNewPaths.length !== 0 && action !== "submit") ||
    (pathsOffset !== undefined &&
      (!envelope ||
        action === "list" ||
        !/^(?:0|[1-9][0-9]{0,3})$/u.test(pathsOffset) ||
        Number(pathsOffset) > TASK_WORLD_RESULT_PATH_LIMIT))
  )
    return usageError(context, human)
  if (action === "list") {
    if (
      includes.length !== 0 ||
      [...values.keys()].some((key) => !["--project", "--limit", "--cursor"].includes(key))
    )
      return usageError(context, human)
    const rawLimit = values.get("--limit")
    const cursor = values.get("--cursor")
    // The envelope is goppi_list_tasks's result for the same arguments, whose schema judges them.
    if (envelope) {
      const { result } = await callAgentToolForCli(
        "goppi_list_tasks",
        { limit: rawLimit === undefined ? undefined : Number(rawLimit), cursor },
        values.get("--project") ?? "",
        () => context.stderr("goppi: AGENT_TOOL_CALL_FAILED\n"),
      )
      context.stdout(`${agentResultText(result)}\n`)
      return result.status === "complete" ? 0 : 3
    }
    const limit = rawLimit === undefined ? 100 : Number(rawLimit)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return usageError(context, human)
    try {
      const list = await listTaskWorldTasks(values.get("--project") ?? "", {
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      })
      context.stdout(
        human
          ? `${describeTaskWorldTaskList(list, values.get("--project") ?? "", limit)}\n`
          : `${JSON.stringify(list)}\n`,
      )
      return 0
    } catch {
      context.stderr(
        human
          ? `${describeTaskWorldTaskListFailure()}\n`
          : `${guidedCliError({ error: { code: "task_list_failed", next_action: "preserve_evidence" } })}\n`,
      )
      return 3
    }
  }
  if (action === "files") {
    if (values.size !== 2 || !values.has("--task") || includes.length !== 0)
      return usageError(context, human)
    try {
      const manifest = await readTaskWorldFileManifest(
        values.get("--project") ?? "",
        values.get("--task") ?? "",
      )
      if (manifest === null) return missingTask(context, values.get("--task") ?? "", human)
      context.stdout(
        human
          ? `Review every selected file under ${printableText(manifest.workspace_path)}:\n${manifest.files.map((file) => `  ${printableText(file.path)}  ${file.sha256}  ${file.size_bytes} bytes`).join("\n")}\nManifest: ${manifest.content_digest}\nThis roster does not prove the contents are safe.\n`
          : `${JSON.stringify(manifest)}\n`,
      )
      return 0
    } catch (cause) {
      return taskActionError(
        context,
        "list selected files",
        values.get("--task") ?? "",
        cause,
        human,
      )
    }
  }
  if (action === "review") {
    if (
      values.size !== 5 ||
      !["--task", "--manifest", "--decision", "--review-file"].every((key) => values.has(key)) ||
      includes.length !== 0
    )
      return usageError(context, human)
    let reviewInput: z.infer<typeof ReviewFileInputSchema>
    try {
      reviewInput = await readPrivateJsonInput(
        values.get("--review-file") ?? "",
        ReviewFileInputSchema,
        8_192,
      )
    } catch {
      context.stderr(
        human
          ? "Could not read the private review file. Use an absolute regular file owned by you with mode 0600 and the documented JSON fields.\n"
          : `${guidedCliError({ error: { code: "review_input_invalid", next_action: "fix_review_file" } })}\n`,
      )
      return 3
    }
    try {
      const view = await recordTaskWorldFileReview({
        project_root: values.get("--project"),
        task_id: values.get("--task"),
        manifest_digest: values.get("--manifest"),
        decision: values.get("--decision"),
        reviewer_label: reviewInput.reviewer_label,
        reason: reviewInput.reason,
      })
      outputView(context, view, human, values.get("--project") ?? "")
      return 0
    } catch (cause) {
      return taskActionError(
        context,
        "record file review",
        values.get("--task") ?? "",
        cause,
        human,
      )
    }
  }
  if (action === "policy") {
    if (
      !values.has("--task") ||
      !values.has("--policy-file") ||
      includes.length !== 0 ||
      values.size !== (values.has("--docker") ? 4 : 3)
    )
      return usageError(context, human)
    return runHoldingTerminalSignals(
      "policy",
      context.stderr,
      (signal) => runTaskPolicyCli(context, values, human, signal, context.live),
      context.signalSource,
    )
  }
  if (action === "grant") {
    if (
      values.size !== 4 ||
      !["--task", "--authorization-file", "--grant-out"].every((key) => values.has(key)) ||
      includes.length !== 0
    )
      return usageError(context, human)
    return runTaskGrantCli(context, values, human, context.live)
  }
  if (action === "run") {
    if (
      !["--task", "--workspace-root", "--grant-file"].every((key) => values.has(key)) ||
      includes.length !== 0 ||
      values.size !== (values.has("--docker") ? 5 : 4)
    )
      return usageError(context, human)
    return runHoldingTerminalSignals(
      "run",
      context.signalNotice ?? context.stderr,
      (signal) => runTaskRunCli(context, values, human, signal, context.live),
      context.signalSource,
    )
  }
  if (action === "submit") {
    if (
      !["--task", "--test", "--workspace"].every((key) => values.has(key)) ||
      includes.length !== 0 ||
      [...values.keys()].some(
        (key) =>
          !["--project", "--task", "--test", "--workspace", "--producer-label"].includes(key),
      )
    )
      return usageError(context, human)
    return runTaskSubmitCli(context, values, allowedNewPaths, human)
  }
  if (action === "recover") {
    if (
      !values.has("--task") ||
      includes.length !== 0 ||
      values.size !== (values.has("--docker") ? 3 : 2)
    )
      return usageError(context, human)
    return recoverTask(context, values, human)
  }
  if (action === "evaluate") {
    if (
      !values.has("--task") ||
      !values.has("--workspace-root") ||
      includes.length !== 0 ||
      values.size !== (values.has("--docker") ? 4 : 3)
    )
      return usageError(context, human)
    return evaluateTask(context, values, human)
  }
  if (action === "show" || action === "check" || action === "result") {
    if (
      values.size !== (pathsOffset === undefined ? 2 : 3) ||
      !values.has("--task") ||
      includes.length !== 0
    )
      return usageError(context, human)
    if (privateView) return readPrivateTaskResult(context, values)
    // The envelope is goppi_get_task's result for the same arguments, whose schema judges them.
    if (envelope) {
      const { result } = await callAgentToolForCli(
        "goppi_get_task",
        {
          task_id: values.get("--task"),
          check_workspace: action === "check" ? true : undefined,
          paths_offset: pathsOffset === undefined ? undefined : Number(pathsOffset),
        },
        values.get("--project") ?? "",
        () => context.stderr("goppi: AGENT_TOOL_CALL_FAILED\n"),
        context.live,
      )
      context.stdout(`${agentResultText(result)}\n`)
      return result.status === "complete" && action !== "check" ? 0 : 3
    }
    return readTaskResult(context, action, values, human)
  }
  if (action === "resume") {
    if (values.size !== 2 || !values.has("--task") || includes.length !== 0)
      return usageError(context, human)
    try {
      const view = await resumeTaskWorldTask(
        values.get("--project") ?? "",
        values.get("--task") ?? "",
      )
      if (view === null) return missingTask(context, values.get("--task") ?? "", human)
      outputView(context, view, human, values.get("--project") ?? "")
      return 0
    } catch (cause) {
      const taskError = cause instanceof TaskWorldTaskError ? cause : undefined
      context.stderr(
        human
          ? `Could not resume task ${displayTaskWorldTaskId(values.get("--task") ?? "")}. ${taskError?.code ?? "Preserve the project directory for diagnosis"}.\n`
          : `${guidedCliError({ error: { code: taskError?.code ?? "task_read_failed", task_id: values.get("--task"), ...(taskError?.underlyingCode === undefined ? {} : { underlying_code: taskError.underlyingCode }), next_action: taskError === undefined ? "preserve_evidence" : "inspect_partial_workspace" } })}\n`,
      )
      return 3
    }
  }
  if (
    ["--fix", "--problem", "--action", "--expected", "--scope-digest", "--workspace-root"].some(
      (key) => values.get(key) === undefined,
    ) ||
    includes.length === 0
  )
    return usageError(context, human)
  const retryId = values.get("--task")
  if (retryId !== undefined) {
    if (!TaskWorldTaskIdSchema.safeParse(retryId).success) return usageError(context, human)
    try {
      if ((await readTaskWorldTask(values.get("--project") ?? "", retryId)) === null) {
        context.stderr(
          human
            ? `Task ${printableText(retryId)} does not exist here. Create without --task for a new ID.\n`
            : `${guidedCliError({ error: { code: "task_retry_id_not_found", task_id: retryId, next_action: "create_task" } })}\n`,
        )
        return 3
      }
    } catch {
      context.stderr(
        human
          ? "Could not verify the existing task. Preserve the project directory.\n"
          : `${guidedCliError({ error: { code: "task_read_failed", task_id: retryId, next_action: "preserve_evidence" } })}\n`,
      )
      return 3
    }
  }
  const taskId = retryId ?? `task-${randomBytes(16).toString("hex")}`
  try {
    const view = await createTaskWorldTask({
      schema: "goppi.task_world_task_create_request.v1",
      task_id: taskId,
      project_root: values.get("--project"),
      workspace_root: values.get("--workspace-root"),
      selection: {
        schema: "goppi.task_world_candidate_scope_request.v1",
        draft: draftRequestFromOptions(values, sourceRoots, context.cwd),
        include: includes,
      },
      expected_scope_digest: values.get("--scope-digest"),
    })
    outputView(context, view, human, values.get("--project") ?? "")
    return 0
  } catch (cause) {
    const code =
      cause instanceof z.ZodError
        ? "task_input_invalid"
        : cause instanceof TaskWorldTaskError ||
            cause instanceof TaskWorldCandidateScopeError ||
            cause instanceof TaskWorldDraftError
          ? cause.code
          : "task_create_failed"
    const failedTaskId = cause instanceof TaskWorldTaskError ? cause.taskId : taskId
    const underlying = cause instanceof TaskWorldTaskError ? cause.underlyingCode : undefined
    context.stderr(
      human
        ? `Could not create task: ${code}. Task ${printableText(failedTaskId ?? taskId)} may need inspection. Run goppi task --help.\n`
        : `${guidedCliError({ error: { code, task_id: failedTaskId ?? taskId, ...(underlying === undefined ? {} : { underlying_code: underlying }), next_action: "show_task" } })}\n`,
    )
    return 3
  }
}

/**
 * Seals and runs the attempt's sealed acceptance test once through the shared task-world entry.
 * The signals stay held from before its first read until the result is printed, and the exit
 * status is the result's status unless a signal arrived.
 */
function evaluateTask(
  context: TaskCliContext,
  values: ReadonlyMap<string, string>,
  human: boolean,
): Promise<0 | 3 | 130 | 143> {
  const taskId = values.get("--task") ?? ""
  return runHoldingTerminalSignals(
    "evaluate",
    context.signalNotice ?? context.stderr,
    async (signal) => {
      try {
        const evaluated = await evaluateTaskWorldAttemptForHosts(
          {
            project_root: values.get("--project") ?? "",
            task_id: taskId,
            workspace_root: values.get("--workspace-root") ?? "",
            docker_executable: values.get("--docker") ?? "docker",
          },
          { signal },
        )
        if (evaluated.state === "not_found")
          return lookupFailure(context, taskId, human, evaluated.text, "not_found")
        if (evaluated.state === "interrupted") {
          context.failureReason?.("interrupted_before_evaluation")
          context.stderr("Interrupted before the evaluation started; nothing was sealed or run.\n")
          return 3
        }
        context.fullText?.(evaluated.text)
        context.stdout(human ? `${evaluated.text}\n` : `${JSON.stringify(evaluated.result)}\n`)
        return evaluated.status === "concluded" ? 0 : 3
      } catch (cause) {
        return taskActionError(context, "evaluate the attempt", taskId, cause, human)
      }
    },
    context.signalSource,
  )
}

/**
 * Recovers the attempt whose owner stopped. Only the task's presence is checked: recovery must not
 * depend on the task's other records. The signals stay held from that check until the result is
 * printed: a recovery that started runs to its end, since stopping it halfway would leave the
 * attempt less settled than before, and one that has not started does not start.
 */
function recoverTask(
  context: TaskCliContext,
  values: ReadonlyMap<string, string>,
  human: boolean,
): Promise<0 | 3 | 130 | 143> {
  const project = values.get("--project") ?? ""
  const taskId = values.get("--task") ?? ""
  return runHoldingTerminalSignals(
    "recover",
    context.stderr,
    async (signal) => {
      try {
        if (!(await hasTaskWorldTask(project, taskId))) return missingTask(context, taskId, human)
        if (signal.aborted) {
          context.stderr(
            "Interrupted before the recovery started; nothing was stopped or recorded.\n",
          )
          return 3
        }
        const recovered = await recoverTaskWorldAttemptForHosts(
          {
            project_root: project,
            task_id: taskId,
            docker_executable: values.get("--docker") ?? "docker",
          },
          context.live === undefined ? {} : { live: context.live },
        )
        if (recovered.kind === "live") {
          const { report } = recovered
          const write = report.stream === "stdout" ? context.stdout : context.stderr
          write(`${human ? report.text : report.json}\n`)
          return report.status
        }
        const { result } = recovered
        context.stdout(human ? recoveryText(result, project) : `${JSON.stringify(result)}\n`)
        return result.execution_gate === "attempt_recorded" ? 0 : 3
      } catch (cause) {
        return taskActionError(context, "recover the attempt", taskId, cause, human)
      }
    },
    context.signalSource,
  )
}

/**
 * Show, check and result print one read of the task's result: show and check its view as JSON,
 * result the whole read model, and all three the same text with --human. Check stays blocked.
 */
async function readTaskResult(
  context: TaskCliContext,
  action: "show" | "check" | "result",
  values: ReadonlyMap<string, string>,
  human: boolean,
): Promise<0 | 3> {
  const taskId = values.get("--task") ?? ""
  const read = await readTaskWorldTaskResultForHosts(
    values.get("--project") ?? "",
    taskId,
    action === "check",
    context.live === undefined ? {} : { live: context.live },
  )
  if (read.state !== "found") return lookupFailure(context, taskId, human, read.text, read.state)
  if (action === "check") context.fullText?.(read.text)
  context.stdout(
    human
      ? `${read.text}\n`
      : `${JSON.stringify(action === "result" ? read.result : read.result.view)}\n`,
  )
  return action === "check" ? 3 : 0
}

/** Evaluator-only task result; this path has no human, envelope, page or MCP projection. */
async function readPrivateTaskResult(
  context: TaskCliContext,
  values: ReadonlyMap<string, string>,
): Promise<0 | 3> {
  const taskId = values.get("--task") ?? ""
  const read = await readTaskWorldTaskPrivateResultForHosts(
    values.get("--project") ?? "",
    taskId,
    context.live === undefined ? {} : { live: context.live },
  )
  if (read.state !== "found") return lookupFailure(context, taskId, false, read.text, read.state)
  context.stdout(`${JSON.stringify(read.result)}\n`)
  return 0
}

const ReviewFileInputSchema = z
  .object({
    schema: z.literal("goppi.task_world_file_review_input.v1"),
    reviewer_label: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(2_000),
  })
  .strict()

function taskActionError(
  context: WorldCliContext,
  action: string,
  taskId: string,
  cause: unknown,
  human: boolean,
): 3 {
  const code =
    cause instanceof TaskWorldTaskError
      ? cause.code
      : cause instanceof z.ZodError
        ? "task_input_invalid"
        : "task_read_failed"
  const nextAction =
    code === "manifest_mismatch"
      ? "list_task_files"
      : code === "workspace_not_ready"
        ? "check_task"
        : code === "review_conflict"
          ? "show_task"
          : "preserve_evidence"
  const guidance =
    nextAction === "list_task_files"
      ? "Run goppi task files again and use its current manifest."
      : nextAction === "check_task"
        ? "Run goppi task check and inspect the workspace."
        : nextAction === "show_task"
          ? "Run goppi task show; the existing review cannot be replaced."
          : "Preserve the project evidence."
  context.stderr(
    human
      ? `Could not ${action} for task ${displayTaskWorldTaskId(taskId)}: ${code}. ${guidance}\n`
      : `${guidedCliError({ error: { code, task_id: taskId, next_action: nextAction } })}\n`,
  )
  return 3
}

/** The options, repeatable path options and output flags. */
function parseOptions(argv: readonly string[]): Readonly<{
  values: Map<string, string>
  includes: readonly string[]
  allowedNewPaths: readonly string[]
  human: boolean
  envelope: boolean
  privateView: boolean
}> | null {
  const values = new Map<string, string>()
  const includes: string[] = []
  const allowedNewPaths: string[] = []
  let human = false
  let envelope = false
  let privateView = false
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key === "--human" && !human && !envelope) {
      human = true
      continue
    }
    if (key === "--json-envelope" && !envelope && !human) {
      envelope = true
      continue
    }
    if (key === "--private" && !privateView) {
      privateView = true
      continue
    }
    const value = argv[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      !(OPTIONS.has(key) || key === "--allowed-new-path") ||
      (!REPEATABLE_OPTIONS.has(key) && values.has(key)) ||
      (value.startsWith("--") &&
        (OPTIONS.has(value) ||
          value === "--allowed-new-path" ||
          value === "--human" ||
          value === "--json-envelope" ||
          value === "--private" ||
          value === "--help"))
    )
      return null
    if (key === "--include") includes.push(value)
    else if (key === "--allowed-new-path") allowedNewPaths.push(value)
    else values.set(key, value)
    index += 1
  }
  return { values, includes, allowedNewPaths, human, envelope, privateView }
}

function outputView(
  context: WorldCliContext,
  view: TaskWorldTaskView,
  human: boolean,
  project: string,
): void {
  context.stdout(
    human ? `${describeTaskWorldTaskView(view, project)}\n` : `${JSON.stringify(view)}\n`,
  )
}

function recoveryText(result: TaskWorldPiAttemptResult, project: string): string {
  const task = `Task ${result.task_id}`
  const attempt = `attempt ${result.attempt_id ?? "none"}`
  if (result.execution === "not_called") {
    if (result.refusals.includes("policy_missing"))
      return `${task}: no execution policy, so there is no attempt to recover.\n`
    if (result.refusals.includes("execution_evidence_invalid"))
      return `${task}: the stored execution policy or Docker journal could not be verified, so nothing was recovered. Preserve the project directory for diagnosis.\n`
    if (result.refusals.includes("attempt_owner_alive"))
      return `${task}: ${attempt} is unfinished and a process with its owner PID recorded on this host still exists, so nothing was stopped. Check goppi task show again later.\n`
    if (result.refusals.includes("attempt_owner_other_host"))
      return `${task}: ${attempt} is unfinished and its owner was recorded on another host, so nothing was stopped here. Recover it on that host.\n`
    return `${task}: ${attempt} has no Docker journal (${result.execution_gate}); nothing was recovered or started.\n`
  }
  if (result.execution === "unavailable") {
    if (result.executor_code === "STOP_UNCONFIRMED")
      return `${task}: ${attempt} was not recovered (STOP_UNCONFIRMED): a container may still run or its stop could not be confirmed, so provider spending may continue. It stays ${result.execution_gate}. Preserve project evidence and inspect the recorded Docker Engine for this attempt's ownership labels. Retry goppi task recover if Docker access was transient; a unique exact-label renamed container may be stopped, but zero or multiple matches remain unresolved and repeated retries may not conclude the attempt. Nothing was restarted.\n`
    if (result.executor_code === "CONCLUSION_PENDING")
      return `${task}: ${attempt} has stopped or never started, but its records are not complete (CONCLUSION_PENDING). It stays ${result.execution_gate}; run goppi task recover again to finish them. Nothing was restarted.\n`
    return `${task}: ${attempt} was not recovered (${result.executor_code ?? "unavailable"}); it stays ${result.execution_gate}. Nothing was restarted.\n`
  }
  const ledger = result.ledger.summary
  const rootNote = result.refusals.includes("attempt_root_invalid")
    ? " Its journal names no derivable attempt root, so no delta was derived."
    : ""
  return `${task}: ${attempt} ${result.execution === "recovered" ? "recovered" : "was already recorded"}: ${result.outcome ?? "no receipt"}; cleanup ${result.cleanup}; gateway ledger ${result.ledger.status}${ledger === null ? "" : ` (admitted ${ledger.admitted}, prepared responses ${ledger.upstream_completed}, unresolved ${ledger.unresolved})`}.${rootNote}${result.execution_gate === "attempt_recorded" ? "" : ` The attempt is still ${result.execution_gate}; inspect goppi task show before recovering again.`} Recovery never restarts Pi or the gateway. ${describeTaskWorldAttemptLimits(result, project)}\n`
}

function missingTask(context: WorldCliContext, taskId: string, human: boolean): 3 {
  return lookupFailure(
    context,
    taskId,
    human,
    describeTaskWorldTaskLookupFailure(taskId, "not_found"),
    "not_found",
  )
}

/** A task that cannot be read: its one lookup text, or the CLI's JSON error with the same code. */
function lookupFailure(
  context: WorldCliContext,
  taskId: string,
  human: boolean,
  text: string,
  failure: "not_found" | "read_failed",
): 3 {
  context.stderr(
    human
      ? `${text}\n`
      : `${guidedCliError({ error: failure === "not_found" ? { code: "task_not_found", task_id: taskId } : { code: "task_read_failed", task_id: taskId, next_action: "preserve_evidence" } })}\n`,
  )
  return 3
}

function usageError(
  context: WorldCliContext & { fullText?: (text: string) => void },
  human: boolean,
): 3 {
  context.stderr(
    human && context.fullText === undefined
      ? "Invalid task arguments. Run goppi task --help.\n"
      : `${guidedCliError({ error: { code: "task_usage_invalid" } })}\n`,
  )
  return 3
}
