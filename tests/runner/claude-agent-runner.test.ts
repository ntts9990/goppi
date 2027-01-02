import { describe, expect, it } from "vitest"
import type { RunnerProcessEnd } from "../../src/runner/agent-runner.js"
import {
  assertClaudeCodeAdapterVersion,
  CLAUDE_CODE_ADAPTER_PROFILE,
  CLAUDE_CODE_ADAPTER_SUPPORT,
  CLAUDE_CODE_ADAPTER_VERSION,
  CLAUDE_CODE_CAPABILITY_CONTRACT,
  CLAUDE_CODE_CAPTURE_LIMIT_BYTES,
  CLAUDE_CODE_FORMATTER_NAME,
  CLAUDE_CODE_OUTPUT_SCHEMA,
  claudeCodeAgentRunner,
  createClaudeAgentCaptureController,
  createClaudeAgentExecutionPlan,
  createClaudeNativeExecutionPlan,
  isClaudeProgressLine,
  parseClaudeAgentExecution,
  reportClaudeNativeRun,
} from "../../src/runner/claude-agent-runner.js"
import {
  type RunnerReport,
  RunnerReportSchema,
  runnerErrorLines,
  runnerStopReason,
  stopsRun,
} from "../../src/runner/runner-report.js"
import { piTraceContext } from "../adapters/fixtures.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"

const SESSION_ID = "550e8400-e29b-41d4-a716-446655440000"
const CLAUDE_TRACE_CONTEXT = {
  ...piTraceContext,
  claude_session_id: SESSION_ID,
  claude_model: EXAMPLE_MODEL,
} as const

type Event = Readonly<Record<string, unknown>>
const THINKING = { type: "thinking", thinking: "I compute the number.", signature: "c2ln" }
const TEXT = { type: "text", text: "Here is the answer." }
/**
 * What Claude Code 2.1.341 to 2.1.356 print for the answers that a model can give: one `assistant`
 * event for each block, with the message ID of the answer. Goppi reads neither that ID nor
 * `num_turns`: a refused, empty or paused answer changes the count.
 */
const ANSWER_SHAPES = [
  {
    shape: "the tool alone",
    events: [block("msg_1", toolUse("toolu_1")), toolResult("toolu_1")],
    numTurns: 2,
    toolCalls: 1,
  },
  {
    shape: "thinking, then the tool",
    events: [block("msg_1", THINKING), block("msg_1", toolUse("toolu_1")), toolResult("toolu_1")],
    numTurns: 2,
    toolCalls: 1,
  },
  {
    shape: "text, then the tool",
    events: [block("msg_1", TEXT), block("msg_1", toolUse("toolu_1")), toolResult("toolu_1")],
    numTurns: 2,
    toolCalls: 1,
  },
  {
    shape: "thinking, text and the tool",
    events: [
      block("msg_1", THINKING),
      block("msg_1", TEXT),
      block("msg_1", toolUse("toolu_1")),
      toolResult("toolu_1"),
    ],
    numTurns: 2,
    toolCalls: 1,
  },
  {
    shape: "text alone, then the tool in the next answer",
    events: [
      block("msg_1", TEXT),
      { type: "user", message: { content: [{ type: "text", text: "Use the tool." }] } },
      block("msg_2", toolUse("toolu_1")),
      toolResult("toolu_1"),
    ],
    numTurns: 3,
    toolCalls: 1,
  },
  {
    shape: "a refused input, then a correct one",
    events: [
      block("msg_1", THINKING),
      block("msg_1", toolUse("toolu_1", { answer: { nested: true } })),
      toolResult("toolu_1", true),
      block("msg_2", THINKING),
      block("msg_2", toolUse("toolu_2")),
      toolResult("toolu_2"),
    ],
    numTurns: 3,
    toolCalls: 2,
  },
  {
    shape: "two uses of the tool in one answer",
    events: [
      block("msg_1", toolUse("toolu_1", { answer: "first" })),
      toolResult("toolu_1"),
      block("msg_1", toolUse("toolu_2")),
      toolResult("toolu_2"),
    ],
    numTurns: 3,
    toolCalls: 2,
  },
  {
    shape: "an answer after a refused one",
    events: [
      { type: "system", subtype: "informational", content: "safeguards stopped the response" },
      { type: "user", message: { content: [{ type: "text", text: "Your response was stopped" }] } },
      block("msg_2", toolUse("toolu_1")),
      toolResult("toolu_1"),
    ],
    numTurns: 3,
    toolCalls: 1,
  },
]

