import {
  AGENT_ACTIONS,
  AGENT_ERRORS,
  type AgentActionName,
  type AgentActionTraits,
  type AgentCliToken,
  type AgentErrorCode,
  type AgentErrorTraits,
  type AgentLimitCode,
  type AgentNextAction,
  type AgentOperation,
  type AgentResult,
  type AgentResultPayload,
  type AgentStatus,
  type AgentToolName,
  agentActionNeedsDecision,
  sealAgentResult,
} from "../agent-result.js"

type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject
/** An action's arguments; one left undefined is not given to its tool or command. */
type JsonObject = { readonly [key: string]: JsonValue | undefined }
type ToolArguments = Extract<AgentNextAction["via"][number], { kind: "mcp_tool" }>["arguments"]
type CliVia = Extract<AgentNextAction["via"][number], { kind: "cli" }>

/**
 * Where an action's tool and command apply: `registered` says whether this process registers a
 * tool, and `project` is the canonical project path a task or world command names and an
 * application command runs in. A CLI `--json-envelope` output takes the default read-only MCP
 * profile, so its bytes equal that server's result.
 */
export type AgentSurfaceProfile = Readonly<{
  registered: (tool: AgentToolName) => boolean
  project?: string
}>

/** The default read-only MCP profile: every tool except the startup-gated evaluation. */
export function agentSurfaceProfile(
  executionTools: boolean,
  project?: string,
): AgentSurfaceProfile {
  return {
    registered: (tool) => executionTools || tool !== "goppi_evaluate_plan",
    ...(project === undefined ? {} : { project }),
  }
}

/**
 * One tool call as an error's next step can repeat or read it: the registry action that makes
 * the call, the action whose CLI command prints its result, and the call's arguments.
 */
export type AgentCall = Readonly<{
  action: AgentActionName
  twin?: AgentActionName
  arguments: JsonObject
}>

/**
 * An argument value a tool's input schema admits but the call cannot use, such as a page offset
 * past the last path or a plan name no sealed plan has; the tool answers it as invalid input.
 */
export class AgentArgumentError extends TypeError {
  readonly argument: string
  readonly problem: string

  constructor(argument: string, problem: string) {
    super("AGENT_ARGUMENT_INVALID")
    this.name = "AgentArgumentError"
    this.argument = argument
    this.problem = problem
  }
}

/**
 * One next action from the registry. Its tool comes first with the arguments given, then its CLI
 * command; `command` holds values only the command line names.
 */
export function agentNextAction(
  name: AgentActionName,
  profile: AgentSurfaceProfile,
  args: JsonObject = {},
  options: Readonly<{ command?: Readonly<Record<string, string>> }> = {},
): AgentNextAction {
  const traits: AgentActionTraits = AGENT_ACTIONS[name]
  const via: AgentNextAction["via"][number][] = []
  if (traits.tool !== undefined)
    via.push({
      kind: "mcp_tool",
      tool: traits.tool.name,
      arguments: Object.fromEntries(
        Object.entries({ ...args, ...traits.tool.fixed }).filter(
          ([key, value]) =>
            value !== undefined &&
            (traits.tool?.takes.includes(key) === true || key in (traits.tool?.fixed ?? {})),
        ),
      ) as ToolArguments,
      available: profile.registered(traits.tool.name),
    })
  const command = traits.cli && cliVia(traits.cli, { ...args, ...options.command }, profile)
  if (command !== undefined) via.push(command)
  if (traits.none !== undefined) via.push({ kind: "none", reason: traits.none })
  return nextAction(name, traits, via)
}

/**
 * The operator's way to read a call's whole result outside an MCP frame: the command line of the
 * call's CLI twin, or none in this build when the tool has no twin.
 */
function agentReadWithCli(call: AgentCall, profile: AgentSurfaceProfile): AgentNextAction {
  const twin: AgentActionTraits | undefined =
    call.twin === undefined ? undefined : AGENT_ACTIONS[call.twin]
  const tokens = twin?.cli
  const command = tokens && cliVia(tokens, call.arguments, profile)
  return nextAction("read_with_cli", AGENT_ACTIONS.read_with_cli, [
    command ?? { kind: "none", reason: "no_command_in_this_build" },
  ])
}

function nextAction(
  name: AgentActionName,
  traits: AgentActionTraits,
  via: readonly AgentNextAction["via"][number][],
): AgentNextAction {
  return {
    action: name,
    by: traits.by,
    via: via as AgentNextAction["via"],
    requires_user_decision: agentActionNeedsDecision(traits),
    effects: traits.effects,
    irreversible: traits.irreversible,
  }
}

/**
 * A command line, or undefined when a required value is missing. A command that does not name its
 * project runs in it: the application commands read the project from their working directory.
 */
