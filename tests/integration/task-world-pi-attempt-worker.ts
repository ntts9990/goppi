import { readFile } from "node:fs/promises"

import type { TaskWorldPiDockerRequestV5 } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"

const [projectRoot, workspaceRoot, dockerExecutable, requestPath] = process.argv.slice(2)
if (
  projectRoot === undefined ||
  workspaceRoot === undefined ||
  dockerExecutable === undefined ||
  requestPath === undefined
)
  throw new Error("invalid task-world Pi worker arguments")

const request = JSON.parse(await readFile(requestPath, "utf8")) as TaskWorldPiDockerRequestV5
const executor = createLocalDockerExecutor({ projectRoot, workspaceRoot, dockerExecutable })

process.send?.({ type: "ready" })
process.on("message", (message: unknown) => {
  if (typeof message !== "object" || message === null || !("type" in message)) return
  if (message.type !== "start") return
  // The worker stands in for an owner whose caller already rechecked its policy and claim.
  executor.executeTaskWorldPi(request, { confirmBinding: () => true, gatewayEnvironment: {} }).then(
    (result) => process.send?.({ type: "result", result }, () => process.disconnect?.()),
    (cause: unknown) =>
      process.send?.(
        { type: "error", message: cause instanceof Error ? cause.message : String(cause) },
        () => process.disconnect?.(),
      ),
  )
})
