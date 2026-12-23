import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { TASK_WORLD_RESULT_PATH_LIMIT } from "../../contracts/task-world-execution.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import type {
  AgentActionName,
  AgentOperation,
  AgentResult,
  AgentToolName,
} from "../agent-result.js"
import type { TaskWorldLiveHostDependencies } from "../assembly/task-world.js"
import type { ApplicationCommandResult } from "../command-contracts.js"
import { runReadQuery } from "../orchestration/command-service.js"
import { executeReadQuery, ReadQueryArgumentError } from "../run-query.js"
import {
  type AgentReadQuery,
  planEvaluationEnvelope,
  readQueryEnvelope,
  validatedPlanBackend,
  withEvaluationAvailability,
} from "./command-results.js"
import {
  AgentArgumentError,
  type AgentCall,
  agentError,
  agentSurfaceProfile,
  type JsonObject,
} from "./envelope.js"
import type { AgentPlanEvaluation, LocalExecutionProgressEvent } from "./evaluation.js"
import { taskListEnvelope, taskResultEnvelope, worldCheckEnvelope } from "./task-world.js"

/**
 * The server instructions (§3.6): what Goppi judges and when to search its tools, the authority
 * boundary within the first 512 characters, the one entry tool, and how to read every result.
 */
export const AGENT_SURFACE_INSTRUCTIONS =
  "Goppi judges AI agent and harness changes for this one project against sealed evaluation criteria and direct local observations. Search these tools when the user asks whether an agent change or patch passed, what an evaluation run concluded, which evidence and limits a verdict has, or what is missing before an evaluation. A verdict is evidence for a person, never merge, deploy or approval authority (merge_authorized is always false). Call an execution tool only after an explicit user decision. Every tool works on the one project this server was started with. Execution tools exist only when the operator enabled them at startup and spend local compute or model budget. Start with goppi_inspect_project when setup is unknown. Every result has the same envelope: status says whether the call did its job; verdict says what the evidence shows; limits says what it does not establish; next_actions names a tool, an operator CLI command or a human decision, with its effects. No result is permission to run anything, by tool or CLI. Plans, evaluation-set approval and hidden-test review are CLI or human steps."

// Input schemas carry no zod .readonly(): it adds readOnly: true to the JSON Schema a client shows
// the model, which says nothing about an argument. The shared DigestSchema is readonly, so a plan
// digest uses its unwrapped string schema. Code that passes parsed arguments types them Readonly.
const PlanReference = z.union([LocalAliasSchema, DigestSchema.unwrap()])
const RunAlias = LocalAliasSchema.describe("Run alias returned by goppi_list_runs.")
const AttemptId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  .describe("Exact ID from goppi world check-docker; reads only the startup project.")
const AttemptInput = z.object({ attempt_id: AttemptId }).strict()

/**
 * What a tool's call needs from its host: the canonical project, the profile and the injected
 * ports. `onError` hears an unexpected failure, which the result reports as a registry error.
 */
export type AgentToolContext = Readonly<{
  projectRoot: string
  executionTools: boolean
  read: (root: string, query: AgentReadQuery) => Promise<ApplicationCommandResult>
  evaluate?: AgentPlanEvaluation
  signal: AbortSignal
  onProgress: (event: LocalExecutionProgressEvent) => void
  onError?: (cause: unknown) => void
  /**
   * @internal The host dependencies a CLI command passes to the task result it mirrors, as its
   * own read uses them; a server leaves it unset.
   */
  live?: Pick<TaskWorldLiveHostDependencies, "hostStore">
}>

/**
 * One tool of the agent surface: its metadata, the operation it answers, the profile that
 * registers it, the registry action that makes its call (with its effects), the action whose CLI
 * command prints its result, and its call. The MCP host registers these and nothing else.
 */
export type AgentTool<Input extends z.ZodObject = z.ZodObject> = Readonly<{
  name: AgentToolName
  title: string
  description: string
  input: Input
  operation: AgentOperation
  profile: "read_only" | "execution"
  action: AgentActionName
  twin?: AgentActionName
  annotations: Readonly<{
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }>
  call: (input: Readonly<z.infer<Input>>, context: AgentToolContext) => Promise<AgentResult>
}>

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

