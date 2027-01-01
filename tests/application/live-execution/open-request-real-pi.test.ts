import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createBaselineExecuteOutput,
  createBaselineInspectOutput,
} from "../../../src/application/baseline-discovery/command-output.js"
import {
  BaselineCaseExchangeExportV2Schema,
  BaselineCaseExchangeRowV2Schema,
  exportBaselineDiscoveryV2,
} from "../../../src/application/baseline-discovery/export-v2.js"
import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import {
  inspectBaselineDiscovery,
  readStoredBaselineResult,
} from "../../../src/application/baseline-discovery/service.js"
import { pi180AgentRunner } from "../../../src/runner/pi-agent-runner.js"
import type { FakeProviderRequest } from "../../support/fake-openai-provider.js"
import {
  correctExampleAnswer,
  hasToolResult,
  startFakeOpenAiProvider,
  writeFakeProviderPreload,
} from "../../support/fake-openai-provider.js"
import { EXAMPLE_ENDPOINT, exampleDeclaredModel } from "../../support/provider-selection.js"
import {
  expectOneRunCost,
  pairedReport,
  prepareBaseline,
  runnerObservations,
  runPaired,
} from "./fake-provider-project.js"
import { requestImages } from "./image-project.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

let activePreloadUrl: string | undefined
const capturedPiStdout: string[] = []

/**
 * Test-only hook at the process spawn boundary: injects `--import <preload>` into real Pi Node
 * invocations so `pi_resources.extension_entrypoints` stays `[]` and product code carries no
 * test-only switch.
 */
vi.mock("../../../src/runtime/native-kernel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/runtime/native-kernel.js")>()
  return {
    ...actual,
    runNativeProcess: (request: Parameters<typeof actual.runNativeProcess>[0]) => {
      if (
        activePreloadUrl === undefined ||
        !(request.argv[0] ?? "").includes("native-pi-launcher")
      ) {
        return actual.runNativeProcess(request)
      }
      const index = capturedPiStdout.push("") - 1
      return actual.runNativeProcess({
        ...request,
        argv: ["--import", activePreloadUrl, ...request.argv],
        onStdoutChunk: (chunk, at) => {
          capturedPiStdout[index] += Buffer.from(chunk).toString("utf8")
          request.onStdoutChunk?.(chunk, at)
        },
      })
    },
  }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  activePreloadUrl = undefined
  capturedPiStdout.length = 0
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const REAL_USAGE = { prompt_tokens: 2_100, completion_tokens: 40, total_tokens: 2_140 } as const
const MODEL_PRICES = { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } as const
const EXTRA_EXTENSION = "harness/middleware/extra-extension.mjs"

type ProviderBehavior = Parameters<typeof startFakeOpenAiProvider>[0]

