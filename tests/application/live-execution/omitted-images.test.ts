import { rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { exportBaselineDiscoveryV2 } from "../../../src/application/baseline-discovery/export-v2.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { exportPairedRun } from "../../../src/application/paired-run-handoff.js"
import { type FakeProviderRequest, toolResultCount } from "../../support/fake-openai-provider.js"
import { judgeImageAnswers } from "../../support/rsi-gate-image-answers.mjs"
import {
  expectReadableRun,
  pairedReport,
  runnerObservations,
  runPaired,
  runStoredCommand,
} from "./fake-provider-project.js"
import {
  baseline,
  byCase,
  FILES,
  imageModelExtension,
  imageProject,
  imageTraces,
  NOT_SENT,
  readFiles,
  sentImages,
} from "./image-project.js"

/** The example endpoint does not exist, so Goppi would wait for it after a refused request. */
vi.mock("../../../src/application/live-execution/transport-wait.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/application/live-execution/transport-wait.js")
  >()),
  createTcpTransportProbe: () => async () => true,
}))

const TIMEOUT_MS = 180_000
const cleanups: Array<() => Promise<void>> = []
const project = (
  exploreCases: number,
  opens: Parameters<typeof imageProject>[0]["opens"],
  extension?: string,
  costCapUsd = 1,
) =>
  imageProject({
    exploreCases,
    opens,
    extension,
    costCapUsd,
    onCleanup: (run) => cleanups.push(run),
  })

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The keys of every row and file, without the values that differ in each run. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape)
  if (typeof value !== "object" || value === null) return typeof value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]))
}

function exportShape(files: ReadonlyMap<string, string>) {
  return [...files]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, text]) =>
      path.endsWith("schema.json")
        ? [path, text]
        : [
            path,
            text
              .trim()
              .split("\n")
              .map((line) => shape(JSON.parse(line))),
          ],
    )
}

describe("images that a real Pi did not send in a baseline run", () => {
  it(
    "counts the images of each attempt, but not a text with the words of Pi",
    async () => {
      const setup = await project(
        4,
        byCase([["small", "small"], ["words", "resized", "broken"], ["wide"], []]),
      )
      const { result, view, text } = await baseline(setup)
      const counts = {
        attempts_with_images: 2,
        attempts_with_not_sent: 2,
        images: 3,
        not_sent: 3,
        resized: 1,
      }
      expect(result).toMatchObject({ status: "complete", planned_cases: 4, image_delivery: counts })
      expect(view).toMatchObject({ result: { image_delivery: counts } })
      expect(text).toContain(
        `Images not sent to the model: 3 in 2 runner attempts.
The model worked without these images. A case can fail for this reason.
If the provider documents that this model accepts images, make a new plan with --input-types text,image (input_types in the plan) and use a new run alias.
If the model accepts only text, write the content of the image as text in the case.
Images that Pi made smaller or compressed again: 1.
The plan has an extension of the harness. If an extension changed the model, the number of images that were not sent can be wrong.
`,
      )
      // What the provider received agrees with the counts.
      const bodies = setup.provider.requests.map(({ body }) => JSON.stringify(body))
      expect(bodies.join("")).not.toContain("image_url")
      expect(bodies.filter((body) => body.includes(NOT_SENT)).length).toBeGreaterThan(0)
      // The harness copy never holds the files, so each trace would come from a record.
      const stored = await readFiles(join(setup.root, ".goppi"))
      expect([...stored].filter(([, content]) => imageTraces(content).length > 0)).toEqual([])
      expect(imageTraces(JSON.stringify(view) + text)).toEqual([])
      expect([...stored.values()].join("")).toContain('"image_delivery"')
    },
    TIMEOUT_MS,
  )

  it(
    "keeps the export of a run, and the records of a run without an image, as they were",
    async () => {
      const shapes: unknown[] = []
      for (const files of [[], ["small"]] as const) {
        const setup = await project(2, () => files)
        const { result, view, text } = await baseline(setup)
        const outputRoot = join(setup.root, "..", `${setup.root.split("/").at(-1)}-export`)
        cleanups.push(() => rm(outputRoot, { recursive: true, force: true }))
        const exported = await exportBaselineDiscoveryV2({
          projectRoot: setup.root,
          alias: result.alias,
          outputRoot,
        })
        const output = await readFiles(exported.output)
        expect([...output.values()].join("")).not.toContain("image_delivery")
        expect(imageTraces([...output.values()].join(""))).toEqual([])
        shapes.push(exportShape(output), Object.keys(exported))
        if (files.length > 0) continue
        expect(JSON.stringify(view)).not.toContain("image")
        expect(text).not.toMatch(/image/iu)
        const stored = [...(await readFiles(join(setup.root, ".goppi"))).values()].join("")
        expect(stored).not.toContain("image_delivery")
      }
      expect(shapes.slice(2)).toEqual(shapes.slice(0, 2))
    },
    TIMEOUT_MS,
  )
})

