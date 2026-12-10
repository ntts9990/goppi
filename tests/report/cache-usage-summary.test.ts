import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it } from "vitest"
import { loadRunSummarySource } from "../../scripts/run-summary-table/load.js"
import {
  buildRunSummaryTable,
  renderJson,
  renderMarkdown,
} from "../../scripts/run-summary-table/table.js"
import { createRunProject, type FixtureOptions } from "./run-summary-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function summary(options: FixtureOptions = {}) {
  const project = await createRunProject({ runner: "pi", ...options })
  roots.push(project.root)
  const input = {
    projectRoot: project.root,
    alias: project.alias,
    generatedAt: "2026-09-20T00:00:00.000Z",
  }
  const table = buildRunSummaryTable(await loadRunSummarySource(input))
  const json = renderJson(table)
  const markdown = renderMarkdown(table)
  const replay = buildRunSummaryTable(await loadRunSummarySource(input))
  expect(renderJson(replay)).toBe(json)
  expect(renderMarkdown(replay)).toBe(markdown)
  return { table, json, markdown }
}

const usage = { input: 100, output: 20, costUsd: 0.01 }

describe("reported cache token coverage", () => {
  it("retains per-attempt cache values but totals only runners over mixed old/new repeats", async () => {
    const result = await summary({
      repeats: 2,
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          repeatIndex: 0,
          usage: { ...usage, cacheTokens: { read: 1000, write: 40 } },
        },
        { caseId: "case-001", variant: "baseline", reason: "completed", repeatIndex: 1, usage },
        {
          caseId: "case-001",
          variant: "candidate",
          reason: "timeout",
          repeatIndex: 0,
          usage: { ...usage, cacheTokens: { read: 200, write: 10 } },
        },
        {
          caseId: "case-001",
          variant: "candidate",
          operation: "verifier",
          reason: "completed",
          repeatIndex: 0,
          usage: { ...usage, cacheTokens: { read: 9999, write: 9999 } },
        },
      ],
    })
    expect(result.markdown).toContain(
      "Runner 캐시 토큰 관측 부분합 (Pi 보고값): 읽기 1200 / 쓰기 50",
    )
    expect(result.markdown).toContain("캐시 관측 범위: 2/3 runner 시도")
    expect(result.markdown).toContain("cache read 1000 / cache write 40")
    expect(result.markdown).toContain("전체 청구량이나 절감률을 뜻하지 않는다")
    const legacy = result.table.attempts.rows.find(
      (row) =>
        row.variant === "baseline" &&
        row.repeatIndex.status === "measured" &&
        row.repeatIndex.value === 1,
    )
    expect(legacy?.usage).toMatchObject({ status: "measured", value: { inputTokens: 100 } })
    if (legacy?.usage.status !== "measured") throw new Error("legacy usage must remain available")
    expect(legacy.usage.value).not.toHaveProperty("cacheTokens")
  })

  it("keeps historical cache data absent from JSON rather than inventing zero", async () => {
    const result = await summary({
      attempts: [{ caseId: "case-001", variant: "baseline", reason: "completed", usage }],
    })
    expect(result.json).not.toContain('"cacheTokens"')
    expect(result.markdown).toContain("Runner 캐시 토큰: **측정 없음**")
    expect(result.markdown).toContain("캐시 관측 범위: 0/1 runner 시도")
  })

  it("distinguishes explicitly reported zero from absence", async () => {
    const result = await summary({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { ...usage, cacheTokens: { read: 0, write: 0 } },
        },
      ],
    })
    expect(result.markdown).toContain("Runner 캐시 토큰 관측 부분합 (Pi 보고값): 읽기 0 / 쓰기 0")
    expect(result.markdown).toContain("캐시 관측 범위: 1/1 runner 시도")
  })

  it.each([false, true])(
    "leaves cache unmeasured without runner usage (transport=%s)",
    async (transport) => {
      const result = await summary({
        attempts: transport
          ? [
              {
                caseId: "case-001",
                variant: "baseline",
                reason: "completed",
                transportError: "Connection error.",
              },
            ]
          : [],
      })
      expect(result.json).not.toContain('"cacheTokens"')
      expect(result.markdown).toContain("Runner 캐시 토큰: **측정 없음**")
      expect(result.markdown).toContain(
        transport ? "캐시 관측 범위: 0/1 runner 시도" : "캐시 관측 범위: 저장된 runner 관측이 없다",
      )
    },
  )
})
