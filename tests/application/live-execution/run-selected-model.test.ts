import { createHmac } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { inspectBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadSelectedModelRecords } from "../../../src/application/live-execution/paired-trajectory-source.js"
import { loadLocalRunEvidenceContext } from "../../../src/application/live-execution/run-evidence.js"
import {
  baselineRunFailure,
  cycleRunFailure,
} from "../../../src/application/live-execution/run-failure.js"
import { projectRunSelectedModel } from "../../../src/application/live-execution/run-response-model.js"
import {
  calculateLocalRunResultAuthenticationTag,
  loadLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import {
  loadAuthenticatedLocalRunView,
  localRunView,
} from "../../../src/application/live-execution/run-view.js"
import { PairedRunExportError } from "../../../src/application/paired-run-export.js"
import { exportPairedRun } from "../../../src/application/paired-run-handoff.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import { exampleAnalysisPlan } from "../../measurement/analysis-plan-fixture.js"
import {
  correctExampleAnswer,
  hasToolResult,
  installProviderRedirect,
  PROVIDER_REDIRECT_EXTENSION,
  startFakeOpenAiProvider,
  toolResultCount,
} from "../../support/fake-openai-provider.js"
import { EXAMPLE_ENDPOINT, exampleDeclaredModel } from "../../support/provider-selection.js"
import { prepareBaseline, runPaired } from "./fake-provider-project.js"
import {
  createHeldInClosedPairedTrajectoryFixture,
  preparePairedTrajectoryCycleFixture,
} from "./paired-trajectory-fixture.js"

const FIXTURES = fileURLToPath(new URL("../../fixtures/", import.meta.url))
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1"
const PLAN = { provider: "openai_compatible", model: "example-model-1" }
const BIG = { provider: "openai_compatible", model: "bigger-model" }
const SMALL = { provider: "openai_compatible", model: "smaller-model" }
const PRICES = { input: 0.1, output: 0.5, cache_read: 0.1, cache_write: 0.1 }

/** Selects another model after `turn`, only in the candidate arm. */
const selectInCandidate = (
  turn: number,
  target: Readonly<{ provider?: string; model: string }> = { model: BIG.model },
) => `import { readFileSync } from "node:fs"
const tool = readFileSync(new URL("../tools/task-runner.mjs", import.meta.url), "utf8")
export default function (pi) {
  let turns = 0
  pi.on("turn_end", async (_event, context) => {
    turns += 1
    if (turns === ${turn} && tool.includes("const answer = task.left + task.right"))
      await pi.setModel({
        ...context.model,
        ${target.provider === undefined ? "" : `provider: ${JSON.stringify(target.provider)},`}
        id: ${JSON.stringify(target.model)},
        name: ${JSON.stringify(target.model)},
      })
  })
}
`

/** Selects another model immediately before the first turn, in every arm (or only candidate). */
const selectBeforeStart = (
  target: Readonly<{ provider?: string; model: string; baseUrl?: string }>,
  onlyCandidate = false,
) => `${onlyCandidate ? 'import { readFileSync } from "node:fs"\nconst tool = readFileSync(new URL("../tools/task-runner.mjs", import.meta.url), "utf8")\n' : ""}export default function (pi) {
  ${
    target.provider === undefined
      ? ""
      : `pi.registerProvider(${JSON.stringify(target.provider)}, {
    baseUrl: ${JSON.stringify(target.baseUrl ?? "")},
    api: "openai-completions",
    apiKey: "fake-other-provider-key",
    models: [{
      id: ${JSON.stringify(target.model)},
      name: ${JSON.stringify(target.model)},
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
  })`
  }
  pi.on("session_start", async (_event, context) => {
    ${onlyCandidate ? 'if (!tool.includes("const answer = task.left + task.right")) return' : ""}
    const next = ${
      target.provider === undefined
        ? `{ ...context.model, id: ${JSON.stringify(target.model)}, name: ${JSON.stringify(target.model)} }`
        : `context.modelRegistry.find(${JSON.stringify(target.provider)}, ${JSON.stringify(target.model)})`
    }
    if (next) await pi.setModel(next)
  })
}
`

/** Re-selects the exact plan provider and model, like tests/support/pi-loopback.ts. */
const reselectSameModel = () => `export default function (pi) {
  pi.on("session_start", async (_event, context) => {
    await pi.setModel({ ...context.model })
  })
}
`

const none = { attempts_without_answer: 0, other_models: [], other_models_complete: true }
let root: string
let changed: string
let legacyChanged: string

/** What a view reads for a stored run. */
async function read(
  projectRoot: string,
  alias: string,
  options: Pick<Parameters<typeof loadSelectedModelRecords>[0], "budget" | "deadline"> & {
    key?: Uint8Array
  } = {},
) {
  const key = await loadLocalIntegrityKey(projectRoot, { create: false })
  const result = await loadLocalRunResult(projectRoot, alias, key)
  const { plan } = await loadLocalRunEvidenceContext(projectRoot, result, {})
  const records = await loadSelectedModelRecords({ projectRoot, result, key, ...options })
  return { result, plan, records, selected: projectRunSelectedModel(result, plan.runner, records) }
}

/** Strips per-attempt `selected_model` from stored observations and re-seals, mimicking an older run. */
async function stripStoredSelectedModels(projectRoot: string, alias: string) {
  const key = await loadLocalIntegrityKey(projectRoot, { create: false })
  const result = await loadLocalRunResult(projectRoot, alias, key)
  const path = join(
    projectRoot,
    `.goppi/runs/${result.cycle.run_id.slice("sha256:".length)}/local-result.json`,
  )
  const { authentication_tag: _tag, ...payload } = result
  const observations = payload.observations.map((observation) => {
    if (observation.operation !== "runner") return observation
    const { selected_model: _selected, ...without } = observation
    return without
  })
  const updated = { ...payload, observations }
  const resealed = {
    ...updated,
    authentication_tag: calculateLocalRunResultAuthenticationTag(updated, key),
  }
  await writeFile(path, `${canonicalJson(resealed)}\n`, { mode: 0o600 })
}

/** The two trajectories of each arm. The file name does not say which arm it is. */
async function trajectories(projectRoot: string) {
  const entries = await readdir(join(projectRoot, ".goppi/runs"), {
    recursive: true,
    withFileTypes: true,
  })
  return Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.parentPath.endsWith("trajectory-v1"))
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        const text = await readFile(path, "utf8")
        return { path, text, unit: JSON.parse(text).capture.unit }
      }),
  )
}