describe("an attempt that an image stops at the stdout limit", () => {
  it(
    "names the limit, and gives the images before it as a lower limit",
    async () => {
      const { result, text } = await baseline(await project(1, () => ["small", "large"]))
      expect(result).toMatchObject({ observed_false: 1 })
      expect(text).toContain("Stopped by the stdout limit: 1 attempt.")
      expect(text).toContain("Images not sent to the model: at least 1 in 1 runner attempt.")
    },
    TIMEOUT_MS,
  )
})

describe("images that a real Pi did not send in a paired run", () => {
  it.each([
    ["the baseline", ["baseline"]],
    ["the candidate", ["candidate"]],
    ["both arms", ["baseline", "candidate"]],
  ] as const)(
    "counts them for %s and does not change the comparison",
    async (_name, opening) => {
      const arms: readonly string[] = opening
      const setup = await project(2, ({ arm }) => (arms.includes(arm) ? ["small"] : []))
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      const attempts = runnerObservations(result).length / 2
      const counts = {
        attempts_with_images: attempts,
        attempts_with_not_sent: attempts,
        images: attempts,
        not_sent: attempts,
        resized: 0,
      }
      expect(view.image_delivery).toEqual(Object.fromEntries(arms.map((arm) => [arm, counts])))
      const wrong = (arm: string) => (arms.includes(arm) ? attempts : 0)
      const failures = { baseline: wrong("baseline"), candidate: wrong("candidate") }
      expect(view.unplanned_image_failures).toEqual({ status: "counted", ...failures })
      const said = (arm: string) =>
        `${arm} ${arms.includes(arm) ? `${attempts} in ${attempts} runner attempts` : "none recorded"}`
      for (const shown of [view.markdown ?? "", text, gate])
        expect(shown).toContain(
          `Images not sent to the model: ${said("baseline")}, ${said("candidate")}.`,
        )
      expect(imageTraces(JSON.stringify(view) + text + gate)).toEqual([])
      // Every answer is wrong, so there is no difference to report.
      expect(view).toMatchObject({ observed_change: "unchanged" })
      const { image_delivery, unplanned_image_failures, classification } = view
      const fields = { image_delivery, unplanned_image_failures, classification }
      await expectReadableRun(setup.root, view.run_alias, fields)

      const output = join(setup.root, "..", `${setup.root.split("/").at(-1)}-paired`)
      cleanups.push(() => rm(output, { recursive: true, force: true }))
      await exportPairedRun({ projectRoot: setup.root, alias: view.run_alias, outputRoot: output })
      const exported = [...(await readFiles(output)).values()].join("")
      expect(exported).not.toMatch(/image_delivery|unplanned_image/u)
      expect(imageTraces(exported)).toEqual([])
    },
    TIMEOUT_MS,
  )

  it(
    "gives the self-improvement gate the wrong answers after an image, and not the other answers",
    async () => {
      const seen: string[] = []
      /** The place of the case, by the order of the first requests. */
      const placeOf = (request: FakeProviderRequest) => {
        const { case_id } = arithmeticTask(request)
        if (!seen.includes(case_id)) seen.push(case_id)
        return seen.indexOf(case_id)
      }
      const plan = {
        baseline: [
          { image: false, right: false },
          { image: true, right: false },
          { image: true, right: true },
        ],
        candidate: [
          { image: true, right: true },
          { image: true, right: false },
          { image: true, right: false },
        ],
      }
      const behavior = (request: FakeProviderRequest) => plan[request.arm][placeOf(request)]
      const setup = await imageProject({
        exploreCases: 3,
        opens: (request) => (behavior(request)?.image === true ? ["small"] : []),
        provider: {
          answer: (request) => {
            const { case_id, left, right } = arithmeticTask(request)
            const answer = left + right + (behavior(request)?.right === true ? 0 : 1)
            return JSON.stringify({
              schema: "goppi.synthetic_arithmetic_answer.v1",
              case_id,
              answer,
            })
          },
        },
        onCleanup: (run) => cleanups.push(run),
      })
      const result = await runPaired(setup)
      // What the provider received gives the expected numbers: an answer comes after the last image.
      const expected = { baseline: 0, candidate: 0 }
      for (const request of setup.provider.requests) {
        const { image, right } = behavior(request) ?? {}
        if (image === true && right === false && toolResultCount(request) === 1)
          expected[request.arm] += 1
      }
      expect(expected.baseline).toBeGreaterThan(0)
      expect(expected.candidate).toBe(2 * expected.baseline)

      const alias = result.reservation.alias
      const command = await runStoredCommand(setup.root, "gate", ["--run", alias])
      expect(command).toMatchObject({
        data: { unplanned_image_failures: { status: "counted", ...expected } },
      })
      expect(judgeImageAnswers(JSON.parse(JSON.stringify(command)))).toEqual({
        read: { status: "counted", ...expected },
        verdict: "rejected",
        reason_codes: ["unplanned_image_failure"],
      })
      const { view, text, gate } = await pairedReport(setup.root, result)
      for (const shown of [view.markdown ?? "", text, gate])
        expect(shown).toContain(
          `Tests that failed after the model opened an image: baseline ${expected.baseline}, candidate ${expected.candidate}.`,
        )
    },
    TIMEOUT_MS,
  )
})

