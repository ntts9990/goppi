import { readFile } from "node:fs/promises"

import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"

// Stands in for an operator process that owns one attempt until a test kills it.
const [requestPath] = process.argv.slice(2)
if (requestPath === undefined) throw new Error("invalid task-world run worker arguments")
const request = JSON.parse(await readFile(requestPath, "utf8")) as unknown

process.send?.({ type: "ready" })
process.on("message", (message: unknown) => {
  if (typeof message !== "object" || message === null || !("type" in message)) return
  if (message.type !== "start") return
  runTaskWorldPiAttempt(request).then(
    (result) => process.send?.({ type: "result", result }, () => process.disconnect?.()),
    (cause: unknown) =>
      process.send?.(
        { type: "error", message: cause instanceof Error ? cause.message : String(cause) },
        () => process.disconnect?.(),
      ),
  )
})
