import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import { buildCandidateOutputInput } from "../../../src/application/live-execution/candidate-output-script.js"
import {
  CANDIDATE_CODE_START_MARKER,
  candidateCodeStarted,
  candidateOutputProgram,
  conformanceRunnerProgram,
  DOCKER_CONFORMANCE_RUNNER_URL,
} from "../../../src/application/live-execution/fixed-programs.js"
import { CandidateJsonCallSchema } from "../../../src/evalset/candidate-call-contracts.js"
import { hostProducerProgram } from "./producer-program-fixture.js"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const V2_PRODUCER_SHA256 = "5a67aab953b289bb772d7892006563419281affddb85b2580f0c3a43a4535abe"
const V2_DOCKER_CONFORMANCE_SHA256 =
  "7c5d0383a7a5bb2c800b2132f28f9353fe8f4d0cc96cebfdb8f85be98a33d7e3"
const V3_DOCKER_CONFORMANCE_SHA256 =
  "7100d37e31ba2dffad87c856b42d751570fc9457e095d9a2499380d67376bb0f"
const call = CandidateJsonCallSchema.parse({
  schema: "goppi.candidate_json_call.v1",
  module_path: "src/calc.js",
  export_name: "calc",
  arguments: [],
  commitment_nonce: randomBytes(32).toString("hex"),
})

function producerInput(content: string): string {
  return buildCandidateOutputInput({
    case_id: "case-1",
    call,
    answer_text: JSON.stringify({
      schema: "goppi.companion_test_candidate_answer.v1",
      case_id: "case-1",
      files: [{ path: "src/calc.js", content }],
    }),
  })
}

function runNode(argv: readonly string[], input: string) {
  const result = spawnSync(process.execPath, argv, { input, encoding: "utf8", timeout: 5_000 })
  if (result.error !== undefined) throw result.error
  return result
}

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** The conformance runner as a native run starts it, against a harness runner with `source`. */
function runConformance(source: string, instruction = "the instruction", version?: 1 | 2 | 3) {
  const directory = mkdtempSync(join(tmpdir(), "goppi-fixed-program-"))
  directories.push(directory)
  const runner = join(directory, "task-runner.mjs")
  writeFileSync(runner, source)
  return runNode(
    ["--input-type=module", "-e", conformanceRunnerProgram(pathToFileURL(runner).href, version)],
    instruction,
  )
}

