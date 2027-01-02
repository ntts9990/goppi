import { afterEach, describe, expect, it, vi } from "vitest"

import {
  PI_DECLARED_MODEL_SCHEMA,
  type PiDeclaredModel,
  type PiRequestApi,
} from "../../../src/contracts/pi-declared-model.js"
import {
  type FakeProviderRequest,
  hasToolResult,
  toolResultCount,
} from "../../support/fake-openai-provider.js"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_MODEL,
  EXAMPLE_SECOND_MODEL,
  exampleDeclaredModel,
} from "../../support/provider-selection.js"
import {
  expectReadableRun,
  pairedReport,
  runnerObservations,
  runPaired,
} from "./fake-provider-project.js"
import {
  baseline,
  byCase,
  FILES,
  imageProject,
  imageTraces,
  NOT_SENT,
  readFiles,
  requestImages,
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
const APIS = ["chat_completions", "responses"] as const satisfies readonly PiRequestApi[]
const DECLARED = "Input types that the plan declares for the model: text, image"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function project(
  declaredModel: PiDeclaredModel,
  input: Omit<Parameters<typeof imageProject>[0], "declaredModel" | "onCleanup">,
) {
  return imageProject({ ...input, declaredModel, onCleanup: (run) => cleanups.push(run) })
}

const width = (png: Buffer) => png.readUInt32BE(16)

describe.each(APIS)("a plan that declares image input for %s", (api) => {
  const model = exampleDeclaredModel({ api, images: true })

  it(
    "sends each image that the agent opens, and counts the same number",
    async () => {
      const tokens = (request: FakeProviderRequest) => 100 + 1_000 * requestImages(request).length
      const setup = await project(model, {
        exploreCases: 2,
        opens: byCase([
          ["small", "wide", "late"],
          ["broken", "words", "small"],
        ]),
        provider: {
          usage: (_number, request) => ({
            prompt_tokens: tokens(request),
            completion_tokens: 5,
            total_tokens: tokens(request) + 5,
          }),
        },
      })
      const { result, view, text } = await baseline(setup)
      const { requests } = setup.provider
      const images = sentImages(requests)
      const [small, wide, late, again] = images
      expect(images).toHaveLength(4)
      expect([small, late, again]).toEqual([FILES.small[1], FILES.late[1], FILES.small[1]])
      expect(width(FILES.wide[1])).toBe(2_100)
      expect(width(wide ?? Buffer.alloc(20))).toBe(2_000)
      expect(result).toMatchObject({
        status: "complete",
        image_delivery: {
          attempts_with_images: 2,
          attempts_with_not_sent: 0,
          images: 4,
          not_sent: 0,
          resized: 1,
        },
      })
      expect(view).toMatchObject({ runner_reading: { input_types: ["text", "image"] } })
      expect(text).toContain(`${DECLARED}.\n`)
      expect(text).toContain("Images that Pi made smaller or compressed again: 1.\n")
      expect(text).not.toMatch(/not sent to the model|worked without/u)
      // The tokens of an image are part of the input tokens, so the declared price applies to them.
      const input = requests.reduce((sum, request) => sum + tokens(request), 0)
      expect("runner_reported_cost_usd" in result && result.runner_reported_cost_usd).toBeCloseTo(
        (input * 0.6 + requests.length * 5 * 2.2) / 1_000_000,
        10,
      )
      const stored = await readFiles(`${setup.root}/.goppi`)
      expect([...stored].filter(([, content]) => imageTraces(content).length > 0)).toEqual([])
      expect(imageTraces(JSON.stringify(view) + text)).toEqual([])
    },
    TIMEOUT_MS,
  )

  // Each image costs 0.1 US dollars, and a text request costs almost nothing.
  const imageUsage = (_number: number, request: FakeProviderRequest) => {
    const images = requestImages(request).length
    return {
      prompt_tokens: 1_000 + images * 1_000_000,
      completion_tokens: 10,
      total_tokens: 1_010 + images * 1_000_000,
      prompt_tokens_details: { cached_tokens: 400 },
    }
  }
  const prices = { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.1 }
  const expensive = exampleDeclaredModel({ api, images: true, prices })
  /** The cost, calculated from what the server sent and not from what Goppi recorded. */
  const costOf = (requests: readonly FakeProviderRequest[]) =>
    requests.reduce((sum, request) => {
      const { prompt_tokens, completion_tokens } = imageUsage(0, request)
      return sum + (prompt_tokens - 400) * 0.1 + 400 * 0.01 + completion_tokens * 0.5
    }, 0) / 1_000_000

  it.each([
    ["stops at the cost cap because of the images", ["small"], 0.15, 2],
    ["does not stop when the same cases have no image", ["words"], 0.15, 3],
    ["does not stop below the cap", ["small"], 0.35, 3],
  ] as const)(
    "%s",
    async (_name, files, costCapUsd, attempts) => {
      const setup = await project(expensive, {
        exploreCases: 3,
        opens: () => files,
        costCapUsd,
        provider: { usage: imageUsage },
      })
      const { result, text } = await baseline(setup)
      const { requests } = setup.provider
      expect(requests).toHaveLength(attempts * 2)
      const cost = costOf(requests)
      const stopped = attempts < 3
      expect(cost > costCapUsd).toBe(stopped)
      expect(result).toMatchObject({
        status: stopped ? "partial" : "complete",
        fresh_runner_attempts_started: attempts,
        cost_is_lower_bound: false,
        cost_source: "user_declared_token_prices",
        runner_reported_cost_usd: expect.closeTo(cost, 9),
      })
      expect(text.includes("Stop reason: budget.")).toBe(stopped)
    },
    TIMEOUT_MS,
  )

  it(
    "records the tokens of the images in a paired run, and stops it at the cost cap",
    async () => {
      const setup = await project(expensive, {
        exploreCases: 1,
        opens: ({ arm }) => (arm === "candidate" ? ["small", "late"] : []),
        costCapUsd: 0.25,
        provider: { usage: imageUsage },
      })
      const result = await runPaired(setup)
      const { requests } = setup.provider
      const usages = runnerObservations(result).flatMap(({ usage }) => usage ?? [])
      const sum = (field: string) =>
        usages.reduce((total, usage) => total + Number(Reflect.get(usage, field)), 0)
      const sent = requests.reduce(
        (total, request) => total + imageUsage(0, request).total_tokens,
        0,
      )
      expect(sum("total_tokens")).toBe(sent)
      expect(sum("output_tokens")).toBe(requests.length * 10)
      expect(sum("input_tokens")).toBe(sent - requests.length * 410)
      expect(sum("pi_reported_cost_usd")).toBeCloseTo(costOf(requests), 9)
      expect(costOf(requests)).toBeGreaterThan(0.25)
      // The first candidate attempt sends 1 and then 2 images, which passes the cap.
      expect(requests.filter(({ arm }) => arm === "candidate")).toHaveLength(3)
      const { view } = await pairedReport(setup.root, result)
      expect(view).toMatchObject({
        comparison_result: "not_available",
        hard_failures: ["budget_exceeded"],
      })
    },
    TIMEOUT_MS,
  )

  it(
    "names the stdout limit, and not a missing image, when an image is too large for it",
    async () => {
      const setup = await project(model, { exploreCases: 1, opens: () => ["small", "large"] })
      const { result, text } = await baseline(setup)
      expect(result).toMatchObject({ observed_false: 1, image_delivery: { not_sent: 0 } })
      expect(text).toContain("Stopped by the stdout limit: 1 attempt.")
      expect(text).not.toContain("Images not sent")
    },
    TIMEOUT_MS,
  )

  it.each([
    ["only the candidate opens an image", ["candidate"]],
    ["both versions open an image", ["baseline", "candidate"]],
  ] as const)(
    "sends the images of a paired run when %s",
    async (_name, opening) => {
      const arms: readonly string[] = opening
      const setup = await project(model, {
        exploreCases: 1,
        opens: ({ arm }) => (arms.includes(arm) ? ["small", "late"] : []),
      })
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      const attempts = runnerObservations(result).length / 2
      const recorded = runnerObservations(result).flatMap(({ usage }) => usage ?? [])
      expect(recorded).toHaveLength(attempts * 2)
      expect(recorded.reduce((sum, { total_tokens }) => sum + total_tokens, 0)).toBe(
        setup.provider.requests.length * 105,
      )
      for (const arm of ["baseline", "candidate"] as const) {
        const sent = sentImages(setup.provider.requests.filter((request) => request.arm === arm))
        const expected = arms.includes(arm) ? attempts * 2 : 0
        expect(sent).toHaveLength(expected)
        expect(view.image_delivery?.[arm]).toEqual(
          expected === 0
            ? undefined
            : {
                attempts_with_images: attempts,
                attempts_with_not_sent: 0,
                images: expected,
                not_sent: 0,
                resized: 0,
              },
        )
      }
      expect(view).toMatchObject({
        observed_change: "unchanged",
        input_types: ["text", "image"],
      })
      for (const shown of [view.markdown ?? "", text, gate]) {
        expect(shown).toContain(DECLARED)
        expect(shown).not.toContain("Images not sent")
      }
    },
    TIMEOUT_MS,
  )

  it(
    "names image input as a possible cause when the provider refuses the image",
    async () => {
      const refusal = "this-model-takes-no-image_url"
      const setup = await project(model, {
        exploreCases: 2,
        opens: byCase([["small"], []]),
        provider: {
          refuse: (request) =>
            requestImages(request).length > 0 ? { status: 400, text: refusal } : undefined,
        },
      })
      const { text } = await baseline(setup)
      expect(text).toContain("status code 400")
      expect(text).toContain("the model or the address accepts no images")
      expect(text).toContain("make a new plan without --input-types")
      expect(text).not.toContain("Images not sent")
      const stored = [...(await readFiles(`${setup.root}/.goppi`)).values()].join("")
      expect(stored + text).not.toContain(refusal)
    },
    TIMEOUT_MS,
  )

  it.each(["missing", "length"] as const)(
    "counts the images of an attempt whose answer ends with %s",
    async (finish) => {
      const setup = await project(model, {
        exploreCases: 1,
        opens: () => ["small"],
        provider: { finish: () => finish },
      })
      const { result, text } = await baseline(setup)
      const { requests } = setup.provider
      expect(requests.filter(hasToolResult).length).toBeGreaterThan(0)
      const attempts = requests.filter((request) => toolResultCount(request) === 0).length
      expect(sentImages(requests)).toHaveLength(attempts)
      expect(result).toMatchObject({ image_delivery: { images: attempts, not_sent: 0 } })
      expect(text).not.toContain("Images not sent")
    },
    TIMEOUT_MS,
  )

  it(
    "sends the request of a plan without the field when no image is opened",
    async () => {
      const bodies: string[][] = []
      for (const images of [false, true]) {
        const setup = await project(exampleDeclaredModel({ api, images }), {
          exploreCases: 1,
          opens: () => ["words"],
        })
        const { text } = await baseline(setup)
        expect(text.includes(DECLARED)).toBe(images)
        bodies.push(setup.provider.requests.map(({ body }) => neutral(body, setup.root)))
      }
      expect(bodies[0]).toHaveLength(2)
      expect(bodies[1]).toEqual(bodies[0])
    },
    TIMEOUT_MS,
  )
})

/** The directories and the session of a run are different each time. */
function neutral(body: Readonly<Record<string, unknown>>, root: string): string {
  return JSON.stringify(body)
    .replaceAll(root.split("/").at(-1) ?? root, "<root>")
    .replaceAll(/[0-9a-f]{16}\/w\b/gu, "<work>")
    .replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, "<session>")
}