function tool<Input extends z.ZodObject>(definition: AgentTool<Input>): AgentTool {
  return definition as unknown as AgentTool
}

async function readQuery(query: AgentReadQuery, context: AgentToolContext): Promise<AgentResult> {
  const result = await context.read(context.projectRoot, query)
  const profile = agentSurfaceProfile(context.executionTools, context.projectRoot)
  if (query.action === "inspect_project")
    return readQueryEnvelope(
      query,
      withEvaluationAvailability(result, context.executionTools),
      profile,
    )
  return readQueryEnvelope(
    query,
    result,
    profile,
    query.action === "validate_plan"
      ? await validatedPlanBackend(context.projectRoot, result)
      : undefined,
  )
}

/** Every tool, in registration order; the execution profile adds the last one. */
const AGENT_TOOLS: readonly AgentTool[] = [
  tool({
    name: "goppi_inspect_project",
    title: "Inspect project readiness",
    description:
      "Check whether this project is set up for Goppi evidence review and what is missing before an evaluation. Use first when setup is unknown. Not for reading results; use goppi_list_runs or goppi_list_tasks. Effects: read-only; no Docker, model calls or writes. Returns the project state, its checks and next actions; the limits say whether execution readiness stays unknown.",
    input: z.object({}).strict(),
    operation: "project.inspect",
    profile: "read_only",
    action: "inspect_project",
    annotations: READ_ONLY,
    call: (_input, context) => readQuery({ action: "inspect_project" }, context),
  }),
  tool({
    name: "goppi_get_world_check",
    title: "Read a saved task-world Docker check",
    description:
      "Read a model-free Docker wiring check by exact attempt ID. Use to diagnose its process status and, when recorded, its immutable observation and delta. A successful process with a missing observation is unavailable evidence; failed or unfinished processes can correctly have no observation. Not for agent results or acceptance; use goppi_get_task. Effects: read-only; starts no process. Returns the attempt, the observation state, evidence limits and next actions.",
    input: AttemptInput,
    operation: "world.check",
    profile: "read_only",
    action: "get_world_check",
    twin: "get_world_check",
    annotations: READ_ONLY,
    call: (input, context) =>
      worldCheckEnvelope(context.projectRoot, input.attempt_id, context.executionTools),
  }),
  tool({
    name: "goppi_list_tasks",
    title: "List stored coding task IDs",
    description:
      "List stored coding task IDs (historical bug-fix tasks prepared for agent evaluation) in this project. Use to find a task ID before goppi_get_task. Not for evaluation runs; use goppi_list_runs. Effects: read-only; reads no private reference fix and starts nothing. Returns a bounded page of task IDs; the next action continues the list.",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum task IDs in this page"),
        cursor: TaskWorldTaskIdSchema.optional().describe("Continue after this task ID"),
      })
      .strict(),
    operation: "task.list",
    profile: "read_only",
    action: "list_tasks",
    twin: "list_tasks",
    annotations: READ_ONLY,
    call: (input, context) =>
      taskListEnvelope(context.projectRoot, {
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        executionTools: context.executionTools,
      }),
  }),
  tool({
    name: "goppi_get_task",
    title: "Get a coding task's verdict and evidence",
    description:
      "Get one stored coding task's verdict and evidence: whether the sealed patch of its single agent attempt passed the sealed acceptance test. Use when the user names a task ID or asks whether an agent's fix passed; find IDs with goppi_list_tasks. Not for listing tasks or running, recovering or evaluating an attempt; an operator evaluates with goppi task evaluate. Effects: read-only; it starts and writes nothing, grants no candidate access, and check_workspace only rereads the task workspace. Returns the verdict, limits, next action and the task result, its changed paths paged: a file review is an unverified operator declaration and an accept stays local and unverified. A verdict is not merge approval.",
    input: z
      .object({
        task_id: TaskWorldTaskIdSchema.describe("Exact task ID returned by goppi task create"),
        check_workspace: z
          .boolean()
          .optional()
          .describe("Inspect current workspace bytes and Git history"),
        paths_offset: z
          .number()
          .int()
          .min(0)
          .max(TASK_WORLD_RESULT_PATH_LIMIT)
          .optional()
          .describe("Page start from the result's next action"),
      })
      .strict(),
    operation: "task.result",
    profile: "read_only",
    action: "get_task",
    twin: "get_task",
    annotations: READ_ONLY,
    call: (input, context) =>
      taskResultEnvelope(context.projectRoot, input.task_id, {
        checkWorkspace: input.check_workspace === true,
        pathsOffset: input.paths_offset ?? 0,
        executionTools: context.executionTools,
        ...(context.live === undefined ? {} : { live: context.live }),
      }),
  }),
  tool({
    name: "goppi_validate_plan",
    title: "Validate a sealed plan",
    description:
      "Check that a sealed evaluation plan and its local prerequisites are valid before an evaluation, and get the exact evaluate arguments. Use before goppi_evaluate_plan. Not for creating or editing plans, which are CLI steps. Effects: read-only. Returns valid or invalid for the checks performed and the next actions; evaluating needs an explicit user decision and startup execution permission, else the action names its CLI command.",
    input: z
      .object({
        plan: PlanReference.describe(
          "Existing sealed local plan alias or sha256 digest, not a file path. Create/seal plans through the CLI first.",
        ),
      })
      .strict(),
    operation: "plan.validate",
    profile: "read_only",
    action: "validate_plan",
    annotations: READ_ONLY,
    call: (input, context) => readQuery({ action: "validate_plan", plan: input.plan }, context),
  }),
  tool({
    name: "goppi_list_runs",
    title: "List stored runs",
    description:
      "List stored Goppi evaluation runs (paired harness-change evaluations) with their classification. Use to find a run alias before goppi_get_run. Not for coding tasks; use goppi_list_tasks. Effects: read-only; a synthetic try it may suggest is not run. Returns a bounded page of aliases, storage states and classifications; the next action continues the list.",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum records in this page; default 50."),
        cursor: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe("Opaque cursor from the next action of a prior page; do not construct one."),
      })
      .strict(),
    operation: "run.list",
    profile: "read_only",
    action: "list_runs",
    twin: "list_runs",
    annotations: READ_ONLY,
    call: (input, context) =>
      readQuery(
        {
          action: "list_runs",
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        },
        context,
      ),
  }),
  tool({
    name: "goppi_get_run",
    title: "Inspect a stored run",
    description:
      "Get the verdict of one stored evaluation run of an AI agent or harness change. Use after goppi_list_runs or with a known run alias. Not for billing or liveness after an interruption; use goppi_get_execution_state. Effects: read-only; never starts or resumes work. Returns the classification (screened, confirmed, improvement_observed, indeterminate, rejected or incomplete), limits and next actions; only subject.data.storage_state=complete includes a locally authenticated stored result, and subject.data.view.evidence_scope states per-stage source binding. A verdict is not merge approval.",
    input: z
      .object({
        run_alias: RunAlias,
        include_attempts: z
          .boolean()
          .optional()
          .describe(
            "When true, include bounded diagnostics from authenticated retained native process receipts.",
          ),
      })
      .strict(),
    operation: "run.get",
    profile: "read_only",
    action: "get_run",
    twin: "get_run",
    annotations: READ_ONLY,
    call: (input, context) =>
      readQuery(
        {
          action: "get_run",
          run_alias: input.run_alias,
          ...(input.include_attempts === undefined
            ? {}
            : { include_attempts: input.include_attempts }),
        },
        context,
      ),
  }),
  tool({
    name: "goppi_get_execution_state",
    title: "Inspect execution and decision separately",
    description:
      "After an interrupted or timed-out evaluation, check whether its stored result record is complete, its quality decision and whether it may have charged model budget. Use before deciding to resume or rerun. Not for the full verdict or provenance; use goppi_get_run. Effects: read-only; starts zero attempts and never resumes work. Returns the record state, decision, resume_possible and may_have_charged; the limits keep activity, cleanup and billing unknown.",
    input: z.object({ run_alias: RunAlias }).strict(),
    operation: "run.state",
    profile: "read_only",
    action: "get_execution_state",
    twin: "get_execution_state",
    annotations: READ_ONLY,
    call: (input, context) =>
      readQuery({ action: "get_execution_state", run_alias: input.run_alias }, context),
  }),
  tool({
    name: "goppi_evaluate_plan",
    title: "Evaluate a sealed plan",
    description:
      "Run, resume or replay one sealed-plan evaluation of the baseline and candidate harness on the approved evaluation set. Use only after goppi_validate_plan and an explicit user decision to spend local compute and model budget. Not for reading past results; use goppi_get_run. Effects: starts local processes, may call model providers, spend budget and take long; cancelling stops owned work and waits for cleanup. Returns the run's classification, or a failure code with next actions; reuse the run_alias to recover. Never approves a merge or an evaluation set.",
    input: z
      .object({
        plan: PlanReference.describe(
          "Existing sealed plan alias or digest. Check it with goppi_validate_plan before a new evaluation.",
        ),
        run_alias: LocalAliasSchema.describe(
          "Explicit stable alias for this evaluation. Reuse it to recover/replay the same identity; use goppi_get_run to inspect prior work. A different plan under the same alias is refused.",
        ),
      })
      .strict(),
    operation: "plan.evaluate",
    profile: "execution",
    action: "evaluate",
    // An evaluation's result is its stored run's: the CLI reads that, never a new cycle.
    twin: "get_run",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    call: async (input, context) => {
      if (context.evaluate === undefined) throw new TypeError("AGENT_EVALUATION_UNAVAILABLE")
      const result = await context.evaluate(
        { plan: input.plan, run_alias: input.run_alias },
        { signal: context.signal, onProgress: context.onProgress },
      )
      return planEvaluationEnvelope(
        { plan: input.plan, run_alias: input.run_alias },
        result,
        agentSurfaceProfile(context.executionTools, context.projectRoot),
      )
    },
  }),
]

