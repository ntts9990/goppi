import { describe, expect, it } from "vitest"

import {
  eosaChecksFormat,
  eosaVersionFits,
  parseEosaRefusalReason,
  parseEosaResultCheck,
  parseEosaVersion,
} from "../../src/contracts/eosa-result-check.js"
import {
  answer,
  capabilities,
  changedManifest,
  FORMAT,
  failedAnswer,
  MANIFEST,
  RESULT_FILE,
} from "../support/fake-eosa.js"

const calculated = { result: "better", reason: "threshold_met", stage: "held_in" }

describe("the answer of eosa check-result", () => {
  const other = "c".repeat(64)
  const goppi = { version: "0.0.7", ...calculated }
  const recomputed = { ...calculated, notices: [] }
  const files = [{ path: "paired/result.json", sha256: RESULT_FILE }]
  const row = (field: string, recorded: unknown, now: unknown) => ({
    field,
    recorded,
    calculated: now,
  })
  const resultFile = "files/paired/result.json"
  const missing = row(resultFile, RESULT_FILE, null)
  const changed = row(resultFile, RESULT_FILE, other)
  const unexpected = row("files/paired/x.json", null, other)
  const worse = {
    goppi: { ...goppi, result: "worse" },
    recomputed: { ...recomputed, result: "worse" },
  }
  /** A finished calculation that differs from the record. */
  const differs = (
    change: Readonly<Record<string, unknown>>,
    reasons: readonly string[] = ["result_value_mismatch"],
  ) => failedAnswer(reasons, { recomputed, ...change })
  const otherResult = {
    recomputed: { ...recomputed, result: "unchanged" },
    differences: [row("result", "better", "unchanged")],
  }
  const unchanged = {
    goppi: { ...goppi, result: "unchanged" },
    recomputed: { ...recomputed, result: "unchanged" },
  }
  const inconclusive = {
    goppi: { ...goppi, result: "inconclusive" },
    recomputed: { ...recomputed, result: "inconclusive" },
  }
  const notAvailable = {
    goppi: { ...goppi, result: "not_available" },
    recomputed: { ...recomputed, result: "not_available" },
  }

  const consistent: readonly (readonly [string, Record<string, unknown>])[] = [
    ["a result that needs a person", answer()],
    [
      "a notice",
      answer({ recomputed: { ...recomputed, notices: ["depends_on_stopped_baseline"] } }),
    ],
    [
      "a result that did not get worse",
      answer({
        goppi: { ...goppi, result: "not_worse" },
        recomputed: { ...recomputed, result: "not_worse" },
      }),
    ],
    [
      "a result that is not accepted",
      answer({ ...worse, conclusion: "rejected", conclusion_reason: "result_not_accepted" }),
    ],
    [
      "a required condition that is not met",
      answer({ conclusion: "rejected", conclusion_reason: "required_condition_not_met" }),
    ],
    ["another manifest", changedManifest(other)],
    [
      "a missing file",
      failedAnswer(["record_file_missing"], { goppi: null, differences: [missing] }),
    ],
    ["a changed file", failedAnswer(["record_digest_mismatch"], { differences: [changed] })],
    [
      "a changed file that cannot be read",
      failedAnswer(["record_digest_mismatch"], { goppi: null, differences: [changed] }),
    ],
    ["a file too many", failedAnswer(["record_file_unexpected"], { differences: [unexpected] })],
    ["a hash inside a file that differs", failedAnswer(["record_digest_mismatch"])],
    [
      "a screen mismatch with recomputed null",
      failedAnswer(["result_screen_mismatch"], {
        recomputed: null,
        differences: [row("screen_passed", true, false)],
      }),
    ],
    ["a value mismatch", differs(otherResult, ["result_value_mismatch"])],
    [
      "a count mismatch",
      differs({ differences: [row("held_in.improved", 3, 4)] }, ["result_count_mismatch"]),
    ],
    [
      "a notice mismatch",
      differs(
        {
          recomputed: { ...recomputed, notices: ["order_not_kept"] },
          differences: [row("notices", [], ["order_not_kept"])],
        },
        ["result_notice_mismatch"],
      ),
    ],
    [
      "a combination of result mismatch codes",
      differs(
        {
          recomputed: {
            ...recomputed,
            result: "unchanged",
            notices: ["depends_on_stopped_baseline"],
          },
          differences: [
            row("result", "better", "unchanged"),
            row("held_in.improved", 3, 4),
            row("notices", [], ["depends_on_stopped_baseline"]),
          ],
        },
        ["result_value_mismatch", "result_count_mismatch", "result_notice_mismatch"],
      ),
    ],
  ]
  it.each(consistent)("reads %s", (_label, value) => {
    expect(parseEosaResultCheck(JSON.stringify(value))).toEqual(value)
  })

  it("reads a good conclusion only from an answer that passed", () => {
    const read = consistent.map(([, value]) => parseEosaResultCheck(JSON.stringify(value)))
    const good = read.filter((value) => value?.conclusion !== "rejected")
    expect(good.map((value) => value?.status)).toEqual(["passed", "passed", "passed"])
  })

  const contradictions: readonly (readonly [string, Record<string, unknown>])[] = [
    ["an unknown schema", answer({ schema: "eosa.result_check.v2" })],
    ["an unknown status", answer({ status: "ok" })],
    ["an unknown conclusion", answer({ conclusion: "approved" })],
    ["an unknown field", answer({ approved: true })],
    ["another checker", answer({ checker: { name: "goppi", version: "0.0.7" } })],
    ["a merge approval", answer({ merge_authorized: true })],
    ["no human review", answer({ human_review: "not_required" })],
    ["a notice that is no name", answer({ recomputed: { ...recomputed, notices: ["A text."] } })],
    ["passed with a reason", answer({ reasons: ["record_digest_mismatch"] })],
    ["passed with a difference", answer({ differences: [row("held_in.improved", 3, 4)] })],
    ["passed without a calculation", answer({ recomputed: null })],
    ["passed without a result of goppi", answer({ goppi: null })],
    ["passed with another result", answer({ goppi: { ...goppi, result: "not_worse" } })],
    ["passed with another reason", answer({ goppi: { ...goppi, reason: "x" } })],
    ["passed with another stage", answer({ goppi: { ...goppi, stage: "x" } })],
    [
      "passed with another manifest",
      answer({ manifest: { sha256: other, reference: "different" }, files: [] }),
    ],
    [
      "passed without a comparison of the manifest",
      answer({ manifest: { sha256: MANIFEST, reference: "not_given" } }),
    ],
    [
      "failed without a comparison of the manifest",
      failedAnswer(["record_digest_mismatch"], {
        manifest: { sha256: MANIFEST, reference: "not_given" },
      }),
    ],
    ["an unknown comparison", answer({ manifest: { sha256: MANIFEST, reference: "same" } })],
    ["a good conclusion with a reason", answer({ conclusion_reason: "check_failed" })],
    ["a good conclusion for a worse result", answer(worse)],
    ["a good conclusion for an unchanged result", answer(unchanged)],
    ["a good conclusion for an inconclusive result", answer(inconclusive)],
    ["a good conclusion for a not_available result", answer(notAvailable)],
    ["rejected without a reason", answer({ conclusion: "rejected" })],
    [
      "rejected for an unknown reason",
      answer({ conclusion: "rejected", conclusion_reason: "worse_confirmed" }),
    ],
    [
      "a failed check that passed",
      answer({ conclusion: "rejected", conclusion_reason: "check_failed" }),
    ],
    [
      "a good result that is not accepted",
      answer({ conclusion: "rejected", conclusion_reason: "result_not_accepted" }),
    ],
    [
      "a worse result with the second reason",
      answer({ ...worse, conclusion: "rejected", conclusion_reason: "required_condition_not_met" }),
    ],
    ["failed without a reason", failedAnswer([])],
    ["failed for a reason of another kind", failedAnswer(["decline_confirmed"])],
    [
      "failed with a good conclusion",
      differs({ ...otherResult, conclusion: "human_review_required", conclusion_reason: null }),
    ],
    [
      "failed with a good conclusion and the reason to reject",
      differs({ ...otherResult, conclusion: "human_review_required" }),
    ],
    [
      "failed with a later reason for the conclusion",
      differs({ ...otherResult, conclusion_reason: "result_not_accepted" }),
    ],
    [
      "no result of goppi and no fault in the record",
      failedAnswer(["result_value_mismatch"], { goppi: null }),
    ],
    [
      "another manifest that passed",
      { ...changedManifest(other), status: "passed", conclusion_reason: "result_not_accepted" },
    ],
    ["another manifest with files", { ...changedManifest(other), files }],
    ["another manifest with a result", { ...changedManifest(other), goppi }],
    ["another manifest with a calculation", { ...changedManifest(other), recomputed }],
    [
      "another manifest with a second reason",
      { ...changedManifest(other), reasons: ["record_pin_mismatch", "record_schema_invalid"] },
    ],
    [
      "another manifest with another reason",
      { ...changedManifest(other), reasons: ["record_schema_invalid"] },
    ],
    [
      "another manifest that is the same",
      { ...changedManifest(other), manifest: { sha256: MANIFEST, reference: "matched" } },
    ],
    [
      "a difference with one more field",
      differs({ differences: [{ ...row("x", 3, 4), text: "a" }] }),
    ],
    ["a difference without a value", differs({ differences: [{ field: "x", recorded: 3 }] })],
    ["a difference between equal values", differs({ differences: [row("x", 3, 3)] })],
    ["a difference named twice", differs({ differences: [row("x", 3, 4), row("x", 3, 5)] })],
    ["a missing file without a difference", failedAnswer(["record_file_missing"], { goppi: null })],
    ["a file too many without a difference", failedAnswer(["record_file_unexpected"])],
    [
      "a missing file with another reason",
      failedAnswer(["record_schema_invalid"], { goppi: null, differences: [missing] }),
    ],
    [
      "a changed file with another reason",
      failedAnswer(["record_schema_invalid"], { differences: [changed] }),
    ],
    [
      "a file too many with another reason",
      failedAnswer(["record_schema_invalid"], { differences: [unexpected] }),
    ],
    [
      "a missing file with a result from it",
      failedAnswer(["record_file_missing"], { differences: [missing] }),
    ],
    [
      "a calculation from a changed file",
      failedAnswer(["record_digest_mismatch"], { recomputed, differences: [changed] }),
    ],
    [
      "a changed file with a hash that the list does not have",
      failedAnswer(["record_digest_mismatch"], { differences: [row(resultFile, MANIFEST, other)] }),
    ],
    [
      "a changed file that the list does not name",
      failedAnswer(["record_digest_mismatch"], {
        differences: [row("files/paired/x.json", MANIFEST, other)],
      }),
    ],
    [
      "a file too many that the list names",
      failedAnswer(["record_file_unexpected"], { differences: [row(resultFile, null, other)] }),
    ],
    [
      "a changed file without a hash",
      failedAnswer(["record_digest_mismatch"], { differences: [row(resultFile, RESULT_FILE, 1)] }),
    ],
    ["another result without a difference", differs({ ...otherResult, differences: [] })],
    [
      "another result with a difference between others",
      differs({ ...otherResult, differences: [row("result", "better", "worse")] }),
    ],
    [
      "a difference from another recorded result",
      differs({ ...otherResult, differences: [row("result", "worse", "unchanged")] }),
    ],
    [
      "a difference that the results do not have",
      differs({ differences: [row("stage", "held_in", "held_out")] }),
    ],
    [
      "another result with only a fault in the record",
      { ...differs(otherResult), reasons: ["record_schema_invalid"] },
    ],
  ]
  it.each(contradictions)("does not read %s", (_label, value) => {
    expect(parseEosaResultCheck(JSON.stringify(value))).toBeNull()
  })

  it("does not read an answer that lacks any one field", () => {
    for (const field of Object.keys(answer())) {
      const { [field]: _left, ...rest } = answer()
      expect(parseEosaResultCheck(JSON.stringify(rest)), field).toBeNull()
    }
  })

  it("does not read a text that is not exactly one answer", () => {
    const text = JSON.stringify(answer())
    for (const broken of [
      "",
      "null",
      "[]",
      text.slice(0, -1),
      `${text}\n${text}`,
      `warning\n${text}`,
      text.replace('"status":', '"status":"failed","status":'),
    ])
      expect(parseEosaResultCheck(broken), broken.slice(0, 40)).toBeNull()
  })
})

