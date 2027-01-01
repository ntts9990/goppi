import { describe, expect, it } from "vitest"

import {
  compareExternalTools,
  externalToolComparisonLines,
} from "../../../src/application/offline-assessment/external-paired-tools.js"

const provenance = "operator_declared_unverified" as const
type Declared = { name?: string; version?: string; model?: string }
/** One entry for each slot of an arm; "v1" is an accepted submission that cannot declare a tool. */
type Submission = Declared | "v1" | "format_error" | "missing"

const rowsOf = (arm: "baseline" | "candidate", submissions: readonly Submission[]) =>
  submissions.map((submission) => {
    if (submission === "format_error" || submission === "missing")
      return { arm, status: submission, tool: null }
    const tool =
      submission === "v1" ? null : { provenance, name: "some-cli", version: "1", ...submission }
    return { arm, status: "observed" as const, tool }
  })
const compare = (arms: { baseline: Submission[]; candidate: Submission[] }) =>
  compareExternalTools([
    ...rowsOf("baseline", arms.baseline),
    ...rowsOf("candidate", arms.candidate),
  ])

const all = (submission: Submission): Submission[] => Array(4).fill(submission)
const a = { model: "vendor/a" }
const same = { name: "same", version: "same" }

describe("declared tool comparison", () => {
  it.each<
    [string, { baseline: Submission[]; candidate: Submission[] }, Record<string, string>, string]
  >([
    [
      "the same conditions",
      { baseline: all(a), candidate: all(a) },
      { ...same, model: "same" },
      'Declared model: same. Baseline: "vendor/a" (4). Candidate: "vendor/a" (4).',
    ],
    [
      "a different tool name",
      { baseline: all(a), candidate: all({ ...a, name: "other, cli" }) },
      { name: "different", version: "same", model: "same" },
      'Tool name: DIFFERENT. Baseline: "some-cli" (4). Candidate: "other, cli" (4).',
    ],
    [
      "a different version",
      { baseline: all(a), candidate: all({ ...a, version: "2" }) },
      { name: "same", version: "different", model: "same" },
      'Tool version: DIFFERENT. Baseline: "1" (4). Candidate: "2" (4).',
    ],
    [
      "models that differ only in letter case",
      { baseline: all(a), candidate: all({ model: "Vendor/A" }) },
      { ...same, model: "different" },
      'Declared model: DIFFERENT. Baseline: "vendor/a" (4). Candidate: "Vendor/A" (4).',
    ],
    [
      "a model that changes in an additional repeat of one arm",
      { baseline: all(a), candidate: [a, { model: "vendor/b[1m]" }, a, a] },
      { ...same, model: "mixed" },
      'Declared model: MIXED in one arm or both. Baseline: "vendor/a" (4). Candidate: "vendor/a" (3), "vendor/b[1m]" (1).',
    ],
    [
      "a mix in the baseline only",
      { baseline: [a, { model: "b" }], candidate: [a] },
      { ...same, model: "mixed" },
      'Baseline: "vendor/a" (1), "b" (1). Candidate: "vendor/a" (1).',
    ],
    [
      "the same mix in both arms",
      { baseline: [a, {}, { model: "b" }, a], candidate: [a, {}, { model: "b" }, a] },
      { ...same, model: "mixed" },
      'Baseline: "vendor/a" (2), "b" (1), unknown (1). Candidate: "vendor/a" (2), "b" (1), unknown (1).',
    ],
    [
      "a model in one arm only",
      { baseline: all({}), candidate: all(a) },
      { ...same, model: "not_comparable" },
      'Declared model: cannot be compared. Baseline: unknown (4). Candidate: "vendor/a" (4).',
    ],
    [
      "one submission of an arm without a model",
      { baseline: all(a), candidate: [a, a, a, {}] },
      { ...same, model: "not_comparable" },
      'Declared model: cannot be compared. Baseline: "vendor/a" (4). Candidate: "vendor/a" (3), unknown (1).',
    ],
    [
      "one submission of the baseline without a model",
      { baseline: [a, {}], candidate: [a, a] },
      { ...same, model: "not_comparable" },
      'Baseline: "vendor/a" (1), unknown (1). Candidate: "vendor/a" (2).',
    ],
    [
      "no model at all",
      { baseline: all({}), candidate: all({}) },
      { ...same, model: "unknown" },
      "Declared model: unknown. Baseline: unknown (4). Candidate: unknown (4).",
    ],
    [
      "a v1 arm, which declares nothing",
      { baseline: all("v1"), candidate: all(a) },
      { name: "not_comparable", version: "not_comparable", model: "not_comparable" },
      'Tool name: cannot be compared. Baseline: unknown (4). Candidate: "some-cli" (4).',
    ],
    [
      "an arm with no accepted submission",
      { baseline: ["format_error"], candidate: [a] },
      { name: "not_comparable", version: "not_comparable", model: "not_comparable" },
      'Declared model: cannot be compared. Baseline: no accepted submission. Candidate: "vendor/a" (1).',
    ],
  ])("shows %s", (_name, arms, statuses, line) => {
    const comparison = compare(arms)
    expect({
      name: comparison?.name.status,
      version: comparison?.version.status,
      model: comparison?.model.status,
    }).toEqual(statuses)
    const text = externalToolComparisonLines(comparison).join("\n")
    expect(text).toContain(line)
    expect(text).toContain("Goppi did not check them")
    expect(text.includes("can also cause a difference")).toBe(
      Object.values(statuses).some((status) => status === "different" || status === "mixed"),
    )
  })

  it("does not compare missing slots and format errors", () => {
    expect(
      compare({ baseline: [a, "missing", "format_error"], candidate: [a, "missing", a] })?.model,
    ).toEqual({
      status: "same",
      baseline: {
        submissions: 1,
        not_declared: 0,
        values: [{ value: "vendor/a", submissions: 1 }],
      },
      candidate: {
        submissions: 2,
        not_declared: 0,
        values: [{ value: "vendor/a", submissions: 2 }],
      },
    })
  })

  it.each(["grader_failure", "build_failure", "infrastructure_failure"] as const)(
    "compares the declared tool of a submission that ended as %s",
    (status) => {
      const other = rowsOf("candidate", [{ ...a, version: "2" }]).map((row) => ({ ...row, status }))
      const only = compareExternalTools([...rowsOf("baseline", [a]), ...other])
      expect(only?.version.status).toBe("different")
      // The other submissions of the arm are equal to the baseline. That does not hide this one.
      const comparison = compareExternalTools([
        ...rowsOf("baseline", [a, a]),
        ...rowsOf("candidate", [a]),
        ...other,
      ])
      expect(comparison?.version).toMatchObject({
        status: "mixed",
        candidate: { submissions: 2, not_declared: 0 },
      })
      expect(externalToolComparisonLines(comparison).join("\n")).toContain(
        'Tool version: MIXED in one arm or both. Baseline: "1" (2). Candidate: "1" (1), "2" (1).',
      )
    },
  )

  it("does not compare the tool that a refused repository declared", () => {
    const refused = rowsOf("candidate", [{ ...a, version: "2" }]).map((row) => ({
      ...row,
      status: "format_error" as const,
    }))
    expect(
      compareExternalTools([...rowsOf("baseline", [a]), ...rowsOf("candidate", [a]), ...refused])
        ?.version,
    ).toMatchObject({ status: "same", candidate: { submissions: 1 } })
    expect(compareExternalTools(refused)).toBe(undefined)
  })

  it("compares nothing when no accepted submission declares a tool", () => {
    expect(compare({ baseline: all("v1"), candidate: ["v1", "missing", "format_error"] })).toBe(
      undefined,
    )
    expect(externalToolComparisonLines(undefined)).toEqual([])
  })

  it("shows control and direction characters of a stored value as escapes", () => {
    const comparison = compare({
      baseline: [{ model: "a\u001b[31m\u0085\u202e\u2028b" }],
      candidate: [a],
    })
    expect(externalToolComparisonLines(comparison).join("\n")).toContain(
      String.raw`Baseline: "a\u001b[31m\u0085\u202e\u2028b" (1).`,
    )
  })

  it("shows at most five values of an arm and quotes each value", () => {
    const models = Array.from({ length: 7 }, (_, index) => ({ model: `m"${index}` }))
    const comparison = compare({ baseline: models, candidate: ["missing"] })
    expect(comparison?.model.baseline.values).toHaveLength(7)
    expect(externalToolComparisonLines(comparison).join("\n")).toContain(
      '"m\\"4" (1), 2 more in the JSON report. Candidate: no accepted submission.',
    )
  })
})
