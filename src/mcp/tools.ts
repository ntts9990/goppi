import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server"
import { z } from "zod"
import {
  type AgentResult,
  agentResultIsError,
  agentResultSchemaFor,
  agentResultText,
} from "../application/agent-result.js"
import type { AgentReadQuery } from "../application/agent-surface/command-results.js"
import {
  type AgentCall,
  agentError,
  agentResultWithoutSubject,
  agentSurfaceProfile,
} from "../application/agent-surface/envelope.js"
import {
  type AgentPlanEvaluation,
  evaluationProgressMessage,
  type LocalExecutionProgressEvent,
} from "../application/agent-surface/evaluation.js"
import {
  AGENT_SURFACE_INSTRUCTIONS,
  type AgentTool,
  agentCallOf,
  agentToolInput,
  agentTools,
  executeAgentTool,
} from "../application/agent-surface/tools.js"
import type { ApplicationCommandResult } from "../application/command-contracts.js"
import { executeReadQuery } from "../application/run-query.js"
import { PACKAGE_VERSION } from "../package-info.js"
import { fitsMcpFrame } from "./protocol.js"

export type McpEvaluation = AgentPlanEvaluation

export type McpToolDependencies = Readonly<{
  readonly projectRoot: string
  readonly allowExecution: boolean
  readonly shutdownSignal: AbortSignal
  readonly track: <T>(operation: Promise<T>) => Promise<T>
  readonly executeRead?: (root: string, query: AgentReadQuery) => Promise<ApplicationCommandResult>
  readonly evaluate?: McpEvaluation
  /** Hears a tool call's unexpected failure, which the call answers as a registry error. */
  readonly onError?: (cause: unknown) => void
}>

const MAX_ACTIVE_TOOL_CALLS = 32

/**
 * The Goppi MCP server: the agent surface's tools for one startup profile, registered as they are
 * listed. Each call's input is checked here so an invalid one is an agent result with its code and
 * next action; every result, error or not, is one envelope sent as structured content and as its
 * printable JSON text (R1, R2).
 */