describe("the version of eosa", () => {
  it.each([
    ["eosa 0.0.7\n", "0.0.7"],
    ["eosa 0.1.0rc1\n", "0.1.0rc1"],
    ["eosa 0.0.7 (code 2a3984060cf0)\n", "0.0.7"],
    ["eosa 0.0.7 (code unknown)\n", "0.0.7"],
    ["eosa 0.0.7 (code 2a39)\n", null],
    ["eosa 0.0.7 code\n", null],
    ["eosa unknown (code unknown)\n", null],
    ["eosa 0.0\n", null],
    ["goppi 0.0.7\n", null],
    ["notice\neosa 0.0.7\n", null],
    ["", null],
  ])("reads %j as %j", (text, version) => {
    expect(parseEosaVersion(text)).toBe(version)
  })

  it("compares the first two numbers as numbers of the version, not as text", () => {
    expect(eosaVersionFits("0.0.9", "0.0.7")).toBe(true)
    expect(eosaVersionFits("0.10.0", "0.1.0")).toBe(false)
    expect(eosaVersionFits("0.1.0", "0.0.7")).toBe(false)
    expect(eosaVersionFits("1.0.0", "0.0.7")).toBe(false)
  })
})

describe("the capabilities of eosa", () => {
  it.each([
    ["the format as an input", capabilities(), true],
    ["one of more formats", capabilities({ input_schemas: ["x", FORMAT] }), true],
    ["a profile without a name", capabilities({ name: undefined }), true],
    ["the format only as a name", capabilities({ name: FORMAT, input_schemas: [] }), false],
    ["another format", capabilities({ input_schemas: [`${FORMAT}0`] }), false],
    ["another answer", capabilities({ output_schemas: ["eosa.result_check.v2"] }), false],
    ["another command", capabilities({}, "audit-trajectory"), false],
    ["the first list", '{"schema":"capabilities.v1","commands":[]}', null],
    ["no JSON", "usage: eosa", null],
  ])("reads %s", (_label, text, supported) => {
    expect(eosaChecksFormat(text, FORMAT)).toBe(supported)
  })
})

it("reads the reason of a refusal and nothing else", () => {
  const refusal = { schema: "evidence_error.v2", reason: "CAPTURE_ROOT_READ_FAILED", code: "X" }
  expect(parseEosaRefusalReason(`${JSON.stringify(refusal)}\n`)).toBe("CAPTURE_ROOT_READ_FAILED")
  expect(parseEosaRefusalReason(`x.py:1: Warning: old\n${JSON.stringify(refusal)}\n`)).toBe(
    "CAPTURE_ROOT_READ_FAILED",
  )
  expect(parseEosaRefusalReason(JSON.stringify({ ...refusal, reason: "a\u001b[2J" }))).toBeNull()
  expect(parseEosaRefusalReason("Traceback (most recent call last):")).toBeNull()
})
