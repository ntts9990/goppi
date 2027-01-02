import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import { inspectBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import * as declaredModel from "../../../src/application/live-execution/pi-declared-model.js"
import type { PiRequestApi } from "../../../src/contracts/pi-declared-model.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import {
  correctExampleAnswer,
  type FakeProviderRequest,
  hasToolResult,
} from "../../support/fake-openai-provider.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import {
  expectOneRunCost,
  expectReadableRun,
  fakeProviderProject,
  pairedReport,
  prepareBaseline,
  runnerObservations,
  runPaired,
} from "./fake-provider-project.js"

/** The example endpoint does not exist, so Goppi would wait for it after a refused request. */
vi.mock("../../../src/application/live-execution/transport-wait.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/application/live-execution/transport-wait.js")
  >()),
  createTcpTransportProbe: () => async () => true,
}))

const TIMEOUT_MS = 180_000
const PRICES = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } as const
/** The input includes 400 cached and 100 newly cached tokens. The output includes the reasoning. */
const USAGE = {
  prompt_tokens: 1_000,
  prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 },
  completion_tokens: 100,
  completion_tokens_details: { reasoning_tokens: 60 },
  total_tokens: 1_100,
} as const
/** 500 × 2 + 400 × 0.1 + 100 × 2.5 + 100 × 10 = 2,290 US dollars for one million requests. */
const REQUEST_USD = 0.00229
const ENCRYPTED = "encrypted-reasoning-of-the-provider"
const PROVIDER_TEXT = "text-of-the-provider"
const KEY_FRAGMENT = "fake-provider-key"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Project = Parameters<typeof fakeProviderProject>[0]

function project(
  api: PiRequestApi,
  provider: Partial<Project["provider"]> = {},
  input: Partial<Omit<Project, "provider">> = {},
) {
  return fakeProviderProject({
    exploreCases: 3,
    threePairsRule: true,
    costCapUsd: 1,
    onCleanup: (cleanup) => cleanups.push(cleanup),
    ...input,
    provider: {
      usage: () => USAGE,
      answer: correctExampleAnswer,
      reasoning: (_request, number) => ({
        encrypted: `${ENCRYPTED}-${number}`,
        summary: PROVIDER_TEXT,
      }),
      ...provider,
    },
    runner: {
      thinking_level: "xhigh",
      declared_model: exampleDeclaredModel({
        prices: PRICES,
        api,
        reasoning: api === "chat_completions",
      }),
      ...input.runner,
    },
  })
}

/** The files below `root` that hold `text`, as it is or in base64. */
async function filesWith(root: string, text: string): Promise<readonly string[]> {
  const encoded = [0, 1, 2].map((shift) =>
    Buffer.from("\0".repeat(shift) + text)
      .toString("base64")
      .slice(4, -4),
  )
  const found: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const content = await readFile(path)
    if ([text, ...encoded].some((form) => content.includes(form))) found.push(path)
  }
  return found
}

const paths = (requests: readonly FakeProviderRequest[]) => [
  ...new Set(requests.map(({ path }) => path.replace(/^.*?(?=\/(?:chat|responses))/u, ""))),
]