/**
 * A model that does not get the image can say so, or give no answer. The verifier then scores nothing,
 * and the test is a failure of its arm. The gate cannot tell this from a failure of the harness.
 */
describe("tests that fail without a scored answer after a real Pi opened an image", () => {
  const rightAnswer = (request: FakeProviderRequest) => {
    const { case_id, left, right } = arithmeticTask(request)
    const schema = "goppi.synthetic_arithmetic_answer.v1"
    return JSON.stringify({ schema, case_id, answer: left + right })
  }
  const REFUSED = ["refusal", "refusal", "refusal", "refusal"] as const
  /** One case for each reason. The step limit ends an attempt that opens one image after another. */
  const EACH = ["refusal", "length_without_text", "steps", "refusal"] as const

  it.each([
    ["the baseline refuses each case", ["baseline"], REFUSED],
    ["the baseline has each reason", ["baseline"], EACH],
    ["the candidate has each reason", ["candidate"], EACH],
    ["both arms have each reason", ["baseline", "candidate"], EACH],
  ] as const)(
    "rejects the run when %s",
    async (_name, failing, reasons) => {
      const arms: readonly string[] = failing
      const seen: string[] = []
      const reasonOf = (request: FakeProviderRequest) => {
        const { case_id } = arithmeticTask(request)
        if (!seen.includes(case_id)) seen.push(case_id)
        return arms.includes(request.arm) ? reasons[seen.indexOf(case_id)] : undefined
      }
      const setup = await imageProject({
        exploreCases: 3,
        threePairsRule: true,
        opens: (request) => {
          const reason = reasonOf(request)
          if (reason === undefined) return []
          return reason === "steps" ? Array.from({ length: 9 }, () => "small" as const) : ["small"]
        },
        provider: {
          answer: rightAnswer,
          finish: (request) => {
            const reason = reasonOf(request)
            return reason === undefined || reason === "steps" ? "stop" : reason
          },
        },
        onCleanup: (run) => cleanups.push(run),
      })
      const result = await runPaired(setup)
      const attempts = (arm: string) =>
        runnerObservations(result).filter(({ variant }) => variant === arm).length
      const failed = (arm: string) => (arms.includes(arm) ? attempts(arm) : 0)
      const expected = { baseline: failed("baseline"), candidate: failed("candidate") }
      expect(Math.max(expected.baseline, expected.candidate)).toBeGreaterThanOrEqual(3)
      // No attempt has a scored wrong answer, so only the reasons of the failures can show them.
      const reports = JSON.stringify(result.cycle.stage_artifacts)
      expect(reports).toMatch(/"agent_answer":[1-9]/u)
      if (reasons === EACH) expect(reports).toMatch(/"agent_budget":[1-9]/u)

      const command = await runStoredCommand(setup.root, "gate", [
        "--run",
        result.reservation.alias,
      ])
      // Without the count, a baseline that fails in this way looks like an improvement.
      if (arms.length === 1 && arms[0] === "baseline")
        expect(command).toMatchObject({
          data: { classification: "improvement_observed", comparison_result: "better" },
        })
      expect(judgeImageAnswers(JSON.parse(JSON.stringify(command)))).toEqual({
        read: { status: "counted", ...expected },
        verdict: "rejected",
        reason_codes: ["unplanned_image_failure"],
      })
    },
    TIMEOUT_MS,
  )
})

