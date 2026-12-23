import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { exampleAnalysisPlan } from "../../measurement/analysis-plan-fixture.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { createPiBaseline } from "../baseline-discovery-fixture.js"
import { createHeldInClosedPairedTrajectoryFixture } from "./paired-trajectory-fixture.js"

const API = "openai-completions"
const A = "served-model-a"
const B = "served-model-b"
const PAIRS = 5
const LINE = "Response model names:"
const NOTE = "Note: the exported files do not have the response model names."
let root: string
/** The names differ: only the candidate has another name. */
let different: string
/** Each arm has the same two other names, but not in the same share: 4 to 1 against 1 to 4. */
let mixed: string
/** Each arm has one answer with another name and one without. */
let partlyNamed: string
/** The only name of each arm is one that Goppi does not store. */
let hidden: string
/** An API of Pi that does not report another name. */
let unchecked: string
let baseline: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-response-model-")))
  const paired = async (
    name: string,
    answeredBy: (
      arm: "baseline" | "candidate",
      call: number,
    ) => Readonly<{ api: string; responseModel?: string }>,
    size: Readonly<{ smallest: true } | { exploreCasesOnce: number }> = { smallest: true },
  ) => {
    const projectRoot = join(root, name)
    await mkdir(projectRoot)
    await createHeldInClosedPairedTrajectoryFixture({
      projectRoot,
      alias: "names",
      ...size,
      // The v3 format needs a sealed analysis plan, and that plan needs two repeats.
      ...("smallest" in size ? { analysisPlan: exampleAnalysisPlan() } : {}),
      answeredBy,
    })
    return projectRoot
  }
  ;[different, mixed, partlyNamed, hidden, unchecked, baseline] = await Promise.all([
    paired("different", (arm) => ({
      api: API,
      ...(arm === "candidate" ? { responseModel: A } : {}),
    })),
    paired(
      "mixed",
      (arm, call) => ({
        api: API,
        responseModel: (arm === "baseline") === call < PAIRS - 1 ? A : B,
      }),
      { exploreCasesOnce: PAIRS },
    ),
    paired("partly-named", (_, call) => ({
      api: API,
      ...(call % 2 === 0 ? { responseModel: A } : {}),
    })),
    paired("hidden", () => ({ api: API, responseModel: "a name with spaces" })),
    paired("unchecked", () => ({ api: "openai-responses", responseModel: A })),
    createPiBaseline("names", [{ responseModel: A }, {}], exampleDeclaredModel()).then(
      ({ fixture }) => fixture.root,
    ),
  ])
}, 120_000)

afterAll(async () => {
  await Promise.all([root, baseline].map((path) => rm(path, { recursive: true, force: true })))
})

const service = createApplicationCommandService({
  executeLiveCommand: async () => ({
    status: "setup_incomplete",
    code: "ISOLATED_EXECUTION_UNAVAILABLE",
    exit_code: 2,
  }),
  executeLocalCommand: createLocalCommandPort({
    resolveCredential: async () => {
      throw new Error("a stored record needs no credential")
    },
  }),
})

async function goppi(
  cwd: string,
  command: ApplicationCommandRequest["command"],
  ...args: string[]
) {
  const outcome = await service({
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.versions.node, platform: process.platform },
  })
  return {
    exit: outcome.exit_code,
    data: outcome.data as Record<string, unknown>,
    text: renderApplicationCommand(outcome),
  }
}

describe("the model names of a paired run", () => {
  it("are in the record of each runner attempt and of no other process", async () => {
    const key = await loadLocalIntegrityKey(different, { create: false })
    const { observations } = await loadLocalRunResult(different, "names", key)
    const runners = observations.filter(({ operation }) => operation === "runner")
    expect(runners.length).toBeGreaterThan(0)
    for (const { variant, response_model } of runners)
      expect(response_model).toEqual({
        completed_messages: 2,
        other_name_messages: variant === "candidate" ? 2 : 0,
        other_name_count: variant === "candidate" ? 1 : 0,
        other_names: variant === "candidate" ? [A] : [],
      })
    for (const observation of observations)
      if (observation.operation !== "runner")
        expect(observation).not.toHaveProperty("response_model")
  })

  it.each(["report", "gate", "run show"])("are on the screen of goppi %s", async (command) => {
    const args = command === "run show" ? ["show"] : []
    const name = command === "run show" ? "run" : (command as "report" | "gate")
    const { data, text } = await goppi(different, name, ...args, "--run", "names")
    const view = (data["view"] ?? data) as Record<string, unknown>
    expect(view["response_model"]).toMatchObject({
      requested: "example-model-1",
      name_sets: "different",
      names_mixed: false,
      baseline: { answers_checked: 2, no_other_name_answers: 2, other_names: [] },
      candidate: { answers_checked: 2, other_names: [{ name: A, answers: 2 }] },
    })
    expect(text).toContain(`${LINE} different.`)
  })

  it("are not in a run whose API does not report them", async () => {
    const { data, text } = await goppi(unchecked, "report", "--run", "names")
    expect(data).not.toHaveProperty("response_model")
    expect(text).not.toContain(LINE)
    expect(text).not.toContain(A)
  })
})

