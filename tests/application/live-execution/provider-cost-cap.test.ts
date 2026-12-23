import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { exportBaselineDiscoveryV2 } from "../../../src/application/baseline-discovery/export-v2.js"
import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import { inspectBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import * as declaredModel from "../../../src/application/live-execution/pi-declared-model.js"
import {
  type FakeProviderFinish,
  type FakeProviderRequest,
  type FakeProviderUsage,
  hasToolResult,
} from "../../support/fake-openai-provider.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import {
  type FakeProviderProject,
  fakeProviderProject,
  pairedReport,
  prepareBaseline,
  runnerObservations,
  runPaired,
} from "./fake-provider-project.js"

/** The example endpoint does not exist, so Goppi would wait for it after an interrupted answer. */
vi.mock("../../../src/application/live-execution/transport-wait.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/application/live-execution/transport-wait.js")
  >()),
  createTcpTransportProbe: () => async () => true,
}))

const TIMEOUT_MS = 180_000
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1"
/** 1.1 million tokens for each request, as in the reported defect. */
const LARGE_USAGE = {
  prompt_tokens: 1_000_000,
  completion_tokens: 100_000,
  total_tokens: 1_100_000,
} as const
/** One request of `LARGE_USAGE` costs 0.10 + 0.05 = 0.15 US dollars. */
const PRICES = { input: 0.1, output: 0.5, cache_read: 0.1, cache_write: 0.1 } as const
/** One request of `LARGE_USAGE` costs 0.25 US dollars, which is the cap itself. */
const CAP_PRICES = { input: 0.125, output: 1.25, cache_read: 0.125, cache_write: 0.125 } as const
const CAP_USD = 0.25
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function project(
  input: Readonly<{
    usage: FakeProviderUsage | (() => FakeProviderUsage)
    finish?: (request: FakeProviderRequest) => FakeProviderFinish
    runner?: Readonly<Record<string, unknown>>
    endpoint?: string
  }>,
) {
  const { usage } = input
  return fakeProviderProject({
    provider: {
      usage: typeof usage === "function" ? usage : () => usage,
      ...(input.finish === undefined ? {} : { finish: input.finish }),
    },
    costCapUsd: CAP_USD,
    runner: { declared_model: exampleDeclaredModel({ prices: PRICES }), ...input.runner },
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    onCleanup: (cleanup) => cleanups.push(cleanup),
  })
}

async function exportBaseline(projectRoot: string, alias: string) {
  const parent = await mkdtemp(join(tmpdir(), "goppi-provider-cost-export-"))
  cleanups.push(() => rm(parent, { recursive: true, force: true }))
  const outputRoot = join(parent, "baseline")
  await exportBaselineDiscoveryV2({ projectRoot, alias, outputRoot })
  const rows = (await readFile(join(outputRoot, "rows.jsonl"), "utf8")).trim().split("\n")
  return {
    usages: rows.map((row) => JSON.parse(row).usage),
    aggregateCost: JSON.parse(await readFile(join(outputRoot, "export.json"), "utf8"))
      .aggregate_cost,
  }
}

function requestKeys(input: FakeProviderProject): readonly string[] {
  return [...new Set(input.provider.requests.flatMap(({ body }) => Object.keys(body)))].sort()
}

