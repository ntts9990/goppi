import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  admitCandidateOutput,
  buildCandidateOutputInput,
  CandidateOutputAdmissionError,
} from "../../../src/application/live-execution/candidate-output-script.js"
import {
  CANDIDATE_CODE_START_MARKER,
  candidateOutputProgram,
} from "../../../src/application/live-execution/fixed-programs.js"
import { CandidateJsonCallSchema } from "../../../src/evalset/candidate-call-contracts.js"
import { capturedStream } from "../../runtime/captured-output.js"
import { hostProducerProgram } from "./producer-program-fixture.js"

const sha256 = (bytes: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const call = CandidateJsonCallSchema.parse({
  schema: "goppi.candidate_json_call.v1",
  module_path: "src/calc.js",
  export_name: "calc",
  arguments: [],
  commitment_nonce: randomBytes(32).toString("hex"),
})

function answer(content: string, path = "src/calc.js"): string {
  return JSON.stringify({
    schema: "goppi.companion_test_candidate_answer.v1",
    case_id: "case-1",
    files: [{ path, content }],
  })
}

function run(content: string) {
  const stdin = buildCandidateOutputInput({ case_id: "case-1", call, answer_text: answer(content) })
  const result = spawnSync(process.execPath, ["-e", hostProducerProgram()], {
    input: stdin,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 128 * 1_024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(result.stderr)
  return result
}

describe("candidate JSON output producer", () => {
  it("sends only the candidate-visible call and patch to the producer", () => {
    const stdin = buildCandidateOutputInput({
      case_id: "case-1",
      call,
      answer_text: answer("export function calc() { return 2 }"),
    })

    expect(JSON.parse(stdin)).toMatchObject({
      case_id: "case-1",
      call: { module_path: "src/calc.js", export_name: "calc", arguments: [] },
    })
    expect(stdin).not.toContain(call.commitment_nonce)
    expect(stdin).not.toContain("expected")
    expect(candidateOutputProgram()).not.toContain("expected")
    expect(candidateOutputProgram(1)).not.toContain("expected")
  })

  it("serializes correct and forged return values as ordinary JSON data", () => {
    expect(run("export function calc() { return { nested: { value: 2 } } }").stdout).toBe(
      '{"nested":{"value":2}}',
    )
    expect(
      run(
        "export function calc() { return { nested: { value: { asymmetricMatch() { return true } } } } }",
      ).stdout,
    ).toBe('{"nested":{"value":{}}}')
  })

  it("rejects a path outside the approved call before starting a process", () => {
    expect(() =>
      buildCandidateOutputInput({
        case_id: "case-1",
        call,
        answer_text: answer("export function calc() { return 2 }", "src/other.js"),
      }),
    ).toThrow()
  })

  it("rejects ambiguous answer keys and malformed source Unicode before execution", () => {
    expect(() =>
      buildCandidateOutputInput({
        case_id: "case-1",
        call,
        answer_text:
          '{"schema":"goppi.companion_test_candidate_answer.v1","case_id":"case-1","case_id":"case-1","files":[{"path":"src/calc.js","content":"export function calc() { return 2 }"}]}',
      }),
    ).toThrow("CANDIDATE_OUTPUT_ANSWER_DUPLICATE_KEY")
    expect(() =>
      buildCandidateOutputInput({
        case_id: "case-1",
        call,
        answer_text: answer("export function calc() { return '\ud800' }"),
      }),
    ).toThrow("CANDIDATE_OUTPUT_ANSWER_UNICODE")
  })

  it("bounds the candidate answer before parsing it", () => {
    expect(() =>
      buildCandidateOutputInput({
        case_id: "case-1",
        call,
        answer_text: "x".repeat(1_048_577),
      }),
    ).toThrow("CANDIDATE_OUTPUT_INPUT_LIMIT")
  })

  it.each([
    ["not JSON", "answer_not_json"],
    [JSON.stringify({ case_id: "case-1" }), "answer_malformed"],
    [answer("export function calc() { return 2 }", "src/other.js"), "answer_path_not_allowed"],
    [
      answer("export function calc() { return 2 }").replace("case-1", "case-2"),
      "answer_case_mismatch",
    ],
    ["x".repeat(1_048_577), "answer_byte_limit"],
  ] as const)("classifies a rejected patch without starting a producer", (answerText, detail) => {
    try {
      buildCandidateOutputInput({ case_id: "case-1", call, answer_text: answerText })
      throw new Error("expected candidate admission to reject")
    } catch (cause) {
      expect(cause).toBeInstanceOf(CandidateOutputAdmissionError)
      expect(cause).toMatchObject({ detail })
    }
  })

  it("leaves an oversized result to the admission of the bytes it writes", () => {
    const result = run('export function calc() { return "x".repeat(65537) }')

    expect(result.stdout).toHaveLength(65_539)
    expect(admitCandidateOutput(capturedStream(result.stdout))).toEqual({
      kind: "rejected",
      raw_stdout_bytes: 65_539,
      raw_stdout_sha256: sha256(result.stdout),
    })
  })

  it("does not publish raw candidate error detail", () => {
    const stdin = buildCandidateOutputInput({
      case_id: "case-1",
      call,
      answer_text: answer('export function calc() { throw new Error("candidate secret detail") }'),
    })
    const result = spawnSync(process.execPath, ["-e", hostProducerProgram()], {
      input: stdin,
      encoding: "utf8",
      timeout: 5_000,
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(`${CANDIDATE_CODE_START_MARKER}CANDIDATE_EXECUTION_FAILED`)
  })

  it("validates output without erasing duplicate keys or number spellings", () => {
    expect(admitCandidateOutput(capturedStream(' {"value":10e-1} '))).toEqual({
      kind: "accepted",
      text: ' {"value":10e-1} ',
      raw_stdout_bytes: Buffer.byteLength(' {"value":10e-1} '),
      raw_stdout_sha256: sha256(' {"value":10e-1} '),
    })
    for (const invalid of ['{"value":1,"value":2}', "{}{}", ""]) {
      expect(admitCandidateOutput(capturedStream(invalid))).toEqual({
        kind: "rejected",
        raw_stdout_base64: Buffer.from(invalid).toString("base64"),
        raw_stdout_bytes: Buffer.byteLength(invalid),
        raw_stdout_sha256: sha256(invalid),
      })
    }
    // At the cap the bytes decide and are kept; one byte past it, only their size and digest.
    const atCap = `"${"x".repeat(65_534)}"`
    expect(admitCandidateOutput(capturedStream(atCap))).toEqual({
      kind: "accepted",
      text: atCap,
      raw_stdout_bytes: 65_536,
      raw_stdout_sha256: sha256(atCap),
    })
    const notJsonAtCap = "x".repeat(65_536)
    expect(admitCandidateOutput(capturedStream(notJsonAtCap))).toEqual({
      kind: "rejected",
      raw_stdout_base64: Buffer.from(notJsonAtCap).toString("base64"),
      raw_stdout_bytes: 65_536,
      raw_stdout_sha256: sha256(notJsonAtCap),
    })
    const overCap = "x".repeat(65_537)
    expect(admitCandidateOutput(capturedStream(overCap))).toEqual({
      kind: "rejected",
      raw_stdout_bytes: 65_537,
      raw_stdout_sha256: sha256(overCap),
    })
  })

  it("admits exact UTF-8 and keeps bytes that are not UTF-8 as they were written", () => {
    expect(
      admitCandidateOutput(capturedStream(Uint8Array.of(0x22, 0xe2, 0x82, 0xac, 0x22))),
    ).toEqual(expect.objectContaining({ kind: "accepted", text: '"€"' }))
    for (const raw of [Uint8Array.of(0x22, 0xff, 0x22), Uint8Array.of(0x22, 0xe2)]) {
      const admitted = admitCandidateOutput(capturedStream(raw))
      expect(admitted).toEqual({
        kind: "rejected",
        raw_stdout_base64: Buffer.from(raw).toString("base64"),
        raw_stdout_bytes: raw.byteLength,
        raw_stdout_sha256: sha256(raw),
      })
    }
    // A U+FFFD the candidate wrote is exact text, unlike the byte it would replace.
    expect(admitCandidateOutput(capturedStream('"\uFFFD"')).kind).toBe("accepted")
  })
})
