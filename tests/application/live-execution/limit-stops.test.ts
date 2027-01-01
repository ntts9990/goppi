import { rm } from "node:fs/promises"

import { afterEach, describe, expect, it } from "vitest"

import { BASELINE_PLAN_STDOUT_BYTES } from "../../../src/application/baseline-discovery/authoring.js"
import { createBaselineExecuteOutput } from "../../../src/application/baseline-discovery/command-output.js"
import { exportBaselineDiscoveryV2 } from "../../../src/application/baseline-discovery/export-v2.js"
import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import {
  inspectBaselineDiscovery,
  readStoredBaselineResult,
} from "../../../src/application/baseline-discovery/service.js"
import {
  countLimitStops,
  countPairedLimitStops,
  limitStopLines,
} from "../../../src/application/live-execution/limit-stops.js"
import { correctExampleAnswer, longReasoning } from "../../support/fake-openai-provider.js"
import {
  fakeProviderProject,
  pairedReport,
  prepareBaseline,
  runnerObservations,
  runPaired,
} from "./fake-provider-project.js"

const TIMEOUT_MS = 180_000
const OLD_DEFAULT = 1_048_576
const LINE = "Stopped by the"
const FACTS =
  "Goppi stopped these attempts before the end and counts them as failed, so a case that the agent can solve can count as a failure."
const stdoutLimit = (bytes: number) =>
  `The limit is resources.stdout_bytes in the plan (${bytes} bytes).`
const timeLimit = (ms: number) =>
  `The limit is the lower value of resources.workload_timeout_ms in the plan (${ms} ms) and timeout_ms in the case.`
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function project(
  exploreCases: number,
  stdoutBytes: number,
  provider: Partial<Parameters<typeof fakeProviderProject>[0]["provider"]>,
  attemptTimeoutMs?: number,
) {
  return fakeProviderProject({
    provider: {
      usage: () => ({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }),
      answer: correctExampleAnswer,
      ...provider,
    },
    costCapUsd: 1,
    exploreCases,
    stdoutBytes,
    ...(attemptTimeoutMs === undefined ? {} : { attemptTimeoutMs }),
    threePairsRule: true,
    onCleanup: (cleanup) => cleanups.push(cleanup),
  })
}

