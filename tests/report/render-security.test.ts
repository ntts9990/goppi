import { describe, expect, it } from "vitest"

import { ReportError } from "../../src/report/errors.js"
import { renderReviewReport } from "../../src/report/render.js"

import { DIGEST_B } from "./render-fixture-primitives.js"
import { fixture } from "./render-fixtures.js"

describe("renderReviewReport security", () => {
  it("fails closed when an artifact digest has been tampered", () => {
    // Given
    const request = fixture("screened")
    const artifact = request.cycle.stage_artifacts[0]
    if (artifact === undefined || artifact.status !== "evaluated")
      throw new TypeError("fixture error")
    const tampered = {
      ...request,
      cycle: {
        ...request.cycle,
        stage_artifacts: [
          { ...artifact, evidence: { ...artifact.evidence, limitations: ["changed"] } },
        ],
      },
    }

    // When / Then
    expectReportErrorCode(() => renderReviewReport(tampered), "REPORT_DIGEST_INVALID")
  })

  it("rejects secret and raw-prompt injection before producing report output", () => {
    // Given
    const request = fixture("indeterminate")
    const artifact = request.cycle.stage_artifacts[0]
    if (artifact === undefined || artifact.status !== "closed") throw new TypeError("fixture error")
    const injected = {
      ...request,
      cycle: {
        ...request.cycle,
        stage_artifacts: [
          { ...artifact, limitations: ["BEGIN SYSTEM PROMPT npm_AbCdEfGhIjKlMnOpQrStUvWxYz"] },
        ],
      },
    }

    // When / Then
    expectReportErrorCode(() => renderReviewReport(injected), "REPORT_SENSITIVE_CONTENT")
  })

  it("redacts non-secret source limitations from both views", () => {
    // Given
    const request = fixture("indeterminate")
    const sourceText = "fixture limitation"

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.canonical_json).not.toContain(sourceText)
    expect(rendered.markdown).not.toContain(sourceText)
    expect(rendered.report.limitations[0]?.visibility).toBe("redacted")
  })

  it("rejects unbound condition audits instead of inventing a report link", () => {
    // Given
    const request = fixture("screened", {
      condition_audits: [
        {
          stage_artifact_digest: DIGEST_B,
          condition_audit: {
            status: "not_measured",
            expected_pairs: 2,
            audited_pairs: 1,
            mismatched_pairs: [],
          },
        },
      ],
    })

    // When / Then
    expectReportErrorCode(() => renderReviewReport(request), "REPORT_DIGEST_INVALID")
  })
})

function expectReportErrorCode(action: () => unknown, expectedCode: string): void {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(ReportError)
    if (error instanceof ReportError) expect(error.code).toBe(expectedCode)
    return
  }
  throw new TypeError("expected report rendering to fail")
}
