import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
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
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  prepareBaselineDiscovery,
  readStoredBaselineResult,
} from "../../../src/application/baseline-discovery/service.js"
import type { LocalRolloutBudgetLedger } from "../../../src/application/live-execution/arm-execution-contracts.js"
import { sealedFirstArms } from "../../../src/application/live-execution/arm-schedule.js"
import { UnknownAttemptCostSchema } from "../../../src/application/live-execution/attempt-accounting-contracts.js"
import {
  resumeBudgetLedger,
  runLocalNativeCycle,
} from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import { readNativePiBaseIdentityForProfile } from "../../../src/application/live-execution/native-pi-identity.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import { reserveRollout } from "../../../src/application/live-execution/paired-transport-policy.js"
import { openRequestCost } from "../../../src/application/live-execution/pi-declared-model.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { loadLocalRunReservation } from "../../../src/application/live-execution/run-store.js"
import { pi180AgentRunner } from "../../../src/runner/pi-agent-runner.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  type LocalNativeExecutor,
  sealNativeProcessReceipt,
  validateAnyNativeProcessRequest,
} from "../../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../../src/runtime/native-executor.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { baselineGrant, baselinePlan, piBaselineStdout } from "../baseline-discovery-fixture.js"
import {
  FAKE_CLAUDE_KEY,
  FAKE_CLAUDE_KEY_VARIABLE,
  setFakeClaudeBehavior,
  writeFakeClaudeAccount,
} from "../fixtures/fake-claude-account.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"
import { expectOneRunCost, expectReadableRun, pairedReport } from "./fake-provider-project.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"
import { piToolLifecycleStream } from "./paired-trajectory-tool-events.js"

const roots = new Set<string>()
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

const PRICES = { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } as const
const ZERO_PRICES = { input: 0, output: 0, cache_read: 0, cache_write: 0 } as const

function piRunner(
  overrides: Partial<{
    prices: typeof PRICES | typeof ZERO_PRICES | undefined
    endpoint: string
    extensions: readonly string[] | undefined
    provider: string
  }> = {},
) {
  const prices = "prices" in overrides ? overrides.prices : PRICES
  const extensions = "extensions" in overrides ? overrides.extensions : []
  return {
    profile: "pi_1_8_0",
    provider: overrides.provider ?? "openai_compatible",
    endpoint: overrides.endpoint ?? "https://models.example.com/v1",
    ...(prices === undefined
      ? {}
      : {
          declared_model: {
            schema: "goppi.pi_declared_model.v1" as const,
            token_prices_usd_per_million: prices,
          },
        }),
    ...(extensions === undefined ? {} : { pi_resources: { extension_entrypoints: extensions } }),
  } as const
}