function cliVia(
  tokens: readonly AgentCliToken[],
  values: Readonly<Record<string, JsonValue | undefined>>,
  profile: AgentSurfaceProfile,
): CliVia | undefined {
  const argv: string[] = []
  let namesProject = false
  for (const token of tokens) {
    if (typeof token === "string") argv.push(token)
    else if ("project" in token) {
      if (profile.project === undefined) return undefined
      namesProject = true
      argv.push(profile.project)
    } else {
      const value = values[token.arg]
      if (value === undefined || value === null || typeof value === "object") {
        if ("flag" in token) continue
        return undefined
      }
      if (typeof value === "boolean" && "flag" in token) {
        if (value) argv.push(token.flag)
        continue
      }
      argv.push(...("flag" in token ? [token.flag] : []), String(value))
    }
  }
  return {
    kind: "cli",
    argv,
    ...(namesProject || profile.project === undefined ? {} : { cwd: profile.project }),
  }
}

/** The fields an operation fills; the envelope adds its schema, limit constants and digest. */
type AgentResultFields = Readonly<{
  operation: AgentOperation
  status: AgentStatus
  verdict?: AgentResult["verdict"]
  evidence?: AgentResult["evidence"]
  limits?: readonly AgentLimitCode[]
  next_actions: readonly AgentNextAction[]
  sealed_refs?: AgentResult["sealed_refs"]
  error?: AgentErrorCode
  summary: string
  subject: JsonValue
}>

/**
 * Seals one envelope. Every result keeps `not_merge_approval`: a verdict is evidence for a person,
 * never merge, deploy or approval authority (§3.2). More than five next actions fail the seal.
 */
export function agentResult(fields: AgentResultFields): AgentResult {
  const error: AgentErrorTraits | undefined =
    fields.error === undefined ? undefined : AGENT_ERRORS[fields.error]
  const payload: AgentResultPayload = {
    schema: "goppi.agent_result.v1",
    operation: fields.operation,
    status: fields.status,
    verdict: fields.verdict ?? null,
    evidence: [...(fields.evidence ?? [])],
    limits: {
      merge_authorized: false,
      human_review: "required",
      codes: [...new Set<AgentLimitCode>(["not_merge_approval", ...(fields.limits ?? [])])].sort(),
    },
    next_actions: [...fields.next_actions],
    sealed_refs: [...(fields.sealed_refs ?? [])],
    ...(fields.error === undefined || error === undefined
      ? {}
      : {
          error: {
            code: fields.error,
            category: error.category,
            retryable: error.retryable,
            ...(error.retry_after_ms === undefined ? {} : { retry_after_ms: error.retry_after_ms }),
          },
        }),
    summary: fields.summary,
    subject: fields.subject as AgentResultPayload["subject"],
  }
  return sealAgentResult(payload)
}

/**
 * An error envelope from the registry: its status and next actions, and its sentence unless a
 * feature words this error. `args` are the arguments its actions take; `call` is the failed call,
 * which a registry action repeats (`same_call`) or reads with its CLI twin (`read_with_cli`).
 */
export function agentError(
  operation: AgentOperation,
  code: AgentErrorCode,
  profile: AgentSurfaceProfile,
  options: Readonly<{
    summary?: string
    args?: JsonObject
    call?: AgentCall
    command?: Readonly<Record<string, string>>
    subject?: JsonValue
    sealed_refs?: AgentResult["sealed_refs"]
    limits?: readonly AgentLimitCode[]
  }> = {},
): AgentResult {
  const traits: AgentErrorTraits = AGENT_ERRORS[code]
  const summary = options.summary ?? traits.sentence
  if (summary === undefined) throw new TypeError("AGENT_ERROR_SUMMARY_MISSING")
  const failed = (): AgentCall => {
    if (options.call === undefined) throw new TypeError("AGENT_ERROR_CALL_MISSING")
    return options.call
  }
  return agentResult({
    operation,
    status: traits.status,
    next_actions: traits.actions.map((action) =>
      action === "same_call"
        ? agentNextAction(failed().action, profile, failed().arguments, {
            ...(options.command === undefined ? {} : { command: options.command }),
          })
        : action === "read_with_cli"
          ? agentReadWithCli(failed(), profile)
          : agentNextAction(action, profile, options.args, {
              ...(options.command === undefined ? {} : { command: options.command }),
            }),
    ),
    error: code,
    summary,
    subject: options.subject ?? null,
    ...(options.sealed_refs === undefined ? {} : { sealed_refs: options.sealed_refs }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
}

/**
 * The same result without its subject, for a result too large for one MCP frame: its status,
 * verdict, limits, summary and next actions stay, the limits add `subject_omitted`, and an
 * operator's CLI read of the whole result comes first. Undefined when that would name more than
 * five next actions.
 */
export function agentResultWithoutSubject(
  result: AgentResult,
  call: AgentCall,
  profile: AgentSurfaceProfile,
): AgentResult | undefined {
  if (result.next_actions.length >= 5) return undefined
  return agentResult({
    operation: result.operation,
    status: result.status,
    verdict: result.verdict,
    evidence: result.evidence,
    limits: [...result.limits.codes, "subject_omitted"],
    next_actions: [agentReadWithCli(call, profile), ...result.next_actions],
    sealed_refs: result.sealed_refs,
    ...(result.error === undefined ? {} : { error: result.error.code }),
    summary: result.summary,
    subject: null,
  })
}

export type { JsonObject, JsonValue }