describe("a plan that declares image input and an extension that selects a text model", () => {
  it.each(APIS)(
    "counts the image that the new model did not get for %s",
    async (api) => {
      const setup = await project(exampleDeclaredModel({ api, images: true }), {
        exploreCases: 1,
        opens: () => ["small"],
        extension: otherModelExtension("tool_call", ["text"]),
      })
      const { result, text } = await baseline(setup)
      expect(setup.provider.requests.map(({ body }) => body["model"])).toEqual([
        EXAMPLE_MODEL,
        EXAMPLE_SECOND_MODEL,
      ])
      expect(sentImages(setup.provider.requests)).toEqual([])
      expect(result).toMatchObject({ image_delivery: { images: 1, not_sent: 1 } })
      expect(text).toContain("Images not sent to the model: 1 in 1 runner attempt.")
      expect(text).toContain("To correct this, examine the extensions.")
    },
    TIMEOUT_MS,
  )
})

describe("an extension that selects a text model only while the agent opens an image", () => {
  it.each(APIS)(
    "does not count the images that the model of the plan got for %s",
    async (api) => {
      const setup = await project(exampleDeclaredModel({ api, images: true }), {
        exploreCases: 1,
        opens: () => ["small", "late"],
        extension: otherModelExtension("tool_call", ["text"], undefined, "tool_result"),
      })
      const { result, text } = await baseline(setup)
      const models = setup.provider.requests.map(({ body }) => body["model"])
      expect(models).toEqual([EXAMPLE_MODEL, EXAMPLE_MODEL, EXAMPLE_MODEL])
      expect(sentImages(setup.provider.requests)).toEqual([FILES.small[1], FILES.late[1]])
      expect(result).toMatchObject({ image_delivery: { images: 2, not_sent: 0 } })
      expect(text).not.toContain("Images not sent")
      expect(text).toContain("The run has images, and the plan has an extension of the harness.")
    },
    TIMEOUT_MS,
  )

  it(
    "counts them when the model of the plan accepts only text",
    async () => {
      const setup = await project(exampleDeclaredModel({ api: "chat_completions" }), {
        exploreCases: 1,
        opens: () => ["small", "late"],
        extension: otherModelExtension("tool_call", ["text"], undefined, "tool_result"),
      })
      const { result } = await baseline(setup)
      expect(sentImages(setup.provider.requests)).toEqual([])
      expect(result).toMatchObject({ image_delivery: { images: 2, not_sent: 2 } })
    },
    TIMEOUT_MS,
  )
})