/** The task that the harness gives to the model, from the text of the request. */
function arithmeticTask({ body }: FakeProviderRequest) {
  const text = JSON.stringify(body["messages"]).replaceAll("\\", "")
  const task = /\{"schema":"goppi\.synthetic_arithmetic_task\.v1"[^}]*\}/u.exec(text)?.[0]
  return JSON.parse(task ?? "{}") as { case_id: string; left: number; right: number }
}

/**
 * The run stops at its cost limit after two attempts of one image each: an attempt has two requests,
 * and a request costs 100 * 0.6 + 5 * 2.2 millionths of a dollar. The two answers are graded after
 * the stop, and the counts of their images stay in the records.
 */
describe("images that a real Pi did not send in a run that stopped early", () => {
  const TWO_ATTEMPTS_USD = 0.000_284
  const counts = {
    attempts_with_images: 2,
    attempts_with_not_sent: 2,
    images: 2,
    not_sent: 2,
    resized: 0,
  }

  it(
    "keeps the counts of a partial baseline",
    async () => {
      const setup = await project(4, () => ["small"], undefined, TWO_ATTEMPTS_USD)
      const { result, view, text } = await baseline(setup)
      expect(result).toMatchObject({
        status: "partial",
        stop: { cause: "rollout_budget" },
        fresh_runner_attempts_started: 2,
        observed_cases: 2,
        missing: 2,
        image_delivery: counts,
      })
      expect(view.result).toEqual(result)
      expect(text).toContain("Images not sent to the model: 2 in 2 runner attempts.")
      expect(text).toContain("The grades of sessions that finished before the stop are kept.")
      // An answer is stored before the grading and again with its verdict. Both have the count.
      const stored = [...(await readFiles(join(setup.root, ".goppi/observations"))).values()]
      const counted = stored.filter((file) => file.includes('"image_delivery"'))
      expect(counted).toHaveLength(4)
      expect(counted.filter((file) => file.includes('"verifier":{'))).toHaveLength(2)
    },
    TIMEOUT_MS,
  )

  it(
    "keeps the counts of a paired run whose stage stopped",
    async () => {
      const setup = await project(4, () => ["small"], undefined, TWO_ATTEMPTS_USD)
      const result = await runPaired(setup)
      const attempts = runnerObservations(result)
      expect(attempts).toHaveLength(2)
      expect(attempts.map(({ image_delivery }) => image_delivery)).toEqual(
        attempts.map(() => ({ images: 1, not_sent: 1, resized: 0 })),
      )
      const key = await loadLocalIntegrityKey(setup.root, { create: false })
      const alias = result.reservation.alias
      await expect(loadLocalRunResult(setup.root, alias, key)).resolves.toEqual(result)
      const { view, text } = await pairedReport(setup.root, result)
      const oneAttempt = {
        attempts_with_images: 1,
        attempts_with_not_sent: 1,
        images: 1,
        not_sent: 1,
        resized: 0,
      }
      expect(view.stopped_stage).toMatchObject({ cause: "rollout_budget" })
      expect(view.image_delivery).toEqual({ baseline: oneAttempt, candidate: oneAttempt })
      for (const shown of [view.markdown ?? "", text])
        expect(shown).toContain(
          "Images not sent to the model: baseline 1 in 1 runner attempt, candidate 1 in 1 runner attempt.",
        )

      // The commands can read the view, also with both the stopped stage and the images in it.
      const { stopped_stage, image_delivery, classification, quality_exit_code } = view
      const fields = { stopped_stage, image_delivery, classification, quality_exit_code }
      await expectReadableRun(setup.root, alias, fields)
      const plan = result.reservation.plan_digest
      const cycle = await runStoredCommand(setup.root, "cycle", [
        "--plan",
        plan,
        "--for-self-improvement-gate",
        "--run",
        alias,
      ])
      expect(cycle).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: { failure_code: "RUN_MEASURED_NOTHING", ...fields },
      })
    },
    TIMEOUT_MS,
  )
})

