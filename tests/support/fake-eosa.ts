import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const MANIFEST = "a".repeat(64)
export const RESULT_FILE = "b".repeat(64)
export const FORMAT = "goppi.paired_run_exchange.manifest.v2"

export type FakeStep = Readonly<{
  stdout?: string
  stderr?: string
  exitCode?: number
  signal?: string
  /** Never ends, with a child that holds stdout open and writes its process ID to `child.pid`. */
  hang?: boolean
  /** Writes this many bytes in place of `stdout`. */
  bytes?: number
  delayMs?: number
}>

export type FakeSteps = Readonly<{
  version?: FakeStep
  capabilities?: FakeStep
  check?: FakeStep
}>

export function answer(change: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const calculated = { result: "better", reason: "threshold_met", stage: "held_in" }
  return {
    schema: "eosa.result_check.v1",
    checker: { name: "eosa", version: "0.0.7" },
    status: "passed",
    reasons: [],
    differences: [],
    goppi: { version: "0.0.7", ...calculated },
    recomputed: { ...calculated, notices: [] },
    conclusion: "human_review_required",
    conclusion_reason: null,
    manifest: { sha256: MANIFEST, reference: "matched" },
    files: [{ path: "paired/result.json", sha256: RESULT_FILE }],
    human_review: "required",
    merge_authorized: false,
    ...change,
  }
}

/** The answer for a record whose manifest is not the one that Goppi named. */
export function changedManifest(sha256: string): Record<string, unknown> {
  return failedAnswer(["record_pin_mismatch"], {
    manifest: { sha256, reference: "different" },
    goppi: null,
    files: [],
  })
}

/** A check that failed before the calculation. */
export function failedAnswer(
  reasons: readonly string[],
  change: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return answer({
    status: "failed",
    reasons,
    recomputed: null,
    conclusion: "rejected",
    conclusion_reason: "check_failed",
    ...change,
  })
}

export function capabilities(
  profile: Readonly<Record<string, unknown>> = {},
  command = "check-result",
): string {
  return JSON.stringify({
    schema: "capabilities.v2",
    codecs: [],
    commands: [
      {
        aliases: [],
        command,
        profiles: [
          {
            name: "paired exchange",
            input_schemas: [FORMAT],
            output_schemas: ["eosa.result_check.v1"],
            required_inputs: ["exchange"],
            ...profile,
          },
        ],
      },
    ],
  })
}

/**
 * Writes an `eosa` that answers as told and records its arguments, directory and environment in
 * `calls.jsonl` beside it. It runs this Node, because the real one is a script with a `#!` line too.
 */
export async function writeFakeEosa(directory: string, steps: FakeSteps = {}): Promise<string> {
  await mkdir(directory, { recursive: true })
  const all = {
    version: { stdout: "eosa 0.0.7\n", ...steps.version },
    capabilities: { stdout: capabilities(), ...steps.capabilities },
    check: { stdout: `${JSON.stringify(answer())}\n`, ...steps.check },
  }
  const path = join(directory, "eosa")
  await writeFile(
    path,
    `#!${process.execPath}
const { appendFileSync, writeFileSync } = require("node:fs")
const { spawn } = require("node:child_process")
const argv = process.argv.slice(2)
appendFileSync(__dirname + "/calls.jsonl", JSON.stringify({ argv, cwd: process.cwd(), env: process.env }) + "\\n")
const step = (${JSON.stringify(all)})[{ "--version": "version", capabilities: "capabilities" }[argv[0]] ?? "check"]
function end() {
  if (step.hang) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" })
    writeFileSync(__dirname + "/child.pid", String(child.pid))
    setInterval(() => {}, 1000)
    return
  }
  process.stderr.write(step.stderr ?? "")
  process.stdout.write(step.bytes ? "x".repeat(step.bytes) : step.stdout, () => {
    if (step.signal) process.kill(process.pid, step.signal)
    else process.exitCode = step.exitCode ?? 0
  })
}
setTimeout(end, step.delayMs ?? 0)
`,
  )
  await chmod(path, 0o755)
  return path
}