/** The tools one MCP profile registers. */
export function agentTools(executionTools: boolean): readonly AgentTool[] {
  return AGENT_TOOLS.filter((entry) => executionTools || entry.profile === "read_only")
}

/** The tool of this name, for a CLI command that prints the result it returns. */
function agentToolNamed(name: AgentToolName): AgentTool {
  const entry = AGENT_TOOLS.find((tool) => tool.name === name)
  if (entry === undefined) throw new TypeError("AGENT_TOOL_UNKNOWN")
  return entry
}

/**
 * The tool call `goppi run list|show|state` mirrors, from its arguments, or undefined for every
 * other run command. Malformed flags are a usage error; flag values are the tool's to judge.
 */
export function runCommandToolCall(
  args: readonly string[],
): Readonly<{ tool: AgentToolName; arguments: JsonObject }> | undefined {
  if (!["list", "show", "state"].includes(args[0] ?? "")) return undefined
  const query = runReadQuery(args)
  switch (query.action) {
    case "list_runs":
      return { tool: "goppi_list_runs", arguments: { limit: query.limit, cursor: query.cursor } }
    case "get_run":
      return {
        tool: "goppi_get_run",
        arguments: { run_alias: query.run_alias, include_attempts: query.include_attempts },
      }
    case "get_execution_state":
      return { tool: "goppi_get_execution_state", arguments: { run_alias: query.run_alias } }
    default:
      return undefined
  }
}