describe("Claude Code agent runner", () => {
  it("pins the account runner model, budget and denied permission prompts", () => {
    const plan = createClaudeNativeExecutionPlan({
      executable: "/opt/homebrew/bin/claude",
      expectedVersion: "2.1.341",
      instruction: "private task",
      systemPromptFile: "/private/snapshot/system-prompt.md",
      model: "claude-sonnet-4-20250514",
      sessionId: SESSION_ID,
      outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
      maxSteps: 2,
      maxBudgetUsd: 0.25,
    })
    expect(plan.profile).toBe("claude_code_2_1_341_native")
    expect(plan.argv).toContain("claude-sonnet-4-20250514")
    expect(plan.argv).toContain("0.25")
    expect(plan.argv).toEqual(
      expect.arrayContaining([
        "--tools",
        "",
        "--disallowedTools",
        "mcp__*",
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
      ]),
    )
    expect(plan.argv).not.toContain("--dangerously-skip-permissions")
    expect(() =>
      createClaudeNativeExecutionPlan({
        ...plan,
        expectedVersion: "2.1.342",
        instruction: "private task",
        systemPromptFile: "/private/snapshot/system-prompt.md",
        model: "claude-sonnet-4-20250514",
        sessionId: SESSION_ID,
        outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
        maxSteps: 2,
        maxBudgetUsd: 0.25,
      }),
    ).toThrow()
  })
  it("builds a pinned, shell-free, no-tools invocation", () => {
    const plan = createClaudeAgentExecutionPlan({
      executable: "/opt/homebrew/bin/claude",
      expectedVersion: CLAUDE_CODE_ADAPTER_VERSION,
      instruction: "private task",
      systemPromptFile: "/private/snapshot/system-prompt.md",
      model: EXAMPLE_MODEL,
      sessionId: SESSION_ID,
      outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
      maxSteps: 1,
      maxBudgetUsd: 0.25,
    })

    expect(plan).toEqual({
      executable: "/opt/homebrew/bin/claude",
      argv: [
        "-p",
        "--bare",
        "--system-prompt-file",
        "/private/snapshot/system-prompt.md",
        "--output-format",
        "stream-json",
        "--verbose",
        "--json-schema",
        '{"additionalProperties":false,"properties":{"answer":{"type":"string"}},"required":["answer"],"type":"object"}',
        "--model",
        EXAMPLE_MODEL,
        "--session-id",
        SESSION_ID,
        "--tools",
        "",
        "--disallowedTools",
        "mcp__*",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--safe-mode",
        "--restricted",
        "--setting-sources",
        "",
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
        "--no-session-persistence",
        "--no-chrome",
        "--max-turns",
        "1",
        "--max-budget-usd",
        "0.25",
      ],
      stdinContent: "private task",
      expectedVersion: CLAUDE_CODE_ADAPTER_VERSION,
      profile: CLAUDE_CODE_ADAPTER_PROFILE,
      capability: CLAUDE_CODE_CAPABILITY_CONTRACT,
    })
    expect(plan.argv).not.toContain("private task")
    expect(claudeCodeAgentRunner.profile).toBe(CLAUDE_CODE_ADAPTER_PROFILE)
    expect(plan.capability).toMatchObject({
      support: CLAUDE_CODE_ADAPTER_SUPPORT,
      formatter: { name: CLAUDE_CODE_FORMATTER_NAME },
      environment_tools: [],
    })
  })

  it("rejects malformed models and invalid execution bounds", () => {
    const base = {
      executable: "claude",
      expectedVersion: CLAUDE_CODE_ADAPTER_VERSION,
      instruction: "task",
      systemPromptFile: "/private/snapshot/system-prompt.md",
      model: "sonnet",
      sessionId: SESSION_ID,
      outputSchema: { type: "object" },
      maxSteps: 1,
      maxBudgetUsd: 0.25,
    }
    expect(() => createClaudeAgentExecutionPlan(base)).toThrow()
    // The model is the operator's explicit selection: any well-formed identifier is accepted and
    // copied verbatim; a malformed identifier is refused before anything starts.
    const valid = { ...base, outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA }
    expect(() =>
      createClaudeAgentExecutionPlan({ ...valid, model: "claude-sonnet-latest" }),
    ).not.toThrow()
    for (const model of ["", " has space", "bad\nmodel", "x".repeat(129)]) {
      expect(() => createClaudeAgentExecutionPlan({ ...valid, model })).toThrow()
    }
    expect(createClaudeAgentExecutionPlan({ ...valid, model: EXAMPLE_MODEL }).argv).toEqual(
      expect.arrayContaining(["--model", EXAMPLE_MODEL]),
    )
    expect(() =>
      createClaudeAgentExecutionPlan({
        ...base,
        model: EXAMPLE_MODEL,
        maxSteps: 0,
      }),
    ).toThrow()
    expect(() =>
      createClaudeAgentExecutionPlan({
        ...base,
        model: EXAMPLE_MODEL,
        maxBudgetUsd: Number.NaN,
      }),
    ).toThrow()
    expect(() =>
      createClaudeAgentExecutionPlan({
        ...base,
        model: EXAMPLE_MODEL,
        expectedVersion: "2.1.284",
      }),
    ).toThrow()
    expect(() =>
      createClaudeAgentExecutionPlan({
        ...base,
        model: EXAMPLE_MODEL,
        outputSchema: { ...CLAUDE_CODE_OUTPUT_SCHEMA, additionalProperties: true },
      }),
    ).toThrow()
    expect(() => assertClaudeCodeAdapterVersion("2.1.283 (Claude Code)\n")).not.toThrow()
  })

  it("normalizes one successful terminal result and builds a bounded trace", () => {
    const result = parseClaudeAgentExecution({
      context: CLAUDE_TRACE_CONTEXT,
      instruction: "task",
      capture: captured(successEvents()),
    })

    expect(result).toMatchObject({
      disposition: "completed",
      answer: "yes",
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 23,
        reportedCostUsd: 0.0125,
        cacheTokens: { read: 2, write: 3 },
      },
      trace: { schema: "goppi.eval_trace.v1" },
    })
    expect(JSON.stringify(result)).not.toContain("unused prose")
  })

  it.each([
    ["missing", successEvents({ init: { tools: undefined } }), "effective_tools_missing"],
    ["unknown", successEvents({ init: { tools: ["Read"] } }), "effective_tools_nonempty"],
    [
      "formatter plus environment tool",
      successEvents({ init: { tools: [CLAUDE_CODE_FORMATTER_NAME, "Read"] } }),
      "effective_tools_nonempty",
    ],
  ])("refuses %s effective tool declarations", (_label, events, reason) => {
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: captured(events),
      }),
    ).toEqual({ disposition: "infra", diagnostic: { kind: "unsupported", reason } })
  })

  it("refuses an observed environment tool call", () => {
    const events = successEvents()
    events.splice(
      1,
      0,
      envelope(2, {
        type: "assistant",
        message: {
          model: EXAMPLE_MODEL,
          content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: {} }],
        },
      }),
    )
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: captured(events),
      }),
    ).toEqual({
      disposition: "infra",
      diagnostic: { kind: "unsupported", reason: "tool_use_observed" },
    })
  })

  it("does not mistake answer text containing tool_use for an executed environment tool", () => {
    const events = successEvents({
      result: { structured_output: { answer: "tool_use descriptive data" } },
    })
    expect(parse(events)).toMatchObject({
      disposition: "completed",
      answer: "tool_use descriptive data",
    })
  })

  it("rejects mismatched formatter input, model, tool result, and session", () => {
    expect(
      parse(
        successEvents({
          formatter: { input: { answer: "different" } },
          result: { structured_output: { answer: "yes" } },
        }),
      ),
    ).toEqual({ disposition: "malformed" })
    expect(parse(successEvents({ formatter: { model: "claude-opus-4-20250514" } }))).toEqual({
      disposition: "malformed",
    })
    expect(parse(successEvents({ formatter: { resultToolUseId: "toolu_other" } }))).toEqual({
      disposition: "malformed",
    })
    expect(
      parse(successEvents({ result: { session_id: "550e8400-e29b-41d4-a716-446655440001" } })),
    ).toEqual({ disposition: "malformed" })
    const foreignSession = "550e8400-e29b-41d4-a716-446655440099"
    expect(
      parse(
        successEvents({
          init: { session_id: foreignSession },
          result: { session_id: foreignSession },
        }),
      ),
    ).toEqual({ disposition: "malformed" })
    expect(parse(successEvents({ init: { session_id: "not-a-uuid" } }))).toEqual({
      disposition: "malformed",
    })
    expect(
      parseClaudeAgentExecution({
        context: piTraceContext,
        instruction: "task",
        capture: captured(successEvents()),
      }),
    ).toEqual({ disposition: "malformed" })
  })

  it("distinguishes missing terminal and missing usage from malformed streams", () => {
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: captured([initEnvelope()]),
      }),
    ).toEqual({
      disposition: "infra",
      diagnostic: { kind: "unknown", reason: "terminal_result_missing" },
    })

    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: captured(successEvents({ result: { usage: undefined } })),
      }),
    ).toEqual({ disposition: "infra", diagnostic: { kind: "unknown", reason: "usage_missing" } })
  })

  it("rejects duplicate terminals and invalid usage without selecting one", () => {
    const duplicate = successEvents()
    duplicate.push(resultEnvelope(4))
    expect(parse(duplicate)).toEqual({ disposition: "malformed" })

    expect(parse(successEvents({ result: { usage: { ...usage(), input_tokens: -1 } } }))).toEqual({
      disposition: "malformed",
    })
    expect(
      parse(successEvents({ result: { usage: { ...usage(), output_tokens: Number.NaN } } })),
    ).toEqual({ disposition: "malformed" })
  })

  it("keeps a runner-reported outage as infra while retaining observed usage", () => {
    const capture = captured(
      successEvents({ result: { subtype: "error_during_execution", is_error: true } }),
    )
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture,
      }),
    ).toEqual({
      disposition: "infra",
      diagnostic: { kind: "runner_error", reason: "error_during_execution" },
    })
    expect(claudeCodeAgentRunner.estimateCompletedUsage(capture)).toMatchObject({
      totalTokens: 23,
      reportedCostUsd: 0.0125,
    })
  })

  it("accepts a zero-turn runner error but treats a null cost as unknown usage", () => {
    const zeroTurn = runnerErrorEvents()
    expect(parse(zeroTurn)).toEqual({
      disposition: "infra",
      diagnostic: { kind: "runner_error", reason: "error_during_execution" },
    })

    const noCost = successEvents({ result: { total_cost_usd: null } })
    expect(parse(noCost)).toEqual({
      disposition: "infra",
      diagnostic: { kind: "unknown", reason: "usage_missing" },
    })
  })

  it("classifies a schema answer over the byte limit as the agent answer", () => {
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: captured(successEvents()),
        answerLimitBytes: 2,
      }),
    ).toEqual({ disposition: "answer_byte_limit" })
  })

  it.each(ANSWER_SHAPES)("reads $shape", ({ events, numTurns, toolCalls }) => {
    const { capture, aborted } = capturedLines(shapeEvents(events, numTurns))
    expect(aborted).toBe(false)
    const result = parseClaudeAgentExecution({
      context: CLAUDE_TRACE_CONTEXT,
      instruction: "task",
      capture,
    })
    expect(result).toMatchObject({ disposition: "completed", answer: "yes" })
    const trace = JSON.stringify(Reflect.get(result, "trace"))
    for (const name of ["tool_use_count", "tool_result_count"])
      expect(trace).toContain(
        `{"key":"goppi.claude.formatter.${name}","value":{"intValue":"${toolCalls}"}}`,
      )
  })

  it("leaves the count of turns to Claude Code", () => {
    const answers = Array.from({ length: 5 }, (_, index) => block(`msg_${index}`, TEXT))
    const events = [...answers, block("msg_9", toolUse("toolu_1")), toolResult("toolu_1")]
    const { capture, aborted } = capturedLines(shapeEvents(events, 99))
    expect(aborted).toBe(false)
    expect(capture).not.toHaveProperty("controllerCause")
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture,
      }),
    ).toMatchObject({ disposition: "completed", answer: "yes" })
  })

  it("uses only the last input that the output tool accepted", () => {
    const parseShape = (events: readonly Event[]) =>
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture: capturedLines(shapeEvents(events, 2)).capture,
      })
    const other = toolUse("toolu_2", { answer: "other" })
    for (const events of [
      // The last accepted input is not the answer of the result; an earlier or a refused one is.
      [
        block("msg_1", toolUse("toolu_1")),
        toolResult("toolu_1"),
        block("msg_1", other),
        toolResult("toolu_2"),
      ],
      [
        block("msg_1", toolUse("toolu_1")),
        toolResult("toolu_1", true),
        block("msg_2", other),
        toolResult("toolu_2"),
      ],
      [block("msg_1", toolUse("toolu_1")), toolResult("toolu_1", true)],
      [block("msg_1", toolUse("toolu_1")), toolResult("toolu_other")],
      [
        block("msg_1", toolUse("toolu_1")),
        block("msg_1", toolUse("toolu_1", { answer: "other" })),
        toolResult("toolu_1"),
      ],
    ])
      expect(parseShape(events)).toEqual({ disposition: "malformed" })
    const accepted = [block("msg_2", toolUse("toolu_1")), toolResult("toolu_1")]
    // A result of no known use is a stream that Goppi did not read.
    expect(parseShape([toolResult("toolu_0", true), ...accepted])).toEqual({
      disposition: "malformed",
    })
    // Claude Code refuses a tool that Goppi did not offer. Any other end of its use is unsafe.
    const read = block("msg_1", { ...toolUse("toolu_0"), name: "Read" })
    expect(parseShape([read, toolResult("toolu_0", true), ...accepted])).toMatchObject({
      disposition: "completed",
      answer: "yes",
    })
    for (const results of [
      [],
      [toolResult("toolu_0")],
      [toolResult("toolu_0", true), toolResult("toolu_0")],
    ])
      expect(parseShape([read, ...results, ...accepted])).toMatchObject({
        disposition: "infra",
        diagnostic: { reason: "tool_use_observed" },
      })
  })

  it("counts an answer over the output limit of the model, and reads no message of the CLI", () => {
    const cli = (content: Event, error?: string): Event => ({
      type: "assistant",
      message: { id: "msg_cli", model: "<synthetic>", content: [content] },
      ...(error === undefined ? {} : { error }),
    })
    const result = (change: Event) => ({
      ...resultEnvelope(1, { is_error: true }).event,
      structured_output: undefined,
      ...change,
    })
    const read = (events: readonly Event[]) => {
      const { capture } = capturedLines([initEnvelope().event, ...events])
      return parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture,
      })
    }
    const long = { api_error: "max_output_tokens", api_error_status: null }
    const notice = cli(TEXT, "max_output_tokens")
    expect(read([block("msg_1", TEXT), notice, result(long)])).toEqual({
      disposition: "no_answer",
      diagnostic: { kind: "agent_end", reason: "max_output_tokens" },
    })
    // The provider failed, or no model answered.
    for (const events of [
      [block("msg_1", TEXT), notice, result({ ...long, api_error_status: 529 })],
      [block("msg_1", TEXT), cli(TEXT, "overloaded"), result(long)],
      [block("msg_1", TEXT), notice, result({ ...long, api_error: "invalid_request" })],
    ])
      expect(read(events)).toMatchObject({ disposition: "infra" })
    expect(read([notice, result(long)])).toEqual({ disposition: "malformed" })
    // A provider that gives its answers this name gets none of them accepted.
    expect(read([cli(toolUse("toolu_1")), toolResult("toolu_1"), resultEnvelope(1).event])).toEqual(
      { disposition: "malformed" },
    )
    expect(read([cli(TEXT), { ...result({}), is_error: false }])).toEqual({
      disposition: "malformed",
    })
  })

  it("takes only the progress lines of a long thinking out of the output", () => {
    const line = { type: "system", subtype: "thinking_tokens", estimated_tokens: 12 }
    expect(isClaudeProgressLine(`${JSON.stringify(line)}\n`)).toBe(true)
    for (const kept of [
      JSON.stringify({ ...line, subtype: "init" }),
      JSON.stringify({ ...line, type: "assistant" }),
      JSON.stringify(block("msg_1", { type: "text", text: JSON.stringify(line) })),
      JSON.stringify(resultEnvelope(1).event).replace("{", '{"thinking_tokens":0,'),
      JSON.stringify(line).slice(0, -1),
      "",
    ])
      expect(isClaudeProgressLine(kept)).toBe(false)
  })

  it.each([
    ["error_max_turns", "agent_budget", [block("msg_1", TEXT)], 2],
    [
      "error_max_turns",
      "agent_budget",
      [block("msg_1", toolUse("toolu_1", { answer: 5 })), toolResult("toolu_1", true)],
      2,
    ],
    // The CLI stops before it reads the input of the tool.
    ["error_max_budget_usd", "agent_budget", [block("msg_1", toolUse("toolu_1"))], 1],
    [
      "error_max_structured_output_retries",
      "no_answer",
      [block("msg_1", toolUse("toolu_1", { answer: 5 })), toolResult("toolu_1", true)],
      6,
    ],
    ["success", "no_answer", [block("msg_1", TEXT), block("msg_2", TEXT)], 2],
    // An empty second message prints no event, so the count can differ.
    ["success", "no_answer", [block("msg_1", TEXT)], 3],
  ] as const)(
    "counts a run that ends with %s as %s of the agent, but not after a provider error",
    (subtype, disposition, events, numTurns) => {
      const run = (extra: readonly Event[] = [], result: Event = {}) => {
        const terminal = {
          ...resultEnvelope(1, { subtype, is_error: subtype !== "success", num_turns: numTurns })
            .event,
          structured_output: undefined,
          ...result,
        }
        const { capture } = capturedLines([initEnvelope().event, ...extra, ...events, terminal])
        return parseClaudeAgentExecution({
          context: CLAUDE_TRACE_CONTEXT,
          instruction: "task",
          capture,
        })
      }
      expect(run()).toEqual({ disposition, diagnostic: { kind: "agent_end", reason: subtype } })
      const missing = { disposition: "infra" }
      expect(run([retryEvent({ error_status: 529, error: "overloaded" }).event])).toMatchObject(
        missing,
      )
      expect(run([], { api_error_status: 529 })).toMatchObject(missing)
      expect(run([], { usage: undefined })).toMatchObject(missing)
      // Without output tokens, no model answered.
      expect(run([], { usage: { ...usage(), output_tokens: 0 } })).toMatchObject(
        subtype === "error_max_budget_usd" ? { disposition } : missing,
      )
      expect(
        run([{ ...block("msg_0", TEXT), message: { model: "other", content: [TEXT] } }]),
      ).toEqual({ disposition: "malformed" })
      expect(run([{ type: "result" }])).toEqual({ disposition: "malformed" })
      // A tool of another name is refused at each end.
      expect(run([block("msg_1", { ...toolUse("toolu_0"), name: "Read" })])).toMatchObject({
        ...missing,
        diagnostic: { reason: "tool_use_observed" },
      })
    },
  )

  it("aborts malformed JSON and invalid UTF-8 without manufacturing a terminal", () => {
    for (const bytes of [new TextEncoder().encode("{not-json}\n"), Uint8Array.of(0xff)]) {
      const abortController = new AbortController()
      const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
      controller.onStdoutChunk(bytes, "100")
      const capture = controller.finish()
      expect(abortController.signal.aborted).toBe(true)
      expect(capture.malformed).toBe(true)
      expect(
        parseClaudeAgentExecution({
          context: CLAUDE_TRACE_CONTEXT,
          instruction: "task",
          capture,
        }),
      ).toEqual({
        disposition: "malformed",
      })
    }
  })

  it("rejects an oversized multi-line capture before storing any event", () => {
    const abortController = new AbortController()
    const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
    const bytes = new Uint8Array(CLAUDE_CODE_CAPTURE_LIMIT_BYTES + 1)
    bytes.fill("\n".charCodeAt(0))
    controller.onStdoutChunk(bytes, "100")

    expect(abortController.signal.aborted).toBe(true)
    const capture = controller.finish()
    expect(capture.malformed).toBe(true)
    expect(capture.captures).toMatchObject({ events: [] })
  })
})

