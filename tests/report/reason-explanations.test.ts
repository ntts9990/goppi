import { describe, expect, it } from "vitest"

import { ClosedStageReasonSchema } from "../../src/artifacts/contracts.js"
import { AcceptanceReasonCodeSchema } from "../../src/gates/decision-contract.js"
import { renderMarkdown } from "../../src/report/markdown.js"
import {
  explainedStageReasonCodes,
  explainStageReason,
} from "../../src/report/reason-explanations.js"
import { renderReviewReport } from "../../src/report/render.js"

import { type FixtureKind, fixture } from "./render-fixtures.js"

const FIXTURE_KINDS: readonly FixtureKind[] = [
  "screened",
  "confirmed",
  "indeterminate",
  "rejected",
  "regression",
]

/**
 * Stated here independently of the catalog so that flipping a value in the source is a test
 * failure rather than a silent change to reviewer-facing guidance.
 */
const EXPECTED_RETRYABLE: Readonly<Record<string, boolean>> = {
  hard_failure: true,
  disqualifying_claim_failed: false,
  validity_claim_failed: true,
  missing_required_claim: true,
  claim_warn: true,
  claim_not_measured: true,
  stage_screened: false,
  stage_confirmed: false,
  lifecycle_ineligible: false,
  partial_stage: true,
  budget_stop: true,
}

function reasonSection(markdown: string): string {
  const afterHeading = markdown.split("### Reason explanations")[1]
  expect(afterHeading).toBeDefined()
  return (afterHeading ?? "").split("## Limitations and failures")[0]?.trim() ?? ""
}

function withStageReasons(kind: FixtureKind, reasonCodes: readonly string[]) {
  const rendered = renderReviewReport(fixture(kind))
  const [first, ...rest] = rendered.report.stages
  expect(first).toBeDefined()
  return {
    ...rendered.report,
    stages: [{ ...first, reason_codes: reasonCodes }, ...rest],
  } as Parameters<typeof renderMarkdown>[0]
}

describe("stage reason explanations", () => {
  it("explains every reason code a stage can carry", () => {
    // Given
    const reachable = [...AcceptanceReasonCodeSchema.options, ...ClosedStageReasonSchema.options]

    // When
    const explained = explainedStageReasonCodes()

    // Then
    for (const code of reachable) {
      expect(explainStageReason(code), `no explanation for ${code}`).toBeDefined()
    }
    // Nothing is explained that cannot appear, so the catalog cannot drift.
    for (const code of explained) {
      expect(reachable).toContain(code)
    }
  })

  it.each(Object.entries(EXPECTED_RETRYABLE))("pins retryability for %s", (code, retryable) => {
    // When
    const explanation = explainStageReason(code)

    // Then
    expect(explanation?.retryable).toBe(retryable)
    expect(explanation?.basis.length ?? 0).toBeGreaterThan(0)
    expect(explanation?.nextAction.length ?? 0).toBeGreaterThan(0)
  })

  it("leaves the limit of a run that its budget stopped to a person", () => {
    const next = explainStageReason("budget_stop")?.nextAction
    expect(next).toContain("a person must decide whether to start a new run and which limit it has")
    expect(next).not.toMatch(/raise|larger|increase/u)
  })

  it("separates a failed disqualifying claim from a failed validity claim", () => {
    // Given
    const disqualifying = withStageReasons("screened", ["disqualifying_claim_failed"])
    const validity = withStageReasons("screened", ["validity_claim_failed"])

    // Then
    expect(reasonSection(renderMarkdown(disqualifying))).toContain(
      "`disqualifying_claim_failed`: a claim that disqualifies adoption read fail; the evidence is present and it failed. Retryable: **false**.",
    )
    expect(reasonSection(renderMarkdown(validity))).toContain(
      "`validity_claim_failed`: a validity claim read fail, so the comparison itself does not hold. Retryable: **true**.",
    )
  })

  it.each(FIXTURE_KINDS)("attributes every rendered reason to its stage for %s", (kind) => {
    // Given
    const rendered = renderReviewReport(fixture(kind))

    // When
    const section = reasonSection(rendered.markdown)

    // Then
    for (const stage of rendered.report.stages) {
      for (const reason of stage.reason_codes) {
        expect(section).toContain(`- ${stage.stage} / \`${reason}\`:`)
      }
    }
    expect(section).toContain("Retryable:")
    expect(section).toContain("Next action:")
  })

  it("does not contradict itself when one run screens one stage and confirms another", () => {
    // Given a run that carries both codes, which a flat run-level explanation would contradict.
    const rendered = renderReviewReport(fixture("confirmed"))
    const codes = rendered.report.gate.reasons

    // When
    const section = reasonSection(rendered.markdown)

    // Then
    expect(codes).toContain("stage_screened")
    expect(codes).toContain("stage_confirmed")
    expect(section).not.toContain("independent confirmation was not attempted")
    expect(section).toContain("this stage was screened rather than independently confirmed")
  })

  it("never presents a reason as a pass and never instructs a merge or revert", () => {
    // Given
    const sections = FIXTURE_KINDS.map((kind) =>
      reasonSection(renderReviewReport(fixture(kind)).markdown),
    )

    // Then
    for (const section of sections) {
      const withoutDisclaimer = section.replaceAll("this report does not authorize a merge", "")
      expect(withoutDisclaimer).not.toMatch(/\b(merge|revert)\b/iu)
      expect(section).not.toMatch(/^- .*`[a-z_]+`: pass\b/imu)
    }
  })

  it("names an unrecognised reason code instead of dropping or passing it", () => {
    // Given
    const doctored = withStageReasons("screened", ["a_future_reason_code"])

    // When
    const section = reasonSection(renderMarkdown(doctored))

    // Then
    expect(section).toContain("`a_future_reason_code`")
    expect(section).toContain("publishes no explanation")
    expect(section).not.toContain("Retryable:")
  })

  it("does not resolve inherited object keys to an explanation", () => {
    // Given / When / Then
    for (const inherited of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
      expect(explainStageReason(inherited)).toBeUndefined()
    }
    const doctored = withStageReasons("screened", ["toString"])
    expect(reasonSection(renderMarkdown(doctored))).toContain("publishes no explanation")
  })

  it("explains a repeated reason once and stays byte-identical across renders", () => {
    // Given
    const doctored = withStageReasons("screened", [
      "stage_screened",
      "hard_failure",
      "stage_screened",
    ])

    // When
    const first = renderMarkdown(doctored)
    const second = renderMarkdown(doctored)
    const section = reasonSection(first)

    // Then
    expect(first).toBe(second)
    expect(section.match(/`stage_screened`/gu)).toHaveLength(1)
    expect(section).toContain("`hard_failure`")
  })

  it("reports that no reason was recorded rather than rendering an empty list", () => {
    // Given
    const rendered = renderReviewReport(fixture("screened"))
    const doctored = {
      ...rendered.report,
      stages: rendered.report.stages.map((stage) => ({ ...stage, reason_codes: [] })),
    } as Parameters<typeof renderMarkdown>[0]

    // When
    const section = reasonSection(renderMarkdown(doctored))

    // Then
    expect(section).toBe("No stage reason was recorded for this run.")
  })
})