/**
 * A call's arguments as its tool takes them, or the error for arguments outside its input schema.
 * Parsed input is JSON: the input schemas admit nothing else.
 */
export function agentToolInput(
  entry: AgentTool,
  args: unknown,
  executionTools: boolean,
): Readonly<{ input: JsonObject }> | Readonly<{ error: AgentResult }> {
  const parsed = entry.input.safeParse(withoutUndefined(args))
  return parsed.success
    ? { input: parsed.data as JsonObject }
    : { error: agentInputError(entry, parsed.error, executionTools) }
}

/** The failed call as an error's next step repeats or reads it. */
export function agentCallOf(entry: AgentTool, input: JsonObject): AgentCall {
  return {
    action: entry.action,
    ...(entry.twin === undefined ? {} : { twin: entry.twin }),
    arguments: input,
  }
}

/**
 * Runs one call of checked input, as the MCP server and the CLI commands that mirror a tool both
 * do. An argument value the call cannot use is invalid input; any other failure is reported to
 * `onError` and answered as a registry error. A failure after the evaluation started keeps its
 * activity and charges unknown and reads its execution state first.
 */
export async function executeAgentTool(
  entry: AgentTool,
  input: JsonObject,
  context: AgentToolContext,
): Promise<AgentResult> {
  try {
    return await entry.call(input, context)
  } catch (cause) {
    const argument =
      cause instanceof AgentArgumentError
        ? cause
        : cause instanceof ReadQueryArgumentError
          ? new AgentArgumentError(
              cause.argument,
              "not a cursor a previous page of this list named",
            )
          : undefined
    if (argument !== undefined)
      return agentError(
        entry.operation,
        "MCP_INPUT_INVALID",
        agentSurfaceProfile(context.executionTools),
        {
          summary: `Invalid arguments for ${entry.name}: ${argument.argument} (${argument.problem}). Correct them and call again.`,
        },
      )
    context.onError?.(cause)
    const profile = agentSurfaceProfile(context.executionTools, context.projectRoot)
    return entry.profile === "execution"
      ? agentError(entry.operation, "MCP_EVALUATION_FAILED", profile, {
          args: input,
          limits: ["activity_unknown", "billing_settlement_unknown"],
        })
      : agentError(entry.operation, "MCP_RESULT_INVALID", profile)
  }
}

