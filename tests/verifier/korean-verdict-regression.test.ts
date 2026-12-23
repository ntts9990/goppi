import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  type CompareVerifierProgramSpec,
  createCompareVerifierProgram,
} from "../../src/verifier/compare-verifier-scripts.js"
import {
  COMPARE_FIXTURE_INSTRUCTION,
  compareVerifierRequest,
  labelCompareResponse,
} from "./compare-verifier-fixture.js"

const KOREAN_INSTRUCTION = "질문의 답만 쓰세요. JSON 답을 요구하면 JSON 값만 쓰세요."

type Case = Readonly<{
  id: string
  kind: "exact" | "contains" | "regex" | "json"
  normalize?: "none" | "trim"
  name: string
  expected: string
  answer: string
  want: "pass" | "fail" | "answer_not_json"
  human: "pass" | "fail" | "answer_not_json"
  why: string
}>

const cases = JSON.parse(
  readFileSync(new URL("./fixtures/ko-verdict-cases.json", import.meta.url), "utf8"),
) as Case[]

function verdict(
  row: Pick<Case, "kind" | "normalize" | "expected" | "answer">,
  instruction: string,
): string {
  const spec =
    row.kind === "exact" || row.kind === "contains"
      ? { kind: row.kind, expected: row.expected, normalize: row.normalize ?? "trim" }
      : { kind: row.kind, expected: row.expected }
  const program = createCompareVerifierProgram(spec as CompareVerifierProgramSpec)
  const request = compareVerifierRequest(program, row.answer, { instruction })
  const sent = JSON.parse(request.stdinContent) as {
    task: { instruction: string }
    material: { instruction: string }
  }
  expect(sent.task.instruction).toBe(instruction)
  expect(sent.material.instruction).toBe(instruction)
  const run = spawnSync(process.execPath, [...request.argv], {
    input: request.stdinContent,
    encoding: "utf8",
    env: {},
    timeout: 30_000,
  })
  if (run.error) throw run.error
  expect(run.status).toBe(0)
  return labelCompareResponse(run.stdout, request.expected)
}

describe("synthetic Korean verdict cases", () => {
  it("keeps the reviewed case list complete and unique", () => {
    expect(KOREAN_INSTRUCTION).toMatch(/\p{Script=Hangul}/u)
    expect(KOREAN_INSTRUCTION).not.toBe(COMPARE_FIXTURE_INSTRUCTION)
    expect(cases).toHaveLength(37)
    expect(new Set(cases.map((row) => row.id)).size).toBe(cases.length)
    expect(cases.map((row) => row.id)).toEqual(
      Array.from({ length: 37 }, (_, index) => `ko-${String(index + 1).padStart(2, "0")}`),
    )
  })

  it.each(cases)("$id: $name", (row) => {
    expect(verdict(row, KOREAN_INSTRUCTION)).toBe(row.want)
  })

  it("retains explicit refusals for invalid Korean JSON answers", () => {
    for (const row of cases.filter((entry) => entry.want === "answer_not_json")) {
      expect(row.kind).toBe("json")
      expect(verdict(row, KOREAN_INSTRUCTION)).toBe("answer_not_json")
      const program = createCompareVerifierProgram({ kind: "json", expected: row.expected })
      const request = compareVerifierRequest(program, row.answer, {
        instruction: KOREAN_INSTRUCTION,
      })
      const run = spawnSync(process.execPath, [...request.argv], {
        input: request.stdinContent,
        encoding: "utf8",
        env: {},
        timeout: 30_000,
      })
      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout).outcome).toEqual({
        kind: "indeterminate",
        reason: "answer_not_json",
      })
    }
  })

  const englishPairs = [
    ["ko-01", "caf\u00e9", "cafe\u0301"],
    ["ko-02", "caf\u00e9", "cafe\u0301"],
    ["ko-03", "office", "0ffice"],
    ["ko-04", "Paris", "\u3000Paris\u3000"],
    ["ko-05", "Paris", "Paris\u200b"],
    ["ko-06", "3 items", "3\u00a0items"],
    ["ko-07", "12 items", "１２ items"],
    ["ko-08", "can do", "cando"],
    ["ko-09", "Paris", "Paris, France."],
    ["ko-10", "Paris", "London"],
    ["ko-11", "Paris", "The capital is Paris."],
    ["ko-12", "able", "The request is unable to proceed."],
    ["ko-13", "approved", "The request is unapproved."],
    ["ko-14", "refund allowed", "The refund allowed not under this policy."],
    ["ko-15", "3 dollars", "The price is 13 dollars."],
    ["ko-16", "cancelled", "The order was canceled."],
    ["ko-17", "personal data", "The personaldata was deleted."],
    ["ko-18", "caf\u00e9", "We met at cafe\u0301."],
    ["ko-19", "approved\nrefund", "The refund was approved."],
    ["ko-20", "approved\nrefunded", "The request was approved."],
    ["ko-21", "^[A-Za-z]+$", "Hello"],
    ["ko-22", "^[A-Za-z]+$", "cafe\u0301"],
    ["ko-24", "^.{2}$", "a\u0301b"],
    ["ko-25", "\\bcaf\u00e9\\b", "caf\u00e9"],
    ["ko-26", "(?<![un])able", "unable"],
    ["ko-27", "(?<![un])able", "able not"],
    ["ko-28", "(?<![un])able(?! not)", "able not"],
    ["ko-29", "(?<![un])able(?! not)", "able now"],
    ["ko-30", "^\\d{4}-\\d{1,2}-\\d{1,2}$", "2026-3-1"],
    ["ko-31", '{"result":"approved","amount":1000}', '{"amount":1000,"result":"approved"}'],
    ["ko-32", '{"result":"caf\u00e9"}', '{"result":"cafe\u0301"}'],
    ["ko-33", '{"caf\u00e9":"approved"}', '{"cafe\u0301":"approved"}'],
    ["ko-34", '{"result":"approved"}', '{"\\u0072esult":"\\u0061pproved"}'],
    ["ko-35", '{"amount":1000}', '{"amount":"1,000 dollars"}'],
    ["ko-36", '{"result":"approved"}', 'The result is:\n{"result":"approved"}'],
    ["ko-37", '{"result":"approved"}', "{“result”:“approved”}"],
  ] as const

  it("pairs every portable case and names the Hangul-only exception", () => {
    expect(new Set(englishPairs.map(([id]) => id)).size).toBe(englishPairs.length)
    expect(
      cases.map((row) => row.id).filter((id) => !englishPairs.some(([pair]) => pair === id)),
    ).toEqual(["ko-23"])
    // ko-23 uses Script=Hangul on decomposed Jamo. Latin combining marks have Script=Inherited.
  })

  it.each(englishPairs)(
    "keeps %s aligned with the equivalent English case",
    (id, expected, answer) => {
      const korean = cases.find((row) => row.id === id)
      expect(korean).toBeDefined()
      if (!korean) return
      expect(verdict({ ...korean, expected, answer }, COMPARE_FIXTURE_INSTRUCTION)).toBe(
        korean.want,
      )
    },
  )
})
