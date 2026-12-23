import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import { exportBaselineDiscoveryV2 } from "../../../src/application/baseline-discovery/export-v2.js"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import * as costCoverage from "../../../src/application/live-execution/cost-coverage.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"

const FIXTURE = fileURLToPath(
  new URL("../../fixtures/goppi-0.0.5-compatible-endpoint/", import.meta.url),
)
const UNKNOWN_COST = "Reported cost: unknown."
let root: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-published-records-"))
  const manifest = JSON.parse(await readFile(join(FIXTURE, "manifest.json"), "utf8")) as Readonly<{
    producer: unknown
    files: readonly Readonly<{ path: string; sha256: string }>[]
  }>
  expect(manifest.producer).toEqual({ package: "@ntts9990/goppi", version: "0.0.5" })
  for (const file of manifest.files) {
    const bytes = await readFile(join(FIXTURE, "project", file.path))
    expect(createHash("sha256").update(bytes).digest("hex"), file.path).toBe(file.sha256)
    await mkdir(dirname(join(root, file.path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, file.path), bytes, { mode: 0o600 })
  }
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function goppi(command: ApplicationCommandRequest["command"], ...args: string[]) {
  const outcome = await createLocalCommandPort({
    resolveCredential: async () => {
      throw new Error("a stored record needs no credential")
    },
  })({
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  })
  return { data: outcome.data as Record<string, unknown>, text: humanText(command, outcome.data) }
}

function humanText(command: ApplicationCommandRequest["command"], data: unknown): string {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command,
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

describe("records that the published Goppi 0.0.5 wrote at an OpenAI-compatible endpoint", () => {
  it("hold a cost of 0 and a reasoning level that no request carried", async () => {
    const stored = JSON.parse(
      await readFile(join(root, ".goppi/baseline-discoveries/stored-baseline/result.json"), "utf8"),
    )
    expect(stored).toMatchObject({ runner_reported_cost_usd: 0, cost_is_lower_bound: false })
    const plan = await readFile(
      join(root, ".goppi/baseline-discoveries/stored-baseline/plan.json"),
      "utf8",
    )
    expect(plan).toContain('"thinking_level":"high"')
    const requests = JSON.parse(await readFile(join(FIXTURE, "requests.json"), "utf8"))
    expect(requests).toHaveLength(6)
    for (const request of requests) expect(Object.keys(request)).not.toContain("reasoning_effort")
  })

  it.each([
    ["inspect", ["inspect", "--run", "stored-baseline"]],
    // A completed alias returns its stored result, so `execute` shows old records too.
    ["execute", ["execute", "--run", "stored-baseline", "--authorization", "unused-grant.json"]],
  ])("read the baseline cost as unknown with baseline %s", async (_name, args) => {
    await writeFile(join(root, "unused-grant.json"), "{}", { mode: 0o600 })
    const { data, text } = await goppi("baseline", ...args)
    expect(data["runner_reading"]).toMatchObject({
      cost_status: "unknown",
      cost_usd: null,
      cost_source: null,
      thinking_level_sent: "not_sent",
    })
    expect(text).toContain(UNKNOWN_COST)
    expect(text).toContain("Reasoning level in the model requests: not sent")
    expect(text).not.toContain("$0")
    // Goppi 0.0.5 did not record how an answer ended, so the screen says nothing about it.
    expect(data["cut_answers"]).toMatchObject({ checked: 0, not_checked: 2 })
    expect(text).not.toContain("Cut answers")
  })

  it("export the baseline cost as unknown", async () => {
    const output = `${root}-exchange`
    try {
      await exportBaselineDiscoveryV2({
        projectRoot: root,
        alias: "stored-baseline",
        outputRoot: output,
      })
      const rows = (await readFile(join(output, "rows.jsonl"), "utf8")).trim().split("\n")
      expect(rows).toHaveLength(2)
      for (const row of rows)
        expect(JSON.parse(row).usage).toMatchObject({
          status: "cost_unknown",
          total_tokens: 1_100_000,
          reported_cost: null,
          source: "runner_unknown_cost",
        })
      expect(JSON.parse(await readFile(join(output, "export.json"), "utf8"))).toMatchObject({
        aggregate_cost: { status: "unknown", value: null },
      })
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  })

  it("say in the report that nobody checked the answers for a cut", async () => {
    const { data, text } = await goppi("report", "--run", "stored-paired")
    const { markdown } = data as { markdown: string }
    const { baseline, candidate } = (data as { cut_answers: Record<string, unknown> }).cut_answers
    expect(baseline).toMatchObject({ checked: 0, output_limit: 0, limit_unknown: 0 })
    expect(candidate).toEqual(baseline)
    expect((baseline as { not_checked: number }).not_checked).toBeGreaterThan(0)
    expect(markdown).toContain("- Cut answers: not checked.\n")
    expect(text).not.toContain("Cut answers: baseline")
  })

  it("read the paired cost as unknown in the report and the run summary", async () => {
    const { data, text } = await goppi("report", "--run", "stored-paired")
    expect(data).toMatchObject({
      thinking_level_sent: "not_sent",
      accounting: { cost: { status: "not_measured" } },
    })
    expect(text).toContain("Reasoning level in the model requests: not sent")
    // That version did not check which model name the provider reported.
    expect(data).not.toHaveProperty("response_model")
    expect(text).not.toContain("Response model names")
    const table = buildRunSummaryTable(
      await loadRunSummarySource({
        projectRoot: root,
        alias: "stored-paired",
        generatedAt: "2026-12-22T00:00:00.000Z",
      }),
    )
    expect(table.cost.piReportedEstimateUsd.status).toBe("absent")
    expect(renderMarkdown(table)).toContain("이 run의 요청에는 추론 수준이 들어가지 않았다")
  })

  it("show one stored total as the same text in inspect, run show and report", async () => {
    const total = 0.1 + 0.2
    const inspected = (await goppi("baseline", "inspect", "--run", "stored-baseline")).data
    const baselineText = humanText("baseline", {
      ...inspected,
      runner_reading: {
        ...(inspected["runner_reading"] as object),
        cost_status: "reported_estimate",
        cost_usd: total,
        cost_source: "user_declared_token_prices",
      },
    })

    const key = await loadLocalIntegrityKey(root, { create: false })
    const stored = await loadLocalRunResult(root, "stored-paired", key)
    let paid = 0
    const result = {
      ...stored,
      observations: stored.observations.map((observation) => {
        if (observation.operation !== "runner" || observation.usage === undefined)
          return observation
        paid += 1
        const cost = paid === 1 ? 0.1 : paid === 2 ? 0.2 : 0
        return {
          ...observation,
          usage: {
            ...observation.usage,
            pi_reported_cost_usd: cost,
            cost_source: "user_declared_token_prices",
          },
        }
      }),
    } as typeof stored
    expect(paid).toBeGreaterThanOrEqual(2)
    const report = await localRunView(root, result, "report", { integrityKey: key })
    const show = await localRunView(root, result, "cycle", { integrityKey: key })

    expect(baselineText).toContain("cost estimate: $0.3; provider")
    expect(humanText("run", show)).toContain("cost estimate: $0.3; calculated")
    expect(humanText("report", report)).toContain("cost estimate: $0.3; calculated")

    // The text for a person is the only thing that the shared function decides.
    const costText = vi.spyOn(costCoverage, "costText").mockImplementation((usd) => `$${usd}`)
    const raw = await localRunView(root, result, "report", { integrityKey: key })
    costText.mockRestore()
    expect(raw.markdown).toContain(`cost estimate: $${total}; calculated`)
    expect(raw.markdown?.replace(`$${total}`, "$0.3")).toBe(report.markdown)
    const { markdown: _shown, ...program } = report
    const { markdown: _raw, ...rawProgram } = raw
    expect(JSON.stringify(program)).toBe(JSON.stringify(rawProgram))
    expect(program).toMatchObject({
      report_digest: expect.stringMatching(/^sha256:/u),
      accounting: { cost: { pi_reported_estimate_usd: total } },
    })
  })
})