describe("installed Claude Code report", () => {
  const reported = { cli_version: "2.1.341", authentication: "api_key" }

  it("names the version of a run that behaves as tested", () => {
    expect(report(nativeEvents())).toEqual(reported)
  })

  it.each([
    [
      "another version",
      nativeEvents({ init: { claude_code_version: "2.1.354" } }),
      { ...reported, cli_version: "2.1.354", stop: "cli_version_changed" },
    ],
    [
      "a sign-in without the key",
      nativeEvents({ init: { apiKeySource: "none" } }),
      { cli_version: "2.1.341", stop: "authentication_changed" },
    ],
    [
      "no version",
      nativeEvents({ init: { claude_code_version: undefined } }),
      { authentication: "api_key", stop: "output_changed" },
    ],
    [
      "an unreadable version",
      nativeEvents({ init: { claude_code_version: "next" } }),
      { authentication: "api_key", stop: "output_changed" },
    ],
    [
      "an environment tool",
      nativeEvents({ init: { tools: [CLAUDE_CODE_FORMATTER_NAME, "Read"] } }),
      { ...reported, stop: "tools_changed" },
    ],
    [
      "no tool list",
      nativeEvents({ init: { tools: undefined } }),
      { ...reported, stop: "output_changed" },
    ],
    [
      "another session",
      nativeEvents({ init: { session_id: "550e8400-e29b-41d4-a716-446655440001" } }),
      { ...reported, stop: "output_changed" },
    ],
    ["no init event", nativeEvents().slice(1), { stop: "output_changed" }],
    ["no result event", nativeEvents().slice(0, -1), { ...reported, stop: "output_changed" }],
    [
      "a result without the formatted answer",
      nativeEvents({ result: { structured_output: undefined } }),
      { ...reported, stop: "output_changed" },
    ],
    [
      "a result without usage",
      nativeEvents({ result: { usage: undefined } }),
      { ...reported, stop: "output_changed" },
    ],
    [
      "two init events",
      [...nativeEvents().slice(0, 1), ...nativeEvents()],
      { ...reported, stop: "output_changed" },
    ],
    [
      "an answer of another model",
      nativeEvents({ model: `${EXAMPLE_MODEL}-20260101` }),
      { ...reported, stop: "model_changed", answer_model: `${EXAMPLE_MODEL}-20260101` },
    ],
  ])("stops the run for %s", (_label, events, expected) => {
    expect(report(events)).toEqual(expected)
  })

  it("names no failure of the agent for an attempt that stops the run", () => {
    const failed = { agent_failure: "agent_budget" }
    const stopped = { stop: "output_changed" }
    expect(RunnerReportSchema.safeParse(failed).success).toBe(true)
    expect(RunnerReportSchema.safeParse(stopped).success).toBe(true)
    expect(RunnerReportSchema.safeParse({ ...failed, ...stopped }).success).toBe(false)
  })

  it("keeps the model name of an answer only for an answer that stops the run", () => {
    expect(
      RunnerReportSchema.safeParse({ stop: "model_changed", answer_model: "claude-x" }).success,
    ).toBe(true)
    for (const report of [
      { stop: "tools_changed", answer_model: "claude-x" },
      { answer_model: "claude-x" },
      { stop: "model_changed", answer_model: "claude x" },
      { stop: "model_changed", answer_model: "sk-ant-0123" },
    ])
      expect(RunnerReportSchema.safeParse(report).success).toBe(false)
  })

  it.each([
    ["before its first event", []],
    ["after its first event", nativeEvents().slice(0, 1)],
  ])("tells a CLI that failed %s from one with another output format", (_label, events) => {
    const known = events.length === 0 ? {} : reported
    expect(report(events, { end: { kind: "failed", exitCode: 134 } })).toEqual({
      ...known,
      exit_code: 134,
      stop: "cli_failed",
    })
    const killed = report(events, { end: { kind: "failed", signal: "SIGSEGV" } })
    expect(killed).toEqual({ ...known, exit_signal: "SIGSEGV", stop: "cli_failed" })
    expect(stopsRun(killed) && runnerStopReason(killed)).toBe(
      "Claude Code ended with an error before it printed a result (signal SIGSEGV)",
    )
    expect(report(events)).toEqual({ ...known, stop: "output_changed" })
  })

  it("knows a start without bubblewrap only from the line of a CLI that printed no event", () => {
    const end = { kind: "failed", exitCode: 1 } as const
    const line = "Claude Code could not start: bubblewrap is required for subprocess env scrubbing."
    expect(report([], { end, errorOutput: `warning: canary\n${line}\r\n` })).toEqual({
      exit_code: 1,
      stop: "bubblewrap_required",
    })
    const other = { exit_code: 1, stop: "cli_failed" }
    for (const errorOutput of [null, "", "another error", `the task quotes "${line}"`])
      expect(report([], { end, errorOutput })).toEqual(other)
    const started = nativeEvents().slice(0, 1)
    expect(report(started, { end, errorOutput: line })).toEqual({ ...reported, ...other })
    expect(report([], { end: { kind: "stopped" }, errorOutput: line })).toEqual({})
  })

  it("tells an error inside an answer from other errors without a name", () => {
    const [init, ...failed] = failedEvents({ kind: "unknown", text: "API Error: canary" })
    const started = envelope(149, block("msg_1", TEXT))
    const inside = report([init, started, ...failed])
    expect(inside).toEqual({ ...reported, error: "error_after_answer_start" })
    // The disposition of the case does not depend on the name of its error.
    const inOrder = [init, started, ...failed].map((item, index) =>
      envelope(index, Object(item).event),
    )
    expect(parse(inOrder)).toMatchObject({ disposition: "infra" })
    const [line] = runnerErrorLines([inside, inside])
    expect(line).toContain("an error in 2 attempts (error_after_answer_start).")
    expect(line?.match(/The answer had started when the error came/gu)).toHaveLength(1)
    expect(line).not.toContain("canary")
    const unnamed = { ...reported, error: "unknown" }
    expect(report([init, ...failed])).toEqual(unnamed)
    // The error of the next request does not belong to the answer before it.
    const next = envelope(149, { type: "user", message: { content: [TEXT] } })
    expect(report([init, started, next, ...failed])).toEqual(unnamed)
    const withStatus = failedEvents({ kind: "unknown", status: 400 }).slice(1)
    const rejected = report([init, started, ...withStatus])
    expect(rejected).toEqual({ ...unnamed, http_status: 400 })
    expect(runnerErrorLines([rejected])[0]).toContain("The provider did not accept the request.")
  })

  it("keeps the exit code of a CLI that failed after its result, and not beside a named error", () => {
    const end = { kind: "failed", exitCode: 1 } as const
    expect(report(nativeEvents(), { end })).toEqual({ ...reported, exit_code: 1 })
    const refused = nativeEvents({
      result: { is_error: true, api_error_status: 401, structured_output: undefined },
    })
    expect(report(refused, { end })).not.toHaveProperty("exit_code")
  })

  it("does not blame the CLI for a killed process, a runner error, or the model's own answer", () => {
    expect(report([], { end: { kind: "stopped" } })).toEqual({})
    expect(report(nativeEvents().slice(0, 1), { end: { kind: "stopped" } })).toEqual(reported)
    expect(
      report(
        nativeEvents({
          result: { subtype: "error_max_turns", is_error: true, structured_output: undefined },
        }),
      ),
    ).toEqual({ ...reported, error: "error_max_turns", agent_failure: "agent_budget" })
    // The model answered in prose and never used the output tool.
    expect(
      report([
        ...nativeEvents().slice(0, 1),
        ...nativeEvents({ result: { structured_output: undefined } }).slice(-1),
      ]),
    ).toEqual({ ...reported, agent_failure: "no_answer" })
  })

  it("stops when a run ended well and Goppi still cannot read its answer", () => {
    const [init, assistant] = nativeEvents()
    const last = (change: Event) => nativeEvents({ result: change }).slice(-1)
    const stopped = { ...reported, stop: "output_changed" }
    expect(report([init, assistant, ...last({})])).toEqual(stopped)
    expect(report(nativeEvents({ result: { structured_output: { answer: "other" } } }))).toEqual(
      stopped,
    )
    // An answer without a use of the output tool.
    expect(report([init, ...last({ num_turns: 1 })])).toEqual(stopped)
  })

  it("lets only a refused call of another tool pass", () => {
    const run = (tools: readonly string[], ...bash: readonly Event[]) => {
      const events = [
        { ...nativeEvents({ init: { tools } })[0]?.event },
        block("msg_1", { ...toolUse("toolu_bash"), name: "Bash" }),
        ...bash,
        block("msg_2", toolUse("toolu_1")),
        toolResult("toolu_1"),
        resultEnvelope(1).event,
      ]
      const { capture } = capturedLines(events)
      return {
        stop: reportClaudeNativeRun({
          context: { ...CLAUDE_TRACE_CONTEXT, claude_cli_version: "2.1.341" },
          capture,
          end: { kind: "succeeded" },
          errorOutput: "",
        }).stop,
        result: parseClaudeAgentExecution({
          context: CLAUDE_TRACE_CONTEXT,
          instruction: "task",
          capture,
        }),
      }
    }
    const refused = toolResult("toolu_bash", true)
    const observed = {
      stop: undefined,
      result: { disposition: "infra", diagnostic: { reason: "tool_use_observed" } },
    }
    expect(run([CLAUDE_CODE_FORMATTER_NAME], refused)).toMatchObject({
      stop: undefined,
      result: { disposition: "completed", answer: "yes" },
    })
    expect(run([CLAUDE_CODE_FORMATTER_NAME], toolResult("toolu_bash"))).toMatchObject(observed)
    expect(run([CLAUDE_CODE_FORMATTER_NAME])).toMatchObject(observed)
    // A CLI that offers the tool stops the run, also when it refused this call.
    expect(run([CLAUDE_CODE_FORMATTER_NAME, "Bash"], refused)).toMatchObject({
      stop: "tools_changed",
      result: { disposition: "infra", diagnostic: { reason: "effective_tools_nonempty" } },
    })
  })

  it("does not stop when the model gave no input that the output tool accepts", () => {
    const [init] = nativeEvents()
    const [result] = nativeEvents({ result: { structured_output: undefined } }).slice(-1)
    const refused = [
      block("msg_1", toolUse("toolu_1", { answer: 5 })),
      toolResult("toolu_1", true),
      block("msg_2", TEXT),
    ].map((event) => envelope(2, event))
    const unanswered = { ...reported, agent_failure: "no_answer" }
    expect(report([init, ...refused, result])).toEqual(unanswered)
    const prose = [block("msg_1", TEXT), block("msg_2", TEXT)].map((event) => envelope(2, event))
    expect(report([init, ...prose, result])).toEqual(unanswered)
    // A killed process and a crash do not say how the model ended.
    expect(report([init, ...prose, result], { end: { kind: "stopped" } })).toEqual(reported)
    expect(
      report([init, ...prose, result], { end: { kind: "failed", signal: "SIGKILL" } }),
    ).toEqual({ ...reported, exit_signal: "SIGKILL" })
  })

  it("does not count a model that writes text and then refuses as a failure of the agent", () => {
    const [init] = nativeEvents()
    const refusal = { is_error: true, stop_reason: "refusal", structured_output: undefined }
    const [result] = nativeEvents({ result: refusal }).slice(-1)
    const notice = { model: "<synthetic>", stop_reason: "refusal", content: [TEXT] }
    const events = [
      init,
      envelope(2, block("msg_1", TEXT)),
      envelope(3, { type: "assistant", message: notice }),
      result,
    ]
    expect(parse(events)).toMatchObject({ disposition: "infra" })
    const refused = report(events)
    expect(refused).not.toHaveProperty("agent_failure")
    expect(refused).not.toHaveProperty("stop")
  })

  it.each([
    ["a refused key", { status: 401, kind: "authentication_failed" }, "api_key_refused"],
    ["a key without the permission", { status: 403, kind: "unknown" }, "api_key_refused"],
    ["a missing credential", { kind: "no_credential" }, "api_key_refused"],
    [
      "a key of the whole organization",
      {
        status: 400,
        kind: "unknown",
        text: "API Error: 400 This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header",
      },
      "workspace_required",
    ],
    ["another bad request", { status: 400, kind: "unknown", text: "API Error: 400" }, undefined],
    ["a payment error", { status: 402, kind: "billing_error" }, "billing_refused"],
    ["a payment error without a known kind", { status: 402, kind: "unknown" }, "billing_refused"],
    ["an empty balance", { status: 400, kind: "billing_error" }, "billing_refused"],
    // The CLI gives this name to each error whose text names the credit balance.
    ["an error inside an answer that names the balance", { kind: "billing_error" }, undefined],
    ["a server error that names the balance", { status: 500, kind: "billing_error" }, undefined],
    ["an overload that names the balance", { status: 529, kind: "billing_error" }, undefined],
    ["an unknown model without a status", { kind: "model_not_found" }, undefined],
    ["a server error that names a model", { status: 500, kind: "model_not_found" }, undefined],
    ["a model or an address", { status: 404, kind: "model_not_found" }, "model_not_found"],
    ["an address without a known kind", { status: 404, kind: "unknown" }, "model_not_found"],
    ["an unreadable reply", { kind: "unexpected_response" }, undefined],
    ["another server error", { status: 500, kind: "server_error" }, undefined],
    ["a rate limit", { status: 429, kind: "rate_limit" }, undefined],
    ["a server error", { status: 529, kind: "server_error" }, undefined],
  ])("records the kind of %s and stops only for a refusal", (_label, error, stop) => {
    expect(report(failedEvents(error))).toEqual({
      ...reported,
      error: error.kind,
      ...("status" in error ? { http_status: error.status } : {}),
      ...(stop === undefined ? {} : { stop }),
    })
  })

  it("counts only the attempts that the run itself counts as failures of the agent", () => {
    const limited: RunnerReport = { error: "error_max_turns", agent_failure: "agent_budget" }
    const unanswered: RunnerReport = { agent_failure: "no_answer" }
    const missing: RunnerReport = { error: "overloaded", http_status: 529 }
    const lines = runnerErrorLines([limited, missing], [limited, unanswered, missing])
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain(
      "a limit of the case in 1 attempt (error_max_turns). Each one counts",
    )
    expect(lines[1]).toContain(
      "In 2 attempts from before the interruption, the model used up a limit of the case or gave no answer (error_max_turns). This run counts them as missing, not as failures of the agent.",
    )
    expect(lines[2]).toContain("Claude Code reported an error in 2 attempts (overloaded, HTTP 529)")
    expect(runnerErrorLines([], [unanswered])).toEqual([
      "In 1 attempt from before the interruption, the model used up a limit of the case or gave no answer. This run counts it as missing, not as a failure of the agent.",
    ])
  })

  it("keeps no error text and no error of a run that ended well", () => {
    const refused = report(
      failedEvents({ status: 418, kind: "Key sk-synthetic was refused", text: "sk-synthetic" }),
    )
    expect(refused).toEqual({ ...reported, error: "unknown", http_status: 418 })
    const retried = [
      ...nativeEvents().slice(0, 1),
      retryEvent({ error_status: 429, error: "rate_limit" }),
      ...nativeEvents().slice(1),
    ]
    expect(report(retried)).toEqual(reported)
    // Killed while it still waited: the last retry is the only account of the cause.
    expect(report(retried.slice(0, 2), { end: { kind: "stopped" } })).toEqual({
      ...reported,
      error: "rate_limit",
      http_status: 429,
    })
  })

  it("ends the process at the first retry of a refused key, not of a rate limit", () => {
    const run = (retry: Readonly<Record<string, unknown>>) => {
      const abortController = new AbortController()
      const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
      const lines = [...nativeEvents().slice(0, 1), retryEvent(retry)].map(({ event }) =>
        JSON.stringify(event),
      )
      controller.onStdoutChunk(new TextEncoder().encode(`${lines.join("\n")}\n`), "100")
      return {
        aborted: abortController.signal.aborted,
        report: reportClaudeNativeRun({
          context: { ...CLAUDE_TRACE_CONTEXT, claude_cli_version: "2.1.341" },
          capture: controller.finish(),
          end: { kind: "stopped" },
          errorOutput: "",
        }),
      }
    }
    expect(run({ error_status: 401, error: "authentication_failed" })).toEqual({
      aborted: true,
      report: {
        ...reported,
        error: "authentication_failed",
        http_status: 401,
        stop: "api_key_refused",
      },
    })
    expect(run({ error_status: 402, error: "billing_error" })).toMatchObject({
      aborted: true,
      report: { stop: "billing_refused" },
    })
    expect(run({ error_status: 404, error: "model_not_found" })).toMatchObject({
      aborted: true,
      report: { stop: "model_not_found" },
    })
    for (const [error_status, error] of [
      [429, "rate_limit"],
      [500, "server_error"],
      [529, "overloaded"],
      [500, "billing_error"],
      [529, "billing_error"],
    ])
      expect(run({ error_status, error }).aborted).toBe(false)
  })

  it("stops for a whole line that is not JSON, but not for a line cut short by a kill", () => {
    const init = JSON.stringify(nativeEvents()[0]?.event)
    const captureOf = (stdout: string) => {
      const abortController = new AbortController()
      const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
      controller.onStdoutChunk(new TextEncoder().encode(stdout), "100")
      return controller.finish()
    }
    const context = { ...CLAUDE_TRACE_CONTEXT, claude_cli_version: "2.1.341" }
    expect(
      reportClaudeNativeRun({
        context,
        capture: captureOf(`${init}\nUpdate available\n`),
        end: { kind: "stopped" },
        errorOutput: "",
      }),
    ).toEqual({ ...reported, stop: "output_changed" })
    expect(
      reportClaudeNativeRun({
        context,
        capture: captureOf(`${init}\n{"type":"assis`),
        end: { kind: "stopped" },
        errorOutput: "",
      }),
    ).toEqual(reported)
  })
})

