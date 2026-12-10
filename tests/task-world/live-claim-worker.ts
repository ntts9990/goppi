import { claimTaskWorldExecutionGrantV2 } from "../../src/application/task-world/execution-policy.js"
import { openTaskWorldHostAuthorizationStore } from "../../src/runtime/task-world-host-authorization-store.js"

// One operator process claiming a live grant under a test account home. It reports ready, claims
// on the parent's message and reports the result.
const [home, requestJson] = process.argv.slice(2)
if (home === undefined || requestJson === undefined)
  throw new Error("invalid live claim worker arguments")

const request = JSON.parse(requestJson) as Parameters<typeof claimTaskWorldExecutionGrantV2>[0]
const hostStore = openTaskWorldHostAuthorizationStore({
  platform: "linux",
  account: () => ({ uid: process.geteuid?.() ?? 0, homedir: home }),
  hostIdentity: "host-a",
})
process.once("message", () => {
  claimTaskWorldExecutionGrantV2(request, hostStore).then(
    (result) => process.send?.({ type: "result", result }, () => process.exit(0)),
    (cause: unknown) =>
      process.send?.({ type: "result", result: { state: "error", message: String(cause) } }, () =>
        process.exit(0),
      ),
  )
})
process.send?.({ type: "ready" })
