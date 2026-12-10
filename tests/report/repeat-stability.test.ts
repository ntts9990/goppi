import { describe, expect, it } from "vitest"
import { renderMarkdown } from "../../src/report/markdown.js"
import { redactedText } from "../../src/report/redaction.js"
import { renderReviewReport } from "../../src/report/render.js"

import { type FixtureKind, fixture } from "./render-fixtures.js"

const REPEAT_STABILITY = redactedText("evaluation_reliability").source_digest
const OTHER_CLAIM = redactedText("catastrophe_absence").source_digest

const NO_EVIDENCE = "No repeat-stability evidence was sealed for this run."

function stabilitySection(markdown: string): string {
  const afterHeading = markdown.split("### Repeat stability")[1]
  expect(afterHeading).toBeDefined()
  return (afterHeading ?? "").split("## Gate and lifecycle")[0]?.trim() ?? ""
}

function withReliability(
  kind: FixtureKind,
  reliability: readonly Readonly<{
    stage: string
    claim_digest: string
    read: string
    score: number
  }>[],
) {
  const rendered = renderReviewReport(fixture(kind))
  return { ...rendered.report, reliability } as Parameters<typeof renderMarkdown>[0]
}

describe("repeat stability section", () => {
  it("reports no evidence when the sealed reliability signals are other claims", () => {
    // Given a run whose reliability bucket holds catastrophe absence and target improvement.
    // Those are reliability signals but they are not repeat stability, and their claim ids are
    // redacted, so rendering them here would read as a repeat-stability result.
    const rendered = renderReviewReport(fixture("confirmed"))

    // When
    const section = stabilitySection(rendered.markdown)

    // Then
    expect(rendered.report.reliability.length).toBeGreaterThan(0)
    expect(
      rendered.report.reliability.some((entry) => entry.claim_digest === REPEAT_STABILITY),
    ).toBe(false)
    expect(section).toBe(NO_EVIDENCE)
    expect(section).not.toMatch(/\bscore\b/u)
  })

  it("renders only the repeat-stability signal when the bucket also holds other claims", () => {
    // Given
    const doctored = withReliability("screened", [
      { stage: "same_batch", claim_digest: OTHER_CLAIM, read: "pass", score: 1 },
      { stage: "held_in", claim_digest: REPEAT_STABILITY, read: "pass", score: 0.75 },
    ])

    // When
    const section = stabilitySection(renderMarkdown(doctored))

    // Then
    expect(section).toContain(`- held_in/\`${REPEAT_STABILITY}\`: score 0.75 (pass)`)
    expect(section).not.toContain(OTHER_CLAIM)
    expect(section.split("\n")).toHaveLength(1)
  })

  it("reports no evidence rather than an empty list when nothing is sealed", () => {
    // Given
    const doctored = withReliability("screened", [])

    // When
    const section = stabilitySection(renderMarkdown(doctored))

    // Then
    expect(section).toBe(NO_EVIDENCE)
  })

  it("prints an unmeasured signal as not measured rather than as score 0", () => {
    // Given a repeat-stability claim that was never measured. The producer still sets a score for
    // that case, so rendering the number would present an absent measurement as a result.
    const doctored = withReliability("screened", [
      { stage: "held_out", claim_digest: REPEAT_STABILITY, read: "not_measured", score: 0 },
    ])

    // When
    const section = stabilitySection(renderMarkdown(doctored))

    // Then
    expect(section).toContain("not measured")
    expect(section).not.toContain("score")
  })

  it("keeps a measured zero score visible", () => {
    // Given a signal that was measured and scored zero; that is a result, not an absence.
    const doctored = withReliability("screened", [
      { stage: "held_in", claim_digest: REPEAT_STABILITY, read: "fail", score: 0 },
    ])

    // When
    const section = stabilitySection(renderMarkdown(doctored))

    // Then
    expect(section).toContain("score 0 (fail)")
    expect(section).not.toContain("not measured")
  })

  it("renders multiple repeat-stability stages in the order the payload sealed them", () => {
    // Given
    const doctored = withReliability("screened", [
      { stage: "held_in", claim_digest: REPEAT_STABILITY, read: "pass", score: 1 },
      { stage: "held_out", claim_digest: REPEAT_STABILITY, read: "warn", score: 0.5 },
    ])

    // When
    const first = renderMarkdown(doctored)
    const section = stabilitySection(first)

    // Then
    expect(section).toBe(
      [
        `- held_in/\`${REPEAT_STABILITY}\`: score 1 (pass)`,
        `- held_out/\`${REPEAT_STABILITY}\`: score 0.5 (warn)`,
      ].join("\n"),
    )
    expect(renderMarkdown(doctored)).toBe(first)
  })
})
