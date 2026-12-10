import { readFile } from "node:fs/promises"

import type { TaskWorldPiDockerRequestV5 } from "../../src/runtime/docker-contracts.js"
import { executeTaskWorldPiPod } from "../../src/runtime/docker-pi-pod-owner.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"

// A v5 owner killed as it is about to journal `30-terminal-observed.json`: every record before it
// stays and none after it is written, as when its process dies at that moment.
const [projectRoot, workspaceRoot, dockerExecutable, requestPath] = process.argv.slice(2)
if (
  projectRoot === undefined ||
  workspaceRoot === undefined ||
  dockerExecutable === undefined ||
  requestPath === undefined
)
  throw new Error("invalid dying task-world Pi owner arguments")

const request = JSON.parse(await readFile(requestPath, "utf8")) as TaskWorldPiDockerRequestV5
const getStore = () =>
  createDockerAttemptStore(projectRoot).then((opened) => ({
    ...opened,
    persistTerminalObserved: () => {
      process.kill(process.pid, "SIGKILL")
      return new Promise<void>(() => undefined)
    },
  }))
await executeTaskWorldPiPod(
  { getStore, executable: dockerExecutable, roots: { projectRoot, workspaceRoot } },
  request,
  { confirmBinding: () => true, gatewayEnvironment: {} },
)