describe("fixed programs", () => {
  it("keeps the version 1 bytes that finished runs were recorded with", () => {
    // Requests built again to read a finished run's evidence must match its receipts exactly.
    expect(sha256(candidateOutputProgram(1))).toBe(
      "8f9a2793269bb51f94bea971b07ee725a602dbe6003344dc4246be66c13560a5",
    )
    expect(sha256(conformanceRunnerProgram(DOCKER_CONFORMANCE_RUNNER_URL, 1))).toBe(
      "00172dfac487f1f23f1ed7c314056285bafbaceda4470bbd285a0663c09aeede",
    )
    expect(candidateOutputProgram(1)).not.toContain(CANDIDATE_CODE_START_MARKER.trim())
  })

  it("keeps the version 2 bytes that existing runs recorded", () => {
    // Changing them needs a new version, or runs already begun would no longer match.
    expect(sha256(candidateOutputProgram(2))).toBe(V2_PRODUCER_SHA256)
    expect(sha256(conformanceRunnerProgram(DOCKER_CONFORMANCE_RUNNER_URL, 2))).toBe(
      V2_DOCKER_CONFORMANCE_SHA256,
    )
  })

  it("preflights the conformance runner in version 3 without changing the producer bytes", () => {
    const runner = JSON.stringify(DOCKER_CONFORMANCE_RUNNER_URL)
    const program = conformanceRunnerProgram(DOCKER_CONFORMANCE_RUNNER_URL, 3)
    expect(candidateOutputProgram(3)).toBe(candidateOutputProgram(2))
    expect(sha256(program)).toBe(V3_DOCKER_CONFORMANCE_SHA256)
    expect(program).toContain(`fs.readFileSync(new URL(${runner}, "file:///"),"utf8");`)
    expect(program.indexOf("fs.readFileSync(new URL(")).toBeLessThan(
      program.indexOf("fs.writeSync(2,"),
    )
  })

  describe("producer", () => {
    it("writes the marker as the whole of stderr when the candidate succeeds", () => {
      const result = runNode(
        ["-e", hostProducerProgram()],
        producerInput("export function calc() { return 2 }"),
      )

      expect(result.status).toBe(0)
      expect(result.stdout).toBe("2")
      expect(result.stderr).toBe(CANDIDATE_CODE_START_MARKER)
    })

    it.each([
      ["throws at import", 'throw new Error("at import")\nexport function calc() {}'],
      ["throws when called", 'export function calc() { throw new Error("called") }'],
      ["exports no function", "export const calc = 2"],
      ["exits on its own", "export function calc() { process.exit(7) }"],
    ])("fails after the marker when the candidate %s", (_name, content) => {
      const result = runNode(["-e", hostProducerProgram()], producerInput(content))

      expect(result.status).not.toBe(0)
      expect(result.stderr.startsWith(CANDIDATE_CODE_START_MARKER)).toBe(true)
    })

    it("keeps the marker first when the candidate writes to stderr itself", () => {
      const result = runNode(
        ["-e", hostProducerProgram()],
        producerInput(
          'import fs from "node:fs"\nfs.writeSync(2, "raw")\nprocess.stderr.write("stream")\nexport function calc() { return 1 }',
        ),
      )

      expect(result.status).toBe(0)
      expect(result.stderr.startsWith(CANDIDATE_CODE_START_MARKER)).toBe(true)
    })

    it("writes nothing for a value JSON cannot write, leaving it to the output admission", () => {
      const result = runNode(
        ["-e", hostProducerProgram()],
        producerInput("export function calc() { return undefined }"),
      )

      expect(result.status).toBe(0)
      expect(result.stdout).toBe("")
      expect(result.stderr).toBe(CANDIDATE_CODE_START_MARKER)
    })

    it("writes the marker only after its own file write succeeded", () => {
      const directory = mkdtempSync(join(tmpdir(), "goppi-fixed-program-"))
      directories.push(directory)
      const preload = join(directory, "fail-write.cjs")
      writeFileSync(
        preload,
        'require("node:fs").writeFileSync = () => { throw new Error("no space") }\n',
      )
      const result = runNode(
        ["-r", preload, "-e", hostProducerProgram()],
        producerInput("export function calc() { return 1 }"),
      )

      expect(result.status).toBe(1)
      expect(result.stderr).toBe("CANDIDATE_EXECUTION_FAILED")
    })

    it("fails without the marker when goppi's own steps refuse the input", () => {
      const result = runNode(["-e", hostProducerProgram()], "{}")

      expect(result.status).toBe(1)
      expect(result.stderr).toBe("CANDIDATE_EXECUTION_FAILED")
    })
  })

  describe("conformance runner", () => {
    it("reads and opens the harness runner before marking candidate code", () => {
      const result = runConformance(
        [
          'import fs from "node:fs"',
          'const early = fs.readFileSync(0, "utf8")',
          'export function runTask(instruction) { return early.length + ":" + instruction }',
        ].join("\n"),
      )

      expect(result.status).toBe(0)
      // The runner's own read at import finds stdin already consumed by the fixed program.
      expect(result.stdout).toBe("0:the instruction")
      expect(result.stderr).toBe(CANDIDATE_CODE_START_MARKER)
    })

    it.each([
      ["throws at import", 'throw new Error("at import")\nexport function runTask() {}'],
      ["throws in runTask", 'export function runTask() { throw new Error("run") }'],
      ["exports no runTask", "export const runTask = 2"],
      ["exits on its own", "export function runTask() { process.exit(9) }"],
    ])("fails after the marker when the harness runner %s", (_name, source) => {
      const result = runConformance(source)

      expect(result.status).not.toBe(0)
      expect(result.stderr.startsWith(CANDIDATE_CODE_START_MARKER)).toBe(true)
    })

    it("preserves version 2's marker written before a missing runner import", () => {
      const missing = join(tmpdir(), `goppi-missing-${randomBytes(8).toString("hex")}.mjs`)
      const result = runNode(
        ["--input-type=module", "-e", conformanceRunnerProgram(pathToFileURL(missing).href, 2)],
        "the instruction",
      )

      expect(result.status).not.toBe(0)
      expect(result.stderr.startsWith(CANDIDATE_CODE_START_MARKER)).toBe(true)
    })

    it("leaves the version 3 marker absent when the harness runner file is missing", () => {
      const missing = join(tmpdir(), `goppi-missing-${randomBytes(8).toString("hex")}.mjs`)
      const result = runNode(
        ["--input-type=module", "-e", conformanceRunnerProgram(pathToFileURL(missing).href, 3)],
        "the instruction",
      )

      expect(result.status).not.toBe(0)
      expect(candidateCodeStarted(Buffer.from(result.stderr))).toBe(false)
    })

    it("leaves the version 3 marker absent when goppi cannot read the harness runner", () => {
      const directory = mkdtempSync(join(tmpdir(), "goppi-fixed-program-"))
      directories.push(directory)
      const runner = join(directory, "task-runner.mjs")
      const preload = join(directory, "deny-runner-read.cjs")
      writeFileSync(runner, "export function runTask() { return 'ok' }\n")
      writeFileSync(
        preload,
        [
          'const fs = require("node:fs")',
          "const read = fs.readFileSync",
          "fs.readFileSync = function (path, ...args) {",
          '  if (String(path).includes("task-runner.mjs")) { const error = new Error("denied"); error.code = "EACCES"; throw error }',
          "  return read.call(this, path, ...args)",
          "}",
          "",
        ].join("\n"),
      )
      const result = runNode(
        [
          "-r",
          preload,
          "--input-type=module",
          "-e",
          conformanceRunnerProgram(pathToFileURL(runner).href, 3),
        ],
        "the instruction",
      )

      expect(result.status).not.toBe(0)
      expect(candidateCodeStarted(Buffer.from(result.stderr))).toBe(false)
    })
  })

  it("sees the marker only as the whole first bytes of stderr", () => {
    const marker = Buffer.from(CANDIDATE_CODE_START_MARKER)
    expect(candidateCodeStarted(marker)).toBe(true)
    expect(candidateCodeStarted(Buffer.concat([marker, Buffer.from("Error: run\n")]))).toBe(true)
    expect(candidateCodeStarted(new Uint8Array())).toBe(false)
    // Cut short, or behind anything that wrote first, such as Node's own warning.
    expect(candidateCodeStarted(marker.subarray(0, marker.byteLength - 1))).toBe(false)
    expect(candidateCodeStarted(Buffer.concat([Buffer.from("(node) warning\n"), marker]))).toBe(
      false,
    )
    expect(candidateCodeStarted(Buffer.from(CANDIDATE_CODE_START_MARKER.trimEnd()))).toBe(false)
    // Every byte counts, its final newline too.
    expect(candidateCodeStarted(Buffer.from(`${CANDIDATE_CODE_START_MARKER.trimEnd()}x`))).toBe(
      false,
    )
    // A view into a larger buffer reads from its own start.
    const shared = Buffer.concat([Buffer.from("x"), marker])
    expect(candidateCodeStarted(shared.subarray(1))).toBe(true)
  })
})