describe("a plan that does not declare image input", () => {
  it(
    "counts the images of the Responses API as not sent",
    async () => {
      const setup = await project(exampleDeclaredModel({ api: "responses" }), {
        exploreCases: 2,
        opens: byCase([["small", "late"], []]),
      })
      const { result, view, text } = await baseline(setup)
      expect(sentImages(setup.provider.requests)).toEqual([])
      const bodies = setup.provider.requests.map(({ body }) => JSON.stringify(body))
      expect(bodies.join("")).toContain(NOT_SENT)
      expect(result).toMatchObject({
        image_delivery: { attempts_with_images: 1, images: 2, not_sent: 2 },
      })
      expect(text).toContain("Images not sent to the model: 2 in 1 runner attempt.")
      expect(text).toContain("make a new plan with --input-types text,image")
      expect(text).not.toContain(DECLARED)
      expect(JSON.stringify(view)).not.toContain("input_types")
    },
    TIMEOUT_MS,
  )

  it.each(APIS)(
    "does not count the images of another model from the start for %s",
    async (api) => {
      const setup = await project(exampleDeclaredModel({ api }), {
        exploreCases: 1,
        opens: () => [],
        extension: otherModelExtension("session_start", ["text", "image"], FILES.small[1]),
      })
      const { result, text } = await baseline(setup)
      const [request] = setup.provider.requests
      expect(request?.body["model"]).toBe(EXAMPLE_SECOND_MODEL)
      expect(sentImages(setup.provider.requests)).toEqual([FILES.small[1]])
      expect(result).toMatchObject({ image_delivery: { images: 1, not_sent: 0 } })
      expect(text).not.toContain("Images not sent")
    },
    TIMEOUT_MS,
  )
})