describe("attempts that a limit of the plan stopped, with a real Pi and a fake provider", () => {
  it.each([
    ["passes with the limit of a new plan", BASELINE_PLAN_STDOUT_BYTES, 1],
    ["fails with the limit of an older plan and says why", OLD_DEFAULT, 0],
  ])(
    "a baseline run with a correct answer after 4,000 pieces %s",
    async (_name, stdout_bytes, passed) => {
      const setup = await project(1, stdout_bytes, { pieces: () => 4_000 })
      const { root } = setup
      const result = await (await prepareBaseline(setup)).execute()
      expect(result).toMatchObject({ observed_true: passed, observed_false: 1 - passed })
      const stops = passed === 1 ? undefined : [{ setting: "stdout_bytes", attempts: 1 }]
      const shown = [
        createBaselineExecuteOutput(result, await readStoredBaselineResult(root, result)),
        await inspectBaselineDiscovery({ projectRoot: root, alias: result.alias }),
      ]
      for (const output of shown) {
        const text = renderBaselineDiscovery(output)
        if (stops === undefined) {
          expect(output).not.toHaveProperty("limit_stops")
          expect(text).not.toContain(LINE)
        } else {
          expect(output).toMatchObject({ limit_stops: stops })
          expect(text).toContain(
            `\n${LINE} stdout limit: 1 attempt. ${stdoutLimit(OLD_DEFAULT)}\n${FACTS}\n`,
          )
        }
      }
    },
    TIMEOUT_MS,
  )

  it(
    "a stopped attempt with cut tool calls is not a cut answer too",
    async () => {
      // One response needs about 40 kB, so the limit stops Pi after a complete response.
      const setup = await project(1, 65_536, {
        usage: (_number, { body }) => {
          const limit = Number(body["max_tokens"])
          return { prompt_tokens: 100, completion_tokens: limit, total_tokens: 100 + limit }
        },
        finish: () => "length_in_tool_call",
        pieces: () => 100,
      })
      const result = await (await prepareBaseline(setup)).execute()
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view).toMatchObject({
        result: { observed_true: 0, observed_false: 1 },
        limit_stops: [{ setting: "stdout_bytes", limit: 65_536, attempts: 1 }],
        cut_answers: { checked: 0, stopped_before_answer: 1, output_limit: 0 },
      })
      expect(view.cut_answers?.other_cut_responses).toBeGreaterThan(0)
      const text = renderBaselineDiscovery(view)
      expect(text).toContain("\nCut model responses: ")
      expect(text).not.toContain("Cut answers:")
    },
    TIMEOUT_MS,
  )

  it(
    "a baseline run without an answer in time says so, and names the time limit",
    async () => {
      const setup = await project(1, 65_536, { delayMs: () => 30_000 }, 2_000)
      const result = await (await prepareBaseline(setup)).execute()
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view).toMatchObject({
        result: { observed_true: 0, observed_false: 1 },
        limit_stops: [{ setting: "workload_timeout_ms", limit: 2_000, attempts: 1 }],
      })
      expect(renderBaselineDiscovery(view)).toContain(
        `\n${LINE} time limit: 1 attempt. ${timeLimit(2_000)}\n${FACTS}\n`,
      )
    },
    TIMEOUT_MS,
  )

  it(
    "says below a wrong better that only the old version was stopped",
    async () => {
      const setup = await project(3, 65_536, longReasoning("baseline", 300))
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      const stopped = runnerObservations(result).length / 2
      expect(view).toMatchObject({
        comparison_result: "better",
        limit_stops: [{ setting: "stdout_bytes", limit: 65_536, baseline: stopped, candidate: 0 }],
      })
      for (const shown of [view.markdown ?? "", text, gate]) {
        const lines = shown.split("\n")
        const at = lines.findIndex((line) => line.includes("Comparison result: better"))
        expect(at).toBeGreaterThan(-1)
        expect(lines[at + 1]).toContain(
          `${LINE} stdout limit: baseline ${stopped} attempts, candidate 0 attempts. ${stdoutLimit(65_536)}`,
        )
        expect(lines[at + 2]).toContain(`${FACTS} They can change the comparison result.`)
        expect(lines[at + 3]).toContain(
          `Selected models: cannot tell for the baseline (${stopped} of ${stopped} answers).`,
        )
      }
    },
    TIMEOUT_MS,
  )

  it(
    "gives no difference and no line for the same comparison with the limit of a new plan",
    async () => {
      const setup = await project(3, BASELINE_PLAN_STDOUT_BYTES, longReasoning("baseline", 300))
      const { view, text } = await pairedReport(setup.root, await runPaired(setup))
      expect(view).toMatchObject({ observed_change: "unchanged", comparison_result: "unchanged" })
      expect(view).not.toHaveProperty("limit_stops")
      expect(`${view.markdown}${text}`).not.toContain(LINE)
    },
    TIMEOUT_MS,
  )
})

describe("attempts that these limits did not stop, with a real Pi and a fake provider", () => {
  it.each([
    ["the step limit stopped the runner", { finish: () => "tool_calls" as const }, undefined],
    [
      "the verifier printed without end",
      {},
      ["-e", 'for (;;) require("node:fs").writeSync(1, "x".repeat(65536))'],
    ],
  ])(
    "get no line when %s",
    async (_name, provider, verifierArgv) => {
      const setup = await project(1, 65_536, provider)
      const { plan } = setup.fixture
      const verifier = { ...plan.verifier, argv: verifierArgv ?? plan.verifier.argv }
      const fixture = { ...setup.fixture, plan: { ...plan, verifier } }
      const result = await (await prepareBaseline({ ...setup, fixture })).execute()
      expect(result).toMatchObject({ fresh_runner_attempts_started: 1, observed_true: 0 })
      const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
      expect(view).not.toHaveProperty("limit_stops")
      expect(renderBaselineDiscovery(view)).not.toContain(LINE)
    },
    TIMEOUT_MS,
  )
})