function report(
  events: readonly unknown[],
  options: Readonly<{ end: RunnerProcessEnd; errorOutput?: string | null }> = {
    end: { kind: "succeeded" },
  },
) {
  return reportClaudeNativeRun({
    context: { ...CLAUDE_TRACE_CONTEXT, claude_cli_version: "2.1.341" },
    capture: captured(events),
    end: options.end,
    errorOutput: options.errorOutput ?? null,
  })
}

function nativeEvents(
  change: Readonly<{
    init?: Readonly<Record<string, unknown>>
    result?: Readonly<Record<string, unknown>>
    model?: string
  }> = {},
) {
  const answer = change.model === undefined ? {} : { formatter: { model: change.model } }
  return successEvents(answer).map(({ observed_at_unix_nano, event }) => ({
    observed_at_unix_nano,
    event: Object.fromEntries(
      Object.entries({
        ...event,
        ...(event["type"] === "system"
          ? {
              claude_code_version: "2.1.341",
              apiKeySource: "ANTHROPIC_API_KEY",
              ...change.init,
            }
          : {}),
        ...(event["type"] === "result" ? change.result : {}),
      }).filter(([, value]) => value !== undefined),
    ),
  }))
}

/** The events Claude Code prints when the provider answers a request with an error. */
function failedEvents(error: Readonly<{ kind: string; status?: number; text?: string }>) {
  const text = error.text ?? ""
  const status = error.status ?? null
  return [
    ...nativeEvents().slice(0, 1),
    {
      observed_at_unix_nano: "150",
      event: {
        type: "assistant",
        message: { model: "<synthetic>", content: [{ type: "text", text }] },
        error: error.kind,
        api_error_status: status,
      },
    },
    ...nativeEvents({
      result: {
        is_error: true,
        num_turns: 1,
        api_error_status: status,
        structured_output: undefined,
        result: text,
      },
    }).slice(-1),
  ]
}

