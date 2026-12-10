import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationRequest,
} from "../../src/runtime/task-world-host-authorization-store.js"

// One acquirer process. It reports ready, acquires on the parent's message and reports the
// result; `crash_after_first` dies by SIGKILL once its first record is durable.
const [home, mode, requestJson] = process.argv.slice(2)
if (
  home === undefined ||
  requestJson === undefined ||
  (mode !== "run" && mode !== "crash_after_first")
)
  throw new Error("invalid host authorization worker arguments")

const request = JSON.parse(requestJson) as TaskWorldHostAuthorizationRequest
const store = openTaskWorldHostAuthorizationStore({
  platform: "linux",
  account: () => ({ uid: process.geteuid?.() ?? 0, homedir: home }),
  hostIdentity: "host-a",
  ...(mode === "crash_after_first"
    ? {
        afterFirstRecord: () => {
          process.kill(process.pid, "SIGKILL")
          return new Promise<void>(() => undefined)
        },
      }
    : {}),
})
process.once("message", () => {
  void store.acquire(request).then((result) => {
    process.send?.({ type: "result", result }, () => process.exit(0))
  })
})
process.send?.({ type: "ready" })
