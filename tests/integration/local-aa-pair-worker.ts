import { readFile } from "node:fs/promises"

import { runLocalAaPair } from "../../src/application/local-aa/service.js"

const [projectRoot, dockerExecutable, planPath, alias] = process.argv.slice(2)
if (!projectRoot || !dockerExecutable || !planPath || !alias) {
  throw new Error("invalid local A/A worker arguments")
}
const plan: unknown = JSON.parse(await readFile(planPath, "utf8"))

process.send?.({ type: "ready" })
process.on("message", (message: unknown) => {
  if (
    typeof message !== "object" ||
    message === null ||
    !("type" in message) ||
    message.type !== "start"
  )
    return
  runLocalAaPair({ forSelfImprovementGate: true, projectRoot, dockerExecutable, plan, alias }).then(
    (result) => process.send?.({ type: "result", result }, () => process.disconnect?.()),
    (cause: unknown) =>
      process.send?.(
        { type: "error", message: cause instanceof Error ? cause.message : String(cause) },
        () => process.disconnect?.(),
      ),
  )
})