function makeLedger(change: Partial<LocalRolloutBudgetLedger> = {}): LocalRolloutBudgetLedger {
  return {
    attempts: 0,
    attemptIds: new Set(),
    piReportedCostUsd: 0,
    usageKnownAttemptIds: new Set(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
    ...change,
  }
}

function openRequestStream(userText = "synthetic task"): string {
  const system = {
    role: "system",
    content: "system prompt with tool definitions",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = {
    role: "user",
    content: [{ type: "text", text: userText }],
    timestamp: 2,
  }
  return [
    {
      type: "session",
      version: 3,
      id: "open-req-session",
      timestamp: "2026-12-29T00:00:00.000Z",
      cwd: "/w",
    },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
  ]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join("")
}

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

function openImageRequestStream(): string {
  const system = {
    role: "system",
    content: "system prompt with tool definitions",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = {
    role: "user",
    content: [
      { type: "text", text: '<file name="/goppi/harness/tiny.png"></file>\n' },
      { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
    ],
    timestamp: 2,
  }
  return [
    {
      type: "session",
      version: 3,
      id: "open-req-image-session",
      timestamp: "2026-12-29T00:00:00.000Z",
      cwd: "/w",
    },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
  ]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join("")
}

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`
}

function nativeObservation(
  request: AnyNativeProcessRequest,
  stdout: string,
  reason: "completed" | "timeout" | "output_limit",
  truncated = reason === "output_limit",
) {
  const requestDigest = calculateAnyNativeRequestDigest(request)
  return {
    kind: "observed" as const,
    process:
      reason === "completed"
        ? ({ kind: "completed", exitCode: 0, stdout, stderr: "" } as const)
        : ({ kind: reason, stdout, stderr: "" } as const),
    output: capturedOutput(stdout),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: requestDigest,
      executable_digest: request.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: request.profile_identity_digest,
      snapshot_digest: request.harness_snapshot.source_digest,
      platform: process.platform === "linux" ? "linux" : "darwin",
      architecture: process.arch,
      process_instance_id: randomUUID(),
      observed_pid: 1,
      observed_pgid: 1,
      observed_start_token: "open-request-fixture",
      termination_reason: reason,
      exit_code: reason === "completed" ? 0 : null,
      exit_signal: reason === "completed" ? null : "SIGKILL",
      output_available: true,
      stdout: { bytes: Buffer.byteLength(stdout), digest: sha256(stdout), truncated },
      stderr: { bytes: 0, digest: sha256(""), truncated: false },
      observed_started_at: "2026-12-29T00:00:00.000Z",
      observed_finished_at: "2026-12-29T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

/** Runs a planned list through real admission; late sessions are counted at their calculated ceiling. */
function simulateAdmission(input: {
  cap: number
  caseMax: number
  late: readonly number[]
  known: number
  sessions: number
  realLate: number
  ceiling: number
}) {
  const l = makeLedger()
  let real = 0
  let started = 0
  const caps: string[] = []
  for (let i = 0; i < input.sessions; i += 1) {
    const verdict = reserveRollout(
      {
        budget: { maxRunnerAttempts: input.sessions, maxCostUsd: input.cap },
        budgetLedger: l,
        runner: piRunner() as never,
        nextCaseMaxCostUsd: input.caseMax,
      },
      `a${i}`,
    )
    if (verdict !== "reserved") {
      caps.push(verdict)
      break
    }
    started += 1
    if (input.late.includes(i)) {
      l.assumedCostUsd = (l.assumedCostUsd ?? 0) + input.ceiling
      real += input.realLate
    } else {
      l.piReportedCostUsd += input.known
      real += input.known
    }
  }
  return { started, real, stop: caps[0] }
}

describe("Group 2 & 4: open-request maximum calculation, budget admission, and stop boundaries", () => {
  it("calculates the maximum from printed bytes, output limit, and dearest input price", () => {
    const cost = openRequestCost(piRunner(), { bytes: 8_000, maxOutputTokens: 1_000 })
    expect(cost).toEqual({
      kind: "open_request",
      completed_assistant_messages: 0,
      lower_bound: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        pi_reported_cost_usd: 0,
      },
      at_most: {
        input_tokens: 8_000,
        output_tokens: 1_000,
        cost_usd: (8_000 * 3.75 + 1_000 * 15) / 1_000_000,
      },
    })
    expect(UnknownAttemptCostSchema.safeParse(cost).success).toBe(true)
  })

  it("refuses a maximum without prices, on OpenRouter, with Pi extensions, or without pi_resources", () => {
    expect(
      openRequestCost(piRunner({ prices: undefined }), { bytes: 100, maxOutputTokens: 16 }),
    ).toBeUndefined()
    expect(
      openRequestCost(piRunner({ prices: undefined, endpoint: "https://openrouter.ai/api/v1" }), {
        bytes: 100,
        maxOutputTokens: 16,
      }),
    ).toBeUndefined()
    expect(
      openRequestCost(piRunner({ extensions: ["harness/middleware/ext.mjs"] }), {
        bytes: 100,
        maxOutputTokens: 16,
      }),
    ).toBeUndefined()
    expect(
      openRequestCost(piRunner({ extensions: undefined }), { bytes: 100, maxOutputTokens: 16 }),
    ).toBeUndefined()
    // Free model (all prices 0) has a valid maximum of 0 and continues even at cap 0.
    const free = openRequestCost(piRunner({ prices: ZERO_PRICES }), {
      bytes: 9,
      maxOutputTokens: 9,
    })
    expect(free?.at_most.cost_usd).toBe(0)
    expect(
      reserveRollout(
        {
          budget: { maxRunnerAttempts: 5, maxCostUsd: 0 },
          budgetLedger: makeLedger({ assumedCostUsd: free?.at_most.cost_usd ?? 0 }),
          runner: piRunner({ prices: ZERO_PRICES }) as never,
          nextCaseMaxCostUsd: 1,
        },
        "free-next",
      ),
    ).toBe("reserved")
  })

  it("fits exactly, stops when one unit too small, sums two unknown sessions, and documents case-limit overrun", () => {
    const base = { late: [0], known: 0.1, sessions: 2, realLate: 0.05, ceiling: 0.2, caseMax: 0.3 }
    expect(simulateAdmission({ ...base, cap: 0.5 })).toMatchObject({ started: 2, stop: undefined })
    expect(simulateAdmission({ ...base, cap: 0.499 })).toMatchObject({
      started: 1,
      stop: "cost_unknown",
    })
    expect(simulateAdmission({ ...base, cap: 0.5 - 1e-6 })).toMatchObject({
      started: 1,
      stop: "cost_unknown",
    })
    // Binary floating-point sum 0.1 + 0.1 + 0.1 = 0.30000000000000004 still fits cap 0.3.
    expect(
      simulateAdmission({
        late: [0],
        known: 0.1,
        sessions: 3,
        realLate: 0.05,
        ceiling: 0.1,
        caseMax: 0.1,
        cap: 0.3,
      }),
    ).toMatchObject({ started: 3, stop: undefined })

    // Two unknown sessions add together.
    const twoBase = { known: 0.1, sessions: 6, realLate: 0.2, ceiling: 0.2, caseMax: 0.1, cap: 0.6 }
    expect(simulateAdmission({ ...twoBase, late: [1] })).toMatchObject({
      started: 5,
      stop: "cost_unknown",
    })
    expect(simulateAdmission({ ...twoBase, late: [1, 2] })).toMatchObject({
      started: 4,
      stop: "cost_unknown",
    })

    // Documented limit: a later session exceeding its own case limit can exceed the cap.
    expect(
      simulateAdmission({
        cap: 0.7,
        caseMax: 0.1,
        late: [0, 1],
        known: 0,
        sessions: 3,
        realLate: 0.5,
        ceiling: 0.5,
      }),
    ).toEqual({ started: 2, real: 1, stop: "cost_unknown" })

    // Exhausted reported cost or attempt count still returns "budget", not "cost_unknown".
    expect(
      reserveRollout(
        {
          budget: { maxRunnerAttempts: 2, maxCostUsd: 10 },
          budgetLedger: makeLedger({ attempts: 2, assumedCostUsd: 0.5 }),
          runner: piRunner() as never,
          nextCaseMaxCostUsd: 20,
        },
        "over-attempts",
      ),
    ).toBe("budget")
    expect(
      reserveRollout(
        {
          budget: { maxRunnerAttempts: 10, maxCostUsd: 1 },
          budgetLedger: makeLedger({ piReportedCostUsd: 1, assumedCostUsd: 0.2 }),
          runner: piRunner() as never,
          nextCaseMaxCostUsd: 0.5,
        },
        "over-reported",
      ),
    ).toBe("budget")
  })

  it("stays inside the cap across 20,000 random plans when every session keeps its case limit", () => {
    let seed = 7
    const random = () => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed / 2_147_483_647
    }
    let checked = 0
    for (let i = 0; i < 20_000; i += 1) {
      const sessions = 1 + Math.floor(random() * 12)
      const late = Array.from({ length: sessions }, (_, n) => n).filter(() => random() < 0.3)
      if (late.length === 0) continue
      const caseMax = 0.01 + random()
      const ceiling = random() * caseMax
      const cap = random() * 5
      const outcome = simulateAdmission({
        cap,
        caseMax,
        late,
        known: random() * caseMax,
        sessions,
        realLate: random() * ceiling,
        ceiling,
      })
      if (outcome.started <= (late[0] ?? 0) + 1) continue
      checked += 1
      expect(outcome.real).toBeLessThanOrEqual(cap * (1 + 1e-9))
    }
    expect(checked).toBeGreaterThan(1_000)
  })

  it("sets onlyOpenRequestBytes only when first-request messages printed intact without errors", () => {
    const line = (event: unknown) => `${JSON.stringify(event)}\n`
    const head = [
      { type: "session", version: 3, id: "s", timestamp: "t", cwd: "/" },
      { type: "agent_start" },
      { type: "turn_start" },
    ]
    const system = {
      role: "system",
      content: "sys",
      sections: {},
      toolsAdded: [],
      timestamp: 1,
    }
    const user = {
      role: "user",
      content: [{ type: "text", text: "가나다🚀" }],
      timestamp: 2,
    }
    const captureChunks = (chunks: readonly Uint8Array[]) => {
      const controller = pi180AgentRunner.createCaptureController({
        maxSteps: 3,
        abortController: new AbortController(),
      })
      for (const chunk of chunks) controller.onStdoutChunk(chunk, "100")
      return controller.finish().onlyOpenRequestBytes
    }
    const captureText = (text: string) => captureChunks([new TextEncoder().encode(text)])
    const validOpen = [
      ...head,
      { type: "message_start", message: system },
      { type: "message_end", message: system },
      { type: "message_start", message: user },
      { type: "message_end", message: user },
    ]
    const validText = validOpen.map(line).join("")
    const expectedBytes =
      Buffer.byteLength(JSON.stringify({ type: "message_end", message: system }), "utf8") +
      Buffer.byteLength(JSON.stringify({ type: "message_end", message: user }), "utf8")
    expect(captureText(validText)).toBe(expectedBytes)
    // Open assistant streaming (message_start without message_end) still has the first request open.
    expect(
      captureText(validText + line({ type: "message_start", message: { role: "assistant" } })),
    ).toBe(expectedBytes)

    // Cut or unreadable output must yield undefined.
    expect(captureText("")).toBeUndefined()
    expect(captureText(head.map(line).join(""))).toBeUndefined()
    expect(
      captureText([...head, { type: "message_start", message: user }].map(line).join("")),
    ).toBeUndefined()
    // Cut JSON line after user message_end: unreadable -> undefined.
    expect(captureText(`${validText}{"type":"message_start","message":`)).toBeUndefined()
    // Invalid UTF-8 bytes after user message_end: unreadable -> undefined.
    expect(
      captureChunks([new TextEncoder().encode(validText), new Uint8Array([0xff, 0xfe, 0x0a])]),
    ).toBeUndefined()
    // Unclosed non-assistant message after user message_end -> undefined.
    expect(
      captureText(
        validText + line({ type: "message_start", message: { role: "custom", customType: "x" } }),
      ),
    ).toBeUndefined()
    // Bad event sequence -> undefined.
    expect(captureText(validText + line({ type: "turn_start" }))).toBeUndefined()
    // Closed turn or started tool without assistant message_end -> not an open first request.
    expect(
      captureText(validText + line({ type: "turn_end", message: user, toolResults: [] })),
    ).toBeUndefined()
    expect(
      captureText(
        validText +
          line({
            type: "tool_execution_start",
            toolCallId: "t1",
            toolName: "read",
            args: {},
          }),
      ),
    ).toBeUndefined()
    // First request containing an image or any non-text block must yield undefined because a small
    // image can be billed for more tokens than its encoded bytes.
    expect(captureText(openImageRequestStream())).toBeUndefined()
    const audioUser = {
      role: "user",
      content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }],
      timestamp: 2,
    }
    expect(
      captureText(
        [
          ...head,
          { type: "message_start", message: audioUser },
          { type: "message_end", message: audioUser },
        ]
          .map(line)
          .join(""),
      ),
    ).toBeUndefined()
  })

  it("stops on output_limit, extensions, OpenRouter, and cut output in baseline execute", async () => {
    const runCase = async (
      name: string,
      opts: Readonly<{
        endpoint?: string
        declaredModel?: ReturnType<typeof exampleDeclaredModel> | undefined
        extensions?: readonly string[]
        secondOutcome: "timeout_open" | "output_limit" | "cut_json"
        budgetUsd?: number
      }>,
    ) => {
      const fixture = await createNativeAaFixture({ maxCostUsd: 0.2, exploreCases: 4 })
      roots.add(fixture.root)
      if ((opts.extensions?.length ?? 0) > 0) {
        await mkdir(join(fixture.root, "harness/middleware"), { recursive: true })
        await writeFile(
          join(fixture.root, "harness/middleware/ext.mjs"),
          "export default function () {}\n",
        )
      }
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      const plan = baselinePlan(fixture, name)
      const cap = opts.budgetUsd ?? 5
      const preparation = await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: name,
        plan: {
          ...plan,
          schema: "goppi.baseline_discovery_plan_authoring.v2",
          runner: {
            profile: "pi_1_8_0",
            executable: fixture.plan.runner.executable,
            profile_identity_digest: identity.base_profile_identity_digest,
            provider: "openai_compatible",
            endpoint: opts.endpoint ?? "https://models.example.com/v1",
            ...(opts.declaredModel === undefined ? {} : { declared_model: opts.declaredModel }),
            model: "example-model-1",
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
            pi_resources: { extension_entrypoints: opts.extensions ?? [] },
          },
          rollout_budget: { ...plan.rollout_budget, max_reported_cost_usd: cap },
        },
      })
      let runnerCalls = 0
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: name,
        authorization: baselineGrant(aliasOf(name), preparation.input_binding_digest, 4, cap),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => ({
          EXAMPLE_PROVIDER_API_KEY: "synthetic-credential-only",
        }),
        createExecutor: (config) => {
          const delegate = createLocalNativeExecutor(config)
          return {
            ...delegate,
            execute: async (request, options) => {
              if (request.operation !== "runner") return delegate.execute(request, options)
              runnerCalls += 1
              if (runnerCalls === 2) {
                const stdout =
                  opts.secondOutcome === "cut_json"
                    ? `${openRequestStream()}{"type":"message_update`
                    : openRequestStream()
                options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
                return nativeObservation(
                  request,
                  stdout,
                  opts.secondOutcome === "output_limit" ? "output_limit" : "timeout",
                )
              }
              const answer = String(JSON.parse(request.stdin.content).answer)
              const stdout = piBaselineStdout(answer, {
                inputTokens: 1_000,
                outputTokens: 100,
                ...(opts.declaredModel === undefined ? { costUsd: 0.01 } : {}),
              })
              options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
              return nativeObservation(request, stdout, "completed")
            },
          }
        },
      })
      return { fixture, result, runnerCalls }
    }
    const aliasOf = (name: string) => name

    // Extension present -> stops immediately after session 2.
    const withExt = await runCase("stop-ext", {
      declaredModel: exampleDeclaredModel({ prices: PRICES }),
      extensions: ["harness/middleware/ext.mjs"],
      secondOutcome: "timeout_open",
    })
    expect(withExt.runnerCalls).toBe(2)
    expect(withExt.result).toMatchObject({ status: "partial", stop: { cause: "cost_unknown" } })

    // OpenRouter (no prices) -> stops immediately after session 2.
    const openRouter = await runCase("stop-openrouter", {
      endpoint: "https://openrouter.ai/api/v1",
      declaredModel: undefined,
      secondOutcome: "timeout_open",
    })
    expect(openRouter.runnerCalls).toBe(2)
    expect(openRouter.result).toMatchObject({ status: "partial", stop: { cause: "cost_unknown" } })

    // Output size limit -> stops immediately after session 2.
    const outputLimit = await runCase("stop-output-limit", {
      declaredModel: exampleDeclaredModel({ prices: PRICES }),
      secondOutcome: "output_limit",
    })
    expect(outputLimit.runnerCalls).toBe(2)
    expect(outputLimit.result).toMatchObject({ status: "partial", stop: { cause: "cost_unknown" } })

    // Cut JSON line -> stops immediately after session 2.
    const cutJson = await runCase("stop-cut-json", {
      declaredModel: exampleDeclaredModel({ prices: PRICES }),
      secondOutcome: "cut_json",
    })
    expect(cutJson.runnerCalls).toBe(2)
    expect(cutJson.result).toMatchObject({ status: "partial", stop: { cause: "cost_unknown" } })

    // Clean open first request with prices and no extensions -> continues all 4 sessions!
    const clean = await runCase("continue-clean", {
      declaredModel: exampleDeclaredModel({ prices: PRICES }),
      secondOutcome: "timeout_open",
    })
    expect(clean.runnerCalls).toBe(4)
    expect(clean.result).toMatchObject({
      status: "complete",
      observed_true: 3,
      observed_false: 1,
      missing: 0,
      cost_is_lower_bound: true,
    })

    // Group 7 (baseline execute, inspect, export): maximum never appears as reported cost.
    const stored = await readStoredBaselineResult(clean.fixture.root, clean.result)
    expect(stored?.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
    })
    const maxUsd = stored?.unknown_cost_budget?.budget_counted_maximum_usd ?? 0
    expect(maxUsd).toBeGreaterThan(0)
    const expectedReported = 3 * ((1_000 * 3 + 100 * 15) / 1_000_000)
    expect(
      clean.result.schema === "goppi.baseline_discovery_result.v2"
        ? clean.result.runner_reported_cost_usd
        : -1,
    ).toBeCloseTo(expectedReported, 12)

    const execOut = createBaselineExecuteOutput(clean.result, stored)
    const inspectView = await inspectBaselineDiscovery({
      projectRoot: clean.fixture.root,
      alias: "continue-clean",
    })
    const inspectOut = createBaselineInspectOutput(inspectView)
    for (const out of [execOut, inspectOut]) {
      const screen = renderBaselineDiscovery(out) ?? ""
      expect(screen).toContain("Reported cost: total unknown; recorded lower bound $0.0135.")
      expect(screen).toContain("Unknown-cost sessions: 1 (budget counted at most $")
      expect(screen).toContain("not included in reported cost).")
      const reportedLine = screen.split("\n").find((l) => l.startsWith("Reported cost:"))
      expect(reportedLine).not.toContain(String(maxUsd))
    }

    const exportDir = join(await mkdtemp(join(tmpdir(), "goppi-516-export-")), "out")
    roots.add(join(exportDir, ".."))
    await exportBaselineDiscoveryV2({
      projectRoot: clean.fixture.root,
      alias: "continue-clean",
      outputRoot: exportDir,
      generatedAt: "2026-12-29T02:00:00.000Z",
    })
    const exportMeta = BaselineCaseExchangeExportV2Schema.parse(
      JSON.parse(await readFile(join(exportDir, "export.json"), "utf8")),
    )
    expect(exportMeta.aggregate_cost.value).toBeCloseTo(expectedReported, 12)
    expect(exportMeta.aggregate_cost.lower_bound).toBe(true)
    const rows = (await readFile(join(exportDir, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(l)))
    const unknownRow = rows.find((r) => r.outcome.reason === "unknown:agent_timeout")
    expect(unknownRow?.usage).toMatchObject({
      status: "unknown",
      reported_cost: null,
      source: "runner_unknown_cost",
      lower_bound: true,
    })
  }, 90_000)

  it("stops when the first open request contains an image, and continues when a declared image model sends only text", async () => {
    const runImageCase = async (name: string, withImage: boolean) => {
      const fixture = await createNativeAaFixture({ maxCostUsd: 0.2, exploreCases: 4 })
      roots.add(fixture.root)
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      const plan = baselinePlan(fixture, name)
      const preparation = await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: name,
        plan: {
          ...plan,
          schema: "goppi.baseline_discovery_plan_authoring.v2",
          runner: {
            profile: "pi_1_8_0",
            executable: fixture.plan.runner.executable,
            profile_identity_digest: identity.base_profile_identity_digest,
            provider: "openai_compatible",
            endpoint: "https://models.example.com/v1",
            declared_model: exampleDeclaredModel({ prices: PRICES, images: true }),
            model: "example-model-1",
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
            pi_resources: { extension_entrypoints: [] },
          },
          rollout_budget: { ...plan.rollout_budget, max_reported_cost_usd: 5 },
        },
      })
      let runnerCalls = 0
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: name,
        authorization: baselineGrant(name, preparation.input_binding_digest, 4, 5),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => ({
          EXAMPLE_PROVIDER_API_KEY: "synthetic-credential-only",
        }),
        createExecutor: (config) => {
          const delegate = createLocalNativeExecutor(config)
          return {
            ...delegate,
            execute: async (request, options) => {
              if (request.operation !== "runner") return delegate.execute(request, options)
              runnerCalls += 1
              if (runnerCalls === 2) {
                const stdout = withImage ? openImageRequestStream() : openRequestStream()
                options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
                return nativeObservation(request, stdout, "timeout")
              }
              const answer = String(JSON.parse(request.stdin.content).answer)
              const stdout = piBaselineStdout(answer, { inputTokens: 1_000, outputTokens: 100 })
              options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
              return nativeObservation(request, stdout, "completed")
            },
          }
        },
      })
      const stored = await readStoredBaselineResult(fixture.root, result)
      return { result, stored, runnerCalls }
    }

    // Image block in first open request -> no maximum, stops immediately with cost_unknown.
    const withImg = await runImageCase("stop-open-image", true)
    expect(withImg.runnerCalls).toBe(2)
    expect(withImg.result).toMatchObject({
      status: "partial",
      stop: { cause: "cost_unknown" },
      observed_true: 1,
      observed_false: 1,
      missing: 2,
      cost_is_lower_bound: true,
    })
    expect(withImg.stored?.unknown_cost_budget).toBeUndefined()
    expect(withImg.stored?.runner_reading.input_types).toEqual(["text", "image"])

    // Declared image model whose first open request has only text -> gets maximum and continues.
    const textOnly = await runImageCase("continue-image-model-text-only", false)
    expect(textOnly.runnerCalls).toBe(4)
    expect(textOnly.result).toMatchObject({
      status: "complete",
      observed_true: 3,
      observed_false: 1,
      missing: 0,
      cost_is_lower_bound: true,
    })
    expect(textOnly.stored?.runner_reading.input_types).toEqual(["text", "image"])
    expect(textOnly.stored?.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
    })
  }, 60_000)
})