function retryEvent(change: Readonly<Record<string, unknown>>) {
  return {
    observed_at_unix_nano: "1",
    event: { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, ...change },
  }
}

function parse(events: readonly unknown[]) {
  return parseClaudeAgentExecution({
    context: CLAUDE_TRACE_CONTEXT,
    instruction: "task",
    capture: captured(events),
  })
}

function captured(events: readonly unknown[]) {
  return {
    captures: { events },
    malformed: false,
    turnStarts: events.filter((value) => capturedEventType(value) === "assistant").length,
  } as const
}

function block(id: string | undefined, content: Event): Event {
  return { type: "assistant", message: { id, model: EXAMPLE_MODEL, content: [content] } }
}

function toolUse(id: string, input: unknown = { answer: "yes" }): Event {
  return { type: "tool_use", id, name: CLAUDE_CODE_FORMATTER_NAME, input }
}

function toolResult(id: string, refused = false): Event {
  const content = refused ? "Output does not match required schema" : "formatter accepted"
  return {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: id, content, ...(refused ? { is_error: true } : {}) },
      ],
    },
  }
}

function shapeEvents(events: readonly Event[], numTurns: number): readonly Event[] {
  return [initEnvelope().event, ...events, resultEnvelope(1, { num_turns: numTurns }).event]
}

