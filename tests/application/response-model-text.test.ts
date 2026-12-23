import { describe, expect, it } from "vitest"

import { localRunComparisonLines } from "../../src/application/local-run-classification.js"
import {
  baselineResponseModelLines,
  responseModelExportRefusalReason,
  runResponseModelLines,
} from "../../src/application/response-model-text.js"
import { type ResponseModelRecord, runResponseModel } from "../../src/contracts/response-model.js"

const A = "served-model-a"
const B = "served-model-b"
const NO_PROOF = "These names do not prove which model answered."
const CAUSE =
  "If different models answered, the comparison result can come from the model and not from your change."
const record = (names: readonly string[], none = 0): ResponseModelRecord => ({
  completed_messages: names.length + none,
  other_name_messages: names.length,
  other_name_count: names.length,
  other_names: names.slice(0, 16),
})
const NONE = record([], 1)
const many = (length: number) =>
  Array.from({ length }, (_, index) => `served-model-${String(index + 1).padStart(2, "0")}`)
type Records = (ResponseModelRecord | undefined)[]
const model = (baseline: Records, candidate: Records) =>
  runResponseModel("example-model-1", { baseline, candidate })

describe("the line about the model names of a paired run", () => {
  it("says that different names can explain the comparison result", () => {
    expect(runResponseModelLines(model([NONE, NONE], [record([A]), record([A])]))).toEqual([
      `Response model names: different. The provider reported for the baseline: no name other than the requested model (2 of 2 answers); for the candidate: \`${A}\` (2 of 2 answers). ${CAUSE} ${NO_PROOF}`,
    ])
  })

  it("names all names of an arm that had more than one, and says what that can explain", () => {
    expect(runResponseModelLines(model([record([A], 1), NONE], [record([A]), NONE]))).toEqual([
      `Response model names: mixed. The provider reported for the baseline: \`${A}\` (1 of 2 answers), no name other than the requested model (2 of 2 answers); for the candidate: \`${A}\` (1 of 2 answers), no name other than the requested model (1 of 2 answers). ${CAUSE} ${NO_PROOF}`,
    ])
  })

  it("does not compare two names that Goppi does not show", () => {
    const hidden = record(["redacted"])
    expect(runResponseModelLines(model([hidden, hidden], [hidden]))).toEqual([
      "Response model names: not comparable. The provider reported a name that Goppi does not show (baseline: 2 of 2 answers; candidate: 1 of 1 answers). Goppi cannot tell if the two arms had the same name.",
    ])
  })

  it("says mixed first when Goppi also cannot compare the names", () => {
    const hidden = model([record(["redacted"]), record([A])], [record(["redacted", A])])
    expect(hidden?.name_sets).toBe("not_comparable")
    expect(runResponseModelLines(hidden)).toEqual([
      `Response model names: mixed. The provider reported for the baseline: a name that Goppi does not show (1 of 2 answers), \`${A}\` (1 of 2 answers); for the candidate: a name that Goppi does not show (1 of 1 answers), \`${A}\` (1 of 1 answers). ${CAUSE} ${NO_PROOF}`,
    ])
    const cut = model([record(many(17))], [record(many(17))])
    expect(cut?.name_sets).toBe("not_comparable")
    const [line] = runResponseModelLines(cut)
    expect(line).toMatch(/^Response model names: mixed\. /)
    expect(line).toContain(", at least 11 more names; for the candidate")
    expect(line).toContain(CAUSE)
  })

  it("says mixed when only the arm with more than one name was checked", () => {
    expect(runResponseModelLines(model([record([A]), record([B])], [undefined]))).toEqual([
      `Response model names: mixed. The provider reported for the baseline: \`${A}\` (1 of 2 answers), \`${B}\` (1 of 2 answers); for the candidate: not checked. ${CAUSE} ${NO_PROOF}`,
    ])
  })

  it("shows five names and counts the rest", () => {
    const [line] = runResponseModelLines(model([record(many(7))], [record([B])]))
    expect(line).toContain(
      `baseline: ${many(5)
        .map((name) => `\`${name}\` (1 of 1 answers)`)
        .join(", ")}, 2 more names; for the candidate`,
    )
    expect(runResponseModelLines(model([record(many(6))], [record([B])]))[0]).toContain(
      ", 1 more name; for the candidate",
    )
    // Goppi keeps 16 of the 17 names, so it does not know how many different names an arm had.
    expect(runResponseModelLines(model([record(many(17))], [record([B])]))[0]).toContain(
      ", at least 11 more names; for the candidate",
    )
  })

  it("writes a name with the form of a web address as code, so that it does not become a link", () => {
    const address = "https://zqx.example/login"
    const [line] = runResponseModelLines(model([record([address])], [NONE]))
    expect(line).toContain(`baseline: \`${address}\` (1 of 1 answers)`)
    expect(line?.replaceAll(/`[^`]*`/gu, "")).not.toContain("https")
  })

  it("is not there for equal names, but the report names an equal other name", () => {
    const equal = model([record([A])], [record([A])])
    expect(runResponseModelLines(equal)).toEqual([])
    expect(runResponseModelLines(equal, { nameEqualSets: true })).toEqual([
      `Response model names: the same in both arms. The provider reported for the baseline: \`${A}\` (1 of 1 answers); for the candidate: \`${A}\` (1 of 1 answers). The plan requested \`example-model-1\`. ${NO_PROOF}`,
    ])
    expect(runResponseModelLines(model([NONE], [NONE]), { nameEqualSets: true })).toEqual([])
  })

  it("is not there when an arm was not checked", () => {
    expect(runResponseModelLines(undefined, { nameEqualSets: true })).toEqual([])
    expect(runResponseModelLines(model([], [record([A])]), { nameEqualSets: true })).toEqual([])
  })

  it("stands directly below the comparison result", () => {
    const lines = localRunComparisonLines({
      comparison_result_reason: "improvement_rule_met",
      classification: "improvement_observed",
      response_model: model([NONE], [record([A])]),
    })
    const at = lines.findIndex((line) => line.startsWith("Response model names: different."))
    expect(at).toBeGreaterThan(0)
    expect(lines[at - 1]).toMatch(/^Comparison result: /)
  })
})

