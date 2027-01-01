import { type ChildProcess, execFile, spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import type { LocalAaPairPlanAuthoringV2 } from "../../../src/application/local-aa/native-plan.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { isMissing } from "../../../src/project/private-filesystem.js"

const execFileAsync = promisify(execFile)
const pidSchema = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .transform(Number)
export function observeNativeRunner(root: string) {
  const marker = join(root, ".goppi/started.pid")
  let completed = false
  let controller: ChildProcess | undefined
  let stderr = ""
  let checkInFlight: Promise<void> | undefined
  let finish: ((value: { readonly pid: number; readonly marker: string }) => void) | undefined
  let fail: ((cause: unknown) => void) | undefined
  const started = new Promise<{ readonly pid: number; readonly marker: string }>(
    (resolve, reject) => {
      finish = resolve
      fail = reject
    },
  )
  const settle = (outcome: { readonly pid: number; readonly marker: string } | Error) => {
    if (completed) return
    completed = true
    clearInterval(poll)
    clearTimeout(timer)
    if (outcome instanceof Error) fail?.(outcome)
    else finish?.(outcome)
  }
  const checkMarker = (): Promise<void> => {
    if (completed) return Promise.resolve()
    if (checkInFlight !== undefined) return checkInFlight
    checkInFlight = readFile(marker, "utf8")
      .then((value) => settle({ pid: pidSchema.parse(value), marker }))
      .catch((cause) => {
        if (!isMissing(cause)) settle(cause instanceof Error ? cause : new Error(String(cause)))
      })
      .finally(() => {
        checkInFlight = undefined
      })
    return checkInFlight
  }
  const onError = (cause: Error) => settle(cause)
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    void checkMarker().then(() => {
      if (!completed)
        settle(
          new Error(
            `native controller exited before runner start (code=${String(code)}, signal=${String(signal)}, stderr=${stderr})`,
          ),
        )
    })
  }
  const onStderr = (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_048)
  }
  const poll = setInterval(() => void checkMarker(), 50)
  const timer = setTimeout(() => {
    void checkMarker().then(() => {
      if (!completed) settle(new Error("runner start was not observed within 30 seconds"))
    })
  }, 30_000)
  void checkMarker()
  return {
    started,
    observeController(value: ChildProcess) {
      controller = value
      value.stderr?.on("data", onStderr)
      value.once("error", onError)
      value.once("close", onClose)
      if (value.exitCode !== null || value.signalCode !== null)
        onClose(value.exitCode, value.signalCode)
    },
    close() {
      clearInterval(poll)
      clearTimeout(timer)
      controller?.stderr?.off("data", onStderr)
      controller?.off("error", onError)
      controller?.off("close", onClose)
    },
  }
}
export function spawnNativeAaController(input: {
  readonly root: string
  readonly plan: LocalAaPairPlanAuthoringV2
  readonly alias: string
}) {
  const service = new URL("../../../src/application/local-aa/index.ts", import.meta.url).href
  const script = `import {runLocalAaPair} from ${JSON.stringify(service)}; await runLocalAaPair({forSelfImprovementGate:true,projectRoot:process.cwd(),plan:JSON.parse(process.argv[1]),alias:process.argv[2]});`
  return spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      "--input-type=module",
      "-e",
      script,
      canonicalJson(input.plan),
      input.alias,
    ],
    { cwd: input.root, stdio: ["ignore", "ignore", "pipe"] },
  )
}
export async function assertNativeProcessGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try {
      await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "pid="], { timeout: 1000 })
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === 1) return
      throw cause
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("native workload survived controller death")
}
export function nativeMarkerRunner(answer: string, marker: string): string {
  return `import fs from 'node:fs';export async function runTask(instruction){const task=JSON.parse(instruction);if(task.answer===${JSON.stringify(answer)}){fs.writeFileSync(${JSON.stringify(`${marker}.tmp`)},String(process.pid));fs.renameSync(${JSON.stringify(`${marker}.tmp`)},${JSON.stringify(marker)});await new Promise(()=>{setInterval(()=>{},1000)})}return task.answer}\n`
}
