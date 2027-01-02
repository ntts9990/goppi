import { afterEach, describe, expect, it, vi } from "vitest"

import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import { inspectBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import {
  correctExampleAnswer,
  type FakeProviderFinish,
  type FakeProviderRefusal,
  type FakeProviderRequest,
  type FakeProviderUsage,
  hasToolResult,
} from "../../support/fake-openai-provider.js"
import {
  filesWithProviderText,
  providerTextIn,
  QUOTED_KEY,
  quotedKeyMessage,
} from "../../support/provider-text-scan.js"
import {
  fakeProviderProject,
  pairedReport,
  prepareBaseline,
  runnerObservations,
  runPaired,
  runStoredCommand,
} from "./fake-provider-project.js"

/** The example endpoint does not exist, so Goppi would wait for it after a refused request. */
vi.mock("../../../src/application/live-execution/transport-wait.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/application/live-execution/transport-wait.js")
  >()),
  createTcpTransportProbe: () => async () => true,
}))

const TIMEOUT_MS = 180_000
const NO_CUT = { output_limit: 0, before_output_limit: 0, limit_unknown: 0 } as const
const CAUTION =
  "The cut can cause the difference between the arms. The change can also cause the cut."
const OTHER = "After them, the agent continued or the attempt ended without an answer."
const REFUSAL = { status: 400, text: quotedKeyMessage(QUOTED_KEY.masked) } as const
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The provider reports the full output limit, as a provider does when the limit cuts an answer. */
function fullLimit(_requestNumber: number, { body }: FakeProviderRequest): FakeProviderUsage {
  const limit = Number(body["max_tokens"])
  return { prompt_tokens: 100, completion_tokens: limit, total_tokens: 100 + limit }
}

/** A real provider sent an empty text after 8,191 of 8,192 tokens of reasoning. */
function allReasoning(requestNumber: number, request: FakeProviderRequest): FakeProviderUsage {
  const usage = fullLimit(requestNumber, request)
  return (
    usage && {
      ...usage,
      completion_tokens_details: { reasoning_tokens: usage.completion_tokens - 1 },
    }
  )
}

function fewTokens(): FakeProviderUsage {
  return { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }
}

function project(
  exploreCases: number,
  provider: Readonly<{
    usage?: typeof fullLimit
    finish?: (request: FakeProviderRequest) => FakeProviderFinish
    refuse?: (request: FakeProviderRequest) => FakeProviderRefusal | undefined
    model?: (request: FakeProviderRequest) => string
    answer?: (request: FakeProviderRequest) => string
  }>,
  threePairsRule = false,
) {
  return fakeProviderProject({
    provider: { usage: fewTokens, ...provider },
    costCapUsd: 1,
    exploreCases,
    threePairsRule,
    onCleanup: (cleanup) => cleanups.push(cleanup),
  })
}

/** Four cases are one more than the refusals after which Goppi stops. */
async function baseline(provider: Parameters<typeof project>[1]) {
  const setup = await project(4, provider)
  const result = await (await prepareBaseline(setup)).execute()
  const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
  return { ...setup, result, view, text: renderBaselineDiscovery(view) ?? "" }
}

async function paired(provider: Parameters<typeof project>[1]) {
  const setup = await project(2, provider)
  const result = await runPaired(setup)
  const { view, text, gate } = await pairedReport(setup.root, result)
  return { ...setup, result, view, markdown: view.markdown ?? "", text, gate }
}