describe("the export of a paired run", () => {
  it.each(["v1", "v2", "v3"])(
    "in %s is refused for different names and writes nothing",
    async (format) => {
      const output = join(root, `refused-${format}`)
      const salt = `${output}-salt`
      const { exit, data, text } = await goppi(
        different,
        "run",
        "export-paired",
        "--run",
        "names",
        "--output",
        output,
        "--exchange-format",
        format,
        ...(format === "v1" ? [] : ["--assignment-salt-output", salt]),
      )
      expect(exit).toBe(3)
      expect(data).toMatchObject({
        storage_code: "PAIRED_EXPORT_RESPONSE_MODELS_DIFFER",
        response_model: { name_sets: "different" },
        remediation: expect.stringContaining("goppi report --run names --human"),
      })
      expect(text).toContain("refused (PAIRED_EXPORT_RESPONSE_MODELS_DIFFER, exit 3)")
      expect(text).toContain("The exported files have no field for this fact")
      await expect(access(output)).rejects.toThrow()
      await expect(access(salt)).rejects.toThrow()
    },
  )

  // The arms had the same set of names, but most pairs compared two different names.
  it.each(["v1", "v2"])(
    "in %s is refused for the same two names in another share and writes nothing",
    async (format) => {
      const output = join(root, `mixed-${format}`)
      const salt = `${output}-salt`
      const { exit, data, text } = await goppi(
        mixed,
        "run",
        "export-paired",
        "--run",
        "names",
        "--output",
        output,
        "--exchange-format",
        format,
        ...(format === "v1" ? [] : ["--assignment-salt-output", salt]),
      )
      expect(exit).toBe(3)
      expect(data).toMatchObject({
        storage_code: "PAIRED_EXPORT_RESPONSE_MODELS_DIFFER",
        response_model: {
          name_sets: "equal",
          names_mixed: true,
          baseline: {
            other_names: [
              { name: A, answers: 4 },
              { name: B, answers: 1 },
            ],
          },
          candidate: {
            other_names: [
              { name: A, answers: 1 },
              { name: B, answers: 4 },
            ],
          },
        },
      })
      expect(text).toContain("The provider reported more than one model name in this run.")
      await expect(access(output)).rejects.toThrow()
      await expect(access(salt)).rejects.toThrow()
    },
  )

  it("is refused when each arm had one other name and answers without one", async () => {
    const output = join(root, "partly-named-export")
    const { exit, data } = await goppi(
      partlyNamed,
      "run",
      "export-paired",
      "--run",
      "names",
      "--output",
      output,
    )
    expect(exit).toBe(3)
    expect(data).toMatchObject({
      storage_code: "PAIRED_EXPORT_RESPONSE_MODELS_DIFFER",
      response_model: { name_sets: "equal", names_mixed: true },
    })
    await expect(access(output)).rejects.toThrow()
  })

  it.each(["v1", "v2"])(
    "in %s goes on when Goppi does not show the only name, and says so",
    async (format) => {
      const output = join(root, `hidden-${format}`)
      const { exit, data, text } = await goppi(
        hidden,
        "run",
        "export-paired",
        "--run",
        "names",
        "--output",
        output,
        "--exchange-format",
        format,
        ...(format === "v1" ? [] : ["--assignment-salt-output", `${output}-salt`]),
      )
      expect(exit).toBe(0)
      expect(data["response_model"]).toMatchObject({
        name_sets: "not_comparable",
        names_mixed: false,
      })
      expect(text).toContain(`${LINE} not comparable.`)
      expect(text).toContain(NOTE)
      expect(await filesWith(output, "a name with spaces")).toEqual([])
    },
  )

  it("is as before when the names were not checked", async () => {
    const { exit, data, text } = await goppi(
      unchecked,
      "run",
      "export-paired",
      "--run",
      "names",
      "--output",
      join(root, "unchecked-export"),
    )
    expect(exit).toBe(0)
    expect(data).not.toHaveProperty("response_model")
    expect(text).not.toContain(NOTE)
  })
})

describe("the model names of a baseline run", () => {
  const names = {
    requested: "example-model-1",
    answers_checked: 2,
    no_other_name_answers: 1,
    other_names: [{ name: A, answers: 1 }],
    other_names_complete: true,
  }

  it("are in the result and on the screen", async () => {
    const { data, text } = await goppi(baseline, "baseline", "inspect", "--run", "names")
    expect(data["result"]).toMatchObject({ response_model: names })
    expect(text).toContain(`${LINE} the provider reported \`${A}\` (1 of 2 answers)`)
  })

  it("cost no answer and no score when the provider sends a value that is no name", async () => {
    const values = ["\ud800", { name: A }, 7, [A]]
    const { fixture } = await createPiBaseline(
      "no-names",
      values.map((responseModel) => ({ responseModel })),
      exampleDeclaredModel(),
    )
    try {
      const { data } = await goppi(fixture.root, "baseline", "inspect", "--run", "no-names")
      expect(data["result"]).toMatchObject({
        status: "complete",
        observed_cases: values.length,
        missing: 0,
        response_model: {
          answers_checked: values.length,
          no_other_name_answers: 0,
          other_names: [{ name: "redacted", answers: values.length }],
        },
      })
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  }, 60_000)

  it("do not stop the export, which says that its files do not have them", async () => {
    const output = join(root, "baseline-export")
    const { exit, data, text } = await goppi(
      baseline,
      "run",
      "export-baseline",
      "--run",
      "names",
      "--output",
      output,
    )
    expect(exit).toBe(0)
    expect(data["response_model"]).toEqual(names)
    expect(text).toContain(NOTE)
    expect(await filesWith(output, A)).toEqual([])
  })
})

async function filesWith(directory: string, text: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((e) => join(e.parentPath, e.name))
  expect(files.length).toBeGreaterThan(0)
  const contents = await Promise.all(files.map((path) => readFile(path, "utf8")))
  return files.filter((_, index) => contents[index]?.includes(text))
}