describe("Group 3, 6 & 7: sealed arm order, resume with stored maximum vs 0.0.6 timeout, and report screens", () => {
  async function prepareZeroExtensionPairedFixture(
    options: Readonly<{
      exploreCases: number
      rolloutCostUsd: number
      caseMaxTokens?: number
    }>,
  ) {
    const root = await mkdtemp(join(tmpdir(), "goppi-516-paired-"))
    roots.add(root)
    return preparePairedTrajectoryCycleFixture(root, {
      exploreCases: options.exploreCases,
      confirmCases: 1,
      repeats: 1,
      armSchedule: true,
      rolloutCostUsd: options.rolloutCostUsd,
      ...(options.caseMaxTokens === undefined ? {} : { caseMaxTokens: options.caseMaxTokens }),
      prepareHarness: async () => {
        await rm(join(root, "harness/tools/task-runner.mjs"), { force: true })
        await writeFile(
          join(root, "harness/system-prompt.md"),
          [
            "// GOPPI:EVOLVE:arithmetic-operation:START",
            "baseline prompt",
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
      },
      runner: {
        pi_resources: { extension_entrypoints: [] },
        declared_model: exampleDeclaredModel({ prices: PRICES }),
      },
    })
  }

  function scriptedPairedExecutor(
    shouldTimeout: (info: {
      runnerIndex: number
      arm: "baseline" | "candidate"
      caseId: string
    }) => boolean,
    opts: Readonly<{
      baselinePasses?: boolean
      candidatePasses?: boolean
      abortAfterRunner?: number
      noOpenRequestOnTimeout?: boolean
    }> = {},
  ) {
    let runnerIndex = 0
    let baselineSnapshot: string | undefined
    const started: Array<{ arm: "baseline" | "candidate"; caseId: string }> = []
    const executor: LocalNativeExecutor = {
      execute: async (raw, options) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
        const request = checked.request
        if (request.operation === "runner") {
          runnerIndex += 1
          if (opts.abortAfterRunner !== undefined && runnerIndex > opts.abortAfterRunner) {
            return { kind: "unavailable", code: "ABORTED", retryable: false }
          }
          baselineSnapshot ??= request.harness_snapshot.source_digest
          const arm: "baseline" | "candidate" =
            request.harness_snapshot.source_digest === baselineSnapshot ? "baseline" : "candidate"
          const caseId =
            /synthetic-arithmetic-\d{3}/u.exec(request.stdin.content)?.[0] ?? `case-${runnerIndex}`
          started.push({ arm, caseId })
          if (shouldTimeout({ runnerIndex, arm, caseId })) {
            const stdout = opts.noOpenRequestOnTimeout === true ? "" : openRequestStream(caseId)
            if (stdout.length > 0)
              options?.onStdoutChunk?.(
                new TextEncoder().encode(stdout),
                String(1_000 + runnerIndex),
              )
            return nativeObservation(request, stdout, "timeout")
          }
          const stdout = piToolLifecycleStream({
            isError: false,
            finalText: "synthetic answer",
            answeredBy: {
              api: "openai-completions",
              provider: "openai_compatible",
              model: "example-model-1",
            },
          })
          options?.onStdoutChunk?.(new TextEncoder().encode(stdout), String(1_000 + runnerIndex))
          return nativeObservation(request, stdout, "completed")
        }
        const input = JSON.parse(request.stdin.content)
        const value =
          input.expected.variant_id === "candidate"
            ? (opts.candidatePasses ?? true)
            : (opts.baselinePasses ?? false)
        const stdout = JSON.stringify({
          schema: "goppi.verifier_response.v2",
          case_id: input.expected.case_id,
          run_id: input.expected.run_id,
          variant_id: input.expected.variant_id,
          config_hash: input.expected.config_hash,
          trace_digest: input.expected.trace_digest,
          verifier: input.expected.verifier,
          verifier_runtime_digest: input.expected.verifier_runtime_digest,
          outcome: { kind: "binary", value },
        })
        return nativeObservation(request, stdout, "completed")
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
    }
    return { executor, started }
  }

  it.each(["baseline", "candidate"] as const)(
    "Group 3: stop mid-pair under sealed arm order gives no conclusion when %s is late",
    async (lateArm) => {
      // Case limit is 1.0 USD (from fixture). Set cap to 1.0 USD so the first session finishes
      // (tiny cost ~0.0002), the second (or first) session for `lateArm` times out with open_request
      // (~0.005 USD), and reported + max + nextCaseMax (1.0) > 1.0 stops BEFORE the next session!
      const fixture = await prepareZeroExtensionPairedFixture({
        exploreCases: 4,
        rolloutCostUsd: 1.0,
      })
      const schedule = localPlanArmSchedule(fixture.plan)
      if (schedule === undefined) throw new Error("expected sealed arm schedule")
      const sameBatchStage = schedule.stages.find((s) => s.stage === "same_batch")
      if (sameBatchStage === undefined) throw new Error("expected same_batch schedule")
      const firstArms = sealedFirstArms(schedule, "same_batch", 0, sameBatchStage.case_ids)
      expect(firstArms.length).toBe(4)

      let timedOut = false
      const scripted = scriptedPairedExecutor(
        ({ arm }) => {
          if (!timedOut && arm === lateArm) {
            timedOut = true
            return true
          }
          return false
        },
        { baselinePasses: false, candidatePasses: true },
      )
      const result = await runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: `mid-pair-stop-${lateArm}`,
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: scripted.executor,
      })
      expect(result.cycle.stage_artifacts[0]?.status).toBe("closed")
      const { view, text, gate } = await pairedReport(fixture.root, result)
      // Must NEVER give "better" or favor either version.
      expect(view.observed_change).toBe("incomplete")
      expect(view.comparison_result).toBe("not_available")
      expect(view.classification).toBe("incomplete")
      expect(view.stopped_stage?.cause).toBe("cost_unknown")
      expect(view.stopped_stage?.grades?.comparison).toBe(false)
      expect(view.accounting.cost.unknown_cost_budget).toMatchObject({
        unknown_cost_sessions: 1,
        sessions_counted_at_maximum: 1,
      })
      expect(text).toContain("Unknown-cost sessions: 1 (budget counted at most $")
      expect(gate).toContain("Unknown-cost sessions: 1 (budget counted at most $")
      expect(view.markdown).toContain("- Unknown-cost sessions: 1 (budget counted at most $")
      expect(text).toContain("counted maximum")
      await expectReadableRun(fixture.root, `mid-pair-stop-${lateArm}`, {
        observed_change: "incomplete",
        comparison_result: "not_available",
      })
    },
  )

  it("Group 6 & 7: resume reads stored open_request maximum back, does not double-count, and keeps 0.0.6 timeout byte-for-byte", async () => {
    const fixture = await prepareZeroExtensionPairedFixture({
      exploreCases: 2,
      rolloutCostUsd: 5.0,
    })
    // Pass 1: run session 1 (completed) and session 2 (open_request timeout), then abort on
    // session 3 before it produces a receipt so sessions 3 & 4 must run fresh on resume.
    const pass1Abort = new AbortController()
    const pass1Base = scriptedPairedExecutor(({ runnerIndex }) => runnerIndex === 2)
    let pass1RunnerCalls = 0
    const pass1Executor: LocalNativeExecutor = {
      ...pass1Base.executor,
      execute: async (raw, options) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (checked.ok && checked.request.operation === "runner") {
          pass1RunnerCalls += 1
          if (pass1RunnerCalls === 3) {
            pass1Abort.abort("simulated_mid_stage_interrupt")
            return { kind: "unavailable", code: "ABORTED", retryable: false }
          }
        }
        return pass1Base.executor.execute(raw, options)
      },
    }
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "resume-open-request",
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: pass1Executor,
        signal: pass1Abort.signal,
      }),
    ).rejects.toThrow()

    const resumeKey = await loadLocalIntegrityKey(fixture.root, { create: false })
    const resumeRes = await loadLocalRunReservation(fixture.root, "resume-open-request")
    const beforeResumeObs = await loadLocalObservations(
      fixture.root,
      resumeRes.run_id,
      resumeKey,
      "native",
    )
    const openObs = beforeResumeObs.find((o) => o.unknown_cost?.kind === "open_request")
    expect(openObs?.unknown_cost?.kind).toBe("open_request")
    const storedMax =
      openObs?.unknown_cost?.kind === "open_request" ? openObs.unknown_cost.at_most.cost_usd : 0
    expect(storedMax).toBeGreaterThan(0)

    // Verify resumeBudgetLedger reads it back without adding to piReportedCostUsd.
    const rebuilt = resumeBudgetLedger(fixture.plan.runner, beforeResumeObs)
    expect(rebuilt.costUnknown).toBe(false)
    expect(rebuilt.assumedCostUsd).toBeCloseTo(storedMax, 12)
    expect(rebuilt.piReportedCostUsd).toBeLessThan(storedMax)

    // Pass 2: resume on the same alias. Stored sessions 1 & 2 replay without re-running or
    // double-counting assumedCostUsd, and fresh sessions 3 & 4 run because costUnknown is false.
    const pass2 = scriptedPairedExecutor(() => false)
    const resumed = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      runAlias: "resume-open-request",
      resolveCredential: fixture.resolveCredential,
      nativeExecutor: pass2.executor,
    })
    expect(pass2.started.length).toBeGreaterThanOrEqual(2)
    expect(resumed.cycle.stage_artifacts[0]?.status).toBe("evaluated")
    const report = await pairedReport(fixture.root, resumed)
    expect(report.view.accounting.cost.unknown_cost_budget).toEqual({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
      budget_counted_maximum_usd: storedMax,
    })
    // Group 7: reported cost estimate never includes storedMax.
    const reportedUsd =
      report.view.accounting.cost.status === "measured" &&
      "pi_reported_estimate_usd" in report.view.accounting.cost
        ? report.view.accounting.cost.pi_reported_estimate_usd
        : -1
    const expectedReported = resumed.observations
      .filter((o) => o.operation === "runner" && o.usage !== undefined)
      .reduce((sum, o) => sum + (o.usage?.pi_reported_cost_usd ?? 0), 0)
    expect(reportedUsd).toBeCloseTo(expectedReported, 12)
    expect(reportedUsd).not.toBeCloseTo(expectedReported + storedMax, 6)
    expectOneRunCost(report.view.markdown, `at least $${Number(reportedUsd.toPrecision(12))}`)

    // Also test that resuming a run with a tight cap stops when stored open_request + nextCaseMax > cap.
    const tightFixture = await prepareZeroExtensionPairedFixture({
      exploreCases: 2,
      rolloutCostUsd: 1.0,
    })
    const tightAbort = new AbortController()
    const tightPass1 = scriptedPairedExecutor(({ runnerIndex }) => {
      if (runnerIndex === 2) return true
      return false
    })
    // Run session 1 (completed) and session 2 (open_request timeout), which immediately stops
    // session 3 because reported + storedMax + 1.0 > 1.0, then verify resumeBudgetLedger + reserveRollout.
    const tightStopped = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: tightFixture.root,
      plan: tightFixture.plan,
      runAlias: "resume-open-request-tight",
      resolveCredential: tightFixture.resolveCredential,
      nativeExecutor: tightPass1.executor,
      signal: tightAbort.signal,
    })
    const tightRebuilt = resumeBudgetLedger(tightFixture.plan.runner, tightStopped.observations)
    expect(tightRebuilt.costUnknown).toBe(false)
    expect(tightRebuilt.assumedCostUsd).toBeGreaterThan(0)
    expect(
      reserveRollout(
        {
          budget: { maxRunnerAttempts: 10, maxCostUsd: 1.0 },
          budgetLedger: tightRebuilt,
          runner: tightFixture.plan.runner,
          nextCaseMaxCostUsd: 1.0,
        },
        "fresh-after-resume",
      ),
    ).toBe("cost_unknown")

    // Now test resuming an interrupted run with an older 0.0.6-style timeout observation
    // (no unknown_cost) on disk: end-to-end resume must stop with cost_unknown and leave the
    // stored observation bytes untouched.
    const oldFixture = await prepareZeroExtensionPairedFixture({
      exploreCases: 2,
      rolloutCostUsd: 5.0,
    })
    const oldBase = scriptedPairedExecutor(({ runnerIndex }) => runnerIndex === 1, {
      noOpenRequestOnTimeout: true,
    })
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: oldFixture.root,
        plan: oldFixture.plan,
        runAlias: "old-timeout-resume",
        resolveCredential: oldFixture.resolveCredential,
        nativeExecutor: oldBase.executor,
        beforeStagePublication: () => {
          throw new Error("CRASH_BEFORE_STOP_SEAL")
        },
      }),
    ).rejects.toThrow("CRASH_BEFORE_STOP_SEAL")
    const key = await loadLocalIntegrityKey(oldFixture.root, { create: false })
    const reservation = await loadLocalRunReservation(oldFixture.root, "old-timeout-resume")
    const obsDir = join(
      oldFixture.root,
      ".goppi/runs",
      reservation.run_id.slice("sha256:".length),
      "native-observations",
    )
    const obsFiles = (await readdir(obsDir)).filter((f) => f.endsWith(".json")).sort()
    const beforeBytes = await Promise.all(obsFiles.map((f) => readFile(join(obsDir, f))))
    const storedObs = await loadLocalObservations(
      oldFixture.root,
      reservation.run_id,
      key,
      "native",
    )
    expect(
      storedObs.some(
        (o) => o.receipt.termination_reason === "timeout" && o.unknown_cost === undefined,
      ),
    ).toBe(true)
    const oldLedger = resumeBudgetLedger(oldFixture.plan.runner, storedObs)
    expect(oldLedger.costUnknown).toBe(true)
    expect(oldLedger.assumedCostUsd).toBe(0)
    const oldResumePass = scriptedPairedExecutor(() => false)
    const oldResumed = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: oldFixture.root,
      plan: oldFixture.plan,
      runAlias: "old-timeout-resume",
      resolveCredential: oldFixture.resolveCredential,
      nativeExecutor: oldResumePass.executor,
    })
    expect(oldResumePass.started).toHaveLength(0)
    expect(oldResumed.cycle.stage_artifacts[0]?.status).toBe("closed")
    const oldReport = await pairedReport(oldFixture.root, oldResumed)
    expect(oldReport.view.stopped_stage?.cause).toBe("cost_unknown")
    const afterBytes = await Promise.all(obsFiles.map((f) => readFile(join(obsDir, f))))
    expect(afterBytes).toEqual(beforeBytes)

    // Mixed open_request + unrecorded output_limit keeps adjacent view counts consistent.
    const mixedFixture = await prepareZeroExtensionPairedFixture({
      exploreCases: 2,
      rolloutCostUsd: 5.0,
    })
    let mixedCalls = 0
    const mixedBase = scriptedPairedExecutor(() => false)
    const mixedExecutor: LocalNativeExecutor = {
      ...mixedBase.executor,
      execute: async (raw, options) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (checked.ok && checked.request.operation === "runner") {
          mixedCalls += 1
          if (mixedCalls === 1) {
            const stdout = openRequestStream("case-1")
            options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1001")
            return nativeObservation(checked.request, stdout, "timeout")
          }
          if (mixedCalls === 2) {
            const stdout = openRequestStream("case-2")
            options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1002")
            return nativeObservation(checked.request, stdout, "output_limit")
          }
        }
        return mixedBase.executor.execute(raw, options)
      },
    }
    const mixedResult = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: mixedFixture.root,
      plan: mixedFixture.plan,
      runAlias: "mixed-unknown-counts",
      resolveCredential: mixedFixture.resolveCredential,
      nativeExecutor: mixedExecutor,
    })
    expect(mixedCalls).toBe(2)
    const mixedReport = await pairedReport(mixedFixture.root, mixedResult)
    expect(mixedReport.view.accounting.cost.usage_coverage?.runner_attempts_with_unknown_cost).toBe(
      2,
    )
    expect(mixedReport.view.accounting.cost.unknown_cost_budget).toMatchObject({
      unknown_cost_sessions: 2,
      sessions_counted_at_maximum: 1,
    })
    expect(mixedReport.text).toContain("2 unknown cost;")
    expect(mixedReport.text).toContain(
      "Unknown-cost sessions: 2 (1 counted against the budget at most $",
    )
    expect(mixedReport.text).toContain(
      "1 without a calculated maximum; not included in reported cost).",
    )

    // Resume after a kill (recovered receipt with output_available: false, no unknown_cost) also stops.
    const baseObs = storedObs[0]
    if (baseObs === undefined) throw new Error("expected stored observation")
    const killedObs = {
      stage: baseObs.stage,
      variant: baseObs.variant,
      case_id: baseObs.case_id,
      operation: baseObs.operation,
      receipt: {
        ...baseObs.receipt,
        termination_reason: "unknown" as const,
        output_available: false,
      },
    }
    expect(resumeBudgetLedger(oldFixture.plan.runner, [killedObs as never]).costUnknown).toBe(true)
  }, 60_000)
})

