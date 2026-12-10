import { readFile } from "node:fs/promises"
import type { DockerProcessRequestV1 } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"

const [projectRoot, dockerExecutable, requestPath, mode = "execute"] = process.argv.slice(2)
if (projectRoot === undefined || dockerExecutable === undefined || requestPath === undefined) {
  throw new Error("invalid Docker backend worker arguments")
}
if (mode !== "execute" && mode !== "recover") throw new Error("invalid Docker backend worker mode")

const request = JSON.parse(await readFile(requestPath, "utf8")) as DockerProcessRequestV1
const executor = createLocalDockerExecutor({ projectRoot, dockerExecutable })

process.send?.({ type: "ready" })
process.on("message", (message: unknown) => {
  if (!isStartMessage(message)) return
  const operation =
    mode === "execute" ? executor.execute(request) : executor.recover(request.attempt_id)
  operation.then(
    (result) => {
      process.send?.({ type: "result", result }, () => process.disconnect?.())
    },
    (cause: unknown) => {
      process.send?.(
        { type: "error", message: cause instanceof Error ? cause.message : String(cause) },
        () => process.disconnect?.(),
      )
    },
  )
})

function isStartMessage(value: unknown): value is Readonly<{ type: "start" }> {
  return typeof value === "object" && value !== null && "type" in value && value.type === "start"
}