describe.each([
  ["chat_completions", "/chat/completions", "Chat Completions"],
  ["responses", "/responses", "Responses"],
] as const)("a run with %s, with a real Pi and a fake provider", (api, path, name) => {
  it(
    "gives both arms the one API and level of the plan, and counts tokens and cost once",
    async () => {
      const setup = await project(api, {
        finish: (request) => (hasToolResult(request) ? "stop" : "tool_calls"),
      })
      await enrollProjectDataIdentity(setup.root)
      const result = await runPaired(setup)
      expect(paths(setup.provider.requests)).toEqual([path])
      expect(new Set(setup.provider.requests.map(({ arm }) => arm))).toEqual(
        new Set(["baseline", "candidate"]),
      )
      // Six pairs, so twelve attempts of two requests each.
      expect(setup.provider.requests).toHaveLength(24)
      for (const { usage } of runnerObservations(result))
        expect(usage).toMatchObject({
          input_tokens: 1_000,
          output_tokens: 200,
          total_tokens: 2_200,
          cache_tokens: { read: 800, write: 200 },
          pi_reported_cost_usd: expect.closeTo(2 * REQUEST_USD, 12),
          cost_source: "user_declared_token_prices",
        })
      const { view, text } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        observed_change: "unchanged",
        request_api: api,
        thinking_level_sent: "xhigh",
        selected_model: { status: "plan_model" },
        accounting: {
          paired: 6,
          cost: { pi_reported_estimate_usd: expect.closeTo(24 * REQUEST_USD, 12) },
        },
      })
      expectOneRunCost(view.markdown, "$0.05496")
      for (const shown of [view.markdown, text]) {
        expect(shown).toContain(`API of the model requests: ${name}\n`)
        expect(shown).toContain("Reasoning level in the model requests: xhigh\n")
        expect(shown?.includes("Response model names: not checked.")).toBe(api === "responses")
        expect(shown).not.toContain("Selected models:")
      }
      // The control: the scan finds a text that the project does hold.
      expect(await filesWith(setup.root, "synthetic-arithmetic")).not.toHaveLength(0)
      expect(await filesWith(setup.root, ENCRYPTED)).toEqual([])
      expect(await filesWith(setup.root, PROVIDER_TEXT)).toEqual([])
      // Pi starts with `high` for this level, and no record may say so.
      expect(
        await filesWith(join(setup.root, ".goppi/identity"), '"thinking_level":"high"'),
      ).toEqual([])
      expect(
        await filesWith(join(setup.root, ".goppi/identity"), '"thinking_level":"xhigh"'),
      ).not.toHaveLength(0)
    },
    TIMEOUT_MS,
  )

  it(
    "stops at the cost cap after the same attempt",
    async () => {
      // The second attempt reaches the cap: 2 × 0.00229 > 0.004.
      const setup = await project(api, {}, { costCapUsd: 0.004 })
      const result = await (await prepareBaseline(setup)).execute()
      expect(setup.provider.requests).toHaveLength(2)
      expect(result).toMatchObject({
        status: "partial",
        terminal_reason: "budget",
        fresh_runner_attempts_started: 2,
        runner_reported_cost_usd: expect.closeTo(2 * REQUEST_USD, 12),
        cost_is_lower_bound: false,
        thinking_level_sent: "xhigh",
      })
    },
    TIMEOUT_MS,
  )

  it(
    "keeps a missing usage unknown and starts no other attempt",
    async () => {
      const setup = await project(api, { usage: () => undefined })
      const result = await (await prepareBaseline(setup)).execute()
      expect(setup.provider.requests).toHaveLength(1)
      expect(result).toMatchObject({
        status: "partial",
        terminal_reason: "partial",
        runner_reported_cost_usd: null,
        cost_is_lower_bound: true,
      })
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view.runner_reading).toMatchObject({ cost_status: "unknown", request_api: api })
      expect(renderBaselineDiscovery(view)).toContain(`API of the model requests: ${name}.`)
    },
    TIMEOUT_MS,
  )

  it(
    "gives no comparison result when only the candidate loses its usage",
    async () => {
      let baselineCalls = 0
      const setup = await project(api, {
        usage: (_number, { arm }) => {
          if (arm === "baseline") {
            baselineCalls += 1
            return USAGE
          }
          return baselineCalls > 0 ? undefined : USAGE
        },
      })
      const { view } = await pairedReport(setup.root, await runPaired(setup))
      expect(view).toMatchObject({
        classification: "incomplete",
        comparison_result: "not_available",
        accounting: { cost: { lower_bound: true } },
      })
    },
    TIMEOUT_MS,
  )

  it.each([
    [
      "stopped at its cost cap",
      USAGE,
      { classification: "rejected", hard_failures: ["budget_exceeded"] },
      "$0.00458",
      "This run stopped at its approved limit before the comparison was complete. There is no conclusion about the change. A person must decide whether to start a new run.",
    ],
    [
      "stopped after an unknown cost, which is not a stop at the cap",
      undefined,
      { classification: "incomplete", hard_failures: [] },
      "not measured",
      "Resolve missing execution evidence and rerun goppi cycle with a new alias.",
    ],
  ] as const)(
    "shows its API and the right next step for a comparison that %s",
    async (_name, usage, facts, cost, next) => {
      const setup = await project(api, { usage: () => usage }, { costCapUsd: 0.004 })
      const result = await runPaired(setup)
      expect(setup.provider.requests).toHaveLength(usage === undefined ? 1 : 2)
      const { view, text, gate } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        ...facts,
        comparison_result: "not_available",
        request_api: api,
        next_action: next,
      })
      // The report states one cost at both places, and the API directly after the second one.
      expectOneRunCost(view.markdown, cost)
      expect(view.markdown).toMatch(
        new RegExp(
          `cost estimate: .*\n- API of the model requests: ${name}\n- Reasoning level`,
          "u",
        ),
      )
      for (const shown of [text, gate]) {
        expect(shown).toContain(`API of the model requests: ${name}\n`)
        expect(shown).toContain(`Pi-reported cost estimate: ${cost}`)
        expect(shown).toContain(`Next: ${next}\n`)
      }
      await expectReadableRun(setup.root, "fake-provider-paired", { request_api: api })
    },
    TIMEOUT_MS,
  )

  it(
    "warns when only the answers of the candidate are cut",
    async () => {
      const setup = await project(api, {
        finish: ({ arm }) => (arm === "candidate" ? "length" : "stop"),
      })
      const { view, text } = await pairedReport(setup.root, await runPaired(setup))
      expect(view.cut_answers).toMatchObject({
        baseline: { before_output_limit: 0 },
        candidate: { before_output_limit: 6 },
      })
      expect(text).toContain("Caution: the candidate has more cut answers.")
    },
    TIMEOUT_MS,
  )

  it(
    "keeps the status code of a refused request and none of its text",
    async () => {
      const setup = await project(api, {
        refuse: () => ({ status: 400, text: `${PROVIDER_TEXT} ${KEY_FRAGMENT}` }),
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({
        provider_errors: [{ kind: "request_rejected", status_code: 400 }],
      })
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(renderBaselineDiscovery(view)).toContain(
        api === "responses" ? "--request-api chat_completions" : "--request-api responses",
      )
      for (const text of [PROVIDER_TEXT, KEY_FRAGMENT])
        expect(await filesWith(join(setup.root, ".goppi"), text)).toEqual([])
    },
    TIMEOUT_MS,
  )
})

