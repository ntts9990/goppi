import { describe, expect, it } from "vitest"

import { renderReviewReport } from "../../src/report/render.js"

import { DIGEST_A, DIGEST_C } from "./render-fixture-primitives.js"
import { fixture } from "./render-fixtures.js"

describe("renderReviewReport", () => {
  it.each([
    ["screened", fixture("screened")],
    ["confirmed", fixture("confirmed")],
    ["indeterminate", fixture("indeterminate")],
    ["rejected", fixture("rejected")],
    ["regression candidate", fixture("regression")],
  ] as const)("renders %s evidence with human authority intact", (_name, input) => {
    // Given
    const request = input

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(JSON.parse(rendered.canonical_json)).toEqual(rendered.report)
    expect(rendered.markdown).toContain("# goppi review report")
    expect(rendered.markdown).toContain("## Authority")
    expect(rendered.report.authority).toEqual({
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(rendered.markdown).toContain("Merge authorized: **false**")
    expect(rendered.markdown).toContain("Revert authorized: **false**")
  })

  it("uses byte-identical canonical JSON and Markdown for the same sealed input", () => {
    // Given
    const request = fixture("confirmed")

    // When
    const first = renderReviewReport(request)
    const second = renderReviewReport(request)

    // Then
    expect(first.canonical_json).toBe(second.canonical_json)
    expect(first.markdown).toBe(second.markdown)
    expect(first.canonical_json).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
  })

  it("sorts rendered stage summaries and redacts claim identifiers", () => {
    // Given
    const request = fixture("confirmed")

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.stages.map((stage) => stage.stage)).toEqual([
      "held_in",
      "held_out",
      "same_batch",
    ])
    expect(rendered.canonical_json).not.toContain("target_improvement")
    expect(rendered.markdown).not.toContain("target_improvement")
  })

  it("renders interval, audit, proposal, and experimental labels without raw cases", () => {
    // Given
    const request = fixture("confirmed", {
      condition_audits: [
        {
          stage_artifact_digest:
            fixture("confirmed").cycle.stage_artifacts[0]?.content_digest ?? DIGEST_A,
          condition_audit: {
            status: "pass",
            expected_pairs: 4,
            audited_pairs: 4,
            mismatched_pairs: [],
          },
        },
      ],
      proposal: { status: "available", proposal_digest: DIGEST_C },
    })

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.condition_audit.status).toBe("measured")
    expect(rendered.report.effects).toHaveLength(1)
    expect(rendered.report.experimental.status).toBe("experimental_advisory")
    expect(rendered.markdown).toContain("Experimental status: **experimental_advisory**")
    expect(rendered.markdown).toContain("### Effects and intervals")
    expect(rendered.markdown).toContain(": 0.2 (0.95 interval -0.1 to 0.5; pass)")
    expect(rendered.markdown).toContain("Proposal: available")
    expect(rendered.canonical_json).not.toContain("hidden verifier")
  })

  it("labels the regression flag as a recorded failure and limits false explicitly", () => {
    // Given
    const ordinary = fixture("confirmed")
    const recordedFailure = fixture("regression")

    // When
    const ordinaryMarkdown = renderReviewReport(ordinary).markdown
    const failureMarkdown = renderReviewReport(recordedFailure).markdown

    // Then
    expect(ordinaryMarkdown).toContain("Recorded non-regression failure: **false**")
    expect(failureMarkdown).toContain("Recorded non-regression failure: **true**")
    expect(ordinaryMarkdown).toContain(
      "false means no failing non-regression read was recorded; it is not evidence that regression was absent",
    )
    expect(ordinaryMarkdown).not.toContain("Regression candidate:")
  })
})
