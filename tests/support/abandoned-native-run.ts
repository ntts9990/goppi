import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { vi } from "vitest"
import type { NativeProcessRequest } from "../../src/runtime/native-contracts.js"
import { inspectNativeExecutable } from "../../src/runtime/native-material.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const source = (path: string) => new URL(`../../src/${path}`, import.meta.url).href

/** A request whose program is `node -e <script>`. */
export async function nodeRequest(
  attemptId: string,
  script: string,
): Promise<NativeProcessRequest> {
  return {
    schema: "goppi.native_process_request.v1",
    attempt_id: attemptId,
    operation: "runner",
    profile_identity_digest: DIGEST,
    executable: {
      path: process.execPath,
      content_digest: (await inspectNativeExecutable(process.execPath)).contentDigest,
    },
    argv: ["-e", script],
    harness_snapshot: {
      source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
      source_digest: DIGEST,
    },
    working_directory_relative: ".",
    stdin: { content: "", max_bytes: 1024 },
    environment: {},
    private_environment_names: [],
    limits: {
      workload_timeout_ms: 60_000,
      termination_grace_ms: 50,
      stdout_bytes: 1024,
      stderr_bytes: 1024,
    },
  }
}

export type AbandonedRun = Readonly<{
  /** The first process of the program's group. */
  program: number
  /** A child in the same group. */
  child: number
  /** The supervisor, which is dead. */
  supervisor: number
  runDirectory: string
}>

/**
 * Runs Goppi's executor in a process of its own, waits for the record of its program, and ends that
 * process and its supervisor with SIGKILL. The program and its child still run. `environment` is
 * that of the Goppi process.
 */
export async function abandonNativeRun(
  project: string,
  outside: string,
  attemptId: string,
  environment: NodeJS.ProcessEnv = {},
): Promise<AbandonedRun> {
  const witness = join(outside, `${attemptId}.json`)
  const script = `
    const fs = require("node:fs"), { spawn } = require("node:child_process")
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    fs.writeFileSync(${JSON.stringify(`${witness}.new`)}, JSON.stringify({ program: process.pid,
      supervisor: process.ppid, child: child.pid, runDirectory: require("node:path").dirname(process.cwd()) }))
    fs.renameSync(${JSON.stringify(`${witness}.new`)}, ${JSON.stringify(witness)})
    setInterval(() => {}, 1000)`
  const code = `
    const { createLocalNativeExecutor } = await import(${JSON.stringify(source("runtime/native-executor.ts"))})
    await createLocalNativeExecutor({ projectRoot: ${JSON.stringify(project)},
      snapshotValidator: async () => ({ sourcePath: ${JSON.stringify(project)} }) })
      .execute(${JSON.stringify(await nodeRequest(attemptId, script))})`
  const goppi = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code],
    { stdio: "ignore", env: { ...process.env, ...environment } },
  )
  let run: AbandonedRun | undefined
  try {
    run = await vi.waitFor(async () => JSON.parse(await readFile(witness, "utf8")), {
      timeout: 20_000,
    })
    await vi.waitFor(
      () => readFile(join(project, ".goppi/native-attempts", attemptId, "workload.json")),
      { timeout: 5_000 },
    )
  } finally {
    // The supervisor first: it would otherwise see that Goppi is gone and end the program.
    if (run !== undefined) process.kill(run.supervisor, "SIGKILL")
    goppi.kill("SIGKILL")
  }
  if (run === undefined) throw new TypeError("the program did not start")
  await waitForEnd(run.supervisor)
  await vi.waitFor(() => {
    if (goppi.exitCode === null && goppi.signalCode === null) throw new Error("goppi still runs")
  })
  return run
}

export async function waitForEnd(target: number): Promise<void> {
  await vi.waitFor(
    () => {
      try {
        process.kill(target, 0)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ESRCH") return
        throw cause
      }
      throw new Error(`${target} is still there`)
    },
    { timeout: 10_000 },
  )
}

/** Ends the whole program that `abandonNativeRun` started. */
export async function endAbandonedProgram(run: AbandonedRun): Promise<void> {
  try {
    process.kill(-run.program, "SIGKILL")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause
  }
  await waitForEnd(-run.program)
}