describe("a paired run with a sealed arm order, another model and images", () => {
  it.each([
    ["declares image input", true],
    ["does not declare image input", false],
  ] as const)(
    "shows all three when the plan %s",
    async (_name, images) => {
      // Uses OpenRouter (provider-reported billed cost) so the paired run completes when the
      // candidate switches models, letting the report show arm order, selected model, and images together.
      const setup = await imageProject({
        endpoint: "https://openrouter.ai/api/v1",
        ...(images
          ? {
              declaredModel: {
                schema: PI_DECLARED_MODEL_SCHEMA,
                input_types: ["text", "image"] as const,
              },
            }
          : {}),
        exploreCases: 2,
        opens: () => ["small"],
        provider: {
          usage: () => ({
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
            cost: 0.001,
            is_byok: false,
          }),
        },
        // Only the candidate selects a model that accepts only text.
        extension: otherModelExtension("tool_call", ["text"], undefined, undefined, "candidate"),
        onCleanup: (run) => cleanups.push(run),
      })
      const result = await runPaired(setup)
      const { view, text, gate } = await pairedReport(setup.root, result)
      const { requests } = setup.provider
      const attempts = runnerObservations(result).length / 2
      const counts = (arm: "baseline" | "candidate") => {
        const sent = sentImages(requests.filter((request) => request.arm === arm)).length
        return { images: attempts, not_sent: attempts - sent }
      }
      expect(counts("baseline").not_sent).toBe(images ? 0 : attempts)
      expect(counts("candidate").not_sent).toBe(attempts)
      const fields = {
        classification: view.classification,
        image_delivery: { baseline: counts("baseline"), candidate: counts("candidate") },
        image_counts_can_be_wrong: true,
        selected_model: { status: "other_model", model_sets: "different" },
        arm_order: {
          planned: "sealed_first_arm_per_case",
          observed: { pairs_in_planned_order: attempts, pairs_in_other_order: 0 },
        },
        ...(images ? { input_types: ["text", "image"] } : {}),
        // Each answer is wrong. Only the plan tells the two runs apart.
        unplanned_image_failures: images
          ? { status: "not_applicable" }
          : { status: "counted", baseline: attempts, candidate: attempts },
      }
      expect(view).toMatchObject(fields)
      await expectReadableRun(setup.root, view.run_alias, fields)
      const baselineText = images ? "none recorded" : `${attempts} in ${attempts} runner attempts`
      for (const shown of [view.markdown ?? "", text, gate]) {
        expect(shown).toContain(
          `Images not sent to the model: baseline ${baselineText}, candidate ${attempts} in ${attempts} runner attempts.`,
        )
        expect(shown).toContain("Selected models: not the model of the plan")
        expect(shown).toContain("Planned arm order: the two sessions of a case run one after the")
      }
    },
    TIMEOUT_MS,
  )
})

