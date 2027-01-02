import { describe, expect, it } from "vitest"

import { type PiCaptureEnvelope, PiCaptureEnvelopeSchema } from "../../src/adapters/types.js"
import { CanonicalJsonError } from "../../src/content-addressing/canonical-json.js"
import {
  capturedSelectedModel,
  completedAssistantReporting,
  createPiLiveCaptureController,
  createPiStdoutLines,
  estimateCompletedAssistantUsage,
  firstRejection,
  PI_EVENT_MAX_DEPTH,
  PiStdoutNotUtf8Error,
  parsePiLiveExecution,
  piLineRejection,
  piStreamEndRejection,
} from "../../src/runner/pi-live.js"
import { recordPiSelectedModel } from "../../src/runner/pi-response-model.js"
import { capture, piAssistantMessage, piTraceContext, piUsage } from "../adapters/fixtures.js"

describe("Pi live parsing", () => {
  // A capture the reader would have refused reaches no digest: the parse refuses it, never throws.
  it("parses captures goppi's canonical JSON cannot hold as malformed instead of throwing", () => {
    const captures = settledStream("answer", "stop").map((value) => {
      const event = (value as { event: { type: string; message?: object } }).event
      return event.type === "message_end"
        ? capture(
            { ...event, message: { ...event.message, scale: Number.POSITIVE_INFINITY } },
            "104",
          )
        : value
    })

    expect(
      parsePiLiveExecution({ context: piTraceContext, instruction: "task", captures }),
    ).toEqual({ disposition: "malformed" })
    // A value only goppi can build, such as a Date, is a goppi defect: it still throws.
    const built = settledStream("answer", "stop").map((value) => {
      const event = (value as { event: { type: string; message?: object } }).event
      return event.type === "message_end"
        ? capture({ ...event, message: { ...event.message, at: new Date(0) } }, "104")
        : value
    })
    expect(() =>
      parsePiLiveExecution({ context: piTraceContext, instruction: "task", captures: built }),
    ).toThrow(TypeError)
  })

  it("returns the settled assistant answer transiently while keeping durable artifacts redacted", () => {
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "private task",
      captures: settledStream("answer canary", "stop"),
    })

    expect(result).toMatchObject({
      disposition: "completed",
      observation: { instruction: "private task", assistant_output: "answer canary" },
    })
    if (result.disposition !== "completed") throw new Error("expected completion")
    expect(
      JSON.stringify({ trace: result.trace, log: result.log, receipt: result.receipt }),
    ).not.toContain("answer canary")
    expect(JSON.stringify(result.observation)).not.toContain("thinking canary")
  })

  /**
   * When the provider fails before any assistant message completes, Pi can still emit
   * `agent_end` and exit 0. Nothing completed, so nothing was billed in a way Pi could report,
   * and the attempt is a transport failure rather than an unexplained one. The provider's own
   * message is carried so a later reader can tell the two apart; the model's answer and
   * thinking still never leave the parser.
   */
  it("classifies a terminal error with no completed message as a transport failure", () => {
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: settledStream("", "error", "Connection error."),
    })

    expect(result).toEqual({
      disposition: "agent_transport",
      transport: {
        providerError: { kind: "connection_failed", status_code: null },
        completedAssistantMessages: 0,
      },
    })
    expect(result).not.toHaveProperty("trace")
    expect(result).not.toHaveProperty("usage")
    expect(JSON.stringify(result)).not.toContain("thinking canary")
  })

  /**
   * When an attempt is billed for a completed turn and then loses the provider connection, the
   * unit is still missing because there is no model turn to score. The cause now travels with
   * it, and the caller uses it to wait for the endpoint before starting the next attempt into
   * the same dead network.
   */
  it("keeps a terminal error after a completed message an infrastructure failure", () => {
    const completed = piAssistantMessage(piUsage(2), "working")
    const failed = {
      ...piAssistantMessage(zeroUsage(), ""),
      content: [],
      stopReason: "error",
      errorMessage: "Connection error.",
    }

    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: [
        capture({ type: "session", version: 3, id: "s", timestamp: "now", cwd: "/work" }, "1"),
        capture({ type: "agent_start" }, "2"),
        ...turn(completed, 3n),
        ...turn(failed, 7n),
        capture({ type: "agent_end", messages: [], willRetry: false }, "11"),
        capture({ type: "agent_settled" }, "12"),
      ],
    })

    // The billing rule still owns the outcome: the completed turn was billed, so the caller
    // charges it and continues. It is not a transport failure, and the outage is reported
    // beside that fact rather than in place of it.
    expect(result).toEqual({
      disposition: "infra",
      outage: {
        providerError: { kind: "connection_failed", status_code: null },
        completedAssistantMessages: 1,
      },
    })
    expect(result).not.toHaveProperty("transport")
    expect(JSON.stringify(result)).not.toContain("working")
  })

  it("counts only the billed turns when a rollout drops several turns in", () => {
    const first = piAssistantMessage(piUsage(2), "first")
    const second = piAssistantMessage(piUsage(3), "second")
    const failed = {
      ...piAssistantMessage(zeroUsage(), ""),
      content: [],
      stopReason: "error",
      errorMessage: "Connection error.",
    }

    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: [
        capture({ type: "session", version: 3, id: "s", timestamp: "now", cwd: "/work" }, "1"),
        capture({ type: "agent_start" }, "2"),
        ...turn(first, 3n),
        ...turn(second, 7n),
        ...turn(failed, 11n),
        capture({ type: "agent_end", messages: [], willRetry: false }, "15"),
        capture({ type: "agent_settled" }, "16"),
      ],
    })

    // The failed turn is unbilled, so it is not one of the completed messages it ended.
    expect(result).toMatchObject({
      disposition: "infra",
      outage: { completedAssistantMessages: 2 },
    })
  })

  it("does not call a controller-aborted terminal error a transport failure", () => {
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("", "error", "Connection error."),
        controllerCause: "agent_budget",
      }),
    ).toEqual({ disposition: "infra" })
  })

  it("reports an unknown kind when Pi reports no usable error text", () => {
    for (const reported of [undefined, "   ", 42]) {
      const result = parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("", "error", reported),
      })

      expect(result).toMatchObject({
        disposition: "agent_transport",
        transport: { providerError: { kind: "unknown", status_code: null } },
      })
    }
  })

  it("keeps the kind and the status code of a provider error and none of its text", () => {
    const text = `401: {"message":"Incorrect API key provided: fake-key****cdef"} ${"x".repeat(400)}`
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("", "error", text),
      }),
    ).toEqual({
      disposition: "agent_transport",
      transport: {
        providerError: { kind: "authentication", status_code: 401 },
        completedAssistantMessages: 0,
      },
    })
  })

  it("keeps an absent or unreadable stream a cost-unknown malformed parse", () => {
    expect(
      parsePiLiveExecution({ context: piTraceContext, instruction: "task", captures: [] }),
    ).toEqual({ disposition: "malformed" })
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: [capture({ type: "agent_start" }, "1")],
      }),
    ).toEqual({ disposition: "malformed" })
  })

  /**
   * A settled stream can record usage and exit 0 while the final assistant message holds no
   * text. That is the agent finishing without an answer, not a stream goppi failed to read.
   */
  it.each([
    ["no content", "stop", []],
    ["only thinking", "stop", [{ type: "thinking", thinking: "thinking canary" }]],
    ["only thinking at the output cap", "length", [{ type: "thinking", thinking: "cut" }]],
  ])("reports a settled final message with %s (%s) as no_answer", (_label, stopReason, content) => {
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: silentStream(content, stopReason),
    })

    expect(result).toEqual({ disposition: "no_answer" })
    expect(JSON.stringify(result)).not.toContain("thinking canary")
  })

  it("keeps a final message it cannot hold as an answer malformed", () => {
    for (const content of [
      [{ type: "image", data: "", mimeType: "image/png" }],
      [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
      [{ type: "text", text: "ok", unexpected: true }],
    ]) {
      expect(
        parsePiLiveExecution({
          context: piTraceContext,
          instruction: "task",
          captures: silentStream(content, "stop"),
        }),
      ).toEqual({ disposition: "malformed" })
    }
  })

  /**
   * Review M1: a final message with no text is the agent's silence only when a model turn is
   * shown to have produced it. Without that evidence the stream keeps the fail-closed path.
   */
  it.each([
    ["zero usage", "stop", [], zeroUsage()],
    ["zero usage at the output cap", "length", [], zeroUsage()],
    ["thinking but zero output tokens", "stop", [{ type: "thinking", thinking: "t" }], zeroUsage()],
    ["prompt tokens but zero output", "stop", [], piUsage(0)],
    ["a stop reason Pi does not send", "pause", [], piUsage(7)],
    ["a tool request", "toolUse", [], piUsage(7)],
  ])(
    "keeps an empty final message with %s (%s) malformed",
    (_label, stopReason, content, usage) => {
      expect(
        parsePiLiveExecution({
          context: piTraceContext,
          instruction: "task",
          captures: silentStream(content, stopReason, usage),
        }),
      ).toEqual({ disposition: "malformed" })
    },
  )

  /**
   * The whole stream was read, so text over the answer limit is the agent's answer
   * being too large, not a capture goppi cut. The limit is inclusive.
   */
  it("reports settled text over the answer limit as answer_byte_limit", () => {
    const parse = (text: string, stopReason: string) =>
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream(text, stopReason),
        answerLimitBytes: 4,
      })

    expect(parse("longer than the limit", "stop")).toEqual({ disposition: "answer_byte_limit" })
    expect(parse("12345", "length")).toEqual({ disposition: "answer_byte_limit" })
    // Four bytes in two characters is still within the limit, five is not.
    expect(parse("\u00e9\u00e9", "stop")).toMatchObject({ disposition: "completed" })
    expect(parse("\u00e9\u00e9a", "stop")).toEqual({ disposition: "answer_byte_limit" })
    expect(JSON.stringify(parse("longer than the limit", "stop"))).not.toContain("longer")
  })

  it("leaves oversized text to the controller or the abort that explains it", () => {
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("longer than the limit", "stop"),
        answerLimitBytes: 4,
        controllerCause: "agent_budget",
      }),
    ).toEqual({ disposition: "agent_budget" })
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("longer than the limit", "aborted"),
        answerLimitBytes: 4,
      }),
    ).toEqual({ disposition: "infra" })
  })

  it("leaves a silent final message to the controller or the abort that explains it", () => {
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: silentStream([], "stop"),
        controllerCause: "agent_budget",
      }),
    ).toEqual({ disposition: "agent_budget" })
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: silentStream([], "aborted"),
      }),
    ).toEqual({ disposition: "infra" })
  })

  it("maps aborted only to a trusted controller cause", () => {
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("partial", "aborted"),
      }),
    ).toEqual({ disposition: "infra" })
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: settledStream("partial", "aborted"),
        controllerCause: "agent_timeout",
      }),
    ).toEqual({ disposition: "agent_timeout" })
  })

  it("allows maxSteps turns and abort only on maxSteps plus one", () => {
    const abortController = new AbortController()
    const controller = createPiLiveCaptureController({ maxSteps: 1, abortController })
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "user" } },
          { type: "message_end", message: { role: "user" } },
          { type: "turn_end", message: { role: "user" }, toolResults: [] },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      ),
      "1000",
    )
    expect(abortController.signal.aborted).toBe(false)
    controller.onStdoutChunk(new TextEncoder().encode('{"type":"turn_start"}\n'), "2000")

    expect(abortController.signal.aborted).toBe(true)
    const finished = controller.finish()
    expect(finished).toMatchObject({
      controllerCause: "agent_budget",
      malformed: false,
      turnStarts: 2,
    })
    expect(finished.captures.at(-1)).toEqual({
      observed_at_unix_nano: "2000",
      event: { type: "turn_start" },
    })
  })

  it("aggregates provider usage across assistant turns", () => {
    const first = piAssistantMessage(piUsage(2), "working")
    const final = {
      ...piAssistantMessage(piUsage(3), "final"),
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "final" },
      ],
    }
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: [
        capture({ type: "agent_start" }, "1"),
        ...turn(first, 2n),
        ...turn(final, 6n),
        capture({ type: "agent_end", messages: [], willRetry: false }, "10"),
        capture({ type: "agent_settled" }, "11"),
      ],
    })

    expect(result).toMatchObject({
      disposition: "completed",
      observation: { assistant_output: "final" },
      usage: { input: 22, output: 5, totalTokens: 37, cost: { total: 0.66 } },
    })
  })

  it("rejects a stale assistant answer when the terminal turn is user-only", () => {
    const first = piAssistantMessage(piUsage(2), "stale answer")
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: [
        capture({ type: "agent_start" }, "1"),
        ...turn(first, 2n),
        capture({ type: "turn_start" }, "6"),
        capture({ type: "message_start", message: { role: "user" } }, "7"),
        capture({ type: "message_end", message: { role: "user" } }, "8"),
        capture({ type: "turn_end", message: { role: "user" }, toolResults: [] }, "9"),
        capture({ type: "agent_end", messages: [], willRetry: false }, "10"),
        capture({ type: "agent_settled" }, "11"),
      ],
    })

    expect(result).toEqual({ disposition: "malformed" })
    expect(JSON.stringify(result)).not.toContain("stale answer")
  })

  it("does not reuse an assistant answer from an earlier retry attempt", () => {
    const first = piAssistantMessage(piUsage(2), "retry stale answer")
    const result = parsePiLiveExecution({
      context: piTraceContext,
      instruction: "task",
      captures: [
        capture({ type: "agent_start" }, "1"),
        ...turn(first, 2n),
        capture({ type: "agent_end", messages: [], willRetry: true }, "6"),
        capture(
          { type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "x" },
          "7",
        ),
        capture({ type: "agent_start" }, "8"),
        capture({ type: "turn_start" }, "9"),
        capture({ type: "message_start", message: { role: "user" } }, "10"),
        capture({ type: "message_end", message: { role: "user" } }, "11"),
        capture({ type: "auto_retry_end", success: true, attempt: 1 }, "12"),
        capture({ type: "turn_end", message: { role: "user" }, toolResults: [] }, "13"),
        capture({ type: "agent_end", messages: [], willRetry: false }, "14"),
        capture({ type: "agent_settled" }, "15"),
      ],
    })

    expect(result).toEqual({ disposition: "malformed" })
    expect(JSON.stringify(result)).not.toContain("retry stale answer")
  })
})