/** The stored trajectory with a change, sealed again with the key of the project. */
function sealed(text: string, key: Uint8Array, change: (value: string) => string): string {
  const { content_digest: _, authentication_tag: _tag, ...stored } = JSON.parse(text)
  const payload = JSON.parse(change(JSON.stringify(stored)))
  const content_digest = calculateLengthPrefixedSha256([
    "goppi:paired-trajectory-capture:v1",
    canonicalJson(payload),
  ])
  const value = { ...payload, content_digest }
  const tag = createHmac("sha256", key)
    .update("goppi:paired-trajectory-capture-auth:v1\0")
    .update(canonicalJson(value))
  return JSON.stringify({ ...value, authentication_tag: `sha256:${tag.digest("hex")}` })
}

async function publishedRecords(name: string): Promise<string> {
  const target = join(root, name.replaceAll("/", "-"))
  const { files } = JSON.parse(await readFile(join(FIXTURES, name), "utf8"))
  for (const [path, text] of Object.entries(files as Record<string, string>)) {
    await mkdir(dirname(join(target, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(target, path), text, { mode: 0o600 })
  }
  return target
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-selected-model-")))
  changed = join(root, "changed")
  await mkdir(changed)
  // OpenRouter reports billed cost, so the run does not stop on model change and reaches held_in.
  await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: changed,
    alias: "run",
    smallest: true,
    runner: { endpoint: OPENROUTER_ENDPOINT, declared_model: undefined },
    answeredBy: (arm) => ({
      api: "openai-completions",
      costFromProvider: true,
      ...(arm === "candidate" ? BIG : PLAN),
    }),
  })
  legacyChanged = join(root, "legacy-changed")
  await cp(changed, legacyChanged, { recursive: true })
  await stripStoredSelectedModels(legacyChanged, "run")
}, 60_000)

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("the models that the harness selected, from stored attempts and legacy trajectories", () => {
  it("are counted for each arm, as answers and as messages", async () => {
    for (const dir of [changed, legacyChanged]) {
      const { selected } = await read(dir, "run")
      expect(selected).toEqual({
        backend: "native",
        requested: PLAN,
        status: "other_model",
        model_sets: "different",
        models_mixed: false,
        cost_can_be_wrong: "not_seen",
        baseline: { answers: 2, plan_model_answers: 2, unknown_answers: 0, ...none },
        candidate: {
          answers: 2,
          plan_model_answers: 0,
          unknown_answers: 0,
          attempts_without_answer: 0,
          other_models: [{ ...BIG, answers: 2, messages: 4 }],
          other_models_complete: true,
        },
      })
    }
    // With declared token prices on a non-OpenRouter endpoint, cost_can_be_wrong becomes "yes".
    const { result, plan, records } = await read(changed, "run")
    expect(
      projectRunSelectedModel(
        result,
        {
          ...plan.runner,
          endpoint: EXAMPLE_ENDPOINT,
          declared_model: exampleDeclaredModel({ prices: PRICES }),
        },
        records,
      )?.cost_can_be_wrong,
    ).toBe("yes")
  })

  it("are compared with the plan's name after the rule for stored names", async () => {
    const { result, plan, records } = await read(legacyChanged, "run")
    const runner = { ...plan.runner, model: "token-model" }
    const hidden = new Map(
      [...records].map(([key]) => [key, [{ ...PLAN, model: "redacted" }]] as const),
    )
    expect(projectRunSelectedModel(result, runner, hidden)).toMatchObject({
      requested: { model: "redacted" },
      status: "cannot_tell",
    })
  })

  it("hides an unsafe name even if a record has it", async () => {
    const { result, plan, records } = await read(legacyChanged, "run")
    const unsafe = new Map(
      [...records].map(([key]) => [key, [{ ...BIG, model: "token-model" }]] as const),
    )
    const selected = projectRunSelectedModel(result, plan.runner, unsafe)
    expect(selected?.candidate.other_models).toMatchObject([{ model: "redacted" }])
    expect(JSON.stringify(selected)).not.toContain("token-model")
    const provider = new Map(
      [...records].map(([key]) => [key, [{ ...BIG, provider: "token-provider" }]] as const),
    )
    const other = projectRunSelectedModel(result, plan.runner, provider)
    expect(other?.candidate.other_models).toMatchObject([{ provider: "redacted" }])
    expect(JSON.stringify(other)).not.toContain("token-provider")
  })

  it("are compared with zai for a plan of Goppi 0.0.3, which names no provider", async () => {
    const { result, plan, records } = await read(legacyChanged, "run")
    const { provider: _provider, ...runner } = plan.runner as Record<string, unknown>
    const as = (provider: string) =>
      new Map([...records].map(([key]) => [key, [{ ...PLAN, provider }]] as const))
    const old = runner as unknown as Parameters<typeof projectRunSelectedModel>[1]
    expect(projectRunSelectedModel(result, old, as("zai"))?.status).toBe("plan_model")
    expect(projectRunSelectedModel(result, old, as("openai"))?.status).toBe("other_model")
  })

  it.each(["baseline", "candidate"] as const)(
    "are unknown for an attempt that gave no answer, for example after a timeout (%s)",
    async (stoppedArm) => {
      const { result, plan, records } = await read(legacyChanged, "run")
      const observations = result.observations.map((observation) => {
        if (observation.operation !== "runner" || observation.variant !== stoppedArm)
          return observation
        const { usage: _usage, ...unanswered } = observation as typeof observation & {
          usage?: unknown
        }
        return unanswered
      })
      const stopped = { ...result, observations } as typeof result
      const selected = projectRunSelectedModel(stopped, plan.runner, records)
      const otherArm = stoppedArm === "baseline" ? "candidate" : "baseline"
      expect(selected?.[stoppedArm]).toMatchObject({ answers: 0, attempts_without_answer: 2 })
      expect(selected?.[otherArm]).toMatchObject({ answers: 2, attempts_without_answer: 0 })
      // Only the candidate selected another model, so nothing is certain without its answers.
      expect(selected?.status).toBe(stoppedArm === "candidate" ? "cannot_tell" : "other_model")
    },
  )

  it("are not there for a runner that is not Pi", async () => {
    const { result, records } = await read(changed, "run")
    const claude = { profile: "claude_code_2_1_341_native", model: "m" }
    expect(projectRunSelectedModel(result, claude, records)).toBeUndefined()
  })
})

