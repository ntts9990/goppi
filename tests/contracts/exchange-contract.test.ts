import { createHash } from "node:crypto"
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

import { exportBaselineDiscoveryV2 } from "../../src/application/baseline-discovery/export-v2.js"
import {
  EVALSET_AUTHORING_EXCHANGE_MEMBER_SCHEMAS,
  exportEvalsetAuthoring,
} from "../../src/application/evalset-authoring-exchange.js"
import {
  createArmSchedule,
  pairedSessionOrder,
} from "../../src/application/live-execution/arm-schedule.js"
import type { PairedRunSource } from "../../src/application/live-execution/paired-run-projection.js"
import { buildOperatorAnswerExchangeArtifacts } from "../../src/application/offline-assessment/exchange-profile.js"
import {
  gradeExternalPaired,
  sealExternalPaired,
  submitExternalPaired,
} from "../../src/application/offline-assessment/external-paired.js"
import {
  exportExternalPairedExchange,
  verifyExternalPairedExchange,
} from "../../src/application/offline-assessment/external-run/exchange.js"
import {
  attachExternal,
  declareExternal,
  gradeExternal,
  reserveExternal,
  reviewExternal,
} from "../../src/application/offline-assessment/external-run/service.js"
import {
  PAIRED_PLANNED_STAGES,
  pairedExchangeSchemaBytesV2,
  pairedExchangeSchemaBytesV4,
  pairedOuterManifest,
} from "../../src/application/paired-run-exchange.js"
import { projectPairedRunV4 } from "../../src/application/paired-run-export.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { prepareTrajectoryExchangeV2 } from "../../src/application/paired-trajectory-exchange.js"
import {
  calculatePairedTrajectoryRosterDigest,
  PairedTrajectoryResolvedUnitSchema,
} from "../../src/binding/paired-trajectory.js"
import {
  calculateCommonPaired,
  ExternalPairedInputSchema,
} from "../../src/measurement/common-paired.js"
import { PACKAGE_VERSION } from "../../src/package-info.js"
import {
  createDeterministicBaseline,
  createPiBaseline,
} from "../application/baseline-discovery-fixture.js"
import {
  equalityVerifier,
  externalSpec,
  IMPORT_ALIAS,
  reviewDeclaration,
  writePrivateJson,
} from "../application/external-run/fixture.js"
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
  "external-paired-exchange.v1",
  "operator-answer-exchange.v1",
  "paired-binary-common-input.v2",
  "paired-run-exchange.v1",
  "paired-run-exchange.v2/not-sent",
  "paired-run-exchange.v4",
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
      const expected = await readJson(verifier.result)
      const actual =
        expected.content_digest === "<CONTENT_DIGEST>" ? verifierTemplate(result, input) : result
      expect(actual).toEqual(expected)
    },
  )

  it("verifies every recorded paired v4 exchange", async () => {
    for (const example of contractFormat(contract, "paired-run-exchange.v4").examples) {
      const input = await copyPrivateExchange(
        join(fixturesRoot, example.path),
        join(await temporary(), `v4-${example.name}`),
      )
      expect(await verifyPairedRunExchange({ inputRoot: input }), example.name).toMatchObject({
        format: "v4",
        status: "valid",
      })
    }
  })

  it("parses every recorded paired common input v2 example", async () => {
    for (const example of contractFormat(contract, "paired-binary-common-input.v2").examples) {
      const document = await readJson(`${example.path}/common-input.json`)
      expect(ExternalPairedInputSchema.parse(document).schema, example.name).toBe(
        "goppi_eosa.paired_binary_common_input.v2",
      )
    }
  })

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
    for (const example of commonExamples("paired-binary-common")) {
      const fixture = await readJson(example.path)
      expect(calculateCommonPaired(fixture.input, fixture.policy), example.name).toEqual(
        fixture.expected,
      )
    }
  })

  it("calculates the recorded report from the recorded paired exchange", async () => {
    for (const example of commonExamples("paired-binary-common-report")) {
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

  it("matches the single v4 schema supplied by eosa", async () => {
    const schema = await readFile(join(fixturesRoot, "conformance/paired-exchange-v4/schema.json"))
    expect(pairedExchangeSchemaBytesV4()).toEqual(schema)
    expect(
      await readFile(
        join(fixturesRoot, "exchange-contract/schemas/goppi.paired_run_exchange.v4.schema.json"),
      ),
    ).toEqual(schema)
    expect(
      await readFile(
        join(
          fixturesRoot,
          "exchange-contract/schemas/goppi.paired_run_exchange.manifest.v2.schema.json",
        ),
      ),
    ).toEqual(
      await readFile(join(fixturesRoot, "conformance/paired-exchange-v4/manifest.schema.json")),
    )
  })

  it("verifies exported v4, external paired and common input v2 outputs", async () => {
    expect(
      await verifyPairedRunExchange({ inputRoot: outputs["paired-run-exchange.v4"] as string }),
    ).toMatchObject({ format: "v4", status: "valid" })
    expect(
      await verifyExternalPairedExchange(outputs["external-paired-exchange.v1"] as string),
    ).toMatchObject({ verified: true, row_count: 4 })
    const commonInput = JSON.parse(
      await readFile(
        join(outputs["paired-binary-common-input.v2"] as string, "common-input.json"),
        "utf8",
      ),
    )
    expect(ExternalPairedInputSchema.parse(commonInput).schema).toBe(
      "goppi_eosa.paired_binary_common_input.v2",
    )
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

/** The examples of v1 and of v3, which has two or more reasons. */
function commonExamples(name: string): ContractExample[] {
  return ["v1", "v3"].flatMap((version) => contractFormat(contract, `${name}.${version}`).examples)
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
    exportPairedV4Format(output),
    exportBaselineAndAuthoring(output),
    exportCostUnknownBaseline(output),
    exportOperatorAnswer(output),
    exportExternalPairedFormat(output),
    exportCommonInputV2Format(output),
  ])
  return Object.assign({}, ...exports)
}

async function exportPairedV4Format(output: string) {
  const digest = (id: string) => `sha256:${createHash("sha256").update(id).digest("hex")}`
  const build = {
    package_name: "goppi",
    package_version: PACKAGE_VERSION,
    build_digest: null,
    build_digest_unavailable_reason: "source_checkout",
  } as const
  const runId = digest("exchange-contract-v4-run")
  const verifier = { verifier_id: "synthetic-verifier-v1", verifier_digest: digest("verifier") }
  const cases = (prefix: string) => Array.from({ length: 30 }, (_, i) => prefix + i)
  const stageCases = { same_batch: cases("a"), held_in: cases("a"), held_out: cases("b") }
  const assignments = [...stageCases.held_in, ...stageCases.held_out].map((case_id) => ({
    case_id,
    split: case_id.startsWith("a") ? "explore" : "confirm",
  }))
  const arm_schedule = createArmSchedule({ seed: digest("order"), repeats: 1, stageCases })
  const plan = {
    schema: "goppi.local_native_cycle_plan.v2",
    content_digest: digest("plan"),
    proposal: digest("proposal"),
    repeats: 1,
    arm_schedule,
    runner: {
      profile: "deterministic_node_conformance",
      profile_identity_digest: digest("runner"),
      executable: { content_digest: digest("executable") },
    },
    verifier: {
      profile_identity_digest: digest("grader"),
      executable: { content_digest: digest("verify") },
      protocol: "json_stdio_v2",
    },
    measurement_policy: {
      schema: "goppi.measurement_policy.v3",
      one_means: "pass",
      error_per_direction: "0.05",
      improvement_threshold: "0.05",
      missing_outcomes: "count_against_candidate",
      question: "non_regression",
      margin: "0.2",
    },
    gate_policy: {
      content_digest: digest("gate"),
      required_claims: { same_batch: [], held_in: [], held_out: [] },
    },
    independence_declared: true,
  }
  const observations = arm_schedule.stages
    .flatMap(({ stage, case_ids, repeats }) =>
      pairedSessionOrder(case_ids, repeats[0]?.first_arms ?? []).map(({ caseId, arm }) => ({
        stage,
        case_id: caseId,
        variant: arm,
        operation: "runner",
        repeat_index: 0,
      })),
    )
    .map((item, i) => ({
      ...item,
      receipt: { observed_started_at: new Date(i * 1000).toISOString() },
    }))
  const units: ReturnType<typeof PairedTrajectoryResolvedUnitSchema.parse>[] = []
  const stages = PAIRED_PLANNED_STAGES.map((stage) => {
    const ids = stageCases[stage]
    const stageInputDigest = digest(stage)
    const bundle = (arm: "baseline" | "candidate") => {
      const content_digest = digest(`${stage}0${arm}`)
      const trace_digest = digest(content_digest)
      const unit = {
        cycle_run_id: runId,
        stage_run_id: runId,
        stage,
        stage_input_digest: stageInputDigest,
        repeat_index: 0,
        repeat_run_id: runId,
        arm,
      }
      const { stage_input_digest: _input, ...key } = unit
      units.push(
        PairedTrajectoryResolvedUnitSchema.parse({
          schema: "goppi.paired_trajectory_resolved_unit.v1",
          unit,
          context: null,
          capture_profile: null,
          bundle_digest: content_digest,
          source_availability: "unsupported",
          unavailable_reason: "profile_not_supported",
          capture_completeness: "incomplete",
          roster_count: ids.length,
          roster_digest: calculatePairedTrajectoryRosterDigest(ids),
          cases: ids.map((case_id) => ({
            row_key: { ...key, case_id, split: stage === "held_out" ? "confirm" : "explore" },
            evidence_digest: content_digest,
            trace_digest,
            verifier,
            verifier_observation: null,
            spans: [],
          })),
        }),
      )
      return {
        content_digest,
        trace_digest,
        assignment_digest: digest("assignment"),
        evalset_digest: digest("evalset"),
        split_policy_digest: digest("split"),
        outcomes: ids.map((case_id) => ({
          case_id,
          config_hash: digest("config"),
          verifier,
          outcome: { kind: "binary" as const, value: true },
        })),
      }
    }
    return {
      executionStatus: "evaluated" as const,
      localAttestation: { schema: "goppi.stored_artifact_attestation.v2", producer_build: build },
      artifact: {
        stage,
        run_id: runId,
        stage_input_digest: stageInputDigest,
        content_digest: digest(`${stage}artifact`),
        status: "evaluated",
        execution_attestation: { content_digest: digest(`${stage}execution`) },
        measurement_reference: { receipt_digest: digest(`${stage}receipt`) },
        decision: {
          content_digest: digest(`${stage}decision`),
          classification: stage === "held_out" ? "indeterminate" : "screened",
        },
        evidence: { hard_failures: [] },
      },
      facts: {
        stage,
        stageRunId: runId,
        stageInputDigest,
        plannedCaseIds: ids,
        repeats: [
          {
            repeatIndex: 0,
            repeatRunId: runId,
            proof: "v1_primary_only",
            baseline: bundle("baseline"),
            candidate: bundle("candidate"),
          },
        ],
      },
    }
  })
  const source = {
    plan,
    stages,
    approved: {
      receipt: {},
      evalset: {
        classification: "synthetic_fixture",
        content_digest: digest("evalset"),
        cases: assignments.map(({ case_id }) => ({ case_id, verifier })),
      },
      partition: {
        assignments,
        assignment_digest: digest("assignment"),
        split_policy_digest: digest("split"),
      },
    },
    config: { content_digest: digest("config") },
    result: {
      observations,
      cycle: { run_id: runId, status: "stopped" },
      authentication_tag: digest("tag"),
      reservation: {
        execution_identity_digest: digest("execution"),
        baseline_snapshot_digest: digest("base"),
        candidate_snapshot_digest: digest("candidate"),
      },
    },
  } as unknown as PairedRunSource
  const paired = projectPairedRunV4(source, Buffer.alloc(32), build)
  const companion = prepareTrajectoryExchangeV2(paired, units, paired.plainAssignmentDigest)
  const outer = pairedOuterManifest(paired.bytes, companion.bytes)
  const target = join(output, "paired-v4")
  await mkdir(join(target, "paired"), { recursive: true, mode: 0o700 })
  await mkdir(join(target, "trajectory"), { recursive: true, mode: 0o700 })
  for (const [name, bytes] of Object.entries(paired.bytes))
    await writeFile(join(target, "paired", name), bytes, { mode: 0o600 })
  for (const [name, bytes] of Object.entries(companion.bytes))
    await writeFile(join(target, "trajectory", name), bytes, { mode: 0o600 })
  await writeFile(join(target, "manifest.json"), outer.bytes, { mode: 0o600 })
  return { "paired-run-exchange.v4": target }
}

async function exportExternalPairedFormat(output: string) {
  const root = await temporary()
  await writePrivateJson(join(root, "spec.json"), externalSpec())
  const declared = await declareExternal(root, "spec.json")
  await writePrivateJson(join(root, "review.json"), reviewDeclaration(declared.spec_digest))
  await reviewExternal(root, IMPORT_ALIAS, "review.json")
  for (const case_id of ["pipe-a", "pipe-b"])
    for (const arm of ["baseline", "candidate"] as const) {
      const slot = { case_id, arm, repeat: 0 }
      const reserved = await reserveExternal(root, IMPORT_ALIAS, slot)
      const path = join(root, `${case_id}-${arm}-0.json`)
      await writeFile(
        path,
        JSON.stringify({
          nonce: reserved.nonce,
          revision: arm === "baseline" ? "aaaaaaaa" : "bbbbbbbb",
          inspection_method: "visual",
          answer: arm === "candidate" ? case_id : "wrong",
        }),
        { mode: 0o600 },
      )
      await attachExternal(root, IMPORT_ALIAS, slot, `${case_id}-${arm}-0`, path)
    }
  await gradeExternal(root, IMPORT_ALIAS, false)
  const target = join(output, "external-paired-v1")
  await exportExternalPairedExchange(root, IMPORT_ALIAS, target)
  return { "external-paired-exchange.v1": target }
}

async function exportCommonInputV2Format(output: string) {
  const root = await temporary()
  const plan = {
    schema: "goppi.external_paired_plan.v1",
    id: "pair-a",
    baseline_commit: "a".repeat(40),
    candidate_commit: "b".repeat(40),
    repeats: 2,
    cases: ["one", "two"].map((case_id) => ({
      case_id,
      instruction: "Write the exact answer.",
      private_material: case_id,
      verifier_source: equalityVerifier,
      control_pass: case_id,
      control_fail: "wrong",
    })),
  }
  await writeFile(join(root, "plan.json"), JSON.stringify(plan), { mode: 0o600 })
  await sealExternalPaired(root, "plan.json")
  for (const caseId of ["one", "two"])
    for (const arm of ["baseline", "candidate"] as const) {
      const submission = join(root, `${caseId}-${arm}-0.json`)
      await writeFile(
        submission,
        JSON.stringify({
          schema: "goppi.external_paired_submission.v1",
          artifact_kind: "final_answer",
          answer: arm === "candidate" ? caseId : "wrong",
        }),
        { mode: 0o600 },
      )
      await submitExternalPaired({
        root,
        planId: "pair-a",
        caseId,
        arm,
        repeat: 0,
        inputPath: `${caseId}-${arm}-0.json`,
      })
    }
  await gradeExternalPaired(root, "pair-a")
  const target = join(output, "paired-binary-common-input-v2")
  await mkdir(target, { recursive: true, mode: 0o700 })
  await cp(
    join(root, ".goppi/external-paired/pair-a/common-input.json"),
    join(target, "common-input.json"),
  )
  return { "paired-binary-common-input.v2": target }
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