describe("a run of the Responses API that ends without a complete answer", () => {
  it.each([
    ["failed", "server_error", "incomplete_response"],
    ["failed", "rate_limit_exceeded", "incomplete_response"],
    ["missing", undefined, "incomplete_response"],
    ["content_filter", undefined, "content_filtered"],
  ] as const)(
    "records the kind of an answer that ends with %s %s",
    async (finish, failureCode, kind) => {
      const setup = await project("responses", {
        finish: () => finish,
        ...(failureCode === undefined ? {} : { failureCode }),
      })
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({
        status: "partial",
        provider_errors: [expect.objectContaining({ kind, status_code: null })],
      })
      expect(result.observed_true + result.observed_false).toBe(0)
    },
    TIMEOUT_MS,
  )
})

describe("the output limit of a case with the Responses API", () => {
  it(
    "is refused below 16 before a grant is used, and is sent as it is from 16",
    async () => {
      const small = await project("responses", {}, { caseMaxTokens: 15 })
      await expect(prepareBaseline(small)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_TOO_SMALL" })
      await expect(runPaired(small)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_TOO_SMALL" })
      expect(small.provider.requests).toHaveLength(0)

      const chat = await project("chat_completions", {}, { caseMaxTokens: 15 })
      await (await prepareBaseline(chat)).execute()
      expect(new Set(chat.provider.requests.map(({ body }) => body["max_tokens"]))).toEqual(
        new Set([15]),
      )

      const smallest = await project("responses", {}, { caseMaxTokens: 16 })
      const result = await (await prepareBaseline(smallest)).execute()
      expect(result.status).toBe("complete")
      expect(
        new Set(smallest.provider.requests.map(({ body }) => body["max_output_tokens"])),
      ).toEqual(new Set([16]))
    },
    TIMEOUT_MS,
  )
})

describe("a plan of the Responses API without token prices", () => {
  it(
    "is refused before it uses the grant, like a plan of Chat Completions",
    async () => {
      const unchecked = vi
        .spyOn(declaredModel, "assertPiModelDeclaration")
        .mockImplementation(() => undefined)
      const { token_prices_usd_per_million: _prices, ...unpriced } = exampleDeclaredModel({
        api: "responses",
      })
      const setup = await project("responses", {}, { runner: { declared_model: unpriced } })
      const baseline = await prepareBaseline(setup)
      unchecked.mockRestore()
      await expect(baseline.execute()).rejects.toMatchObject({ code: "TOKEN_PRICES_REQUIRED" })
      await expect(stat(baseline.grantConsumption)).rejects.toMatchObject({ code: "ENOENT" })
      expect(setup.provider.requests).toHaveLength(0)
    },
    TIMEOUT_MS,
  )
})

describe("a model that calls tools and reasons by default", () => {
  it(
    "runs in the Responses API without a level",
    async () => {
      const setup = await project(
        "responses",
        { finish: (request) => (hasToolResult(request) ? "stop" : "tool_calls") },
        { runner: { thinking_level: undefined } },
      )
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({ status: "complete", thinking_level_sent: "not_sent" })
      expect(result).not.toHaveProperty("provider_errors")
      expect(setup.provider.requests.some(({ body }) => "reasoning" in body)).toBe(false)
    },
    TIMEOUT_MS,
  )

  it(
    "is refused in Chat Completions as OpenAI refuses it, and the screen names the other API",
    async () => {
      // The refusal of gpt-6.2-sol on 2026-12-22, for a request with tools.
      const text =
        "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings."
      const refuse = ({ path, body }: FakeProviderRequest) =>
        path.endsWith("/chat/completions") && Array.isArray(body["tools"])
          ? { status: 400, text, fields: { param: "reasoning_effort", code: null } }
          : undefined
      const runner = { thinking_level: undefined }
      const chat = await project("chat_completions", { refuse }, { runner })
      const refused = await (await prepareBaseline(chat)).execute()
      const view = await inspectBaselineDiscovery({ projectRoot: chat.root, alias: refused.alias })
      expect(renderBaselineDiscovery(view)).toContain(
        "The model accepts tools only in the Responses API, or in Chat Completions only with the reasoning off (see --request-api responses",
      )
      expect(await filesWith(join(chat.root, ".goppi"), "function tools conflict")).toEqual([])

      const responses = await project("responses", { refuse }, { runner })
      expect(await (await prepareBaseline(responses)).execute()).toMatchObject({
        status: "complete",
      })
    },
    TIMEOUT_MS,
  )
})

describe("a refusal of the model in the Responses API", () => {
  it(
    "is the answer that Goppi scores",
    async () => {
      const setup = await project("responses", { finish: () => "refusal" })
      const right = await (await prepareBaseline(setup)).execute()
      // The fake model writes the correct answer in the field of the refusal, so the score shows its use.
      expect(right).toMatchObject({ status: "complete", observed_false: 0 })
      const other = await project("responses", {
        finish: () => "refusal",
        answer: "I cannot help with that.",
      })
      const wrong = await (await prepareBaseline(other)).execute()
      expect(wrong).toMatchObject({ status: "complete", observed_true: 0 })
      expect(wrong).not.toHaveProperty("provider_errors")
    },
    TIMEOUT_MS,
  )
})