/** Reads the events as they come from the process, one line in each chunk. */
function capturedLines(events: readonly Event[]) {
  const abortController = new AbortController()
  const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
  for (const [index, event] of events.entries())
    controller.onStdoutChunk(encodedLines([event]), String(100 + index))
  return { capture: controller.finish(), aborted: abortController.signal.aborted }
}

function capturedEventType(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const event = Reflect.get(value, "event")
  if (typeof event !== "object" || event === null || Array.isArray(event)) return undefined
  return Reflect.get(event, "type")
}

function successEvents(
  overrides: Readonly<{
    init?: Readonly<{ tools?: readonly string[] | undefined; session_id?: string }>
    formatter?: Readonly<{
      name?: string
      model?: string
      input?: unknown
      toolUseId?: string
      resultToolUseId?: string
    }>
    result?: Readonly<{
      subtype?: string
      is_error?: boolean
      usage?: ReturnType<typeof usage> | undefined
      num_turns?: number
      total_cost_usd?: number | null
      structured_output?: unknown
      session_id?: string
    }>
  }> = {},
): Array<ReturnType<typeof envelope>> {
  const structuredOutput = overrides.result?.structured_output ?? { answer: "yes" }
  const toolUseId = overrides.formatter?.toolUseId ?? "toolu_structured_output"
  return [
    initEnvelope(overrides.init),
    envelope(2, {
      type: "assistant",
      message: {
        model: overrides.formatter?.model ?? EXAMPLE_MODEL,
        content: [
          {
            type: "tool_use",
            id: toolUseId,
            name: overrides.formatter?.name ?? CLAUDE_CODE_FORMATTER_NAME,
            input: overrides.formatter?.input ?? structuredOutput,
          },
        ],
      },
    }),
    envelope(3, {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: overrides.formatter?.resultToolUseId ?? toolUseId,
            content: "formatter accepted",
          },
        ],
      },
    }),
    resultEnvelope(4, overrides.result),
  ]
}

