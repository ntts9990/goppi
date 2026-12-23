import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

import { exportBaselineDiscoveryV2 } from "../../src/application/baseline-discovery/export-v2.js"
import {
  EVALSET_AUTHORING_EXCHANGE_MEMBER_SCHEMAS,
  exportEvalsetAuthoring,
} from "../../src/application/evalset-authoring-exchange.js"
import { buildOperatorAnswerExchangeArtifacts } from "../../src/application/offline-assessment/exchange-profile.js"
import { pairedExchangeSchemaBytesV2 } from "../../src/application/paired-run-exchange.js"
import { exportPairedRun } from "../../src/application/paired-run-handoff.js"
import { calculateCommonPaired } from "../../src/measurement/common-paired.js"
import {
  createDeterministicBaseline,
  createPiBaseline,
} from "../application/baseline-discovery-fixture.js"
import { createHeldInClosedPairedTrajectoryFixture } from "../application/live-execution/paired-trajectory-fixture.js"
import {
  type ContractExample,
  contractFormat,
  copyPrivateExchange,
  type ExchangeContract,
  fixturesRoot,
  readContract,
  runGoppi,
  schemaProblems,
  unknownMembers,
  verifierTemplate,
} from "./exchange-contract-support.js"

/** One export for each format. A name after the format is the example with the same schemas. */
const EXPORTS = [
  "baseline-case-exchange.v2",
  "baseline-case-exchange.v2/cost-unknown",
  "evalset-authoring-exchange.v1",
  "operator-answer-exchange.v1",
  "paired-run-exchange.v1",
  "paired-run-exchange.v2/not-sent",
] as const
const AUTHORING_SCHEMA = "exchange-contract/schemas/goppi.evalset_authoring_exchange.v1.schema.json"
const contract = await readContract()
const examples = contract.formats.flatMap((format) =>
  format.examples.map((example) => ({ format, example, id: `${format.id}/${example.name}` })),
)
const accepted = examples.filter(({ example }) => example.verdict === "accepted")
const refused = examples.filter(({ example }) => example.verdict === "refused")
const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

async function temporary(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-exchange-contract-")))
  roots.push(root)
  return root
}

async function readJson(path: string) {
  return JSON.parse(await readFile(join(fixturesRoot, path), "utf8"))
}

async function readRows(path: string) {
  const text = await readFile(join(fixturesRoot, path), "utf8")
  return text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
}

describe("examples", () => {
  it.each(accepted.filter(({ format }) => format.producer === "goppi"))(
    "$id matches its goppi schemas",
    async ({ format, example }) => {
      const target = join(fixturesRoot, example.path)
      expect(await schemaProblems(contract, format, target, example.schema_overrides)).toEqual([])
    },
  )

  it.each(accepted.filter(({ example }) => example.schema_overrides !== undefined))(
    "$id does not match the schemas of its format",
    async ({ format, example }) => {
      const problems = await schemaProblems(contract, format, join(fixturesRoot, example.path))
      // The document has a value that the base schema refuses, and `schema.json` has other bytes.
      expect(problems.filter((problem) => problem.endsWith(": schema bytes differ"))).toHaveLength(
        1,
      )
      expect(problems.length).toBeGreaterThan(1)
    },
  )

  it.each(accepted.filter(({ example }) => example.verifier !== undefined))(
    "$id gets the recorded verifier result",
    async ({ example }) => {
      const verifier = example.verifier as NonNullable<ContractExample["verifier"]>
      const input = await copyPrivateExchange(
        join(fixturesRoot, example.path),
        join(await temporary(), "exchange"),
      )
      const result = await runGoppi([...verifier.command, "--input", input])
      expect(verifierTemplate(result, input)).toEqual(await readJson(verifier.result))
    },
  )

  it.each(refused)("$id is refused", async ({ example }) => {
    const input = await copyPrivateExchange(
      join(fixturesRoot, example.path),
      join(await temporary(), "exchange"),
    )
    const result = await runGoppi(["evalset", "verify-authoring-exchange", "--input", input])
    expect(result.status).toBe("refused")
  })

  it.each(accepted.filter(({ example }) => example.facts !== undefined))(
    "$id contains the recorded facts",
    async ({ format, example }) => {
      expect(await exampleFacts(format.id, example.path)).toEqual(example.facts)
    },
  )

  it("calculates the recorded common statistics", async () => {
    for (const example of contractFormat(contract, "paired-binary-common.v1").examples) {
      const fixture = await readJson(example.path)
      expect(calculateCommonPaired(fixture.input, fixture.policy), example.name).toEqual(
        fixture.expected,
      )
    }
  })

  it("calculates the recorded report from the recorded paired exchange", async () => {
    for (const example of contractFormat(contract, "paired-binary-common-report.v1").examples) {
      const inputs = example.inputs as NonNullable<ContractExample["inputs"]>
      const exchange = await copyPrivateExchange(
        join(fixturesRoot, inputs.exchange),
        join(await temporary(), "exchange"),
      )
      const result = await runGoppi([
        "run",
        "statistics-paired",
        "--exchange",
        exchange,
        "--stage",
        inputs.stage,
        "--split",
        inputs.split,
        "--policy",
        join(fixturesRoot, inputs.policy),
      ])
      expect(result.data).toEqual(await readJson(example.path))
    }
  })
})