describe("the other texts about the model names", () => {
  it("name the other name of a baseline run", () => {
    const run = (names: ResponseModelRecord[]) => {
      const arm = model(names, names)?.baseline
      return baselineResponseModelLines(
        arm == null ? undefined : { requested: "example-model-1", ...arm },
      )
    }
    expect(run([record([A]), NONE])).toEqual([
      `Response model names: the provider reported \`${A}\` (1 of 2 answers), no name other than the requested model (1 of 2 answers). The plan requested \`example-model-1\`. ${NO_PROOF}`,
    ])
    expect(run([NONE])).toEqual([])
    expect(run([])).toEqual([])
  })

  it("say why a run with different names is not exported", () => {
    const different = model([record([A])], [record([B])])
    if (different === undefined) throw new Error("not checked")
    expect(responseModelExportRefusalReason(different)).toBe(
      `The provider reported different model names for the two arms. Baseline: \`${A}\` (1 of 1 answers). Candidate: \`${B}\` (1 of 1 answers). The exported files have no field for this fact, so a reader could take a difference between the models for an effect of your change.`,
    )
  })

  it("say why a run with more than one name in an arm is not exported", () => {
    const mixed = model([record([A]), record([B])], [record([B]), record([A])])
    if (mixed === undefined) throw new Error("not checked")
    expect(mixed.name_sets).toBe("equal")
    expect(responseModelExportRefusalReason(mixed)).toBe(
      `The provider reported more than one model name in this run. Baseline: \`${A}\` (1 of 2 answers), \`${B}\` (1 of 2 answers). Candidate: \`${A}\` (1 of 2 answers), \`${B}\` (1 of 2 answers). The exported files have no field for this fact, so a reader could take a difference between the models for an effect of your change.`,
    )
  })
})