function runnerErrorEvents() {
  return [
    initEnvelope(),
    resultEnvelope(2, {
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
    }),
  ]
}

function initEnvelope(
  overrides: Readonly<{ tools?: readonly string[] | undefined; session_id?: string }> = {},
) {
  return envelope(1, {
    type: "system",
    subtype: "init",
    session_id: overrides.session_id ?? SESSION_ID,
    ...(Object.hasOwn(overrides, "tools")
      ? { tools: overrides.tools }
      : { tools: [CLAUDE_CODE_FORMATTER_NAME] }),
  })
}

function resultEnvelope(
  observed: number,
  overrides: Readonly<{
    subtype?: string
    is_error?: boolean
    usage?: ReturnType<typeof usage> | undefined
    num_turns?: number
    total_cost_usd?: number | null
    structured_output?: unknown
    session_id?: string
  }> = {},
) {
  return envelope(observed, {
    type: "result",
    subtype: overrides.subtype ?? "success",
    is_error: overrides.is_error ?? false,
    num_turns: overrides.num_turns ?? 2,
    session_id: overrides.session_id ?? SESSION_ID,
    total_cost_usd: overrides.total_cost_usd === undefined ? 0.0125 : overrides.total_cost_usd,
    ...(Object.hasOwn(overrides, "usage") ? { usage: overrides.usage } : { usage: usage() }),
    result: "unused prose",
    structured_output: overrides.structured_output ?? { answer: "yes" },
  })
}

function usage() {
  return {
    input_tokens: 11,
    output_tokens: 7,
    cache_read_input_tokens: 2,
    cache_creation_input_tokens: 3,
  }
}

function envelope(observed: number, event: Readonly<Record<string, unknown>>) {
  return { observed_at_unix_nano: String(observed), event }
}

function encodedLines(events: readonly unknown[]): Uint8Array {
  return new TextEncoder().encode(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
}