describe("a legacy trajectory that cannot be read", () => {
  const unknownRun = {
    status: "cannot_tell",
    cost_can_be_wrong: "not_seen",
    baseline: { answers: 2, plan_model_answers: 0, unknown_answers: 2 },
    candidate: { answers: 2, plan_model_answers: 0, unknown_answers: 2, other_models: [] },
  }

  it.each([
    ["the read budget is used up", { budget: { remainingBytes: 10 } }],
    ["the time is over", { deadline: 0 }],
    ["the key is another one", { key: new Uint8Array(32) }],
  ])("leaves the answers unknown when %s", async (_, options) => {
    expect((await read(legacyChanged, "run", options)).selected).toMatchObject(unknownRun)
  })

  it("leaves the answers unknown when the admission is not the one of the reservation", async () => {
    const { result } = await read(legacyChanged, "run")
    const key = await loadLocalIntegrityKey(legacyChanged, { create: false })
    const reservation = { ...result.reservation, alias: "another" }
    const records = await loadSelectedModelRecords({
      projectRoot: legacyChanged,
      result: { ...result, reservation } as typeof result,
      key,
    })
    expect(records.size).toBe(0)
  })

  it("leaves only its own answers unknown when it is missing, changed or in a wrong place", async () => {
    const stored = await trajectories(legacyChanged)
    const candidate = stored.find(({ unit }) => unit.arm === "candidate")
    const baseline = stored.find(({ unit }) => unit.arm === "baseline")
    if (candidate === undefined || baseline === undefined) throw new Error("no trajectory")
    const oneUnknown = {
      status: "other_model",
      baseline: { answers: 2, plan_model_answers: 2, unknown_answers: 0 },
      candidate: { answers: 2, unknown_answers: 1, other_models: [{ ...BIG, answers: 1 }] },
    }
    const key = await loadLocalIntegrityKey(legacyChanged, { create: false })
    const reseal = (change: (value: string) => string) => sealed(candidate.text, key, change)
    try {
      // The seal of this test is the real one, so only the change below makes the difference.
      await writeFile(candidate.path, reseal(String), { mode: 0o600 })
      expect((await read(legacyChanged, "run")).selected).toMatchObject({
        candidate: { answers: 2, unknown_answers: 0, other_models: [{ ...BIG, answers: 2 }] },
      })
      await rm(candidate.path)
      expect((await read(legacyChanged, "run")).selected).toMatchObject(oneUnknown)
      for (const text of [
        candidate.text.replaceAll("bigger-model", "smaller-model"),
        baseline.text,
        "{",
        // One message without a model name, and a trajectory of another admission.
        reseal((value) => value.replace("llm.model_name", "llm.other")),
        reseal((value) =>
          value.replace(
            /"admission_digest":"[^"]+"/u,
            `"admission_digest":"sha256:${"0".repeat(64)}"`,
          ),
        ),
      ]) {
        await writeFile(candidate.path, text, { mode: 0o600 })
        expect((await read(legacyChanged, "run")).selected).toMatchObject(oneUnknown)
      }
    } finally {
      await writeFile(candidate.path, candidate.text, { mode: 0o600 })
    }
  })
})

