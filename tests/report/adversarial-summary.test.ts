import { rm } from "node:fs/promises"
import { afterEach, expect, it } from "vitest"
import { loadRunSummarySource } from "../../scripts/run-summary-table/load.js"
import {
  buildRunSummaryTable,
  renderJson,
  renderMarkdown,
} from "../../scripts/run-summary-table/table.js"
import { createRunProject } from "./run-summary-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it("shows the kind of a provider error and none of the text that an old record holds", async () => {
  const payload =
    "<img src=x onerror=alert(1)> [forged](https://example.invalid) **pass** `break` ~~failed~~"
  const project = await createRunProject({
    runner: "pi",
    attempts: [
      { caseId: "case-001", variant: "baseline", reason: "completed", transportError: payload },
    ],
  })
  roots.push(project.root)
  const source = await loadRunSummarySource({
    projectRoot: project.root,
    alias: project.alias,
    generatedAt: "2026-09-20T00:00:00.000Z",
  })
  const table = buildRunSummaryTable(source)
  const markdown = renderMarkdown(table)
  expect(markdown).not.toContain("<img src=x")
  expect(markdown).not.toContain("[forged](https://example.invalid)")
  expect(markdown).not.toContain("**pass**")
  expect(markdown).not.toContain("~~failed~~")
  expect(markdown).not.toContain("img")
  expect(markdown).toContain("unknown")
  expect(renderJson(table)).not.toContain("example.invalid")
})

it("does not label overflowing finite observation sums as measured", async () => {
  const project = await createRunProject({
    runner: "pi",
    attempts: ["baseline", "candidate"].map((variant) => ({
      caseId: "case-001",
      variant: variant as "baseline" | "candidate",
      reason: "completed" as const,
      durationMs: Number.MAX_SAFE_INTEGER,
      usage: {
        input: Number.MAX_SAFE_INTEGER - 1,
        output: 1,
        costUsd: 1e308,
        cacheTokens: { read: Number.MAX_SAFE_INTEGER, write: 1 },
      },
    })),
  })
  roots.push(project.root)
  const source = await loadRunSummarySource({
    projectRoot: project.root,
    alias: project.alias,
    generatedAt: "2026-09-20T00:00:00.000Z",
  })
  const table = buildRunSummaryTable(source)
  expect(table.cost.piReportedEstimateUsd.status).toBe("absent")
  expect(table.cost.inputTokens.status).toBe("absent")
  const markdown = renderMarkdown(table)
  expect(markdown).not.toContain("Infinity")
  expect(markdown).toContain("표현 범위")
  expect(renderJson(table)).not.toContain('"value": null')
})

it("labels reported usage on a timed-out runner as a possible partial cost", async () => {
  const project = await createRunProject({
    runner: "pi",
    attempts: [
      {
        caseId: "case-001",
        variant: "baseline",
        reason: "timeout",
        usage: { input: 10, output: 2, costUsd: 0.01 },
      },
    ],
  })
  roots.push(project.root)
  const source = await loadRunSummarySource({
    projectRoot: project.root,
    alias: project.alias,
    generatedAt: "2026-09-20T00:00:00.000Z",
  })
  const markdown = renderMarkdown(buildRunSummaryTable(source))
  expect(markdown).toContain("1건은 종료 상태상 usage가 일부일 수 있으므로 Pi 추정 **하한**")
  expect(markdown).not.toContain("위 합계는 하한이 아니라")
})