export function createGoppiMcpServer(dependencies: McpToolDependencies): McpServer {
  const server = new McpServer(
    { name: "goppi", version: PACKAGE_VERSION },
    {
      // The tool list is fixed by the startup arguments for the process's life; the SDK would
      // otherwise advertise listChanged: true.
      capabilities: { tools: { listChanged: false } },
      instructions: AGENT_SURFACE_INSTRUCTIONS,
    },
  )
  const executionTools = dependencies.allowExecution
  const profile = agentSurfaceProfile(executionTools, dependencies.projectRoot)
  const read = dependencies.executeRead ?? executeReadQuery
  let activeToolCalls = 0
  const activeEvaluations = new Set<string>()

  const call = async (
    entry: AgentTool,
    args: unknown,
    context: Readonly<{ signal: AbortSignal; progress: (message: string) => void }>,
  ): Promise<Readonly<{ envelope: AgentResult; call?: AgentCall }>> => {
    const checked = agentToolInput(entry, args, executionTools)
    if ("error" in checked) return { envelope: checked.error }
    const { input } = checked
    const failed = agentCallOf(entry, input)
    // The same call again is its registry action, with that action's effects and decision.
    if (activeToolCalls >= MAX_ACTIVE_TOOL_CALLS)
      return {
        envelope: agentError(entry.operation, "MCP_SERVER_BUSY", profile, { call: failed }),
        call: failed,
      }
    const runAlias = entry.profile === "execution" ? String(input["run_alias"]) : undefined
    if (runAlias !== undefined && activeEvaluations.has(runAlias))
      return {
        envelope: agentError(entry.operation, "MCP_EVALUATION_IN_PROGRESS", profile, {
          args: { run_alias: runAlias },
        }),
        call: failed,
      }
    activeToolCalls += 1
    if (runAlias !== undefined) activeEvaluations.add(runAlias)
    try {
      const envelope = await dependencies.track(
        executeAgentTool(entry, input, {
          projectRoot: dependencies.projectRoot,
          executionTools,
          read,
          ...(dependencies.evaluate === undefined ? {} : { evaluate: dependencies.evaluate }),
          signal: AbortSignal.any([context.signal, dependencies.shutdownSignal]),
          onProgress: (event: LocalExecutionProgressEvent) =>
            context.progress(evaluationProgressMessage(event)),
          ...(dependencies.onError === undefined ? {} : { onError: dependencies.onError }),
        }),
      )
      return { envelope, call: failed }
    } finally {
      activeToolCalls -= 1
      if (runAlias !== undefined) activeEvaluations.delete(runAlias)
    }
  }

  for (const entry of agentTools(executionTools))
    server.registerTool(
      entry.name,
      {
        title: entry.title,
        description: entry.description,
        inputSchema: checkedInHandler(entry.input),
        outputSchema: compactOutputSchema(agentResultSchemaFor(entry.operation)),
        annotations: entry.annotations,
      },
      async (args, context) => {
        let notified = Promise.resolve()
        let sequence = 0
        const progressToken = context.mcpReq._meta?.progressToken
        const answered = await call(entry, args, {
          signal: context.mcpReq.signal,
          progress: (message) => {
            if (progressToken === undefined) return
            const notification = {
              method: "notifications/progress" as const,
              params: { progressToken, progress: sequence++, message },
            }
            if (!fitsMcpFrame(notification)) return
            notified = notified
              .then(() => context.mcpReq.notify(notification))
              .catch(() => undefined)
          },
        })
        await notified
        return framed(entry, answered.envelope, answered.call)
      },
    )
  return server

  /**
   * A result that fits one MCP frame: the envelope, else the same envelope without its subject and
   * with the operator's CLI read of it, else MCP_RESULT_TOO_LARGE.
   */
  function framed(entry: AgentTool, envelope: AgentResult, failed: AgentCall | undefined) {
    const response = toolResult(envelope)
    if (fitsMcpFrame(response) || failed === undefined) return response
    const small = agentResultWithoutSubject(envelope, failed, profile)
    const smaller = small === undefined ? undefined : toolResult(small)
    return smaller !== undefined && fitsMcpFrame(smaller)
      ? smaller
      : toolResult(agentError(entry.operation, "MCP_RESULT_TOO_LARGE", profile, { call: failed }))
  }
}

/** One envelope as a tool result: its printable JSON text and structured content (R2). */
function toolResult(envelope: AgentResult) {
  return {
    content: [{ type: "text" as const, text: agentResultText(envelope) }],
    structuredContent: envelope,
    ...(agentResultIsError(envelope.status) ? { isError: true as const } : {}),
  }
}

/**
 * A tool's input schema as tools/list shows it, with its check left to the call: the SDK would
 * answer an invalid input with a sentence alone, while the call answers it with an envelope.
 */
function checkedInHandler(schema: StandardSchemaWithJSON): StandardSchemaWithJSON {
  const standard = schema["~standard"]
  return {
    "~standard": {
      version: 1,
      vendor: standard.vendor,
      validate: (value: unknown) => ({ value }),
      jsonSchema: standard.jsonSchema,
    },
  }
}

/** Keep Zod's result validation while advertising a compact, self-contained 2020-12 schema. */
function compactOutputSchema(
  schema: ReturnType<typeof agentResultSchemaFor>,
): StandardSchemaWithJSON {
  const standard = schema["~standard"]
  return {
    "~standard": {
      ...standard,
      jsonSchema: {
        input: standard.jsonSchema.input,
        output: ({ target }) => {
          if (target !== "draft-2020-12")
            throw new TypeError("MCP_OUTPUT_SCHEMA_DIALECT_UNSUPPORTED")
          const { $schema: _dialect, ...wire } = z.toJSONSchema(schema, {
            io: "output",
            target,
            reused: "inline",
          })
          return wire
        },
      },
    },
  }
}