describe("completed assistant usage lower bound", () => {
  it("sums every completed assistant message, including a stream the endpoint cut short", () => {
    const first = piAssistantMessage(piUsage(2), "working")
    const second = piAssistantMessage(piUsage(3), "still working")

    const usage = estimateCompletedAssistantUsage(
      envelopes([
        capture({ type: "session", version: 3, id: "s", timestamp: "now", cwd: "/work" }, "1"),
        capture({ type: "agent_start" }, "2"),
        ...turn(first, 3n),
        ...turn(second, 7n),
      ]),
    )

    expect(usage).toMatchObject({
      input: 22,
      output: 5,
      totalTokens: 37,
      cost: { total: 0.66 },
    })
  })

  it("returns undefined when no assistant message completed", () => {
    expect(estimateCompletedAssistantUsage([])).toBeUndefined()
    expect(
      estimateCompletedAssistantUsage(
        envelopes([
          capture({ type: "agent_start" }, "1"),
          capture({ type: "turn_start" }, "2"),
          capture({ type: "message_start", message: { role: "assistant" } }, "3"),
        ]),
      ),
    ).toBeUndefined()
  })

  it("counts an errored or aborted message_end without usage as neither usage nor evidence", () => {
    // Such a turn carries an all-zero usage block, and reading it as
    // observed would record a confident zero for an attempt whose cost is unknown.
    for (const stopReason of ["error", "aborted"]) {
      expect(
        estimateCompletedAssistantUsage(
          envelopes(turn({ ...piAssistantMessage(zeroUsage(), ""), stopReason }, 1n)),
        ),
      ).toBeUndefined()
    }
  })

  it("counts an answer that the provider ended with an error after it was billed", () => {
    // Pi reports the finish reason content_filter as an error and keeps the usage of the answer.
    for (const stopReason of ["error", "aborted"]) {
      const captures = envelopes(
        turn({ ...piAssistantMessage(piUsage(7), "partial"), stopReason }, 1n),
      )
      expect(estimateCompletedAssistantUsage(captures)).toEqual(piUsage(7))
      expect(completedAssistantReporting(captures)).toMatchObject({
        completedMessages: 1,
        tokensReported: true,
      })
    }
  })

  it("does not trust an output count that is smaller than its reasoning tokens", () => {
    const reported = (reasoning: number) =>
      completedAssistantReporting(
        envelopes(turn(piAssistantMessage({ ...piUsage(7), reasoning }, "answer"), 1n)),
      ).tokensReported
    expect(reported(7)).toBe(true)
    expect(reported(8)).toBe(false)
  })

  it("trusts an output count of 0 only when the answer is empty", () => {
    const reported = (content: readonly unknown[]) =>
      completedAssistantReporting(
        envelopes(turn({ ...piAssistantMessage(zeroOutputUsage(), ""), content }, 1n)),
      ).tokensReported
    expect(reported([{ type: "text", text: "answer" }])).toBe(false)
    expect(reported([{ type: "thinking", thinking: "reasoning" }])).toBe(false)
    expect(reported([])).toBe(true)
  })

  it("takes a cost as the provider's only when every answer of the attempt has one", () => {
    const answer = (totalFromProvider: boolean) => {
      const usage = piUsage(7)
      const cost = { ...usage.cost, totalFromProvider }
      return turn({ ...piAssistantMessage(usage, "answer"), usage: { ...usage, cost } }, 1n)
    }
    const fromProvider = (...answers: readonly boolean[]) =>
      completedAssistantReporting(envelopes(answers.flatMap(answer))).costFromProvider
    expect(fromProvider(true, true)).toBe(true)
    expect(fromProvider(true, false)).toBe(false)
    expect(fromProvider(false, true)).toBe(false)
  })

  it("ignores a message_end that is not a terminal assistant message", () => {
    const assistant = piAssistantMessage(piUsage(2), "working")

    const usage = estimateCompletedAssistantUsage(
      envelopes([
        capture({ type: "message_end", message: { role: "user", content: [] } }, "1"),
        capture({ type: "message_end", message: assistant }, "2"),
        capture({ type: "message_end", message: { ...assistant, role: "user" } }, "3"),
        capture({ type: "turn_end", message: assistant, toolResults: [] }, "4"),
      ]),
    )

    expect(usage).toEqual(piUsage(2))
  })
})