describe("cut answers of a baseline run, with a real Pi and a fake provider", () => {
  it.each([
    ["an answer at the output limit", "length", fullLimit, "output_limit"],
    [
      "reasoning at the output limit and an empty text",
      "length_without_text",
      allReasoning,
      "output_limit",
    ],
    ["an answer before the output limit", "length", fewTokens, "before_output_limit"],
  ] as const)(
    "counts %s and keeps every score",
    async (_name, finish, usage, reason) => {
      const { result, view, text } = await baseline({ usage, finish: () => finish })
      const cases = result.planned_cases
      expect(result).toMatchObject({ status: "complete", observed_false: cases, missing: 0 })
      expect(view).toMatchObject({
        cut_answers: { checked: cases, not_checked: 0, ...NO_CUT, [reason]: cases },
      })
      expect(text).toContain(`Cut answers: ${cases} of ${cases}. A cut answer is scored as it is.`)
      const reasonLine = text.split("\n").find((line) => line.startsWith("Reason: "))
      expect(reasonLine).toContain(`${cases} stopped `)
      expect(reasonLine).not.toMatch(/\b0 stopped/u)
    },
    TIMEOUT_MS,
  )

  it(
    "grades a cut without token usage, starts no further session and does not name the limit",
    async () => {
      const { result, view, text } = await baseline({
        usage: () => undefined,
        finish: () => "length",
      })
      const missing = result.planned_cases - 1
      // The session ended with an answer, so its grade counts. Only its cost is unknown.
      expect(result).toMatchObject({
        status: "partial",
        stop: { cause: "cost_unknown" },
        fresh_runner_attempts_started: 1,
        observed_cases: 1,
        observed_true: 0,
        observed_false: 1,
        missing,
      })
      expect(view).toMatchObject({
        cut_answers: {
          checked: 1,
          not_checked: missing,
          ...NO_CUT,
          limit_unknown: 1,
        },
      })
      expect(text).toContain("Cases: 4 planned; 1 observed; 0 passed; 1 failed; 3 missing.")
      expect(text).toContain(
        "Cut answers: 1 of 1. Not checked: 3. A cut answer is scored as it is.",
      )
      expect(text).toContain(
        [
          "\nStop reason: partial. Missing outcomes are not passes or observed failures.",
          "Do not assume that the missing cases are missing by chance: do not compute a rate from the observed rows, and do not compare them with a complete run.",
          "The provider reported a cut and sent no complete token usage. Goppi stopped because the cost is unknown.",
          "Why it stopped: A session ended without a usable cost report, so its cost is unknown.",
        ].join("\n"),
      )
      expect(text).not.toContain("output limit of the plan")
    },
    TIMEOUT_MS,
  )

  it(
    "names a response that was cut before the last one, and does not count it as a cut answer",
    async () => {
      const { result, view, text } = await baseline({
        finish: (request) => (hasToolResult(request) ? "stop" : "length_in_tool_call"),
      })
      const cases = result.planned_cases
      expect(view).toMatchObject({
        cut_answers: {
          checked: cases,
          stopped_before_answer: 0,
          ...NO_CUT,
          other_cut_responses: cases,
        },
      })
      expect(text).toContain(`\nCut model responses: ${cases}. ${OTHER}`)
      expect(text).not.toContain("Cut answers:")
    },
    TIMEOUT_MS,
  )

  it(
    "counts an attempt whose every response is cut in the middle of a tool call as a cut answer",
    async () => {
      const { provider, result, view, text } = await baseline({
        usage: fullLimit,
        finish: () => "length_in_tool_call",
      })
      const cases = result.planned_cases
      // The step limit ends these attempts, and Goppi scores them as failed.
      expect(result).toMatchObject({ status: "complete", observed_false: cases, missing: 0 })
      const { cut_answers: counts } = view as { cut_answers: { other_cut_responses: number } }
      expect(counts).toMatchObject({
        checked: cases,
        not_checked: 0,
        stopped_before_answer: 0,
        ...NO_CUT,
        output_limit: cases,
      })
      // Goppi stops an attempt at its step limit, so a last request can have no recorded response.
      expect(counts.other_cut_responses).toBeGreaterThan(0)
      expect(counts.other_cut_responses + cases).toBeLessThanOrEqual(provider.requests.length)
      expect(text).toContain(`Cut answers: ${cases} of ${cases}. A cut answer is scored as it is.`)
      expect(text).toContain(`Reason: ${cases} stopped at the output limit of the plan.`)
      expect(text).toContain(`\nOther cut model responses: ${counts.other_cut_responses}. ${OTHER}`)
    },
    TIMEOUT_MS,
  )

  it(
    "names the provider error, and no cut answer, when a refusal follows a cut tool call",
    async () => {
      const { result, view, text } = await baseline({
        usage: fullLimit,
        finish: () => "length_in_tool_call",
        refuse: (request) => (hasToolResult(request) ? { ...REFUSAL, status: 401 } : undefined),
      })
      const attempts = result.fresh_runner_attempts_started
      expect(result).toMatchObject({
        observed_cases: 0,
        provider_errors: [{ kind: "authentication", status_code: 401, attempts }],
      })
      expect(view).toMatchObject({
        cut_answers: {
          checked: 0,
          stopped_before_answer: attempts,
          not_checked: result.planned_cases - attempts,
          ...NO_CUT,
          other_cut_responses: attempts,
        },
      })
      expect(text).not.toContain("Cut answers:")
      expect(text).toContain(`\nCut model responses: ${attempts}. ${OTHER}`)
      expect(text).toContain("(authentication, status code 401)")
    },
    TIMEOUT_MS,
  )

  it(
    "says nothing on the screen when no answer was cut",
    async () => {
      const { result, view, text } = await baseline({})
      expect(view).toMatchObject({ cut_answers: { checked: result.planned_cases, ...NO_CUT } })
      expect(text).not.toMatch(/\bcut\b/iu)
    },
    TIMEOUT_MS,
  )

  it(
    "keeps the status code of a refusal and shows its reason, without the text of the provider",
    async () => {
      const { root, result, view, text } = await baseline({ refuse: () => REFUSAL })
      expect(result).toMatchObject({
        observed_cases: 0,
        provider_errors: [
          {
            kind: "request_rejected",
            status_code: 400,
            attempts: result.fresh_runner_attempts_started,
          },
        ],
      })
      expect(text).toContain(
        "the provider rejected the request (request_rejected, status code 400)",
      )
      expect(text).toMatch(/Status code 400 .*--output-limit-field.*--reasoning-field/u)
      expect(providerTextIn(JSON.stringify(view) + text)).toEqual([])
      expect((await filesWithProviderText(root)).found).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    "does not count an answer without a finish reason as a cut",
    async () => {
      const { result, view, text } = await baseline({ finish: () => "missing" })
      expect(view).toMatchObject({
        cut_answers: { checked: 0, ...NO_CUT, other_cut_responses: 0 },
      })
      expect(result.planned_cases).toBeGreaterThan(0)
      expect(text).not.toMatch(/\bcut\b/iu)
    },
    TIMEOUT_MS,
  )
})

describe("cut answers of a paired run, with a real Pi and a fake provider", () => {
  it.each(["baseline", "candidate"] as const)(
    "warns directly below the comparison result when only the %s arm has cuts",
    async (cutArm) => {
      const { result, view, markdown, text, gate } = await paired({
        usage: fullLimit,
        finish: ({ arm }) => (arm === cutArm ? "length" : "stop"),
      })
      const answers = runnerObservations(result).length / 2
      const other = cutArm === "baseline" ? "candidate" : "baseline"
      expect(view).toMatchObject({
        cut_answers: {
          [cutArm]: { checked: answers, ...NO_CUT, output_limit: answers },
          [other]: { checked: answers, ...NO_CUT },
        },
      })
      const counts = { [cutArm]: answers, [other]: 0 }
      for (const shown of [markdown, text, gate]) {
        const lines = shown.split("\n")
        const at = lines.findIndex((line) => line.includes("Comparison result: "))
        const below = lines.slice(at + 1).findIndex((line) => line.includes("Cut answers: "))
        expect(lines[at + 1 + below]).toContain(
          `Cut answers: baseline ${counts["baseline"]} of ${answers}, candidate ${counts["candidate"]} of ${answers}. A cut answer is scored as it is.`,
        )
        expect(lines.slice(at + 1, at + 1 + below).join("\n")).not.toContain("Observed effect")
        expect(shown).toContain(`Caution: the ${cutArm} has more cut answers. ${CAUTION}`)
      }
    },
    TIMEOUT_MS,
  )

  it(
    "warns when only the candidate has every response cut in the middle of a tool call",
    async () => {
      const { result, view, markdown, text, gate } = await paired({
        usage: fullLimit,
        finish: ({ arm }) => (arm === "candidate" ? "length_in_tool_call" : "stop"),
      })
      const answers = runnerObservations(result).length / 2
      expect(view).toMatchObject({
        cut_answers: {
          baseline: { checked: answers, ...NO_CUT, other_cut_responses: 0 },
          candidate: {
            checked: answers,
            stopped_before_answer: 0,
            ...NO_CUT,
            output_limit: answers,
          },
        },
      })
      for (const shown of [markdown, text, gate]) {
        expect(shown).toContain(
          `Cut answers: baseline 0 of ${answers}, candidate ${answers} of ${answers}. A cut answer is scored as it is.`,
        )
        expect(shown).toContain(`Caution: the candidate has more cut answers. ${CAUTION}`)
        expect(shown).toContain(`Reason: ${answers} stopped at the output limit of the plan.`)
        expect(shown).toMatch(/Other cut model responses: baseline 0, candidate [1-9]\d*\. After/u)
      }
    },
    TIMEOUT_MS,
  )

  it(
    "gives no number for the observed effect when one pair of five is complete",
    async () => {
      let answered: string | undefined
      const setup = await project(5, {
        finish: ({ arm, body }) => {
          if (arm === "candidate") return "stop"
          const question = JSON.stringify((body["messages"] as readonly unknown[]).at(-1))
          answered ??= question
          return question === answered ? "stop" : "content_filter"
        },
      })
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        comparison_result: "not_available",
        accounting: { paired: 1, missing: 4, observed_effect: { status: "observed" } },
      })
      for (const shown of [text, gate])
        expect(shown).toContain("\nObserved effect: not available (the evidence is incomplete)\n")
    },
    TIMEOUT_MS,
  )

  it(
    "gives no number for the observed effect when only the first stage is complete",
    async () => {
      let requests = 0
      const setup = await project(5, {
        // Five cases, two arms and two repeats complete the first stage.
        refuse: () => (++requests > 20 ? { ...REFUSAL, status: 401 } : undefined),
      })
      const { view, text } = await pairedReport(setup.root, await runPaired(setup))
      expect(view.accounting).toMatchObject({ observed_effect: { complete_pairs: 5 } })
      expect(requests).toBe(23)
      expect(text).toContain("same_batch: 5 of 5 pairs complete.")
      expect(text).toMatch(/^Observed effect: not available \(/mu)
    },
    TIMEOUT_MS,
  )

  it(
    "warns when a run that paused after held-in has a change but no comparison result",
    async () => {
      const setup = await project(
        3,
        {
          usage: fullLimit,
          answer: correctExampleAnswer,
          finish: ({ arm }) => (arm === "baseline" ? "length_without_text" : "stop"),
        },
        true,
      )
      const result = await runPaired(setup, { pauseAfterStage: "held_in" })
      const { view, text, gate } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        classification: "screened",
        observed_change: "better",
        comparison_result: "not_available",
        comparison_result_reason: "sealed_classification_applies",
      })
      const show = await runStoredCommand(setup.root, "run", ["show", "--run", view.run_alias])
      for (const shown of [view.markdown, text, gate, renderApplicationCommand(show)])
        expect(shown).toContain(`Caution: the baseline has more cut answers. ${CAUTION}`)
    },
    TIMEOUT_MS,
  )

  it(
    "gives a warning also when both arms have the same number of cuts",
    async () => {
      const { result, view, text } = await paired({ usage: fullLimit, finish: () => "length" })
      const answers = runnerObservations(result).length / 2
      const arm = { checked: answers, ...NO_CUT, output_limit: answers }
      expect(view).toMatchObject({ cut_answers: { baseline: arm, candidate: arm } })
      expect(text).toContain("Cut answers: ")
      expect(text).toContain("Caution: the arms have the same number of cut answers, but ")
    },
    TIMEOUT_MS,
  )

  it(
    "counts every planned answer when Goppi stops the comparison in its first stage",
    async () => {
      const setup = await project(2, { usage: () => undefined, finish: () => "length" })
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({ comparison_result: "not_available" })
      for (const shown of [view.markdown ?? "", text, gate]) {
        expect(shown).toContain("Cut answers: ")
        expect(shown).not.toContain("Caution:")
      }
      // The provider sent no usage, so the first attempt stops the run and closes the stage.
      expect(runnerObservations(result)).toHaveLength(1)
      expect(result.cycle.stage_artifacts).toMatchObject([{ status: "closed" }])
      const { baseline, candidate } = view.cut_answers
      const planned = 2 * setup.fixture.plan.repeats
      for (const arm of [baseline, candidate])
        expect(arm.checked + arm.stopped_before_answer + arm.not_checked).toBe(planned)
      expect(baseline.limit_unknown + candidate.limit_unknown).toBe(1)
    },
    TIMEOUT_MS,
  )

  it(
    "gives the numbers in the report but not on the screen when no answer was cut",
    async () => {
      const { result, view, markdown, text } = await paired({})
      const answers = runnerObservations(result).length / 2
      const arm = { checked: answers, not_checked: 0, ...NO_CUT }
      expect(view).toMatchObject({ cut_answers: { baseline: arm, candidate: arm } })
      expect(markdown).toContain(
        `Cut answers: baseline 0 of ${answers}, candidate 0 of ${answers}.`,
      )
      expect(text).not.toContain("Cut answers")
    },
    TIMEOUT_MS,
  )

  it(
    "shows the model names, the cut answers and the refused request in this order",
    async () => {
      let refused = false
      const { view, markdown, text, gate } = await paired({
        usage: fullLimit,
        finish: ({ arm }) => (arm === "candidate" ? "length" : "stop"),
        model: ({ arm }) => (arm === "candidate" ? "served-model-a" : "example-model-1"),
        refuse: ({ arm }) => {
          if (arm === "candidate" || refused) return undefined
          refused = true
          return REFUSAL
        },
      })
      expect(view).toMatchObject({
        // The refused request leaves the comparison without a result, so there is no caution about it.
        comparison_result: "not_available",
        response_model: { name_sets: "different" },
        provider_errors: [{ kind: "request_rejected", status_code: 400, attempts: 1 }],
      })
      for (const shown of [markdown, text, gate]) {
        expect(shown).not.toContain("Caution:")
        const lines = shown.split("\n").map((line) => line.replace(/^- /u, ""))
        const starts = [
          "Comparison result: ",
          "Response model names: different.",
          "Cut answers: baseline 0 of ",
          "Reason: ",
          "Recorded provider errors",
          "  1: the provider rejected the request",
          "  Status code 400 ",
        ]
        const at = starts.map((start) => lines.findIndex((line) => line.startsWith(start)))
        expect(at).not.toContain(-1)
        expect(at).toEqual([...at].sort((left, right) => left - right))
      }
    },
    TIMEOUT_MS,
  )

  it(
    "shows the status code and the reason when the provider refuses one arm",
    async () => {
      const { root, view, markdown, text, gate } = await paired({
        refuse: ({ arm }) => (arm === "candidate" ? REFUSAL : undefined),
      })
      expect(view).toMatchObject({ comparison_result: "not_available" })
      for (const shown of [markdown, text, gate]) {
        expect(shown).toContain(
          "the provider rejected the request (request_rejected, status code 400)",
        )
        expect(shown).toMatch(/Status code 400 .*--output-limit-field.*--reasoning-field/u)
        expect(providerTextIn(shown)).toEqual([])
      }
      expect((await filesWithProviderText(root)).found).toEqual([])
    },
    TIMEOUT_MS,
  )
})