/** The view of a stored run, and the text that a command shows for it. */
async function shown(
  projectRoot: string,
  alias: string,
  action: "gate" | "report",
  options: Parameters<typeof loadAuthenticatedLocalRunView>[3] = {},
) {
  const { view } = await loadAuthenticatedLocalRunView(projectRoot, alias, action, options)
  if (view.schema !== "goppi.local_run_view.v6") throw new Error("expected gate view")
  const text = renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: action,
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: view,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
  return { view, text, lines: text.split("\n").filter((line) => line.includes("Selected models")) }
}

describe("the view of a run in which the harness selected another model", () => {
  it.each(["gate", "report"] as const)("has the field and its lines (%s)", async (action) => {
    const { view, lines } = await shown(changed, "run", action)
    expect(view.selected_model).toEqual((await read(changed, "run")).selected)
    // This run closed in held-in and shows no comparison, so no line speaks of one.
    expect(view.observed_change).toBe("incomplete")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(
      "for the candidate: `openai_compatible/bigger-model` (2 of 2 answers)",
    )
  })

  it("does not fail when the read budget ends before the last legacy trajectory", async () => {
    const readBudget = { remainingBytes: 64 * 1024 * 1024 }
    const full = await shown(legacyChanged, "run", "gate", { readBudget })
    const { selected_model: complete, ...rest } = full.view
    expect(complete?.status).toBe("other_model")
    const used = 64 * 1024 * 1024 - readBudget.remainingBytes
    const short = await shown(legacyChanged, "run", "gate", {
      readBudget: { remainingBytes: used - 1 },
    })
    const { selected_model: cut, ...same } = short.view
    expect(same).toEqual(rest)
    expect(Number(cut?.baseline.unknown_answers) + Number(cut?.candidate.unknown_answers)).toBe(1)
  })

  it("claims nothing on a legacy run when the stored bytes were not checked with the key", async () => {
    const { result } = await read(legacyChanged, "run")
    const view = await localRunView(legacyChanged, result, "gate")
    expect(view.selected_model).toMatchObject({ status: "cannot_tell" })
  })
})

