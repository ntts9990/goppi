import { ZodError } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  calculateReviewReportDigest,
  type ReportRenderRequest,
  ReportRenderRequestSchema,
} from "./contracts.js"
import { ReportError } from "./errors.js"
import { renderMarkdown } from "./markdown.js"
import type { RenderedReviewReport } from "./model.js"
import { buildPayload } from "./payload.js"
import { assertSafeReportInput } from "./safety.js"

export type { RenderedReviewReport } from "./model.js"

export function renderReviewReport(input: unknown): RenderedReviewReport {
  assertSafeReportInput(input)
  const request = parseRequest(input)
  verifyAuditReferences(request)
  const payload = buildPayload(request)
  const report = { ...payload, content_digest: calculateReviewReportDigest(payload) }
  const canonical_json = `${canonicalJson(report)}\n`
  return { report, canonical_json, markdown: renderMarkdown(report) }
}

function parseRequest(input: unknown): ReportRenderRequest {
  const parsed = safeParseRequest(input)
  if (!parsed.success) {
    const digestIssue = parsed.error.issues.some((issue) => issue.path.includes("content_digest"))
    throw new ReportError(digestIssue ? "REPORT_DIGEST_INVALID" : "REPORT_INPUT_INVALID", {
      issue_count: String(parsed.error.issues.length),
    })
  }
  return parsed.data
}

function safeParseRequest(input: unknown): ReturnType<typeof ReportRenderRequestSchema.safeParse> {
  try {
    return ReportRenderRequestSchema.safeParse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ReportError(
        "REPORT_DIGEST_INVALID",
        { issue_count: String(error.issues.length) },
        { cause: error },
      )
    }
    throw error
  }
}

function verifyAuditReferences(request: ReportRenderRequest): void {
  const artifactDigests = new Set(
    request.cycle.stage_artifacts.map((artifact) => artifact.content_digest),
  )
  const seen = new Set<string>()
  for (const audit of request.condition_audits) {
    if (!artifactDigests.has(audit.stage_artifact_digest)) {
      throw new ReportError("REPORT_DIGEST_INVALID", {
        stage_artifact_digest: audit.stage_artifact_digest,
      })
    }
    if (seen.has(audit.stage_artifact_digest)) {
      throw new ReportError("REPORT_INPUT_INVALID", {
        duplicate_audit: audit.stage_artifact_digest,
      })
    }
    seen.add(audit.stage_artifact_digest)
  }
}
