import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { agentResultText } from "../application/agent-result.js"
import { callAgentToolForCli } from "../application/agent-surface/tools.js"
import { guidedCliError } from "../application/command-presentation.js"
import {
  describeTaskWorldAttemptObservation,
  describeTaskWorldAttemptObservationLookupFailure,
  inspectTaskWorldAttemptObservation,
} from "../application/task-world/attempt-observation-query.js"
import {
  runTaskWorldDockerFixture,
  TaskWorldDockerFixtureError,
} from "../application/task-world/docker-fixture.js"
import {
  describeTaskWorldDockerFixtureAttempt,
  describeTaskWorldDockerFixtureLookupFailure,
  inspectTaskWorldDockerFixtureAttempt,
  isSafeTaskWorldFixtureAttemptId,
  taskWorldDockerFixtureReadFailure,
} from "../application/task-world/docker-fixture-query.js"
import {
  printableJson,
  printableJsonString,
  printableText,
  shellSingleQuote,
} from "../project/display-text.js"
import type { WorldCliContext } from "./world.js"
import {
  draftRequestFromOptions,
  SOURCE_ROOT_HELP,
  SOURCE_ROOT_USAGE,
  takeSourceRootOptions,
} from "./world-draft-options.js"

const PROBE_USAGE = [
  `Usage: goppi world check-docker [--repo <source-repo>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  "       --project <evidence-directory> --workspace-root <separate-directory> --image <repo@sha256:digest>",
  "       --existing <base-file> --added <new-file> [--attempt <id>] [--docker <executable>] [--human]",
  "       goppi world show-attempt --project <evidence-directory> --attempt <id> [--human]",
  "       goppi world show-observation --project <evidence-directory> --attempt <id> [--human]",
  "       goppi world show-check --project <evidence-directory> --attempt <id> [--human|--json-envelope]",
  "",
  "Both directories must already exist, be canonical absolute paths, and be outside the source repository and each other.",
  "Check runs a fixed, model-free two-file Docker diagnostic. It does not run an agent or test, approve a change, or seal a final result.",
  "A failed attempt may leave a workspace and Docker journal. Reuse its ID only to inspect; start a new attempt with a new ID.",
  "Show-observation replays an immutable local model-free record without the source or workspace. It is not an agent run or acceptance result.",
  SOURCE_ROOT_HELP,
  "Default output is one JSON line. --human prints a short status. Only show-check supports --json-envelope: it prints the same agent result (goppi.agent_result.v1) as its MCP tool.",
  "",
].join("\n")

const PROBE_OPTIONS = new Set([
  "--repo",
  "--fix",
  "--problem",
  "--action",
  "--expected",
  "--project",
  "--workspace-root",
  "--image",
  "--existing",
  "--added",
  "--attempt",
  "--docker",
])

export async function runWorldProbeCli(
  action: "check-docker" | "show-attempt" | "show-observation" | "show-check",
  argv: readonly string[],
  context: WorldCliContext,
): Promise<0 | 3 | 130 | 143> {
  if (argv.length === 1 && argv[0] === "--help") {
    context.stdout(PROBE_USAGE)
    return 0
  }
  const taken = takeSourceRootOptions(argv)
  const parsed = taken === null ? null : parseOptions(taken.argv, action)
  if (taken === null || parsed === null) return usageError(context, argv.includes("--human"))
  const { sourceRoots } = taken
  const { values, human, envelope } = parsed
  const projectRoot = values.get("--project")
  if (
    projectRoot === undefined ||
    (envelope && action === "check-docker") ||
    (action !== "check-docker" && sourceRoots.length !== 0)
  )
    return usageError(context, human)
  if (action === "show-check") {
    const attemptId = values.get("--attempt")
    if (attemptId === undefined) return usageError(context, human)
    const { result } = await callAgentToolForCli(
      "goppi_get_world_check",
      { attempt_id: attemptId },
      projectRoot,
      () => context.stderr("goppi: AGENT_TOOL_CALL_FAILED\n"),
    )
    if (envelope) context.stdout(`${agentResultText(result)}\n`)
    else if (result.status === "complete")
      context.stdout(human ? `${result.summary}\n` : `${printableJson(result.subject)}\n`)
    else
      context.stderr(
        human
          ? `${result.summary}\n`
          : `${guidedCliError({ error: { code: result.error?.code ?? "MCP_RESULT_INVALID" } })}\n`,
      )
    return result.status === "complete" ? 0 : 3
  }
  if (action === "show-observation") {
    const attemptId = values.get("--attempt")
    if (attemptId === undefined) return usageError(context, human)
    if (envelope) return usageError(context, human)
    if (!isSafeTaskWorldFixtureAttemptId(attemptId)) return usageError(context, human)
    try {
      const observation = await inspectTaskWorldAttemptObservation(projectRoot, attemptId)
      if (observation === null) {
        context.stderr(
          human
            ? `${describeTaskWorldAttemptObservationLookupFailure(attemptId, "not_found")}\n`
            : `${guidedCliError({ error: { code: "world_observation_not_found", attempt_id: attemptId, next_action: "inspect_docker_attempt" } })}\n`,
        )
        return 3
      }
      context.stdout(
        human
          ? `${describeTaskWorldAttemptObservation(attemptId, observation)}\n`
          : `${JSON.stringify(observation)}\n`,
      )
      return 0
    } catch (cause) {
      if (taskWorldDockerFixtureReadFailure(cause) === "changed")
        return attemptChanged(context, attemptId, human)
      context.stderr(
        human
          ? `${describeTaskWorldAttemptObservationLookupFailure(attemptId, "read_failed")}\n`
          : `${guidedCliError({ error: { code: "world_observation_read_failed", attempt_id: attemptId, next_action: "preserve_evidence" } })}\n`,
      )
      return 3
    }
  }
  if (action === "show-attempt") {
    const attemptId = values.get("--attempt")
    if (attemptId === undefined) return usageError(context, human)
    if (envelope) return usageError(context, human)
    if (!isSafeTaskWorldFixtureAttemptId(attemptId)) return usageError(context, human)
    try {
      const view = await inspectTaskWorldDockerFixtureAttempt(projectRoot, attemptId)
      if (view === null) {
        context.stderr(
          human
            ? `${describeTaskWorldDockerFixtureLookupFailure(attemptId, "not_found")}\n`
            : `${guidedCliError({ error: { code: "world_attempt_not_found", attempt_id: attemptId, next_action: "start_new_attempt" } })}\n`,
        )
        return 3
      }
      context.stdout(
        human ? `${describeTaskWorldDockerFixtureAttempt(view)}\n` : `${JSON.stringify(view)}\n`,
      )
      return 0
    } catch (cause) {
      if (taskWorldDockerFixtureReadFailure(cause) === "changed")
        return attemptChanged(context, attemptId, human)
      context.stderr(
        human
          ? `${describeTaskWorldDockerFixtureLookupFailure(attemptId, "read_failed")}\n`
          : `${guidedCliError({ error: { code: "world_attempt_read_failed", attempt_id: attemptId } })}\n`,
      )
      return 3
    }
  }

  const required = [
    "--fix",
    "--problem",
    "--action",
    "--expected",
    "--workspace-root",
    "--image",
    "--existing",
    "--added",
  ]
  if (required.some((key) => values.get(key) === undefined)) return usageError(context, human)
  const attemptId = values.get("--attempt") ?? `world-check-${randomUUID()}`
  const controller = new AbortController()
  let signalCode: 130 | 143 | undefined
  const onSigint = (): void => {
    signalCode = 130
    controller.abort()
  }
  const onSigterm = (): void => {
    signalCode = 143
    controller.abort()
  }
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)
  try {
    const outcome = await runTaskWorldDockerFixture(
      {
        draft: draftRequestFromOptions(values, sourceRoots, context.cwd),
        project_root: projectRoot,
        workspace_root: values.get("--workspace-root") ?? "",
        attempt_id: attemptId,
        image_repo_digest: values.get("--image") ?? "",
        docker_executable: values.get("--docker") ?? "docker",
        existing_path: values.get("--existing") ?? "",
        added_path: values.get("--added") ?? "",
        limits: {
          workload_timeout_ms: 120_000,
          docker_cli_timeout_ms: 15_000,
          output_bytes: 64 * 1_024,
          memory_bytes: 256 * 1_024 * 1_024,
          cpu_count: 1,
          pids: 64,
          tmpfs_bytes: 16 * 1_024 * 1_024,
        },
      },
      { signal: controller.signal },
    )
    if (human) {
      if (outcome.kind === "observed") {
        const workspace = outcome.result.delta.workspace_path
        const inspect = `goppi world show-attempt --project ${shellSingleQuote(projectRoot)} --attempt ${shellSingleQuote(attemptId)}`
        const changes = outcome.result.delta.changes.map((change) => {
          const before = change.before === undefined ? "none" : change.before.sha256
          const after = change.after === undefined ? "none" : change.after.sha256
          return `  ${change.operation} ${printableJsonString(change.path)}: ${before} → ${after}`
        })
        context.stdout(
          `Model-free Docker probe observed ${outcome.result.delta.changes.length} changed files.\n` +
            `${changes.join("\n")}\n` +
            `Workspace: ${printableJsonString(workspace)}\n` +
            "No agent or acceptance test ran; final result is not sealed.\n" +
            `Inspect attempt: ${inspect}\n`,
        )
      } else {
        context.stdout(
          `Model-free Docker probe unavailable: ${outcome.code}. Attempt: ${printableText(attemptId)}.\n` +
            (outcome.termination_reason === null
              ? ""
              : `Recorded termination: ${outcome.termination_reason}.\n`) +
            (outcome.next_action === "start_new_attempt"
              ? "Start a new probe with a new attempt ID.\n"
              : `Inspect attempt: goppi world show-attempt --project ${shellSingleQuote(projectRoot)} --attempt ${shellSingleQuote(attemptId)}\n`),
        )
      }
    } else context.stdout(`${JSON.stringify(outcome)}\n`)
    return signalCode ?? (outcome.kind === "observed" ? 0 : 3)
  } catch (cause) {
    if (cause instanceof TaskWorldDockerFixtureError) {
      const error = {
        code: cause.code,
        attempt_id: attemptId,
        attempt_path: join(values.get("--workspace-root") ?? "", attemptId),
        ...(cause.underlyingCode === undefined ? {} : { underlying_code: cause.underlyingCode }),
        ...(cause.partialWorkspacePath === undefined
          ? {}
          : { partial_workspace_path: cause.partialWorkspacePath }),
        ...(cause.nextAction === undefined ? {} : { next_action: cause.nextAction }),
      }
      context.stderr(
        human && cause.code === "fixture_attempt_changed"
          ? `${describeTaskWorldDockerFixtureLookupFailure(attemptId, "changed")}\n`
          : human
            ? `Model-free Docker probe failed: ${error.code}${cause.underlyingCode === undefined ? "" : ` (${cause.underlyingCode})`}. Attempt: ${printableText(attemptId)}. Check ${printableJsonString(error.attempt_path)} before starting a new ID.\n`
            : `${guidedCliError({ error })}\n`,
      )
    } else
      context.stderr(
        human
          ? `Model-free Docker probe failed unexpectedly. Attempt: ${printableText(attemptId)}. Preserve its workspace and project directory.\n`
          : `${guidedCliError({ error: { code: "world_docker_check_failed", attempt_id: attemptId } })}\n`,
      )
    return signalCode ?? 3
  } finally {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
  }
}

function parseOptions(
  argv: readonly string[],
  action: "check-docker" | "show-attempt" | "show-observation" | "show-check",
): Readonly<{ values: Map<string, string>; human: boolean; envelope: boolean }> | null {
  const values = new Map<string, string>()
  let human = false
  let envelope = false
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
    const value = argv[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      (value.startsWith("--") &&
        (value === "--human" ||
          value === "--json-envelope" ||
          value === "--help" ||
          PROBE_OPTIONS.has(value))) ||
      !PROBE_OPTIONS.has(key) ||
      values.has(key) ||
      (action !== "check-docker" && key !== "--project" && key !== "--attempt")
    )
      return null
    values.set(key, value)
    index += 1
  }
  return { values, human, envelope }
}

/** A folder on the attempt's path moved during the read: nothing is known about the record yet. */
function attemptChanged(context: WorldCliContext, attemptId: string, human: boolean): 3 {
  context.stderr(
    human
      ? `${describeTaskWorldDockerFixtureLookupFailure(attemptId, "changed")}\n`
      : `${guidedCliError({ error: { code: "world_attempt_changed", attempt_id: attemptId } })}\n`,
  )
  return 3
}

function usageError(context: WorldCliContext, human = false): 3 {
  context.stderr(
    human
      ? "Invalid Docker check arguments. Run `goppi world check-docker --help` for the required inputs.\n"
      : `${guidedCliError({ error: { code: "world_check_usage_invalid" } })}\n`,
  )
  return 3
}