describe("an answer that only the limit of a new plan lets through", () => {
  it(
    "is stored and counted as failed when JSON makes it longer than 1 MiB",
    async () => {
      const setup = await project(1, BASELINE_PLAN_STDOUT_BYTES, {
        answer: () => '"'.repeat(600 * 1_024),
      })
      const result = await (await prepareBaseline(setup, "audit_private")).execute()
      expect(result).toMatchObject({ status: "complete", observed_false: 1 })
      const output = `${setup.root}-exchange`
      cleanups.push(() => rm(output, { recursive: true, force: true }))
      await exportBaselineDiscoveryV2({
        projectRoot: setup.root,
        alias: result.alias,
        outputRoot: output,
      })
    },
    TIMEOUT_MS,
  )
})

describe("the count of attempts that a limit of the plan stopped", () => {
  const native = { stdout_bytes: 100, stderr_bytes: 50, workload_timeout_ms: 2_000 }
  const receipt = (termination_reason: string, full?: "stdout" | "stderr") => ({
    termination_reason,
    stdout: { truncated: full === "stdout" },
    stderr: { truncated: full === "stderr" },
  })

  it("is absent, and prints no line, when no attempt was stopped", () => {
    const receipts = [receipt("completed"), receipt("aborted")]
    expect(countLimitStops(receipts, native)).toBeUndefined()
    expect(countPairedLimitStops({ baseline: receipts, candidate: [] }, native)).toBeUndefined()
    expect(limitStopLines(undefined)).toEqual([])
  })

  it("names the stream that was full", () => {
    const stops = countLimitStops(
      [
        receipt("output_limit", "stderr"),
        receipt("output_limit", "stdout"),
        receipt("output_limit", "stdout"),
      ],
      native,
    )
    expect(stops).toEqual([
      { setting: "stdout_bytes", limit: 100, attempts: 2 },
      { setting: "stderr_bytes", limit: 50, attempts: 1 },
    ])
    expect(limitStopLines(stops)).toEqual([
      `${LINE} stdout limit: 2 attempts. ${stdoutLimit(100)}`,
      `${LINE} stderr limit: 1 attempt. The limit is resources.stderr_bytes in the plan (50 bytes).`,
      FACTS,
    ])
  })

  it("gives each limit its own line, and the consequence once", () => {
    const stops = countPairedLimitStops(
      {
        baseline: [receipt("completed"), receipt("timeout")],
        candidate: [receipt("output_limit", "stdout"), receipt("timeout"), receipt("timeout")],
      },
      native,
    )
    expect(limitStopLines(stops)).toEqual([
      `${LINE} stdout limit: baseline 0 attempts, candidate 1 attempt. ${stdoutLimit(100)}`,
      `${LINE} time limit: baseline 1 attempt, candidate 2 attempts. ${timeLimit(2_000)}`,
      `${FACTS} They can change the comparison result.`,
    ])
  })

  it("does not speak of a comparison result that does not exist", () => {
    const stops = countPairedLimitStops({ baseline: [], candidate: [receipt("timeout")] }, native)
    expect(limitStopLines(stops, { compared: false }).at(-1)).toBe(FACTS)
  })

  it("uses the names of the limits that a Docker plan has", () => {
    const stops = countPairedLimitStops(
      {
        baseline: [{ termination_reason: "completed" }],
        candidate: [{ termination_reason: "output_limit" }, { termination_reason: "timeout" }],
      },
      { output_bytes: 200, workload_timeout_ms: 2_000 },
    )
    expect(limitStopLines(stops)).toEqual([
      `${LINE} output size limit: baseline 0 attempts, candidate 1 attempt. The limit is resources.output_bytes in the plan (200 bytes).`,
      `${LINE} time limit: baseline 0 attempts, candidate 1 attempt. ${timeLimit(2_000)}`,
      `${FACTS} They can change the comparison result.`,
    ])
  })
})