describe("Group 8: Claude Code still stops immediately on timeout with the real reason", () => {
  it("stops after the hanging session, grades finished sessions, and shows cost_unknown without counted maximum", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5, exploreCases: 4 })
    roots.add(fixture.root)
    const claudeDir = await mkdtemp(join(tmpdir(), "goppi-516-claude-"))
    roots.add(claudeDir)
    const claudeExe = await writeFakeClaudeAccount(claudeDir)
    await setFakeClaudeBehavior(claudeDir, {
      repeatsAnswer: true,
      runs: { 2: { hang: true } },
    })
    await rm(join(fixture.root, "harness/tools/task-runner.mjs"), { force: true })
    await writeFile(join(fixture.root, "harness/system-prompt.md"), "claude prompt\n")

    const plan = baselinePlan(fixture, "claude-timeout")
    const claudeRunner = {
      profile: "claude_code_2_1_341_native" as const,
      executable: claudeExe,
      cli_version: "2.1.341" as const,
      model: "claude-sonnet-4-20250514",
      credential_binding: "api_key_environment_v1" as const,
      ordinary_environment_names: [] as const,
      credential_environment_names: [FAKE_CLAUDE_KEY_VARIABLE] as [typeof FAKE_CLAUDE_KEY_VARIABLE],
      environment_tools: [] as const,
    }
    const { canonicalJson } = await import("../../../src/content-addressing/canonical-json.js")
    const { calculateLengthPrefixedSha256 } = await import(
      "../../../src/content-addressing/length-prefixed-sha256.js"
    )
    const profileIdentity = calculateLengthPrefixedSha256([
      "goppi:claude-account-runner:v1",
      canonicalJson(claudeRunner),
    ])

    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "claude-timeout",
      plan: {
        ...plan,
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        runner: { ...claudeRunner, profile_identity_digest: profileIdentity },
        resources: { ...plan.resources, workload_timeout_ms: 1_500 },
        rollout_budget: {
          max_fresh_runner_attempts: 4,
          max_reported_cost_usd: 5,
          reported_cost_is_not_provider_billing_cap: true,
        },
      },
    })
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "claude-timeout",
      authorization: baselineGrant("claude-timeout", preparation.input_binding_digest, 4, 5),
      now: new Date("2026-10-11T01:00:00.000Z"),
      resolvePrivateEnvironment: async () => ({ [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY }),
    })

    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      stop: { cause: "cost_unknown" },
      planned_cases: 4,
      observed_cases: 2,
      observed_true: 1,
      observed_false: 1,
      missing: 2,
      fresh_runner_attempts_started: 2,
      cost_is_lower_bound: true,
    })
    const stored = await readStoredBaselineResult(fixture.root, result)
    expect(stored?.unknown_cost_budget).toBeUndefined()
    const screen = renderBaselineDiscovery(createBaselineExecuteOutput(result, stored)) ?? ""
    expect(screen).toContain("Stop reason: partial.")
    expect(screen).toContain(
      "Why it stopped: A session ended without a usable cost report, so its cost is unknown.",
    )
    expect(screen).toContain("What you can do: Check the provider's usage record")
    expect(screen).not.toContain("Unknown-cost sessions:")
  }, 30_000)
})