describe("images that an extension of the harness lets Pi send", () => {
  it(
    "counts only the images that the model did not get at any time",
    async () => {
      // Pi marks `late` as left out. The model changes before `wide`, and the next request has both.
      const setup = await project(
        2,
        byCase([["late", "wide"], ["small"]]),
        imageModelExtension(`  pi.on("tool_call", (event, ctx) => {
    if (event.input.path?.endsWith("${FILES.wide[0]}")) acceptImages(pi, ctx)
  })`),
      )
      const { result, text } = await baseline(setup)
      expect(sentImages(setup.provider.requests)).toHaveLength(2)
      expect(result).toMatchObject({ image_delivery: { images: 3, not_sent: 1 } })
      expect(text).toContain("Images not sent to the model: 1 in 1 runner attempt.")
    },
    TIMEOUT_MS,
  )

  it(
    "does not say that a version worked without the images it got",
    async () => {
      const setup = await project(
        1,
        () => ["small"],
        imageModelExtension(`  const task = readFileSync(new URL("../tools/task-runner.mjs", import.meta.url), "utf8")
  if (task.includes("const answer = task.left + task.right"))
    pi.on("session_start", (_event, ctx) => acceptImages(pi, ctx))`),
      )
      const result = await runPaired(setup)
      const { view, text } = await pairedReport(setup.root, result)
      const { requests } = setup.provider
      const attempts = runnerObservations(result).length / 2
      expect(sentImages(requests.filter(({ arm }) => arm === "baseline"))).toHaveLength(0)
      expect(sentImages(requests.filter(({ arm }) => arm === "candidate"))).toHaveLength(attempts)
      expect(view.image_delivery).toMatchObject({
        baseline: { images: attempts, not_sent: attempts },
        candidate: { images: attempts, not_sent: 0 },
      })
      expect(text).toContain(
        `Images not sent to the model: baseline ${attempts} in ${attempts} runner attempts, candidate none recorded.`,
      )
    },
    TIMEOUT_MS,
  )
})
