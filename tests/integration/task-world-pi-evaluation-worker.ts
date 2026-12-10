import { readFile } from "node:fs/promises"

import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"

// Stands in for an evaluator process that owns one acceptance run until a test kills it.
const [requestPath] = process.argv.slice(2)
if (requestPath === undefined) throw new Error("invalid task-world evaluation worker arguments")
const request = JSON.parse(await readFile(requestPath, "utf8")) as unknown

process.send?.({ type: "ready" })
process.on("message", (message: unknown) => {
  if (typeof message !== "object" || message === null || !("type" in message)) return
  if (message.type !== "start") return
  evaluateTaskWorldPiAttempt(request).then(
    (result) => process.send?.({ type: "result", result }, () => process.disconnect?.()),
    (cause: unknown) =>
      process.send?.(
        { type: "error", message: cause instanceof Error ? cause.message : String(cause) },
        () => process.disconnect?.(),
      ),
  )
})