describe("Interaction with out-of-plan selected model stops across baseline, cycle, and resume", () => {
  function otherModelTimeoutStream(): string {
    const assistant = {
      role: "assistant",
      api: "openai-completions",
      provider: "other-provider",
      model: "other-model",
      content: [{ type: "text", text: "" }],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "provider error on switched model",
      timestamp: 3,
    }
    return (
      openRequestStream() +
      [
        { type: "message_start", message: { role: "assistant" } },
        { type: "message_end", message: assistant },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join("")
    )
  }

  it("never counts an open-request maximum for an extension or out-of-plan model, and keeps selected_model_changed ahead of cost_unknown in baseline, cycle, and resume", async () => {
    const runBaselineWithExt = async (alias: string, secondStdout: string) => {
      const fixture = await createNativeAaFixture({ maxCostUsd: 0.2, exploreCases: 4 })
      roots.add(fixture.root)
      await mkdir(join(fixture.root, "harness/middleware"), { recursive: true })
      await writeFile(
        join(fixture.root, "harness/middleware/ext.mjs"),
        "export default function () {}\n",
      )
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      const plan = baselinePlan(fixture, alias)
      const preparation = await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        plan: {
          ...plan,
          schema: "goppi.baseline_discovery_plan_authoring.v2",
          runner: {
            profile: "pi_1_8_0",
            executable: fixture.plan.runner.executable,
            profile_identity_digest: identity.base_profile_identity_digest,
            provider: "openai_compatible",
            endpoint: "https://models.example.com/v1",
            declared_model: exampleDeclaredModel({ prices: PRICES }),
            model: "example-model-1",
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
            pi_resources: { extension_entrypoints: ["harness/middleware/ext.mjs"] },
          },
          rollout_budget: { ...plan.rollout_budget, max_reported_cost_usd: 5 },
        },
      })
      let runnerCalls = 0
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(alias, preparation.input_binding_digest, 4, 5),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => ({
          EXAMPLE_PROVIDER_API_KEY: "synthetic-credential-only",
        }),
        createExecutor: (config) => {
          const delegate = createLocalNativeExecutor(config)
          return {
            ...delegate,
            execute: async (request, options) => {
              if (request.operation !== "runner") return delegate.execute(request, options)
              runnerCalls += 1
              if (runnerCalls === 2) {
                options?.onStdoutChunk?.(new TextEncoder().encode(secondStdout), "100")
                return nativeObservation(request, secondStdout, "timeout")
              }
              const answer = String(JSON.parse(request.stdin.content).answer)
              const stdout = piBaselineStdout(answer, { inputTokens: 1_000, outputTokens: 100 })
              options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
              return nativeObservation(request, stdout, "completed")
            },
          }
        },
      })
      const stored = await readStoredBaselineResult(fixture.root, result)
      return { result, stored, runnerCalls }
    }

    // 1. Extension harness times out while request 1 is open (no assistant message_end):
    //    no maximum counted, stops with cost_unknown, and selected_model stays cannot_tell.
    const openExt = await runBaselineWithExt("ext-open-timeout", openRequestStream())
    expect(openExt.runnerCalls).toBe(2)
    expect(openExt.result).toMatchObject({
      status: "partial",
      stop: { cause: "cost_unknown" },
      selected_model: { status: "cannot_tell" },
    })
    expect(openExt.stored?.unknown_cost_budget).toBeUndefined()

    // 2. Extension harness confirms an out-of-plan model without usable usage and times out:
    //    no maximum counted, and selected_model_changed takes priority over cost_unknown.
    const switched = await runBaselineWithExt("ext-other-model-timeout", otherModelTimeoutStream())
    expect(switched.runnerCalls).toBe(2)
    expect(switched.result).toMatchObject({
      status: "partial",
      stop: { cause: "selected_model_changed" },
      selected_model: { status: "other_model" },
    })
    expect(switched.stored?.unknown_cost_budget).toBeUndefined()

    // 3. Cycle + resume: session 1 confirms an out-of-plan model without usable usage and crashes
    //    before sealing; resume starts 0 new sessions, keeps selected_model_changed ahead of
    //    cost_unknown, and never counts an open_request maximum.
    const root = await mkdtemp(join(tmpdir(), "goppi-516-model-resume-"))
    roots.add(root)
    const cycleFixture = await preparePairedTrajectoryCycleFixture(root, {
      exploreCases: 2,
      confirmCases: 1,
      repeats: 1,
      armSchedule: true,
      rolloutCostUsd: 5,
      runner: {
        declared_model: exampleDeclaredModel({ prices: PRICES }),
      },
    })
    const crashExecutor: LocalNativeExecutor = {
      execute: async (raw, options) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
        if (checked.request.operation === "runner") {
          const stdout = otherModelTimeoutStream()
          options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
          return nativeObservation(checked.request, stdout, "timeout")
        }
        return nativeObservation(checked.request, JSON.stringify({ ok: true }), "completed")
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
    }
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: cycleFixture.plan,
        runAlias: "model-switch-resume",
        resolveCredential: cycleFixture.resolveCredential,
        nativeExecutor: crashExecutor,
        beforeStagePublication: () => {
          throw new Error("CRASH_BEFORE_MODEL_STOP_SEAL")
        },
      }),
    ).rejects.toThrow("CRASH_BEFORE_MODEL_STOP_SEAL")

    let resumedRunnerStarts = 0
    const resumeExecutor: LocalNativeExecutor = {
      execute: async (raw) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
        if (checked.request.operation === "runner") resumedRunnerStarts += 1
        return nativeObservation(checked.request, JSON.stringify({ ok: true }), "completed")
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
    }
    const resumed = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: cycleFixture.plan,
      runAlias: "model-switch-resume",
      resolveCredential: cycleFixture.resolveCredential,
      nativeExecutor: resumeExecutor,
    })
    expect(resumedRunnerStarts).toBe(0)
    expect(resumed.observations.some((o) => o.unknown_cost?.kind === "open_request")).toBe(false)
    const report = await pairedReport(root, resumed)
    expect(report.view.stopped_stage?.cause).toBe("selected_model_changed")
    expect(report.view.accounting.cost.unknown_cost_budget).toBeUndefined()
  }, 60_000)
})