describe.each(["chat_completions", "responses"] as const)(
  "price-declared stop in real Pi with %s",
  (api) => {
    it("stops immediately when an extension selects another model and records the detected model", async () => {
      const project = join(root, `real-stop-${api}`)
      await mkdir(project)
      const provider = await startFakeOpenAiProvider({
        usage: () => ({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }),
        answer: correctExampleAnswer,
        finish: (request) => (hasToolResult(request) ? "stop" : "tool_calls"),
      })
      try {
        const extension = "harness/middleware/select-model.mjs"
        const fixture = await preparePairedTrajectoryCycleFixture(project, {
          prepareHarness: async () => {
            await installProviderRedirect(project, {
              endpoint: EXAMPLE_ENDPOINT,
              baseUrl: provider.baseUrl,
            })
            await writeFile(join(project, extension), selectInCandidate(1))
          },
          exploreCases: 2,
          confirmCases: 1,
          repeats: 1,
          attemptTimeoutMs: 120_000,
          rolloutCostUsd: 1,
          runner: {
            endpoint: EXAMPLE_ENDPOINT,
            declared_model: exampleDeclaredModel({ api, prices: PRICES }),
            pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION, extension] },
          },
        })
        await enrollProjectDataIdentity(project)
        const result = await runPaired({ root: project, provider, fixture, costCapUsd: 1 })
        expect(result.cycle.status).toBe("stopped")
        const failure = cycleRunFailure(result)
        expect(failure).toMatchObject({
          failure_code: "SELECTED_MODEL_CHANGED",
        })
        expect(failure?.message).toContain("openai_compatible/bigger-model")
        // Baseline ran 2 cases * 2 turns = 4 requests; candidate stopped after 1st case's 2nd turn (1 big-model request).
        const candidateBig = provider.requests.filter(
          (request) => request.arm === "candidate" && request.body["model"] === BIG.model,
        )
        expect(candidateBig).toHaveLength(1)
        const { view, lines } = await shown(project, "fake-provider-paired", "report")
        expect(view.stopped_stage).toMatchObject({
          stage: "same_batch",
          reason: "partial",
          cause: "selected_model_changed",
        })
        expect(view.selected_model).toMatchObject({
          status: "other_model",
          cost_can_be_wrong: "yes",
          candidate: {
            answers: 1,
            other_models: [{ ...BIG, answers: 1, messages: 1 }],
          },
        })
        expect(lines[0]).toContain("`openai_compatible/bigger-model`")
        expect(lines[1]).toContain("Selected models and cost:")
      } finally {
        await provider.close()
      }
    }, 240_000)
  },
)

