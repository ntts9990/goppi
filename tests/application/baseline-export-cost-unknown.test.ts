import { createHash } from "node:crypto"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  aggregateCostFor,
  type BaselineCaseExchangeRow,
} from "../../src/application/baseline-discovery/export.js"
import {
  aggregateCost,
  BaselineCaseExchangeExportV2Schema,
  BaselineCaseExchangeRowV2Schema,
  exportBaselineDiscoveryV2,
} from "../../src/application/baseline-discovery/export-v2.js"
import { exampleDeclaredModel } from "../support/provider-selection.js"
import { createPiBaseline } from "./baseline-discovery-fixture.js"

const BASE_SCHEMA = "282a3e045ef14e6116624f036e7d709207e76fcbc814daf4f8d5584bab3ce421"
const roots: string[] = []
let known: Awaited<ReturnType<typeof exportPiBaseline>>
let partlyKnown: Awaited<ReturnType<typeof exportPiBaseline>>
let unknown: Awaited<ReturnType<typeof exportPiBaseline>>
let noUsage: Awaited<ReturnType<typeof exportPiBaseline>>
let priced: Awaited<ReturnType<typeof exportPiBaseline>>
let free: Awaited<ReturnType<typeof exportPiBaseline>>

beforeAll(async () => {
  ;[known, partlyKnown, unknown, noUsage, priced, free] = await Promise.all([
    exportPiBaseline("cost-known", [{ costUsd: 0.25 }]),
    exportPiBaseline("cost-partly-known", [{ costUsd: 0.25 }, {}]),
    exportPiBaseline("cost-unknown", [{}]),
    exportPiBaseline("no-usage", [{ inputTokens: 0, outputTokens: 0 }]),
    // One token of input and one of output cost 0.25 + 0.5 US dollars.
    exportPiBaseline("priced", [{}], pricedModel(250_000, 500_000)),
    exportPiBaseline("free", [{}, {}], pricedModel(0, 0)),
  ])
}, 120_000)

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

describe("a baseline with known tokens and an unknown cost", () => {
  it("exports the tokens, no cost and no cost total", () => {
    expect(unknown.rows).toHaveLength(1)
    expect(unknown.rows[0]?.usage).toMatchObject({
      status: "cost_unknown",
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      reported_cost: null,
      source: "runner_unknown_cost",
      lower_bound: false,
    })
    expect(unknown.exported.aggregate_cost).toMatchObject({
      status: "unknown",
      value: null,
      lower_bound: true,
    })
    expect(unknown.schemaDigest).not.toBe(BASE_SCHEMA)
  })

  it("keeps the cost of another row, and marks the total as a lower bound", () => {
    const { exported, rows, schemaDigest } = partlyKnown
    expect(rows.map(({ usage }) => [usage.status, usage.reported_cost]).sort()).toEqual([
      ["cost_unknown", null],
      ["observed", 0.25],
    ])
    expect(exported.aggregate_cost).toMatchObject({
      status: "reported_estimate",
      value: 0.25,
      lower_bound: true,
    })
    expect(schemaDigest).toBe(unknown.schemaDigest)
  })
})

it("exports no tokens and no cost if the response has no usage", () => {
  expect(noUsage.rows[0]?.usage).toMatchObject({
    status: "unknown",
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    reported_cost: null,
    source: "runner_unknown_cost",
    lower_bound: true,
  })
  expect(noUsage.exported.aggregate_cost).toMatchObject({ status: "unknown", value: null })
  expect(noUsage.schemaDigest).toBe(BASE_SCHEMA)
})

describe("the source of an exported cost", () => {
  it.each([
    ["the provider stated", () => known, "provider_reported", 0.25],
    [
      "Goppi calculated from the prices of the plan",
      () => priced,
      "user_declared_token_prices",
      0.75,
    ],
    ["is 0 because the plan declares each price as 0", () => free, "user_declared_token_prices", 0],
  ] as const)("names a cost that %s", (_name, exchange, source, value) => {
    const { exported, rows, schemaDigest } = exchange()
    for (const { usage } of rows)
      expect(usage).toMatchObject({
        status: "observed",
        reported_cost: value,
        source,
        lower_bound: false,
      })
    expect(exported.aggregate_cost).toMatchObject({
      status: "reported_estimate",
      value,
      source,
      lower_bound: false,
    })
    expect(schemaDigest).toBe(unknown.schemaDigest)
  })

  /** 0.1 + 0.2 + 0.3 depends on the order in the last digit, and a reader compares exactly. */
  it.each([
    ["the rows and an attempt without a row", [0.1, 0.2, 0.3], 1, 4, 0.1 + 0.2 + 0.3],
    ["the same attempts in another order", [0.1, 0.2, 0.3], 0.3 + 0.2 + 0.1, 3, 0.1 + 0.2 + 0.3],
    ["only an attempt without a row", [], 0.3, 1, null],
  ] as const)(
    "gives the sum of the rows when the result holds %s",
    (_name, costs, resultUsd, attempts, value) => {
      const [row] = priced.rows
      if (row === undefined) throw new Error("the priced baseline has no row")
      const rows = costs.map((cost) => ({ ...row, usage: { ...row.usage, reported_cost: cost } }))
      const lowerBound = attempts > costs.length
      const expected = {
        status: value === null ? "unknown" : "reported_estimate",
        value,
        lower_bound: lowerBound,
      }
      expect(
        aggregateCost(
          {
            result: {
              schema: "goppi.baseline_discovery_result.v2",
              runner_reported_cost_usd: resultUsd,
              fresh_runner_attempts_started: attempts,
              cost_is_lower_bound: false,
            },
          },
          rows,
          { profile: "pi_1_8_0" },
        ),
      ).toMatchObject(expected)
      expect(
        aggregateCostFor(
          rows as unknown as BaselineCaseExchangeRow[],
          "pi_0_84_4",
          attempts,
          resultUsd,
          false,
        ),
      ).toMatchObject(expected)
    },
  )

  it("gives no total for costs of two sources", () => {
    const rows = [...known.rows, ...priced.rows]
    const total = aggregateCost(
      {
        result: {
          schema: "goppi.baseline_discovery_result.v2",
          runner_reported_cost_usd: 1,
          fresh_runner_attempts_started: 2,
          cost_is_lower_bound: false,
        },
      },
      rows,
      { profile: "pi_1_8_0" },
    )
    expect(rows).toHaveLength(2)
    expect(total).toMatchObject({
      status: "unknown",
      value: null,
      source: "mixed_cost_sources",
      lower_bound: true,
    })
  })
})

function pricedModel(input: number, output: number) {
  return exampleDeclaredModel({ prices: { input, output, cache_read: 0, cache_write: 0 } })
}

async function exportPiBaseline(...input: Parameters<typeof createPiBaseline>) {
  const [alias] = input
  const { fixture } = await createPiBaseline(...input)
  const parent = await realpath(await mkdtemp(join(tmpdir(), `goppi-${alias}-`)))
  roots.push(fixture.root, parent)
  const outputRoot = join(parent, "exchange")
  await exportBaselineDiscoveryV2({ projectRoot: fixture.root, alias, outputRoot })
  const [exported, rows, schema] = await Promise.all(
    ["export.json", "rows.jsonl", "schema.json"].map((name) => readFile(join(outputRoot, name))),
  )
  return {
    exported: BaselineCaseExchangeExportV2Schema.parse(JSON.parse(String(exported))),
    rows: String(rows)
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line))),
    schemaDigest: createHash("sha256")
      .update(schema ?? "")
      .digest("hex"),
  }
}