describe("exports from the current source", () => {
  let outputs: Readonly<Record<string, string>>

  beforeAll(async () => {
    outputs = await exportEveryFormat(await temporary())
  }, 120_000)

  it("covers every format that goppi writes to a directory", () => {
    expect([...new Set(Object.keys(outputs).map((key) => key.split("/")[0]))].sort()).toEqual(
      contract.formats
        .filter(({ producer }) => producer === "goppi")
        .map(({ id }) => id)
        .sort(),
    )
  })

  it.each(EXPORTS)("%s matches its goppi schemas", async (key) => {
    const [id = "", name] = key.split("/")
    const format = contractFormat(contract, id)
    const example = format.examples.find((item) => item.name === name)
    const output = outputs[key] as string
    expect(await unknownMembers(format, output)).toEqual([])
    expect(await schemaProblems(contract, format, output, example?.schema_overrides)).toEqual([])
  })

  it("has the schema bytes of the contract", async () => {
    for (const [variant, file] of [
      ["base", "goppi.paired_run_exchange.v2.schema.json"],
      ["extended", "goppi.paired_run_exchange.v2.extended.schema.json"],
    ] as const)
      expect(await readFile(join(fixturesRoot, "exchange-contract/schemas", file))).toEqual(
        pairedExchangeSchemaBytesV2(variant),
      )
  })

  it("writes the recorded operator answer bytes", async () => {
    const format = contractFormat(contract, "operator-answer-exchange.v1")
    const [example] = format.examples as [ContractExample]
    for (const member of Object.keys(format.members)) {
      const [actual, expected] = await Promise.all([
        readFile(join(outputs[format.id] as string, member), "utf8"),
        readFile(join(fixturesRoot, example.path, member), "utf8"),
      ])
      expect(actual, member).toBe(expected)
    }
  })

  it("reports a format change that the contract does not have", async () => {
    const format = contractFormat(contract, "baseline-case-exchange.v2")
    const changed = await copyPrivateExchange(
      outputs[format.id] as string,
      join(await temporary(), "changed"),
    )
    const manifest = JSON.parse(await readFile(join(changed, "manifest.json"), "utf8"))
    await writeFile(join(changed, "manifest.json"), JSON.stringify({ ...manifest, added: 1 }))
    await appendFile(join(changed, "schema.json"), " ")
    await rm(join(changed, "scope.json"))
    await writeFile(join(changed, "extra.json"), "{}\n")
    expect(await unknownMembers(format, changed)).toEqual(["extra.json"])
    expect(await schemaProblems(contract, format, changed)).toEqual([
      expect.stringContaining("manifest.json[0]"),
      "schema.json: schema bytes differ",
      "scope.json: missing",
    ])
  })
})

it("publishes the authoring member schemas from the source", async () => {
  // Run this file with `-u` to write the schema after an approved format change.
  await expect(authoringSchema()).toMatchFileSnapshot(join(fixturesRoot, AUTHORING_SCHEMA))
})

function authoringSchema(): string {
  const definitions = Object.fromEntries(
    Object.entries(EVALSET_AUTHORING_EXCHANGE_MEMBER_SCHEMAS).map(([member, schema]) => [
      member.slice(0, -".json".length),
      z.toJSONSchema(schema),
    ]),
  )
  const document = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "goppi evalset authoring exchange v1",
    $defs: definitions,
  }
  return `${JSON.stringify(document, null, 2)}\n`
}

async function exampleFacts(
  id: string,
  path: string,
): Promise<ExchangeContract["formats"][number]["examples"][number]["facts"]> {
  if (id === "baseline-case-exchange.v2") {
    const rows = await readRows(`${path}/rows.jsonl`)
    const count = (status: string) =>
      rows.filter((row) => row.outcome.primary_status === status).length
    const usage = (status: string) => rows.filter((row) => row.usage.status === status).length
    const { status, value, source } = (await readJson(`${path}/export.json`)).aggregate_cost
    return {
      planned: rows.length,
      observed_true: count("observed_true"),
      observed_false: count("observed_false"),
      missing: count("missing"),
      usage: {
        observed: usage("observed"),
        partial: usage("partial"),
        cost_unknown: usage("cost_unknown"),
        unknown: usage("unknown"),
        not_stored_per_case: usage("not_stored_per_case"),
      },
      cost_total: { status, value, source },
    }
  }
  if (id === "evalset-authoring-exchange.v1") {
    const manifest = await readJson(`${path}/manifest.json`)
    return {
      state: manifest.state,
      approval_recorded: manifest.approval_receipt_digest !== null,
      generation_recorded: manifest.generation_digest !== null,
    }
  }
  if (id === "operator-answer-exchange.v1") {
    const { items } = await readJson(`${path}/evidence-result.json`)
    const count = (availability: string) =>
      items.filter((item: { availability: string }) => item.availability === availability).length
    return {
      planned: items.length,
      observed: count("observed"),
      abstained: count("abstained"),
      missing: count("missing"),
      error: count("error"),
    }
  }
  return await pairedFacts(path)
}