describe("price-declared stop edge cases and arm_schedule", () => {
  it.each([
    ["cheaper model", { model: SMALL.model }, PLAN.model, "openai_compatible/smaller-model", false],
    [
      "provider-only mismatch",
      { provider: "other_provider", model: PLAN.model },
      PLAN.model,
      "other_provider/example-model-1",
      false,
    ],
    [
      "redacted switched model name",
      { model: "token-switched-model" },
      PLAN.model,
      "a model that Goppi does not show",
      false,
    ],
    [
      "native v2 arm_schedule plan",
      { model: BIG.model },
      PLAN.model,
      "openai_compatible/bigger-model",
      true,
    ],
  ] as const)(
    "stops on %s without starting later cases",
    async (label, target, planModel, expectedText, armSchedule) => {
      const slug = label.replaceAll(/[^a-z0-9]+/giu, "-")
      const project = join(root, `stop-edge-${slug}`)
      await mkdir(project)
      const provider = await startFakeOpenAiProvider({
        usage: () => ({ prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }),
        answer: correctExampleAnswer,
        finish: () => "stop",
      })
      try {
        const extension = "harness/middleware/select-edge.mjs"
        const fixture = await preparePairedTrajectoryCycleFixture(project, {
          prepareHarness: async () => {
            await installProviderRedirect(project, {
              endpoint: EXAMPLE_ENDPOINT,
              baseUrl: provider.baseUrl,
            })
            await writeFile(
              join(project, extension),
              selectBeforeStart({ ...target, baseUrl: EXAMPLE_ENDPOINT }, true),
            )
          },
          exploreCases: 2,
          confirmCases: 1,
          repeats: 1,
          armSchedule,
          attemptTimeoutMs: 120_000,
          rolloutCostUsd: 1,
          runner: {
            endpoint: EXAMPLE_ENDPOINT,
            model: planModel,
            declared_model: exampleDeclaredModel({ prices: PRICES }),
            pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION, extension] },
          },
        })
        await enrollProjectDataIdentity(project)
        const result = await runPaired({ root: project, provider, fixture, costCapUsd: 1 })
        expect(result.cycle.status).toBe("stopped")
        expect(cycleRunFailure(result)?.failure_code).toBe("SELECTED_MODEL_CHANGED")
        const candidateRequests = provider.requests.filter((request) => request.arm === "candidate")
        expect(candidateRequests).toHaveLength(1)
        const { view, text } = await shown(project, "fake-provider-paired", "report")
        expect(view.stopped_stage?.cause).toBe("selected_model_changed")
        expect(view.selected_model?.status).toBe("other_model")
        expect(text).toContain(expectedText)
        if (target.model.includes("token")) {
          expect(text).not.toContain("token-switched-model")
          expect(JSON.stringify(view)).not.toContain("token-switched-model")
        }
      } finally {
        await provider.close()
      }
    },
    240_000,
  )

  it("allows re-selecting the exact plan model without stopping or export warnings", async () => {
    const project = join(root, "same-model-reselect")
    await mkdir(project)
    const provider = await startFakeOpenAiProvider({
      usage: () => ({ prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }),
      answer: correctExampleAnswer,
      finish: () => "stop",
    })
    try {
      const extension = "harness/middleware/reselect-same.mjs"
      const fixture = await preparePairedTrajectoryCycleFixture(project, {
        prepareHarness: async () => {
          await installProviderRedirect(project, {
            endpoint: EXAMPLE_ENDPOINT,
            baseUrl: provider.baseUrl,
          })
          await writeFile(join(project, extension), reselectSameModel())
        },
        exploreCases: 2,
        confirmCases: 1,
        repeats: 1,
        attemptTimeoutMs: 120_000,
        rolloutCostUsd: 1,
        runner: {
          endpoint: EXAMPLE_ENDPOINT,
          declared_model: exampleDeclaredModel({ prices: PRICES }),
          pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION, extension] },
        },
      })
      await enrollProjectDataIdentity(project)
      const result = await runPaired({ root: project, provider, fixture, costCapUsd: 1 })
      expect(cycleRunFailure(result)).toBeUndefined()
      expect(provider.requests).toHaveLength(8)
      const { view, lines } = await shown(project, "fake-provider-paired", "report")
      expect(view.selected_model).toMatchObject({
        status: "plan_model",
        cost_can_be_wrong: "not_seen",
      })
      expect(lines).toEqual([])
      const exported = await exportPairedRun({
        projectRoot: project,
        alias: "fake-provider-paired",
        outputRoot: join(root, "export-same-model"),
      })
      expect(exported.selected_model?.status).toBe("plan_model")
    } finally {
      await provider.close()
    }
  }, 240_000)
})

