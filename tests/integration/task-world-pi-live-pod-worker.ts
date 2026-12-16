import { readFile } from "node:fs/promises"

import type { TaskWorldPiDockerRequestV6 } from "../../src/runtime/docker-pi-live-contracts.js"
import { executeTaskWorldPiLivePod } from "../../src/runtime/docker-pi-live-pod-owner.js"
import { livePodContext } from "./task-world-pi-live-pod-fixture.js"

// A live pod owner in its own process, so a test can kill it mid-attempt. The synthetic key and
// the test CA of the parent's upstream arrive over IPC, never in argv.
const [projectRoot, workspaceRoot, requestPath, host, port] = process.argv.slice(2)
if (
  projectRoot === undefined ||
  workspaceRoot === undefined ||
  requestPath === undefined ||
  host === undefined ||
  port === undefined
)
  throw new Error("invalid live pod worker arguments")

const request = JSON.parse(await readFile(requestPath, "utf8")) as TaskWorldPiDockerRequestV6
process.once("message", (message: unknown) => {
  const { key, ca } = (typeof message === "object" && message !== null ? message : {}) as Record<
    string,
    unknown
  >
  if (typeof key !== "string" || typeof ca !== "string") return
  // A result reaches the test only when the owner finished before the test killed it.
  void executeTaskWorldPiLivePod(
    livePodContext({ projectRoot, workspaceRoot }, { host, port: Number(port) }, ca),
    request,
    { confirmBinding: () => true, privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: key }) },
  ).then(
    (result) =>
      process.send?.({ finished: result.kind === "unavailable" ? result : { kind: result.kind } }),
    (cause: unknown) => process.send?.({ finished: String(cause) }),
  )
})