describe("cost cap at an OpenAI-compatible endpoint, with a real Pi and a fake provider", () => {
  it.each([
    ["passes", PRICES, 0.15, 2],
    ["equals", CAP_PRICES, CAP_USD, 1],
  ] as const)(
    "stops a baseline when the cost at the declared prices %s the cap",
    async (_name, prices, attemptCostUsd, attempts) => {
      const setup = await project({
        usage: LARGE_USAGE,
        runner: {
          thinking_level: "max",
          declared_model: exampleDeclaredModel({ prices, reasoning: true }),
        },
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(setup.provider.requests.map(({ body }) => body["reasoning_effort"])).toEqual(
        Array.from({ length: attempts }, () => "max"),
      )
      expect(result).toMatchObject({
        status: "partial",
        terminal_reason: "budget",
        fresh_runner_attempts_started: attempts,
        cost_is_lower_bound: false,
        cost_source: "user_declared_token_prices",
        thinking_level_sent: "max",
      })
      expect("runner_reported_cost_usd" in result && result.runner_reported_cost_usd).toBeCloseTo(
        attempts * attemptCostUsd,
        9,
      )
    },
    TIMEOUT_MS,
  )

  it(
    "records a baseline response without usage as unknown and starts no other attempt",
    async () => {
      const setup = await project({ usage: undefined })
      const result = await (await prepareBaseline(setup)).execute()
      expect(setup.provider.requests).toHaveLength(1)
      expect(requestKeys(setup)).not.toContain("reasoning_effort")
      expect(result).toMatchObject({
        status: "partial",
        terminal_reason: "partial",
        fresh_runner_attempts_started: 1,
        runner_reported_cost_usd: null,
        cost_is_lower_bound: true,
        thinking_level_sent: "not_sent",
      })
      expect("cost_source" in result).toBe(false)
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view.runner_reading).toMatchObject({ cost_status: "unknown", cost_usd: null })
      expect(renderBaselineDiscovery(view)).toContain("Reported cost: unknown.")
      const exported = await exportBaseline(setup.root, result.alias)
      expect(exported.usages.filter(({ lower_bound }) => lower_bound)).toMatchObject([
        {
          status: "unknown",
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          reported_cost: null,
        },
      ])
      expect(exported.aggregateCost).toMatchObject({
        status: "unknown",
        value: null,
        lower_bound: true,
      })
    },
    TIMEOUT_MS,
  )

  it.each([
    // Pi reports this answer as an error, but the provider billed it.
    ["the provider ends the first answer itself", () => "content_filter", false],
    // One attempt: a tool call that was billed, and then an answer that the provider ended.
    [
      "the provider ends the answer after a tool call",
      (request) => (hasToolResult(request) ? "content_filter" : "tool_calls"),
      false,
    ],
    // Goppi ends the attempt at its step limit, possibly while one more request is open.
    ["Goppi ends an attempt at its step limit", () => "tool_calls", true],
  ] as const satisfies readonly (readonly [
    string,
    (request: FakeProviderRequest) => FakeProviderFinish,
    boolean,
  ])[])(
    "charges billed answers and reports a lower bound when %s",
    async (_name, finish, hasRow) => {
      // One request costs 0.30 US dollars, so the first attempt passes the cap in every case.
      const prices = { input: 0.2, output: 1, cache_read: 0.2, cache_write: 0.2 }
      const setup = await project({
        usage: LARGE_USAGE,
        finish,
        runner: { declared_model: exampleDeclaredModel({ prices }) },
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({
        status: "partial",
        terminal_reason: "budget",
        fresh_runner_attempts_started: 1,
        cost_is_lower_bound: true,
        cost_source: "user_declared_token_prices",
      })
      const cost = "runner_reported_cost_usd" in result ? result.runner_reported_cost_usd : null
      expect(cost).toBeGreaterThan(CAP_USD)
      expect(cost).toBeLessThanOrEqual(setup.provider.requests.length * 0.3 + 1e-9)
      // An attempt that the provider ended has no row, so the export has no cost to add up.
      const { aggregateCost } = await exportBaseline(setup.root, result.alias)
      expect(aggregateCost).toMatchObject({
        status: hasRow ? "reported_estimate" : "unknown",
        value: hasRow ? cost : null,
        lower_bound: true,
      })
    },
    TIMEOUT_MS,
  )

  it.each([
    // The attempt of case 2 has no row, and the run goes on: its cost is only in the result.
    ["the provider ends the answer", "content_filter", true, [0.1, 0.1], 0.3],
    ["the provider ends the answer after a tool call", "tool_calls", true, [0.1], 0.3],
    // The attempt has a row without a cost, and Goppi starts no other attempt.
    ["the answer has no token usage", "stop", false, [0.1], 0.1],
  ] as const)(
    "exports the sum of the rows and shows the whole known cost when %s in case 2",
    async (_name, secondFinish, billed, rowCosts, shownCost) => {
      let cases = 0
      const setup = await project({
        // One request costs 0.1 US dollars, so 3 billed requests pass the cap and end the run.
        runner: { declared_model: exampleDeclaredModel({ prices: { ...PRICES, output: 0 } }) },
        usage: () => (cases === 2 && !billed ? undefined : LARGE_USAGE),
        finish: (request) => {
          if (hasToolResult(request)) return "content_filter"
          cases += 1
          return cases === 2 ? secondFinish : "stop"
        },
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({
        terminal_reason: billed ? "budget" : "partial",
        cost_is_lower_bound: true,
      })
      const { usages, aggregateCost } = await exportBaseline(setup.root, result.alias)
      expect(usages.flatMap(({ reported_cost }) => reported_cost ?? [])).toEqual(rowCosts)
      expect(aggregateCost).toMatchObject({
        status: "reported_estimate",
        value: rowCosts.reduce((total: number, cost: number) => total + cost, 0),
        lower_bound: true,
      })
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view.runner_reading).toMatchObject({ cost_status: "lower_bound" })
      expect(view.runner_reading?.cost_usd).toBeCloseTo(shownCost, 9)
    },
    TIMEOUT_MS,
  )

  it(
    "refuses a baseline prepared without prices before it uses the grant",
    async () => {
      const olderGoppi = vi
        .spyOn(declaredModel, "assertPiModelDeclaration")
        .mockImplementation(() => undefined)
      const setup = await project({ usage: LARGE_USAGE, runner: { declared_model: undefined } })
      const baseline = await prepareBaseline(setup)
      olderGoppi.mockRestore()
      await expect(baseline.execute()).rejects.toMatchObject({
        code: "TOKEN_PRICES_REQUIRED",
        remediation: expect.stringContaining("token_prices_usd_per_million"),
      })
      await expect(stat(baseline.grantConsumption)).rejects.toMatchObject({ code: "ENOENT" })
      expect(setup.provider.requests).toHaveLength(0)
      await expect(runPaired(setup)).rejects.toMatchObject({ code: "TOKEN_PRICES_REQUIRED" })
      expect(setup.provider.requests).toHaveLength(0)
    },
    TIMEOUT_MS,
  )

  it(
    "uses the cost that OpenRouter reports",
    async () => {
      const setup = await project({
        endpoint: OPENROUTER_ENDPOINT,
        usage: { ...LARGE_USAGE, cost: 0.3, is_byok: false },
        runner: { declared_model: undefined },
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(setup.provider.requests).toHaveLength(1)
      expect(result).toMatchObject({
        terminal_reason: "budget",
        runner_reported_cost_usd: 0.3,
        cost_is_lower_bound: false,
        cost_source: "provider_reported",
      })
    },
    TIMEOUT_MS,
  )

  it.each([
    ["passes", PRICES, 0.15, 2],
    ["equals", CAP_PRICES, CAP_USD, 1],
  ] as const)(
    "stops a paired run when the cost at the declared prices %s the cap",
    async (_name, prices, attemptCostUsd, attempts) => {
      const setup = await project({
        usage: LARGE_USAGE,
        runner: {
          thinking_level: "high",
          declared_model: exampleDeclaredModel({ prices, reasoning: true }),
        },
      })
      const result = await runPaired(setup)
      expect(setup.provider.requests.map(({ body }) => body["reasoning_effort"])).toEqual(
        Array.from({ length: attempts }, () => "high"),
      )
      expect(result.cycle.stage_artifacts[0]).toMatchObject({
        status: "closed",
        stop_receipt: { reason: "budget" },
      })
      expect(runnerObservations(result).map(({ usage }) => usage)).toEqual(
        Array.from({ length: attempts }, () =>
          expect.objectContaining({
            total_tokens: 1_100_000,
            pi_reported_cost_usd: expect.closeTo(attemptCostUsd, 9),
            cost_source: "user_declared_token_prices",
          }),
        ),
      )
      const { view, text } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        classification: "rejected",
        observed_change: "not_measured",
        comparison_result: "not_available",
        comparison_result_reason: "stage_closed",
        hard_failures: ["budget_exceeded"],
        thinking_level_sent: "high",
        accounting: { cost: { cost_source: "user_declared_token_prices" } },
      })
      // The report and `run show` give the comparison result, the stop, the cost and the level.
      for (const shown of [view.markdown, text]) {
        expect(shown).toContain(
          "Comparison result: not available (a stage closed before its evaluation)",
        )
        expect(shown).toContain("Required conditions: failed (hard failures: budget_exceeded)")
        expect(shown).toContain(
          "calculated from the token prices that the user declared in the plan",
        )
        expect(shown).toContain("Reasoning level in the model requests: high")
      }
    },
    TIMEOUT_MS,
  )

  it.each([
    [
      "usage",
      { usage: undefined },
      "usage_not_reported",
      { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    ],
    [
      // OpenRouter can leave out `is_byok`. Pi then ignores the cost and reports the price of 0.
      "a billed cost",
      {
        endpoint: OPENROUTER_ENDPOINT,
        usage: { ...LARGE_USAGE, cost: 0.3 },
        runner: { declared_model: undefined },
      },
      "cost_not_reported",
      { input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000 },
    ],
  ] as const)(
    "records a paired response without %s as unknown and starts no other attempt",
    async (_name, input, kind, tokens) => {
      const setup = await project(input)
      const result = await runPaired(setup)
      expect(setup.provider.requests).toHaveLength(1)
      expect(runnerObservations(result)).toMatchObject([
        {
          unknown_cost: {
            kind,
            completed_assistant_messages: 1,
            lower_bound: { ...tokens, pi_reported_cost_usd: 0 },
          },
        },
      ])
      expect(runnerObservations(result)[0]?.usage).toBeUndefined()
      expect(result.cycle.stage_artifacts[0]).toMatchObject({
        status: "closed",
        stop_receipt: {
          reason: "partial",
          limitations: [expect.stringContaining("no fresh attempt started")],
        },
      })
      const { view, text } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        classification: "incomplete",
        comparison_result: "not_available",
        comparison_result_reason: "evidence_incomplete",
      })
      expect(view.accounting.cost).toMatchObject({
        status: "not_measured",
        usage_coverage: { runner_attempts: 1, runner_attempts_with_unknown_cost: 1 },
      })
      for (const shown of [view.markdown, text]) {
        expect(shown).toContain("Comparison result: not available (the evidence is incomplete)")
        expect(shown).toMatch(/cost estimate: not measured .*1 unknown cost/u)
      }
    },
    TIMEOUT_MS,
  )

  it(
    "reports the cost of a paired run as a lower bound when the provider ended an answer",
    async () => {
      const setup = await project({
        usage: LARGE_USAGE,
        finish: (request) => (hasToolResult(request) ? "content_filter" : "tool_calls"),
      })
      const result = await runPaired(setup)
      expect(setup.provider.requests).toHaveLength(2)
      expect(runnerObservations(result)).toHaveLength(1)
      const { view } = await pairedReport(setup.root, result)
      expect(view.accounting.cost).toMatchObject({
        status: "measured",
        lower_bound: true,
        usage_coverage: { partial_usage_attempts: 1 },
        cost_source: "user_declared_token_prices",
      })
      expect(view.markdown).toContain("at least $0.3")
    },
    TIMEOUT_MS,
  )
})