describe("OpenRouter exception, step limit, and eosa export policy", () => {
  it("does not stop OpenRouter runs when a model changes, keeps per-attempt models on step limit, and refuses export when both arms change", async () => {
    const project = join(root, "openrouter-both-arms")
    await mkdir(project)
    let toolCalls: ReadonlyMap<string, number> = new Map()
    const provider = await startFakeOpenAiProvider({
      usage: () => ({
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        cost: 0.001,
        is_byok: false,
      }),
      answer: correctExampleAnswer,
      finish: (request) => {
        const caseId = /synthetic-arithmetic-\d{3}/u.exec(JSON.stringify(request.body))?.[0] ?? ""
        const calls = request.arm === "candidate" ? (toolCalls.get(caseId) ?? 0) : 0
        return toolResultCount(request) < calls ? "tool_calls" : "stop"
      },
    })
    try {
      const extension = "harness/middleware/openrouter-both.mjs"
      const fixture = await preparePairedTrajectoryCycleFixture(project, {
        prepareHarness: async () => {
          await installProviderRedirect(project, {
            endpoint: OPENROUTER_ENDPOINT,
            baseUrl: provider.baseUrl,
          })
          await writeFile(join(project, extension), selectBeforeStart({ model: BIG.model }, false))
        },
        exploreCases: 2,
        confirmCases: 1,
        repeats: 1,
        analysisPlan: (() => {
          const base = exampleAnalysisPlan()
          const selection = base["selection_input"] as Record<string, unknown>
          const counts = selection["counts"] as Record<string, unknown>
          const robustness = base["robustness_options"] as readonly Readonly<
            Record<string, unknown>
          >[]
          return {
            ...base,
            selection_input: {
              ...selection,
              counts: { ...counts, planned_cases: 2, complete_cases: 2, runs: 1 },
            },
            robustness_options: robustness.filter((opt) => opt["option_id"] !== "repeat-mean"),
          }
        })(),
        caseMaxSteps: 4,
        stdoutBytes: 1_000_000,
        attemptTimeoutMs: 120_000,
        rolloutCostUsd: 1,
        runner: {
          endpoint: OPENROUTER_ENDPOINT,
          declared_model: undefined,
          pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION, extension] },
        },
      })
      const authored = JSON.parse(
        await readFile(
          join(project, ".goppi/examples/local/better/evalset-authoring.json"),
          "utf8",
        ),
      )
      const explore = authored.cases
        .map((item: { case_id: string }) => item.case_id)
        .filter((id: string) => assignSplit(id, authored.split_policy) === "explore")
      toolCalls = new Map([[explore[1], 20]])
      await enrollProjectDataIdentity(project)
      const result = await runPaired({ root: project, provider, fixture, costCapUsd: 1 })
      expect(cycleRunFailure(result)).toBeUndefined()
      expect(provider.requests.every((request) => request.body["model"] === BIG.model)).toBe(true)

      const { view } = await shown(project, "fake-provider-paired", "report")
      // Even though explore[1] hit caseMaxSteps, per-attempt recording still identifies bigger-model.
      expect(view.selected_model).toMatchObject({
        status: "other_model",
        model_sets: "equal",
        models_mixed: false,
        cost_can_be_wrong: "not_seen",
      })

      // Export must be refused across v1, v2, and v3 even though both arms used the same other model.
      for (const format of ["v1", "v2", "v3"] as const) {
        const outputRoot = join(root, `export-both-${format}`)
        const saltRoot = join(root, `salt-both-${format}`)
        const err = await exportPairedRun(
          format === "v1"
            ? { projectRoot: project, alias: "fake-provider-paired", outputRoot }
            : {
                projectRoot: project,
                alias: "fake-provider-paired",
                outputRoot,
                exchangeFormat: format,
                assignmentSaltOutput: saltRoot,
              },
        ).catch((cause: unknown) => cause)
        expect(err).toBeInstanceOf(PairedRunExportError)
        expect((err as PairedRunExportError).code).toBe("PAIRED_EXPORT_SELECTED_MODEL_CHANGED")
        // Neither output nor salt directory should be created.
        await expect(readdir(outputRoot)).rejects.toThrow()
        await expect(readdir(saltRoot)).rejects.toThrow()
      }
    } finally {
      await provider.close()
    }
  }, 240_000)

  it("refuses export on one-arm and mixed model changes, and allows legacy cannot_tell records with a warning", async () => {
    const refused = await exportPairedRun({
      projectRoot: changed,
      alias: "run",
      outputRoot: join(root, "export-changed-refused"),
    }).catch((cause: unknown) => cause)
    expect(refused).toBeInstanceOf(PairedRunExportError)
    expect((refused as PairedRunExportError).code).toBe("PAIRED_EXPORT_SELECTED_MODEL_CHANGED")

    // A measurement_policy.v2 record without per-attempt selected_model whose baseline trajectory
    // was not retained (status: cannot_tell, as in a 0.0.6 v2 run) -> allow with warning.
    const legacyV2 = join(root, "legacy-v2-cannot-tell")
    await mkdir(legacyV2)
    await createHeldInClosedPairedTrajectoryFixture({
      projectRoot: legacyV2,
      alias: "stored-v2",
      smallest: true,
      answeredBy: () => ({ api: "openai-completions", ...PLAN }),
    })
    await stripStoredSelectedModels(legacyV2, "stored-v2")
    for (const entry of (await trajectories(legacyV2)).filter(
      ({ unit }) => unit.arm === "baseline",
    ))
      await rm(entry.path)
    const exported = await exportPairedRun({
      projectRoot: legacyV2,
      alias: "stored-v2",
      outputRoot: join(root, "export-legacy-v2"),
    })
    expect(exported.selected_model?.status).toBe("cannot_tell")
    const rendered = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "run",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: exported,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(rendered).toContain("Warning: Selected models: cannot tell for the baseline")
  })
})

