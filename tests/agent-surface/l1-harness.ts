import { PassThrough } from "node:stream"

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv"
import { expect } from "vitest"

import {
  AGENT_ACTIONS,
  AGENT_ERRORS,
  type AgentResult,
  agentActionNeedsDecision,
  agentVerdictKind,
} from "../../src/application/agent-result.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { serveGoppiMcp } from "../../src/mcp/server.js"
import type { McpToolDependencies } from "../../src/mcp/tools.js"

export type ToolResult = Readonly<{
  content: readonly { type: string; text: string }[]
  structuredContent?: AgentResult
  isError?: boolean
}>
export type ListedTool = Readonly<{
  name: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
}>
export type ToolCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
) => Promise<ToolResult>

const ERROR_STATUSES = new Set(["blocked", "refused", "not_found", "unavailable"])
/** Characters R2 keeps out of a result's text: controls, formatting and line separators. */
export const RAW_TEXT_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const validator = new AjvJsonSchemaValidator()

/** One server of a profile on a project, served as `goppi mcp` serves it. */
export async function withServer<T>(
  root: string,
  allowExecution: boolean,
  use: (call: ToolCall, tools: readonly ListedTool[]) => Promise<T>,
  dependencies: Partial<McpToolDependencies> = {},
): Promise<T> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const waiting = new Map<number, (frame: Record<string, unknown>) => void>()
  let buffered = ""
  stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const frame = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>
      buffered = buffered.slice(end + 1)
      waiting.get(frame["id"] as number)?.(frame)
    }
  })
  const handle = serveGoppiMcp(
    {
      projectRoot: root,
      allowExecution,
      shutdownSignal: new AbortController().signal,
      track: (operation) => operation,
      ...dependencies,
    },
    stdin,
    stdout,
  )
  let id = 0
  const request = (method: string, params: Readonly<Record<string, unknown>>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      id += 1
      waiting.set(id, (frame) =>
        frame["error"] === undefined
          ? resolve(frame["result"] as Record<string, unknown>)
          : reject(new Error(JSON.stringify(frame["error"]))),
      )
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: { ...params, _meta: MCP_META },
        })}\n`,
      )
    })
  try {
    const tools = (await request("tools/list", {}))["tools"] as ListedTool[]
    return await use(
      async (name, args) =>
        (await request("tools/call", { name, arguments: args })) as unknown as ToolResult,
      tools,
    )
  } finally {
    await handle.close()
  }
}

export const MCP_META = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
} as const

export type CliOutput = Readonly<{ code: number; stdout: string; stderr: string }>

/** A CLI entry point run on a captured terminal. */
export async function cli(
  run: (context: {
    cwd: string
    env: Readonly<Record<string, string | undefined>>
    platform: NodeJS.Platform
    nodeVersion: string
    stdout: (text: string) => void
    stderr: (text: string) => void
  }) => Promise<number>,
  cwd = "/",
): Promise<CliOutput> {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await run({
    cwd,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/**
 * The result requirements R1–R9 of one result and its outputSchema, as the
 * profile that returned it registers its tools.
 */
export function expectInvariants(
  name: string,
  result: ToolResult,
  tools: readonly ListedTool[],
  allTools: ReadonlySet<string>,
): AgentResult {
  const envelope = result.structuredContent
  if (envelope === undefined) throw new TypeError(`${name}: no structured content`)
  const tool = tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new TypeError(`${name}: not listed`)
  // The structured result, error or not, conforms to the tool's advertised outputSchema.
  const conforms = validator.getValidator(tool.outputSchema)(envelope)
  expect(conforms.valid, `${name}: ${conforms.errorMessage}`).toBe(true)
  // R1: a tool error exactly when the call did not do its job.
  expect(result.isError === true).toBe(ERROR_STATUSES.has(envelope.status))
  // R2: one text block that parses to the structured result and holds no raw control, formatting
  // or line separator character.
  expect(result.content).toHaveLength(1)
  expect(result.content[0]?.type).toBe("text")
  const text = result.content[0]?.text ?? ""
  expect(JSON.parse(text)).toEqual(envelope)
  expect(text).not.toMatch(RAW_TEXT_CHARACTERS)
  // R3: a judgment operation that completed has a verdict; a list or state operation has none.
  const kind = agentVerdictKind(envelope.operation)
  if (kind === null) expect(envelope.verdict).toBeNull()
  else if (envelope.status === "complete") expect(envelope.verdict?.kind).toBe(kind)
  // R4: the limit constants are outputSchema constants beside the subject.
  const limits = (tool.outputSchema["properties"] as Record<string, Record<string, unknown>>)[
    "limits"
  ]?.["properties"] as Record<string, Record<string, unknown>>
  expect(limits["merge_authorized"]?.["const"]).toBe(false)
  expect(limits["human_review"]?.["const"]).toBe("required")
  expect(envelope.limits).toMatchObject({ merge_authorized: false, human_review: "required" })
  expect(envelope.limits.codes).toContain("not_merge_approval")
  const registered = new Set(tools.map((entry) => entry.name))
  for (const next of envelope.next_actions) {
    // R6: whatever changes anything needs a user decision; an agent only reads.
    const traits = AGENT_ACTIONS[next.action]
    expect(next).toMatchObject({
      by: traits.by,
      effects: traits.effects,
      irreversible: traits.irreversible,
      requires_user_decision: agentActionNeedsDecision(traits),
    })
    if (next.effects !== "read_only") expect(next.requires_user_decision).toBe(true)
    if (next.by === "agent") expect(next.effects).toBe("read_only")
    for (const [index, via] of next.via.entries()) {
      if (via.kind !== "mcp_tool") continue
      // R5: a tool of some profile, available exactly where registered, else followed by its CLI.
      expect(allTools.has(via.tool)).toBe(true)
      expect(via.available).toBe(registered.has(via.tool))
      if (!via.available) expect(next.via[index + 1]?.kind).toBe("cli")
      // The arguments are a call the tool accepts.
      const target = tools.find((entry) => entry.name === via.tool)
      if (target !== undefined) {
        const accepted = validator.getValidator(target.inputSchema)(via.arguments)
        expect(accepted.valid, `${next.action}: ${accepted.errorMessage}`).toBe(true)
      }
    }
  }
  // R7: an error is a failed call naming its registry code and at least one next action.
  if (envelope.error !== undefined) {
    expect(ERROR_STATUSES.has(envelope.status)).toBe(true)
    expect(Object.keys(AGENT_ERRORS)).toContain(envelope.error.code)
    expect(envelope.next_actions.length).toBeGreaterThan(0)
  } else expect(ERROR_STATUSES.has(envelope.status)).toBe(false)
  // R9: a bounded fixture's text fits the agent budget.
  expect(text.length).toBeLessThanOrEqual(40_000)
  return envelope
}

/** Every tool name some profile registers. */
export async function allToolNames(root: string): Promise<ReadonlySet<string>> {
  return withServer(root, true, async (_call, tools) => new Set(tools.map((tool) => tool.name)))
}

/** What a CLI command that mirrors a tool prints for its result: the tool's text and a newline. */
export function printed(result: ToolResult): string {
  return `${result.content[0]?.text ?? ""}\n`
}
