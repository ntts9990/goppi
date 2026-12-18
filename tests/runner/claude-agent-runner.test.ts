import { describe, expect, it } from "vitest"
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
  parseClaudeAgentExecution,
} from "../../src/runner/claude-agent-runner.js"
import { piTraceContext } from "../adapters/fixtures.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"

const SESSION_ID = "550e8400-e29b-41d4-a716-446655440000"
const CLAUDE_TRACE_CONTEXT = {
  ...piTraceContext,
  claude_session_id: SESSION_ID,
  claude_model: EXAMPLE_MODEL,
} as const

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

  it("requires the observed one-assistant plus one-formatter turn relation", () => {
    expect(parse(successEvents({ result: { num_turns: 2 } }))).toMatchObject({
      disposition: "completed",
    })
    expect(parse(successEvents({ result: { num_turns: 1 } }))).toEqual({
      disposition: "malformed",
    })
    expect(parse(successEvents({ result: { num_turns: 3 } }))).toEqual({
      disposition: "malformed",
    })
  })

  it("aborts capture on max steps plus one and preserves the controller cause", () => {
    const abortController = new AbortController()
    const controller = createClaudeAgentCaptureController({ maxSteps: 1, abortController })
    controller.onStdoutChunk(
      encodedLines([
        initEnvelope().event,
        { type: "assistant", message: { content: [{ type: "text", text: "one" }] } },
        { type: "assistant", message: { content: [{ type: "text", text: "two" }] } },
      ]),
      "100",
    )

    expect(abortController.signal.aborted).toBe(true)
    const capture = controller.finish()
    expect(capture).toMatchObject({
      controllerCause: "agent_budget",
      malformed: false,
      turnStarts: 2,
    })
    expect(
      parseClaudeAgentExecution({
        context: CLAUDE_TRACE_CONTEXT,
        instruction: "task",
        capture,
      }),
    ).toEqual({
      disposition: "agent_budget",
    })
  })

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

function parse(events: readonly unknown[]) {
  return parseClaudeAgentExecution({
    context: CLAUDE_TRACE_CONTEXT,
    instruction: "task",
    capture: captured(events),
  })
}

function captured(events: readonly unknown[]) {
  return {
    captures: { max_steps: 1, events },
    malformed: false,
    turnStarts: events.filter((value) => capturedEventType(value) === "assistant").length,
  } as const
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