describe("baseline discovery selected-model policy", () => {
  it("stops a price-declared Pi baseline on model change and keeps OpenRouter running", async () => {
    for (const mode of ["price_declared", "openrouter"] as const) {
      const project = join(root, `baseline-${mode}`)
      await mkdir(project)
      const provider = await startFakeOpenAiProvider({
        usage: () => ({
          prompt_tokens: 50,
          completion_tokens: 10,
          total_tokens: 60,
          ...(mode === "openrouter" ? { cost: 0.001, is_byok: false } : {}),
        }),
        answer: correctExampleAnswer,
        finish: () => "stop",
      })
      try {
        const endpoint = mode === "openrouter" ? OPENROUTER_ENDPOINT : EXAMPLE_ENDPOINT
        const extension = "harness/middleware/baseline-select.mjs"
        const fixture = await preparePairedTrajectoryCycleFixture(project, {
          prepareHarness: async () => {
            await installProviderRedirect(project, { endpoint, baseUrl: provider.baseUrl })
            await writeFile(
              join(project, extension),
              selectBeforeStart({ model: BIG.model }, false),
            )
          },
          exploreCases: 2,
          confirmCases: 1,
          repeats: 1,
          attemptTimeoutMs: 120_000,
          rolloutCostUsd: 1,
          runner: {
            endpoint,
            declared_model:
              mode === "openrouter" ? undefined : exampleDeclaredModel({ prices: PRICES }),
            pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION, extension] },
          },
        })
        const { execute } = await prepareBaseline({
          root: project,
          provider,
          fixture,
          costCapUsd: 1,
        })
        const result = await execute()
        if (mode === "price_declared") {
          expect(result.status).toBe("partial")
          expect(result.stop?.cause).toBe("selected_model_changed")
          expect(baselineRunFailure(result)).toMatchObject({
            failure_code: "SELECTED_MODEL_CHANGED",
          })
          expect(provider.requests).toHaveLength(1)
          const inspected = await inspectBaselineDiscovery({
            projectRoot: project,
            alias: "fake-provider",
          })
          expect(inspected.result).toMatchObject({
            schema: "goppi.baseline_discovery_result.v2",
            selected_model: {
              status: "other_model",
              cost_can_be_wrong: "yes",
              other_models: [{ ...BIG, answers: 1, messages: 1 }],
            },
          })
        } else {
          expect(result.status).toBe("complete")
          expect(baselineRunFailure(result)).toBeUndefined()
          expect(provider.requests).toHaveLength(2)
          const inspected = await inspectBaselineDiscovery({
            projectRoot: project,
            alias: "fake-provider",
          })
          expect(inspected.result).toMatchObject({
            schema: "goppi.baseline_discovery_result.v2",
            selected_model: {
              status: "other_model",
              cost_can_be_wrong: "not_seen",
              other_models: [{ ...BIG, answers: 2, messages: 2 }],
            },
          })
        }
      } finally {
        await provider.close()
      }
    }
  }, 240_000)
})

describe("the stored runs of published versions", () => {
  // Published 0.0.3 and 0.0.5 paired runs sealed removed fixed-order local_native_cycle_plan.v1
  // (and removed measurement_policy.v1).
  it.each([
    "provider-error-records/goppi-0.0.3.json",
    "provider-error-records/goppi-0.0.5.json",
    "stdout-limit-records/goppi-0.0.5.json",
  ] as const)("refuses %s with VERSION_NOT_READ", async (name) => {
    await expect(read(await publishedRecords(name), "stored-paired")).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_native_cycle_plan.v1",
      remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    })
  })
})