async function zeroExtensionPiProject(
  input: Readonly<{
    provider: ProviderBehavior
    costCapUsd: number
    exploreCases: number
    attemptTimeoutMs?: number
    api?: "chat_completions" | "responses"
    images?: boolean
    extension?: string
    extraInstructionSuffix?: string
    armSchedule?: boolean
    repeats?: number
    stdoutBytes?: number
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-516-real-pi-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const preloadDir = await mkdtemp(join(tmpdir(), "goppi-516-preload-"))
  cleanups.push(() => rm(preloadDir, { recursive: true, force: true }))
  const provider = await startFakeOpenAiProvider(input.provider)
  cleanups.push(provider.close)

  const endpoint = EXAMPLE_ENDPOINT
  const preloadPath = await writeFakeProviderPreload(preloadDir, {
    endpoint,
    baseUrl: provider.baseUrl,
  })
  activePreloadUrl = pathToFileURL(preloadPath).href

  const fixture = await preparePairedTrajectoryCycleFixture(root, {
    exploreCases: input.exploreCases,
    confirmCases: 1,
    repeats: input.repeats ?? 1,
    ...(input.armSchedule === true ? { armSchedule: true } : {}),
    ...(input.extraInstructionSuffix === undefined
      ? {}
      : { instructionSuffix: input.extraInstructionSuffix }),
    ...(input.stdoutBytes === undefined ? {} : { stdoutBytes: input.stdoutBytes }),
    rolloutCostUsd: input.costCapUsd,
    attemptTimeoutMs: input.attemptTimeoutMs ?? 12_000,
    prepareHarness: async () => {
      await rm(join(root, "harness/tools/task-runner.mjs"), { force: true })
      await writeFile(
        join(root, "harness/system-prompt.md"),
        [
          "// GOPPI:EVOLVE:arithmetic-operation:START",
          input.extraInstructionSuffix === undefined
            ? "baseline prompt"
            : `baseline prompt ${input.extraInstructionSuffix}`,
          "// GOPPI:EVOLVE:arithmetic-operation:END",
          "",
        ].join("\n"),
      )
      const proposalPath = join(root, ".goppi/examples/local/better/proposal-import.json")
      const proposal = JSON.parse(await readFile(proposalPath, "utf8"))
      await writeFile(
        proposalPath,
        JSON.stringify({
          ...proposal,
          target: {
            ...proposal.target,
            component: "system_prompt",
            path: "harness/system-prompt.md",
            replacement: "candidate prompt\nCANDIDATE_ARM_MARKER",
          },
        }),
      )
      if (input.extension !== undefined) {
        await mkdir(join(root, "harness/middleware"), { recursive: true })
        await writeFile(join(root, EXTRA_EXTENSION), input.extension)
      }
    },
    runner: {
      endpoint,
      pi_resources: {
        extension_entrypoints: input.extension === undefined ? [] : [EXTRA_EXTENSION],
      },
      declared_model: exampleDeclaredModel({
        prices: MODEL_PRICES,
        ...(input.api === undefined ? {} : { api: input.api }),
        ...(input.images === true ? { images: true } : {}),
      }),
    },
  })
  return { root, preloadDir, provider, fixture, costCapUsd: input.costCapUsd }
}

function printedMessageBytesBeforeRequests(stdoutText: string): readonly number[] {
  let sum = 0
  const beforeAssistant: number[] = []
  for (const line of stdoutText.split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as { type?: string; message?: { role?: string } }
    if (event.type === "message_end") {
      if (event.message?.role === "assistant") beforeAssistant.push(sum)
      sum += Buffer.byteLength(line, "utf8")
    }
  }
  return beforeAssistant
}

describe("Groups 1, 4, 5 & 7 with real Pi 1.8.0 (zero extensions via test preload)", () => {
  it("Group 1 & 7: 6-case baseline execute with 2nd answer late starts all 6 sessions and keeps maximum apart from reported cost", async () => {
    let requestNumber = 0
    const project = await zeroExtensionPiProject({
      exploreCases: 6,
      costCapUsd: 10,
      attemptTimeoutMs: 12_000,
      provider: {
        usage: () => REAL_USAGE,
        answer: correctExampleAnswer,
        delayMs: () => {
          requestNumber += 1
          return requestNumber === 2 ? 60_000 : 0
        },
      },
    })
    const result = await (await prepareBaseline(project)).execute()
    expect(result).toMatchObject({
      status: "complete",
      planned_cases: 6,
      observed_cases: 6,
      observed_true: 5,
      observed_false: 1,
      missing: 0,
      fresh_runner_attempts_started: 6,
      cost_is_lower_bound: true,
    })
    const expectedReported = 5 * ((2_100 * 3 + 40 * 15) / 1_000_000)
    expect(
      result.schema === "goppi.baseline_discovery_result.v2" ? result.runner_reported_cost_usd : -1,
    ).toBeCloseTo(expectedReported, 12)

    const stored = await readStoredBaselineResult(project.root, result)
    expect(stored?.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
    })
    const maxUsd = stored?.unknown_cost_budget?.budget_counted_maximum_usd ?? 0
    expect(maxUsd).toBeGreaterThan(0.01)

    const inspectView = await inspectBaselineDiscovery({
      projectRoot: project.root,
      alias: "fake-provider",
    })
    for (const out of [
      createBaselineExecuteOutput(result, stored),
      createBaselineInspectOutput(inspectView),
    ]) {
      const screen = renderBaselineDiscovery(out) ?? ""
      expect(screen).toContain("Reported cost: total unknown; recorded lower bound $0.0345.")
      expect(screen).toContain("Unknown-cost sessions: 1 (budget counted at most $")
      expect(screen).toContain("not included in reported cost).")
    }

    const exportDir = join(await mkdtemp(join(tmpdir(), "goppi-516-real-export-")), "exchange")
    cleanups.push(() => rm(join(exportDir, ".."), { recursive: true, force: true }))
    await exportBaselineDiscoveryV2({
      projectRoot: project.root,
      alias: "fake-provider",
      outputRoot: exportDir,
      generatedAt: "2026-12-29T02:00:00.000Z",
    })
    const exported = BaselineCaseExchangeExportV2Schema.parse(
      JSON.parse(await readFile(join(exportDir, "export.json"), "utf8")),
    )
    expect(exported.aggregate_cost.value).toBeCloseTo(expectedReported, 12)
    expect(exported.aggregate_cost.lower_bound).toBe(true)
    const rows = (await readFile(join(exportDir, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(l)))
    expect(rows.filter((r) => r.outcome.primary_status === "observed_true")).toHaveLength(5)
    expect(rows.filter((r) => r.outcome.primary_status === "observed_false")).toHaveLength(1)
    expect(rows.find((r) => r.outcome.reason === "unknown:agent_timeout")?.usage).toMatchObject({
      status: "unknown",
      reported_cost: null,
      source: "runner_unknown_cost",
      lower_bound: true,
    })
  }, 180_000)

  it("Group 2: 6-case baseline execute with 2nd and 4th answers late adds both maximums and starts all 6 sessions", async () => {
    let requestNumber = 0
    const project = await zeroExtensionPiProject({
      exploreCases: 6,
      costCapUsd: 10,
      attemptTimeoutMs: 12_000,
      provider: {
        usage: () => REAL_USAGE,
        answer: correctExampleAnswer,
        delayMs: () => {
          requestNumber += 1
          return requestNumber === 2 || requestNumber === 4 ? 60_000 : 0
        },
      },
    })
    const result = await (await prepareBaseline(project)).execute()
    expect(result).toMatchObject({
      status: "complete",
      planned_cases: 6,
      observed_cases: 6,
      observed_true: 4,
      observed_false: 2,
      missing: 0,
      fresh_runner_attempts_started: 6,
      cost_is_lower_bound: true,
    })
    const stored = await readStoredBaselineResult(project.root, result)
    expect(stored?.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 2,
      sessions_counted_at_maximum: 2,
    })
    const screen = renderBaselineDiscovery(createBaselineExecuteOutput(result, stored)) ?? ""
    expect(screen).toContain("Reported cost: total unknown; recorded lower bound $0.0276.")
    expect(screen).toContain("Unknown-cost sessions: 2 (budget counted at most $")
  }, 180_000)

  it("Group 1 & 7: real Pi cycle with sealed arm order continues past 2nd late answer and keeps maximum apart from reported cost", async () => {
    let requestNumber = 0
    const project = await zeroExtensionPiProject({
      exploreCases: 3,
      costCapUsd: 10,
      attemptTimeoutMs: 12_000,
      armSchedule: true,
      repeats: 1,
      provider: {
        usage: () => REAL_USAGE,
        answer: correctExampleAnswer,
        delayMs: () => {
          requestNumber += 1
          return requestNumber === 2 ? 60_000 : 0
        },
      },
    })
    const result = await runPaired(project)
    const runners = runnerObservations(result)
    // 3 explore cases x 2 arms x 2 stages (same_batch + held_in) = 12 runner sessions.
    expect(runners).toHaveLength(12)
    const open = runners.filter((o) => o.unknown_cost?.kind === "open_request")
    expect(open).toHaveLength(1)
    const maxUsd =
      open[0]?.unknown_cost?.kind === "open_request" ? open[0].unknown_cost.at_most.cost_usd : 0
    expect(maxUsd).toBeGreaterThan(0.01)

    const { view, text, gate } = await pairedReport(project.root, result)
    const expectedReported = 11 * ((2_100 * 3 + 40 * 15) / 1_000_000)
    expect(view.accounting.cost).toMatchObject({
      status: "measured",
      lower_bound: true,
      unknown_cost_budget: {
        unknown_cost_sessions: 1,
        sessions_counted_at_maximum: 1,
        budget_counted_maximum_usd: maxUsd,
      },
    })
    expect(
      view.accounting.cost.status === "measured" &&
        "pi_reported_estimate_usd" in view.accounting.cost
        ? view.accounting.cost.pi_reported_estimate_usd
        : -1,
    ).toBeCloseTo(expectedReported, 12)
    expect(text).toContain("Unknown-cost sessions: 1 (budget counted at most $")
    expect(gate).toContain("Unknown-cost sessions: 1 (budget counted at most $")
    expect(view.markdown).toContain("- Unknown-cost sessions: 1 (budget counted at most $")
    expectOneRunCost(view.markdown, "at least $0.0759")
  }, 180_000)

  it("Group 4: real Pi with a harness extension stops immediately on 2nd late answer", async () => {
    let requestNumber = 0
    const project = await zeroExtensionPiProject({
      exploreCases: 4,
      costCapUsd: 10,
      attemptTimeoutMs: 12_000,
      extension: "export default function () {}\n",
      provider: {
        usage: () => REAL_USAGE,
        answer: correctExampleAnswer,
        delayMs: () => {
          requestNumber += 1
          return requestNumber === 2 ? 60_000 : 0
        },
      },
    })
    const result = await (await prepareBaseline(project)).execute()
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      stop: { cause: "cost_unknown" },
      fresh_runner_attempts_started: 2,
      observed_cases: 2,
      observed_true: 1,
      observed_false: 1,
      missing: 2,
      cost_is_lower_bound: true,
    })
    const stored = await readStoredBaselineResult(project.root, result)
    expect(stored?.unknown_cost_budget).toBeUndefined()
  }, 120_000)

  it.each(["chat_completions", "responses"] as const)(
    "Group 5: printed message bytes are never fewer than HTTP body bytes in %s with non-ASCII text and long tool output",
    async (api) => {
      const longFileDir = await mkdtemp(join(tmpdir(), "goppi-516-toolfile-"))
      cleanups.push(() => rm(longFileDir, { recursive: true, force: true }))
      const longFile = join(longFileDir, "long-non-ascii.txt")
      const nonAsciiChunk = '가나다라마바사 日本語テスト 🚀🧪 "quoted" \\slash\\ line\n'
      await writeFile(longFile, nonAsciiChunk.repeat(200), "utf8")

      const project = await zeroExtensionPiProject({
        exploreCases: 1,
        costCapUsd: 10,
        attemptTimeoutMs: 30_000,
        stdoutBytes: 2_000_000,
        api,
        extraInstructionSuffix:
          '참고: 가나다라마바사 日本語 🚀🧪 "quotes" \\backslash\\ and second line.',
        provider: {
          usage: () => REAL_USAGE,
          answer: correctExampleAnswer,
          readPath: () => longFile,
          finish: (request: FakeProviderRequest) =>
            hasToolResult(request) ? "stop" : "tool_calls",
        },
      })
      const result = await (await prepareBaseline(project)).execute()
      expect(result).toMatchObject({ status: "complete", observed_true: 1 })
      expect(project.provider.requests).toHaveLength(2)
      expect(capturedPiStdout).toHaveLength(1)

      const printed = printedMessageBytesBeforeRequests(capturedPiStdout[0] ?? "")
      const bodies = project.provider.requests.map(({ body }) =>
        Buffer.byteLength(JSON.stringify(body), "utf8"),
      )
      const [printed1, printed2] = printed
      const [body1, body2] = bodies
      if (
        printed1 === undefined ||
        printed2 === undefined ||
        body1 === undefined ||
        body2 === undefined
      )
        throw new Error("expected two requests and two printed message counts")
      expect(body2).toBeGreaterThan(body1 + 10_000)
      expect(printed1).toBeGreaterThanOrEqual(body1)
      expect(printed2).toBeGreaterThanOrEqual(body2)
    },
    120_000,
  )

  it("real Pi with declared image model and text-only first request gets its maximum and continues", async () => {
    let requestNumber = 0
    const project = await zeroExtensionPiProject({
      exploreCases: 4,
      costCapUsd: 10,
      attemptTimeoutMs: 12_000,
      images: true,
      provider: {
        usage: () => REAL_USAGE,
        answer: correctExampleAnswer,
        delayMs: () => {
          requestNumber += 1
          return requestNumber === 2 ? 60_000 : 0
        },
      },
    })
    const result = await (await prepareBaseline(project)).execute()
    expect(result).toMatchObject({
      status: "complete",
      observed_cases: 4,
      observed_true: 3,
      observed_false: 1,
      missing: 0,
      fresh_runner_attempts_started: 4,
      cost_is_lower_bound: true,
    })
    for (const req of project.provider.requests) expect(requestImages(req)).toHaveLength(0)
    const stored = await readStoredBaselineResult(project.root, result)
    expect(stored?.runner_reading.input_types).toEqual(["text", "image"])
    expect(stored?.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
    })
    expect(stored?.unknown_cost_budget?.budget_counted_maximum_usd ?? 0).toBeGreaterThan(0)
    const expectedReported = 3 * ((2_100 * 3 + 40 * 15) / 1_000_000)
    expect(
      result.schema === "goppi.baseline_discovery_result.v2" ? result.runner_reported_cost_usd : -1,
    ).toBeCloseTo(expectedReported, 12)
  }, 120_000)

  it.each(["chat_completions", "responses"] as const)(
    "real Pi CLI with @image argument (Docker launch form) sends an image in %s request 1 and pi180AgentRunner refuses a maximum",
    async (api) => {
      const workDir = await mkdtemp(join(tmpdir(), "goppi-516-img-cli-"))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      const imgPath = join(workDir, "tiny.png")
      await writeFile(
        imgPath,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          "base64",
        ),
      )
      const agentDir = join(workDir, "agent")
      await mkdir(agentDir, { recursive: true })

      let onFirstRequest: (() => void) | undefined
      const firstRequestArrived = new Promise<void>((resolve) => {
        onFirstRequest = resolve
      })
      const provider = await startFakeOpenAiProvider({
        usage: () => REAL_USAGE,
        answer: () => "ok",
        delayMs: () => {
          onFirstRequest?.()
          return 60_000
        },
      })
      cleanups.push(provider.close)

      await writeFile(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            openai_compatible: {
              api: api === "responses" ? "openai-responses" : "openai-completions",
              apiKey: `\${FAKE_KEY}`,
              baseUrl: provider.baseUrl,
              models: [
                {
                  id: "example-model-1",
                  name: "example-model-1",
                  input: ["text", "image"],
                  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                  contextWindow: 128_000,
                  maxTokens: 2_000,
                  reasoning: false,
                  ...(api === "responses"
                    ? {}
                    : { compat: { supportsStore: false, maxTokensField: "max_tokens" } }),
                },
              ],
            },
          },
        }),
      )
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({
          retry: { enabled: false, maxRetries: 0 },
          compaction: { enabled: false },
        }),
      )

      const piBin = join(process.cwd(), "node_modules/.bin/pi")
      const child = spawn(
        piBin,
        [
          "--mode",
          "json",
          "-p",
          "--no-session",
          "--offline",
          "--no-context-files",
          "--no-approve",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--tools",
          "read,bash,edit,write,grep,find,ls",
          "--model",
          "openai_compatible/example-model-1:off",
          "--",
          `@${imgPath}`,
        ],
        {
          cwd: workDir,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, FAKE_KEY: "synthetic" },
        },
      )
      const abortController = new AbortController()
      const capture = pi180AgentRunner.createCaptureController({
        maxSteps: 10,
        abortController,
      })
      const chunks: string[] = []
      child.stdout.on("data", (chunk: Buffer) => {
        chunks.push(chunk.toString("utf8"))
        capture.onStdoutChunk(chunk, "100")
      })
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
      try {
        await Promise.race([
          firstRequestArrived,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("PI_FIRST_REQUEST_TIMEOUT")), 15_000).unref(),
          ),
        ])
        child.kill("SIGKILL")
        await exited
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }

      // First HTTP request carried the image attached from the @file CLI argument.
      expect(provider.requests).toHaveLength(1)
      const [firstReq] = provider.requests
      if (firstReq === undefined) throw new Error("expected first request")
      expect(requestImages(firstReq)).toHaveLength(1)

      // Real Pi printed an image block in message_end, so pi180AgentRunner refuses onlyOpenRequestBytes.
      const stdoutText = chunks.join("")
      expect(stdoutText).toContain('"type":"image"')
      const finished = capture.finish()
      expect(finished.onlyOpenRequestBytes).toBeUndefined()
    },
    30_000,
  )
})