/** One call from its raw arguments, for a CLI command that prints the result its tool returns. */
async function callAgentTool(
  entry: AgentTool,
  args: unknown,
  context: AgentToolContext,
): Promise<AgentResult> {
  const checked = agentToolInput(entry, args, context.executionTools)
  return "error" in checked ? checked.error : executeAgentTool(entry, checked.input, context)
}

/** The shared project-root policy for hosts that serve the agent surface. */
export async function canonicalAgentSurfaceProjectRoot(project: string): Promise<string> {
  return canonicalProjectRoot(project)
}

/**
 * The result a CLI command that mirrors a tool prints: the tool's call on `project` as the default
 * read-only server makes it, with the exit status of the read it made, if it made one.
 */
export async function callAgentToolForCli(
  name: AgentToolName,
  args: JsonObject,
  project: string,
  onError: (cause: unknown) => void,
  live?: Pick<TaskWorldLiveHostDependencies, "hostStore">,
): Promise<Readonly<{ result: AgentResult; readExitCode?: 0 | 2 | 3 }>> {
  const projectRoot = await canonicalProjectRoot(project).catch(() => project)
  let readExitCode: 0 | 2 | 3 | undefined
  const result = await callAgentTool(agentToolNamed(name), args, {
    projectRoot,
    executionTools: false,
    read: async (root, query) => {
      const read = await executeReadQuery(root, query)
      readExitCode = read.exit_code
      return read
    },
    signal: new AbortController().signal,
    onProgress: () => undefined,
    onError,
    ...(live === undefined ? {} : { live }),
  })
  return { result, ...(readExitCode === undefined ? {} : { readExitCode }) }
}

/**
 * The error for arguments outside a tool's input schema. It names the tool's own arguments that
 * failed and why, never an argument name or value the caller invented, so the text can go to the
 * model as it is.
 */
function agentInputError(
  entry: AgentTool,
  error: z.ZodError,
  executionTools: boolean,
): AgentResult {
  const known = new Set(Object.keys(entry.input.shape))
  const named = new Map<string, string>()
  let unknown = false
  for (const issue of error.issues) {
    const [field] = issue.path
    if (issue.code === "unrecognized_keys") unknown = true
    else if (typeof field === "string" && known.has(field) && !named.has(field))
      named.set(field, issue.message)
  }
  const parts = [...named].map(([field, message]) => `${field} (${message})`)
  if (unknown) parts.push("an argument this tool does not take")
  const detailed = `Invalid arguments for ${entry.name}: ${parts.join("; ")}. Correct them against the input schema and call again.`
  return agentError(entry.operation, "MCP_INPUT_INVALID", agentSurfaceProfile(executionTools), {
    summary:
      detailed.length <= 400
        ? detailed
        : `Invalid arguments for ${entry.name}: ${[...named.keys(), ...(unknown ? ["an unknown argument"] : [])].join(", ")}. Correct them against the input schema and call again.`,
  })
}

/** A CLI command's arguments with its absent options left out, as a client leaves them out. */
function withoutUndefined(args: unknown): unknown {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined))
    : args
}