function envelopes(values: readonly unknown[]): readonly PiCaptureEnvelope[] {
  return values.map((value) => PiCaptureEnvelopeSchema.parse(value))
}

function settledStream(
  text: string,
  stopReason: string,
  errorMessage?: unknown,
): readonly unknown[] {
  const message = {
    ...piAssistantMessage(stopReason === "error" ? zeroUsage() : piUsage(7), text),
    ...(stopReason === "error"
      ? { content: [], thinking: "thinking canary" }
      : {
          content: [
            { type: "thinking", thinking: "thinking canary" },
            { type: "text", text },
          ],
        }),
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  }
  return [
    capture({ type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" }, "100"),
    capture({ type: "agent_start" }, "101"),
    capture({ type: "turn_start" }, "102"),
    capture({ type: "message_start", message: { role: "assistant" } }, "103"),
    capture({ type: "message_end", message }, "104"),
    capture({ type: "turn_end", message, toolResults: [] }, "105"),
    capture({ type: "agent_end", messages: [], willRetry: false }, "106"),
    capture({ type: "agent_settled" }, "107"),
  ]
}

/** A cleanly settled one-turn stream whose final message carries `content`, billed by default. */
function silentStream(
  content: readonly unknown[],
  stopReason: string,
  usage: ReturnType<typeof piUsage> = piUsage(7),
): readonly unknown[] {
  const message = { ...piAssistantMessage(usage, ""), content, stopReason }
  return [
    capture({ type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" }, "100"),
    capture({ type: "agent_start" }, "101"),
    ...turn(message, 102n),
    capture({ type: "agent_end", messages: [], willRetry: false }, "106"),
    capture({ type: "agent_settled" }, "107"),
  ]
}

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** The prompt was counted, and the answer has 0 tokens. */
function zeroOutputUsage() {
  return { ...zeroUsage(), input: 10, totalTokens: 10 }
}

function turn(message: unknown, start: bigint): readonly unknown[] {
  return [
    capture({ type: "turn_start" }, String(start)),
    capture({ type: "message_start", message: { role: "assistant" } }, String(start + 1n)),
    capture({ type: "message_end", message }, String(start + 2n)),
    capture({ type: "turn_end", message, toolResults: [] }, String(start + 3n)),
  ]
}

describe("Pi stdout lines", () => {
  it("numbers every line, times it by the chunk that ends it and keeps its text exact", () => {
    const seen: (readonly [string, string, number])[] = []
    const lines = createPiStdoutLines((line, observedAt, lineNumber) => {
      seen.push([line, observedAt, lineNumber])
    })
    const bytes = new TextEncoder().encode("\uFEFFa\r\n\n\uFEFFb€\nc")
    // The cut falls inside the three bytes of the euro sign.
    const cut = bytes.indexOf(0xe2) + 1
    lines.push(bytes.subarray(0, cut), "1")
    lines.push(bytes.subarray(cut), "2")
    lines.end()

    // A BOM is dropped only at the start of the stream, and a CR only before the LF.
    expect(seen).toEqual([
      ["a", "1", 1],
      ["", "1", 2],
      ["\uFEFFb€", "2", 3],
      ["c", "2", 4],
    ])
    expect(lines.count()).toBe(4)
  })

  it("names the line that holds bytes that are not UTF-8, including a cut last line", () => {
    const refused = (chunks: readonly Uint8Array[]) => {
      const lines = createPiStdoutLines(() => undefined)
      try {
        for (const chunk of chunks) lines.push(chunk, "1")
        lines.end()
      } catch (cause) {
        if (cause instanceof PiStdoutNotUtf8Error) return cause.line
        throw cause
      }
      return undefined
    }
    expect(refused([Uint8Array.of(0x61, 0x0a, 0x62, 0xff, 0x0a)])).toBe(2)
    expect(refused([Uint8Array.of(0x61, 0x0a), Uint8Array.of(0x62, 0x0a, 0xe2, 0x82)])).toBe(3)
    expect(refused([new TextEncoder().encode("a\nb\n")])).toBeUndefined()
  })

  it("names no reason for an error the reader did not raise itself", () => {
    expect(piLineRejection(new TypeError("goppi bug"), 3)).toBeUndefined()
    expect(piStreamEndRejection(new TypeError("goppi bug"), 3)).toBeUndefined()
  })

  it("puts a refusal found at the end of the stream after any refused line", () => {
    const line = { reason: "not_json", line: 9 } as const
    for (const reason of ["stream_unfinished", "empty_trace"] as const) {
      expect(firstRejection({ reason, line: 9 }, line)).toBe(line)
      expect(firstRejection(line, { reason, line: 9 })).toBe(line)
    }
  })

  it("refuses on its line a value goppi's canonical JSON cannot hold, as the event schema's", () => {
    const abortController = new AbortController()
    const controller = createPiLiveCaptureController({ maxSteps: 3, abortController })
    // JSON.stringify cannot write a number past a double's range, so it is spliced in as text.
    const message = JSON.stringify({ type: "message_start", message: { role: "assistant" } })
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          JSON.stringify({ type: "agent_start" }),
          JSON.stringify({ type: "turn_start" }),
          message.replace("}}", ',"scale":1e400}}'),
        ].join("\n")}\n`,
      ),
      "1000",
    )

    expect(abortController.signal.aborted).toBe(true)
    const finished = controller.finish()
    expect(finished).toMatchObject({ malformed: true })
    expect(finished.rejection).toEqual({ reason: "event_schema", line: 3 })
  })

  // goppi digests events wrapped in further containers, so an event read on stays digestible.
  it("reads on an event nested to its depth limit through the parse, and refuses one level more", () => {
    const nest = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`
    const read = (depth: number) => {
      const events = settledStream("answer", "stop").map((value) =>
        JSON.stringify((value as { event: unknown }).event),
      )
      events[1] = (events[1] ?? "").replace("}", `,"deep":${nest(depth)}}`)
      const controller = createPiLiveCaptureController({
        maxSteps: 3,
        abortController: new AbortController(),
      })
      controller.onStdoutChunk(new TextEncoder().encode(`${events.join("\n")}\n`), "1000")
      return controller.finish()
    }

    const within = read(PI_EVENT_MAX_DEPTH - 1)
    expect(within).not.toHaveProperty("rejection")
    expect(
      parsePiLiveExecution({
        context: piTraceContext,
        instruction: "task",
        captures: within.captures,
      }),
    ).toMatchObject({ disposition: "completed" })
    expect(read(PI_EVENT_MAX_DEPTH).rejection).toEqual({ reason: "event_schema", line: 2 })
  })

  it("names only the refusals a stream can cause, so a goppi defect is not dressed as one", () => {
    const refusal = (reason: CanonicalJsonError["reason"]) => new CanonicalJsonError(reason, "x")
    expect(piLineRejection(refusal("non_finite_number"), 4)).toEqual({
      reason: "event_schema",
      line: 4,
    })
    expect(piLineRejection(refusal("too_deep"), 4)).toEqual({ reason: "event_schema", line: 4 })
    expect(piLineRejection(refusal("object_not_plain"), 4)).toBeUndefined()
    expect(piLineRejection(refusal("not_json"), 4)).toBeUndefined()
  })

  it("names the line and field the Pi 0.84.4 event reader refused and stops the run", () => {
    const abortController = new AbortController()
    const controller = createPiLiveCaptureController({ maxSteps: 3, abortController })
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          {
            type: "message_end",
            message: {
              ...piAssistantMessage(piUsage(7), "done"),
              usage: { ...piUsage(7), extra: 1 },
            },
          },
          { type: "turn_start" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      ),
      "1000",
    )

    expect(abortController.signal.aborted).toBe(true)
    const finished = controller.finish()
    expect(finished.malformed).toBe(true)
    expect(finished.rejection).toMatchObject({ reason: "event_schema", line: 4 })
    expect(finished.rejection?.field).toMatch(/usage\.extra$/u)
    expect(finished.captures).toHaveLength(3)
  })

  it("aborts streaming immediately on an out-of-plan model and preserves the message without marking malformed", () => {
    const plan = { provider: "openai_compatible", model: "example-model-1" }
    const abortController = new AbortController()
    const controller = createPiLiveCaptureController({
      maxSteps: 5,
      abortController,
      stopOnOtherModel: plan,
    })
    const first = {
      ...piAssistantMessage(piUsage(7), "first"),
      provider: plan.provider,
      model: plan.model,
    }
    const switched = {
      ...piAssistantMessage(piUsage(0), ""),
      provider: plan.provider,
      model: "cheaper-model",
      stopReason: "error",
      errorMessage: "provider error on switched model",
    }
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_end", message: first },
          { type: "turn_end", message: first, toolResults: [] },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_end", message: switched },
          { type: "turn_end", message: switched, toolResults: [] },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      ),
      "1000",
    )

    expect(abortController.signal.aborted).toBe(true)
    const finished = controller.finish()
    expect(finished.malformed).toBe(false)
    expect(finished.controllerCause).toBeUndefined()
    expect(capturedSelectedModel(finished.captures, plan)).toEqual({
      messages: 2,
      model_count: 2,
      models: [
        {
          provider: "openai_compatible",
          model: "example-model-1",
          messages: 1,
          plan_match: "plan",
        },
        { provider: "openai_compatible", model: "cheaper-model", messages: 1, plan_match: "other" },
      ],
      other_than_plan: true,
    })
  })

  it("does not abort when the assistant message matches the plan provider and model", () => {
    const plan = { provider: "openai_compatible", model: "example-model-1" }
    const abortController = new AbortController()
    const controller = createPiLiveCaptureController({
      maxSteps: 5,
      abortController,
      stopOnOtherModel: plan,
    })
    const message = {
      ...piAssistantMessage(piUsage(7), "ok"),
      provider: plan.provider,
      model: plan.model,
    }
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_end", message },
          { type: "turn_end", message, toolResults: [] },
          { type: "agent_end", messages: [], willRetry: false },
          { type: "agent_settled" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      ),
      "1000",
    )
    expect(abortController.signal.aborted).toBe(false)
    const finished = controller.finish()
    expect(finished.malformed).toBe(false)
    expect(finished.controllerCause).toBeUndefined()
    expect(capturedSelectedModel(finished.captures, plan)).toEqual({
      messages: 1,
      model_count: 1,
      models: [
        {
          provider: "openai_compatible",
          model: "example-model-1",
          messages: 1,
          plan_match: "plan",
        },
      ],
    })
  })

  it("records per-entry plan_match for hidden-to-hidden mix and caps stored models at 16", () => {
    expect(recordPiSelectedModel([])).toBeUndefined()
    expect(
      recordPiSelectedModel(
        [
          { provider: "openai_compatible", model: "token-plan-1" },
          { provider: "openai_compatible", model: "token-other-2" },
        ],
        { provider: "openai_compatible", model: "token-plan-1" },
      ),
    ).toEqual({
      messages: 2,
      model_count: 2,
      models: [
        { provider: "openai_compatible", model: "redacted", messages: 1, plan_match: "plan" },
        { provider: "openai_compatible", model: "redacted", messages: 1, plan_match: "other" },
      ],
      other_than_plan: true,
    })
    expect(
      recordPiSelectedModel([{ provider: "openai_compatible", model: "token-plan-1" }], {
        provider: "openai_compatible",
        model: "token-plan-1",
      }),
    ).toEqual({
      messages: 1,
      model_count: 1,
      models: [
        { provider: "openai_compatible", model: "redacted", messages: 1, plan_match: "plan" },
      ],
    })
    const many = Array.from({ length: 18 }, (_, index) => ({
      provider: "openai_compatible",
      model: `m-${index}`,
    }))
    const recorded = recordPiSelectedModel(many, {
      provider: "openai_compatible",
      model: "m-0",
    })
    expect(recorded).toMatchObject({
      messages: 18,
      model_count: 18,
      other_than_plan: true,
    })
    expect(recorded?.models).toHaveLength(16)
    expect(recorded?.models[0]?.plan_match).toBe("plan")
    expect(recorded?.models[1]?.plan_match).toBe("other")
  })

  it("refuses to report plan_model when an assistant message_end lacks provider or model, while preserving confirmed other_model", () => {
    const plan = { provider: "openai_compatible", model: "example-model-1" }
    const wrap = (event: Record<string, unknown>, ts: string) =>
      PiCaptureEnvelopeSchema.parse(capture(event, ts))
    const matching = wrap(
      {
        type: "message_end",
        message: {
          ...piAssistantMessage(piUsage(7), "ok"),
          provider: plan.provider,
          model: plan.model,
        },
      },
      "100",
    )
    const unnamed = wrap(
      {
        type: "message_end",
        message: {
          ...piAssistantMessage(piUsage(7), "ok"),
          provider: "",
          model: "",
        },
      },
      "101",
    )
    const other = wrap(
      {
        type: "message_end",
        message: {
          ...piAssistantMessage(piUsage(7), "ok"),
          provider: plan.provider,
          model: "bigger-model",
        },
      },
      "102",
    )
    expect(capturedSelectedModel([matching, unnamed], plan)).toBeUndefined()
    expect(capturedSelectedModel([other, unnamed], plan)).toEqual({
      messages: 1,
      model_count: 1,
      models: [
        { provider: "openai_compatible", model: "bigger-model", messages: 1, plan_match: "other" },
      ],
      other_than_plan: true,
    })
    // A stream truncated mid-turn after an assistant message_start cannot claim plan_model,
    // while a confirmed out-of-plan model from an earlier turn is still preserved.
    const started = wrap({ type: "message_start", message: { role: "assistant" } }, "103")
    expect(capturedSelectedModel([matching, started], plan)).toBeUndefined()
    expect(capturedSelectedModel([other, started], plan)).toEqual({
      messages: 1,
      model_count: 1,
      models: [
        { provider: "openai_compatible", model: "bigger-model", messages: 1, plan_match: "other" },
      ],
      other_than_plan: true,
    })
  })
})
