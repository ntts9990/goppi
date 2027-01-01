import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { ExternalImportAliasSchema } from "../../contracts/external-run.js"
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
import { ExternalRunError } from "../offline-assessment/external-run/errors.js"
import { readExternalSummary } from "../offline-assessment/external-run/read-summary.js"
import { listExternal } from "../offline-assessment/external-run/service.js"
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
  agentNextAction,
  agentResult,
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
  "Goppi judges AI agent and harness changes for this one project against sealed evaluation criteria and direct local observations. Search these tools when the user asks whether an agent change or patch passed, what an evaluation run concluded, which evidence and limits a verdict has, or what is missing before an evaluation. A verdict is evidence for a person, never merge, deploy or approval authority (merge_authorized is always false). Call an execution tool only after an explicit user decision. Every tool works on the one project this server was started with. Execution tools exist only when the operator enabled them at startup and spend local compute or model budget. Start with goppi_inspect_project when setup is unknown. Every result has the same envelope: status says whether the call did its job; verdict says what the evidence shows; limits says what it does not establish; next_actions names a tool, an operator CLI command or a human decision, with its effects. No result is permission to run anything, by tool or CLI. Plans, evaluation-set approval and hidden-test review are CLI or human steps. External imports have read-only list and get tools. They do not authenticate external execution or expose private answers."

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
      "Check Goppi evidence review setup. Use first if setup is unknown. Not for results (goppi_list_runs or goppi_list_tasks). Effects: read-only, no Docker or model calls. Returns project state, checks, execution readiness limits and next actions.",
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
      "Read a model-free Docker wiring check by attempt ID. Use to diagnose its process status, observation and delta. A succeeded process missing an observation is unavailable evidence; failed or unfinished ones may lack one. Not for agent results or acceptance; use goppi_get_task. Effects: read-only; starts no process. Returns the attempt, observation state, limits and next actions.",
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
      "List stored coding task IDs (bug-fix tasks for agent evaluation). Use to find a task ID before goppi_get_task. Not for evaluation runs; use goppi_list_runs. Effects: read-only; reads no private reference fix, starts nothing. Returns a bounded page of task IDs; next action continues.",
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
      "Check whether one agent attempt's sealed patch passed sealed acceptance. Use a coding task ID from the user or goppi_list_tasks. Not for listing, running, recovering or evaluating attempts (operators use goppi task evaluate). Effects: read-only, no execution or candidate access. check_workspace only rereads the workspace. Returns verdict, limits, next action, result and paged changed paths. Limits: a file review is an unverified operator declaration and an accept stays local and unverified. No merge approval.",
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
    name: "goppi_list_external",
    title: "List external imports",
    description:
      "List external import aliases in this project. Use to find an alias before goppi_get_external. Not for reading case material or verifying an external runner. Effects: read-only; starts no process or write. Returns the aliases and the next read action.",
    input: z.object({}).strict(),
    operation: "external.list",
    profile: "read_only",
    action: "list_external",
    annotations: READ_ONLY,
    call: async (_input, context) => {
      const data = await listExternal(context.projectRoot)
      const profile = agentSurfaceProfile(context.executionTools, context.projectRoot)
      return agentResult({
        operation: "external.list",
        status: "complete",
        summary: `Stored external imports: ${data.items.length}.`,
        subject: data,
        limits: ["agent_execution_not_observed", "producer_origin_not_established"],
        next_actions:
          data.items[0] === undefined
            ? []
            : [
                agentNextAction("get_external", profile, {
                  import_alias: data.items[0].import_alias,
                }),
              ],
      })
    },
  }),
  tool({
    name: "goppi_get_external",
    title: "Read an external import summary",
    description:
      "Read one external import's state and counts. Use after goppi_list_external or with an exact alias. Not for private answers, verifier source, attached bytes or execution approval. Effects: read-only; starts no process or write. Returns the state, mismatch count or staged gates, evidence limits and next human review action.",
    input: z
      .object({
        import_alias: ExternalImportAliasSchema.describe("Exact stored external import alias"),
      })
      .strict(),
    operation: "external.get",
    profile: "read_only",
    action: "get_external",
    annotations: READ_ONLY,
    call: async (input, context) => {
      const profile = agentSurfaceProfile(context.executionTools, context.projectRoot)
      let data: Awaited<ReturnType<typeof readExternalSummary>>
      try {
        data = await readExternalSummary(context.projectRoot, input.import_alias)
      } catch (cause) {
        if (cause instanceof ExternalRunError && cause.code === "EXTERNAL_IMPORT_NOT_FOUND")
          return agentError("external.get", "external_import_not_found", profile, {
            args: { import_alias: input.import_alias },
          })
        throw cause
      }
      return agentResult({
        operation: "external.get",
        status: "complete",
        summary: `External import ${input.import_alias}: ${data.state}.`,
        subject: data,
        limits: [
          "agent_execution_not_observed",
          "file_review_unverified",
          "producer_origin_not_established",
        ],
        next_actions: [agentNextAction("review_result", profile)],
      })
    },
  }),
  tool({
    name: "goppi_validate_plan",
    title: "Validate a sealed plan",
    description:
      "Check a sealed plan and local prerequisites. Use before goppi_evaluate_plan. Not for authoring (CLI only). Effects: read-only. Returns validity and evaluate arguments. Execution requires user decision and startup permission, else use CLI.",
    input: z
      .object({
        plan: PlanReference.describe(
          "Sealed local plan alias or sha256 digest, not a file path. Seal plans via CLI first.",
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
      "List paired harness evaluation runs. Use to find aliases for goppi_get_run. Not for tasks (goppi_list_tasks). Effects: read-only, never runs a suggested synthetic try. Returns paged aliases, storage states, classifications and continuation action.",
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
      "Get an agent or harness evaluation verdict. Use a known alias or goppi_list_runs first. Not for billing or liveness (goppi_get_execution_state). Effects: read-only, no start or resume. Returns the gate classification or comparison result, limits and next actions. Only subject.data.storage_state=complete includes a locally authenticated stored result. See subject.data.view.evidence_scope for stage source binding. No merge approval.",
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
      "Check result completion, decision and possible model charges after interruption or timeout. Use before resume or rerun. Not for verdict details or provenance (goppi_get_run). Effects: read-only, no attempts or resume. Returns stored result record state, decision, resume_possible and may_have_charged. Activity, cleanup and billing remain unknown.",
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
      "Run, resume or replay a sealed baseline/candidate comparison on approved cases. Use after goppi_validate_plan and explicit user consent to spend compute and model budget. Not for past results (goppi_get_run). Effects: starts processes, may call providers, spend budget and take time. Cancellation stops owned work and awaits cleanup. Returns classification or failure code and next actions. Reuse run_alias to recover. Never approves merges or evaluation sets.",
    input: z
      .object({
        plan: PlanReference.describe(
          "Sealed plan alias or digest. First call goppi_validate_plan.",
        ),
        for_self_improvement_gate: z
          .boolean()
          .optional()
          .describe("Set true only for a v2 self-improvement gate."),
        run_alias: LocalAliasSchema.describe(
          "Stable alias. Reuse it to recover or replay the same plan. Other plans are refused. Inspect prior work with goppi_get_run.",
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
      const result = await context.evaluate(input, {
        signal: context.signal,
        onProgress: context.onProgress,
      })
      return planEvaluationEnvelope(
        input,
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