/**
 * Selects another model at `event`, and attaches `image` to the first request. At `back`, it selects
 * the model from before again. The candidate of the example has another task file.
 */
function otherModelExtension(
  event: "session_start" | "tool_call",
  input: readonly string[],
  image?: Buffer,
  back?: "tool_result",
  arm?: "candidate",
): string {
  return `import { readFileSync } from "node:fs"
export default function (pi) {
  const task = readFileSync(new URL("../tools/task-runner.mjs", import.meta.url), "utf8")
  if (${arm !== undefined} && !task.includes("const answer = task.left + task.right")) return
  let before
  if (${back !== undefined}) pi.on("${back}", () => pi.setModel(before))
  pi.on("${event}", async (_event, ctx) => {
    before = ctx.model
    const model = { ...ctx.model, id: "${EXAMPLE_SECOND_MODEL}", name: "other", input: ${JSON.stringify(input)} }
    pi.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      apiKey: "$${EXAMPLE_CREDENTIAL_ENV}",
      api: model.api,
      models: [model],
    })
    await pi.setModel(model)
  })
  const data = "${image?.toString("base64") ?? ""}"
  if (data !== "")
    pi.on("input", ({ text }) => ({
      action: "transform",
      text,
      images: [{ type: "image", data, mimeType: "image/png" }],
    }))
}
`
}