async function pairedFacts(path: string) {
  const execution = await readJson(`${path}/paired/execution.json`)
  const rows = await readRows(`${path}/paired/rows.jsonl`)
  const trajectory = await readJson(`${path}/trajectory/trajectory.json`)
  const { total: _total, ...capture } = trajectory.availability_counts
  const declaration = execution.source.runner_declaration
  const outcomes = (stage: string, arm: string) => {
    const results = rows.filter((row) => row.stage === stage && row.arm === arm)
    const count = (status: string, value?: boolean) =>
      results.filter(
        ({ result }) =>
          result.status === status && (value === undefined || result.verifier_value === value),
      ).length
    return {
      observed_true: count("observed", true),
      observed_false: count("observed", false),
      endpoint_failure: count("endpoint_failure"),
      missing: count("missing"),
    }
  }
  return {
    row_count: rows.length,
    cycle_status: execution.source.cycle_status,
    capture_counts: capture,
    stages: execution.stages.map(
      ({ stage, execution_status }: { stage: string; execution_status: string }) => ({
        stage,
        execution_status,
        rows: rows.filter((row) => row.stage === stage).length,
        outcomes: {
          baseline: outcomes(stage, "baseline"),
          candidate: outcomes(stage, "candidate"),
        },
      }),
    ),
    ...(declaration === undefined
      ? {}
      : {
          thinking_level: {
            value: declaration.thinking_level,
            source: declaration.thinking_level_source,
          },
        }),
  }
}

/** Use the product exporters. Synthetic local runs supply the source records. */
async function exportEveryFormat(output: string): Promise<Record<string, string>> {
  const exports = await Promise.all([
    exportPairedFormats(output),
    exportBaselineAndAuthoring(output),
    exportCostUnknownBaseline(output),
    exportOperatorAnswer(output),
  ])
  return Object.assign({}, ...exports)
}

async function exportPairedFormats(output: string) {
  const source = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: await temporary(),
    smallest: true,
  })
  const [v1, v2] = [join(output, "paired-v1"), join(output, "paired-v2")]
  const run = { projectRoot: source.projectRoot, alias: source.alias }
  await exportPairedRun({ ...run, outputRoot: v1 })
  await exportPairedRun({
    ...run,
    outputRoot: v2,
    exchangeFormat: "v2",
    assignmentSaltOutput: join(output, "assignment-salt"),
  })
  return { "paired-run-exchange.v1": v1, "paired-run-exchange.v2/not-sent": v2 }
}

async function exportBaselineAndAuthoring(output: string) {
  const { fixture, alias } = await createDeterministicBaseline("exchange-contract", {
    exploreCases: 1,
  })
  roots.push(fixture.root)
  const baseline = join(output, "baseline")
  const authoring = join(output, "authoring")
  await exportBaselineDiscoveryV2({
    projectRoot: fixture.root,
    alias,
    outputRoot: baseline,
    generatedAt: "2026-10-11T12:00:00.000Z",
  })
  await exportEvalsetAuthoring({
    projectRoot: fixture.root,
    draftDigest: fixture.authored.draft.content_digest,
    outputRoot: authoring,
  })
  return { "baseline-case-exchange.v2": baseline, "evalset-authoring-exchange.v1": authoring }
}

async function exportCostUnknownBaseline(output: string) {
  const { fixture, alias } = await createPiBaseline("exchange-contract-cost-unknown", [{}])
  roots.push(fixture.root)
  const outputRoot = join(output, "cost-unknown")
  await exportBaselineDiscoveryV2({ projectRoot: fixture.root, alias, outputRoot })
  return { "baseline-case-exchange.v2/cost-unknown": outputRoot }
}

async function exportOperatorAnswer(output: string) {
  const id = "operator-answer-exchange.v1"
  const [example] = contractFormat(contract, id).examples as [ContractExample]
  const target = join(output, id)
  await mkdir(target)
  const artifacts = buildOperatorAnswerExchangeArtifacts(
    await readJson(`${example.path}/snapshot.input.json`),
    await readFile(join(fixturesRoot, example.path, "ume1-schema.json")),
  )
  for (const { name, bytes } of artifacts) await writeFile(join(target, name), bytes)
  return { [id]: target }
}
