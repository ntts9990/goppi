function completionEvent(delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: "fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "example-model-1",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

// The final usage chunk a provider streams when asked with `stream_options.include_usage`, as Pi
// asks. It is what makes Pi price the response and report that usage.
function usageEvent(promptTokens, completionTokens, reasoningTokens) {
  return `data: ${JSON.stringify({
    id: "fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "example-model-1",
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
    },
  })}\n\n`
}

export function respondToPiLoopbackRequest({ mode, request, response, requestNumber, cancel }) {
  if (mode === "failure" || mode === "rate_limit") {
    response.writeHead(mode === "rate_limit" ? 429 : 503).end("fixture provider failure")
    return
  }
  if (mode === "cancel") {
    cancel()
    return
  }
  if (mode === "drop_before_headers") {
    request.socket.destroy()
    return
  }
  response.writeHead(200, { "content-type": "text/event-stream" })
  if (mode === "drop_after_partial") {
    response.write(completionEvent({ role: "assistant", content: "partial answer" }), () =>
      response.destroy(),
    )
    return
  }
  if (mode === "success" && requestNumber === 1) {
    response.end(
      completionEvent({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "trajectory-call-1",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "PRIVATE_TOOL_ARGUMENT_CANARY.txt" }),
            },
          },
        ],
      }) +
        completionEvent({}, "tool_calls") +
        usageEvent(19, 7, 3) +
        "data: [DONE]\n\n",
    )
    return
  }
  response.end(
    completionEvent({ role: "assistant", content: "offline answer" }) +
      completionEvent({}, "stop") +
      usageEvent(37, 5, 2) +
      "data: [DONE]\n\n",
  )
}
