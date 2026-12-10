import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it } from "vitest"
import { loadRunSummarySource } from "../../scripts/run-summary-table/load.js"
import {
  buildRunSummaryTable,
  renderJson,
  renderMarkdown,
} from "../../scripts/run-summary-table/table.js"
import { createRunProject, type FixtureOptions, withOutcome } from "./run-summary-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function summary(options: FixtureOptions = {}) {
  const project = await createRunProject(options)
  roots.push(project.root)
  const source = await loadRunSummarySource({
    projectRoot: project.root,
    alias: project.alias,
    generatedAt: "2026-09-20T00:00:00.000Z",
  })
  const table = buildRunSummaryTable(source)
  const before = renderJson(table)
  const markdown = renderMarkdown(table)
  expect(renderJson(table)).toBe(before)
  expect(renderMarkdown(table)).toBe(markdown)
  const section = markdown.split("## Runner 실행 병목 관측\n")[1]?.split("## 컨테이너 시도")[0]
  if (section === undefined) throw new Error("runner summary must be rendered")
  return section
}

describe("observed runner bottlenecks", () => {
  it("uses each arm's runner denominator and preserves partial duration coverage", async () => {
    const result = await summary({
      attempts: [
        { caseId: "case-001", variant: "baseline", reason: "timeout", durationMs: 1200 },
        { caseId: "case-002", variant: "baseline", reason: "timeout", durationMs: null },
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "oom",
          operation: "verifier",
          durationMs: 99000,
        },
        { caseId: "case-001", variant: "candidate", reason: "completed", durationMs: 0 },
        { caseId: "case-002", variant: "candidate", reason: "output_limit", durationMs: 450 },
      ],
      candidate: (bundle) =>
        withOutcome(bundle, "case-001", {
          kind: "unknown",
          reason: "agent_answer",
          detail: "answer_byte_limit",
        }),
    })
    expect(result).toContain("| baseline | timeout | 2/2 | 1200 ms (1/2 관측) |")
    expect(result).toContain("| candidate | completed | 1/2 | 0 ms (1/1 관측) |")
    expect(result).toContain("| candidate | output_limit | 1/2 | 450 ms (1/1 관측) |")
    expect(result).not.toContain("99000")
    expect(result).not.toContain("| oom |")
    expect(result).toContain("프로세스 종료는 과제 성공이 아님")
    expect(result).toContain("모델 문맥 크기와 별개")
    expect(result).toContain("고유 사례 수나 성공률이 아니다")
  })

  it("counts repeated attempts rather than deduplicating them into cases", async () => {
    const result = await summary({
      repeats: 2,
      attempts: [
        { caseId: "case-001", variant: "baseline", reason: "timeout", repeatIndex: 0 },
        { caseId: "case-001", variant: "baseline", reason: "timeout", repeatIndex: 1 },
        { caseId: "case-001", variant: "candidate", reason: "completed", repeatIndex: 0 },
      ],
    })
    expect(result).toContain("| baseline | timeout | 2/2 | 2000 ms (2/2 관측) |")
    expect(result).toContain("| candidate | completed | 1/1 | 1000 ms (1/1 관측) |")
  })

  it("does not replace unknown duration or an absent arm with zero", async () => {
    const result = await summary({
      attempts: [{ caseId: "case-001", variant: "baseline", reason: "aborted", durationMs: null }],
    })
    expect(result).toContain("| baseline | aborted | 1/1 | 측정 없음 (0/1) |")
    expect(result).toContain("| candidate | 관측 없음 | 측정 없음 | 측정 없음 |")
    expect(result).not.toContain("0 ms")
    expect(result).not.toContain("예산 초과")
  })

  it.each([false, true])(
    "keeps no runner observations unknown, including verifier-only=%s",
    async (verifierOnly) => {
      const result = await summary({
        attempts: verifierOnly
          ? [
              {
                caseId: "case-001",
                variant: "candidate",
                reason: "completed",
                operation: "verifier",
              },
            ]
          : [],
      })
      for (const arm of ["baseline", "candidate"]) {
        expect(result).toContain(`| ${arm} | 관측 없음 | 측정 없음 | 측정 없음 |`)
      }
      expect(result).not.toContain("0/0")
      expect(result).not.toContain("0 ms")
    },
  )
})
