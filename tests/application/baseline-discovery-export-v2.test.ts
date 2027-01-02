import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
// @ts-expect-error Standalone executable mapper intentionally has no declaration surface.
import * as eosaMapper from "../../experiments/product-baseline-exchange/eosa-mapper.mjs"
// @ts-expect-error Standalone executable consumer intentionally has no declaration surface.
import * as neutralConsumer from "../../experiments/product-baseline-exchange/neutral-consumer.mjs"
import { createBaselineInspectOutput } from "../../src/application/baseline-discovery/command-output.js"
import {
  BaselineCaseExchangeRowSchema,
  exportBaselineDiscovery,
  loadAuthenticatedBaselineExchangeSource,
} from "../../src/application/baseline-discovery/export.js"
import { classifyBaselineOutcome } from "../../src/application/baseline-discovery/export-row-projection.js"
import {
  BaselineCaseExchangeExportV2Schema,
  BaselineCaseExchangeManifestV2Schema,
  BaselineCaseExchangeRowV2Schema,
  exportBaselineDiscoveryV2,
} from "../../src/application/baseline-discovery/export-v2.js"
import { renderBaselineDiscovery } from "../../src/application/baseline-discovery/presentation.js"
import { BaselineCaseExchangeScopeSchema } from "../../src/application/baseline-discovery/scope.js"
import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { LocalDockerStageError } from "../../src/application/live-execution/stage.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import {
  baselineGrant,
  baselinePlan,
  createDeterministicBaseline,
} from "./baseline-discovery-fixture.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const roots = new Set<string>()
const eosa = resolve(import.meta.dirname, "../../../eosa")
const { interpretProductBaselineExchangeV2, readProductBaselineExchangeV2 } = neutralConsumer
const { mapProductBaselineExchangeToEosa } = eosaMapper

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("baseline case exchange v2", () => {
  it("preserves v1 and exports approved explore scope to two actual consumers", async () => {
    const source = await deterministicBaseline("exchange-v2")
    const v1 = await freshOutput("exchange-v1")
    const v2 = await freshOutput("exchange-v2")
    await exportBaselineDiscovery({
      projectRoot: source.fixture.root,
      alias: source.alias,
      outputRoot: v1,
      generatedAt: "2026-10-11T12:00:00.000Z",
    })
    await exportBaselineDiscoveryV2({
      projectRoot: source.fixture.root,
      alias: source.alias,
      outputRoot: v2,
      generatedAt: "2026-10-11T12:00:00.000Z",
    })
    const cliOutput = await freshOutput("exchange-current-cli")
    expect(
      await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args: ["export-baseline", "--run", source.alias, "--output", cliOutput],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: source.fixture.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      }),
    ).toMatchObject({
      status: "success",
      data: { manifest: { schema: "goppi.baseline_case_exchange.manifest.v2" } },
    })

    const v1Manifest = JSON.parse(await readFile(join(v1, "manifest.json"), "utf8"))
    expect(v1Manifest.schema).toBe("goppi.baseline_case_exchange.manifest.v1")
    expect(v1Manifest.files.map((item: { path: string }) => item.path)).toEqual([
      "export.json",
      "rows.jsonl",
      "schema.json",
    ])
    expect(await sha256File(join(v1, "schema.json"))).toBe(
      "sha256:ef4e913800bbe6f41fcebec34d1778d7cdc431727972ec3de86921b60fa3704c",
    )

    const manifest = BaselineCaseExchangeManifestV2Schema.parse(
      JSON.parse(await readFile(join(v2, "manifest.json"), "utf8")),
    )
    const exported = BaselineCaseExchangeExportV2Schema.parse(
      JSON.parse(await readFile(join(v2, "export.json"), "utf8")),
    )
    const scope = BaselineCaseExchangeScopeSchema.parse(
      JSON.parse(await readFile(join(v2, "scope.json"), "utf8")),
    )
    const rows = (await readFile(join(v2, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line)))
    expect(
      rows.every((row) => row.answer.included === false && row.answer.value === undefined),
    ).toBe(true)
    const v2Private = await freshOutput("exchange-v2-private-answers")
    await exportBaselineDiscoveryV2({
      projectRoot: source.fixture.root,
      alias: source.alias,
      outputRoot: v2Private,
      generatedAt: "2026-10-11T12:00:00.000Z",
      includeAnswers: true,
    })
    const privateRows = (await readFile(join(v2Private, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line)))
    expect(privateRows.some((row) => row.answer.availability === "included_private")).toBe(true)
    const v1FirstLine = (await readFile(join(v1, "rows.jsonl"), "utf8")).trimEnd().split("\n")[0]
    if (v1FirstLine === undefined) throw new Error("expected one v1 baseline row")
    const v1Row = BaselineCaseExchangeRowSchema.parse(JSON.parse(v1FirstLine))
    expect(manifest.files.map((item) => item.path)).toEqual([
      "export.json",
      "rows.jsonl",
      "schema.json",
      "scope.json",
    ])
    const deterministicSource = await loadAuthenticatedBaselineExchangeSource(
      source.fixture.root,
      source.alias,
    )
    const sourceOutcome = VerifierEvidenceBundleSchema.parse(
      deterministicSource.result.baseline_evidence,
    ).outcomes[0]
    if (sourceOutcome === undefined) throw new Error("expected one baseline outcome")
    for (const rawReasonLength of [248, 249]) {
      const outcome = classifyBaselineOutcome({
        ...sourceOutcome,
        outcome: { kind: "unknown", reason: "r".repeat(rawReasonLength) },
      })
      expect(outcome.reason.length).toBe(rawReasonLength + 8)
      expect(BaselineCaseExchangeRowSchema.safeParse({ ...v1Row, outcome }).success).toBe(true)
      expect(BaselineCaseExchangeRowV2Schema.safeParse({ ...rows[0], outcome }).success).toBe(
        rawReasonLength === 248,
      )
    }
    expect(exported.source.scope_content_digest).toBe(scope.content_digest)
    expect(exported.source.snapshot_material).toEqual({
      bind_schema: "goppi.native_harness_snapshot_bind.v1",
      source_digest: deterministicSource.preparation.harness.reference.source_digest,
      graph_digest: null,
      materialization_binding_digest: null,
      data_identity_digest: null,
    })
    expect(
      BaselineCaseExchangeExportV2Schema.safeParse({
        ...exported,
        source: {
          ...exported.source,
          result_schema: "goppi.baseline_discovery_result.v2",
        },
      }).success,
    ).toBe(false)
    expect(scope.selection.case_ids).toEqual(source.fixture.approved.partition.explore_case_ids)
    expect(rows.map((row) => row.case_id)).toEqual(scope.selection.case_ids)
    expect(rows.every((row) => row.runner.profile === "deterministic_node_conformance")).toBe(true)
    const scopeText = await readFile(join(v2, "scope.json"), "utf8")
    for (const confirmId of source.fixture.approved.partition.confirm_case_ids)
      expect(scopeText).not.toContain(confirmId)
    expect(scopeText).not.toMatch(/"instruction"|"reference"|"private_truth"|"reviewer_id"/u)

    const neutralExchange = await readProductBaselineExchangeV2(v2)
    const neutral = interpretProductBaselineExchangeV2(neutralExchange)
    expect(neutral).toMatchObject({
      schema: "goppi.product_baseline_neutral_interpretation.v1",
      row_count: rows.length,
      claims: {
        statistical_inference_performed: false,
        paired_effect_claimed: false,
        real_world_generalization_claimed: false,
      },
    })
    const mapping = await mapProductBaselineExchangeToEosa(v2)
    expect(mapping).toMatchObject({
      status: "mapped_not_analyzed",
      counts: {
        primary_cases: rows.length,
        planned_slots: rows.length * 2,
        baseline_records: rows.length,
        candidate_not_started_records: rows.length,
      },
      claims: { candidate_executed: false, paired_effect_claimed: false },
      paired_input: {
        metadata: {
          snapshot_source_digest: exported.source.snapshot_material.source_digest,
          workspace_graph_digest: "not_applicable_legacy_v1",
          materialization_binding_digest: "not_applicable_legacy_v1",
          data_identity_digest: "not_applicable_legacy_v1",
        },
      },
    })
    expect(
      mapping.paired_input.slot_records.filter(
        (row: { arm: string; missing_reason?: string }) =>
          row.arm === "candidate" && row.missing_reason === "not_started",
      ),
    ).toHaveLength(rows.length)
    // Every planned case was observed, so no stop chose the sample.
    expect(mapping.policy.assumptions.fixed_sample).toBe(true)
    const neutralCli = spawnSync(
      process.execPath,
      [
        resolve(
          import.meta.dirname,
          "../../experiments/product-baseline-exchange/neutral-consumer.mjs",
        ),
        "--exchange",
        v2,
      ],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(neutralCli.status, neutralCli.stderr).toBe(0)
    expect(JSON.parse(neutralCli.stdout)).toEqual(neutral)
    const mapperCli = spawnSync(
      process.execPath,
      [
        resolve(import.meta.dirname, "../../experiments/product-baseline-exchange/eosa-mapper.mjs"),
        "--exchange",
        v2,
      ],
      { encoding: "utf8", timeout: 30_000 },
    )
    expect(mapperCli.status, mapperCli.stderr).toBe(0)
    expect(JSON.parse(mapperCli.stdout)).toEqual(mapping)
    expect(
      await readFile(
        resolve(
          import.meta.dirname,
          "../../experiments/product-baseline-exchange/neutral-consumer.mjs",
        ),
        "utf8",
      ),
    ).not.toMatch(/\.\.\/\.\.\/src|["'](?:@ntts9990\/)?goppi(?:\/|["'])/u)
    let eosaResult: Record<string, unknown> | undefined
    if (existsSync(join(eosa, "pyproject.toml"))) {
      eosaResult = validateWithEosa(mapping)
      expect(eosaResult).toMatchObject({
        status: "not_measured",
        planned_slot_count: rows.length * 2,
        primary_case_count: rows.length,
        family_case_count: rows.length,
        source_kind_case_count: rows.length,
      })
    }
    for (const extra of [
      { private_truth: { expected: "must-not-pass" } },
      { confirm_case_metadata: [{ case_id: "must-not-pass" }] },
    ]) {
      const altered = await freshOutput("exchange-v2-extra")
      await cp(v2, altered, { recursive: true })
      await injectScopeExtra(altered, extra)
      await expect(readProductBaselineExchangeV2(altered)).rejects.toThrow(
        "NEUTRAL_EXCHANGE_SHAPE_INVALID",
      )
      await expect(mapProductBaselineExchangeToEosa(altered)).rejects.toThrow(
        "NEUTRAL_EXCHANGE_SHAPE_INVALID",
      )
    }
    const leakedMaterial = await freshOutput("exchange-v2-material-path")
    await cp(v2, leakedMaterial, { recursive: true })
    await injectSnapshotMaterialExtra(leakedMaterial, {
      source_leaf_relative: ".goppi/cache/workspaces-v2/not-exportable",
    })
    await expect(readProductBaselineExchangeV2(leakedMaterial)).rejects.toThrow(
      "NEUTRAL_EXCHANGE_SHAPE_INVALID",
    )
    await expect(mapProductBaselineExchangeToEosa(leakedMaterial)).rejects.toThrow(
      "NEUTRAL_EXCHANGE_SHAPE_INVALID",
    )
  }, 120_000)

  /**
   * The runner becomes unavailable at the third of six tasks. The two sessions that
   * finished are graded and exported; the rest stay missing. Both consumers read the export, and
   * its format is the one they already read.
   */
  it("exports the sessions graded before an early stop to two actual consumers", async () => {
    const fixture = await createNativeAaFixture({ exploreCases: 6 })
    roots.add(fixture.root)
    const alias = "exchange-v2-stopped"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: baselinePlan(fixture, alias),
    })
    let sessions = 0
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(alias, preparation.input_binding_digest, 6, 0),
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: (config) => {
        const executor = createLocalNativeExecutor(config)
        return {
          ...executor,
          execute: async (request, options) => {
            if (request.operation === "conformance" && ++sessions === 3)
              return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
            return executor.execute(request, options)
          },
        }
      },
    })
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      stop: { cause: "runner_unavailable" },
      planned_cases: 6,
      observed_cases: 2,
      observed_true: 2,
      observed_false: 0,
      missing: 4,
    })

    const output = await freshOutput("exchange-v2-stopped")
    const receipt = await exportBaselineDiscoveryV2({
      projectRoot: fixture.root,
      alias,
      outputRoot: output,
      generatedAt: "2026-10-11T12:00:00.000Z",
    })
    // The exchange files say "complete" about the export. The command result says beside the
    // manifest that the run behind the rows stopped, for a program and for a person.
    expect(receipt.manifest.status).toBe("complete")
    expect(receipt.run).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      planned_cases: 6,
      observed_cases: 2,
      missing: 4,
      stop: { cause: "runner_unavailable" },
    })
    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "run",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: receipt,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toContain(
      "Baseline run: partial (partial, runner_unavailable); 2 of 6 planned cases observed, 4 missing. Do not assume that the missing cases are missing by chance: do not compute a rate from the observed rows, and do not compare them with a complete run.",
    )
    const manifest = BaselineCaseExchangeManifestV2Schema.parse(
      JSON.parse(await readFile(join(output, "manifest.json"), "utf8")),
    )
    expect(manifest.schema).toBe("goppi.baseline_case_exchange.manifest.v2")
    const rows = (await readFile(join(output, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line)))
    expect(rows.map((row) => row.case_id)).toEqual(preparation.approved.explore_case_ids)
    expect(rows.map((row) => row.outcome.primary_status)).toEqual([
      "observed_true",
      "observed_true",
      "missing",
      "missing",
      "missing",
      "missing",
    ])

    const neutral = interpretProductBaselineExchangeV2(await readProductBaselineExchangeV2(output))
    expect(neutral).toMatchObject({ row_count: 6 })
    const mapping = await mapProductBaselineExchangeToEosa(output)
    expect(mapping).toMatchObject({
      status: "mapped_not_analyzed",
      counts: { primary_cases: 6, planned_slots: 12, baseline_records: 6 },
      claims: { candidate_executed: false, paired_effect_claimed: false },
    })
    const baselineSlots = mapping.paired_input.slot_records.filter(
      (slot: { arm: string }) => slot.arm === "baseline",
    )
    expect(
      baselineSlots.map((slot: { outcome?: number; missing_reason?: string }) =>
        slot.outcome === undefined ? `missing:${slot.missing_reason}` : slot.outcome,
      ),
    ).toEqual([1, 1, "missing:unknown", "missing:unknown", "missing:unknown", "missing:unknown"])
    // The stop chose which values are observed, so the sample is not a fixed one.
    expect(mapping.policy.assumptions.fixed_sample).toBe(false)
    if (existsSync(join(eosa, "pyproject.toml")))
      expect(validateWithEosa(mapping)).toMatchObject({
        status: "not_measured",
        planned_slot_count: 12,
        primary_case_count: 6,
      })
  }, 120_000)

  /**
   * The run has stopped at the third of six tasks and its two finished sessions are being graded.
   * What arrives then ends only the grading: the partial result is stored, and the same alias
   * returns it without a new session.
   */
  async function stoppedWhileGrading(
    alias: string,
    during: { verifier: number; arrive: (controller: AbortController) => void },
  ) {
    const fixture = await createNativeAaFixture({ exploreCases: 6 })
    roots.add(fixture.root)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: baselinePlan(fixture, alias),
    })
    const operations: string[] = []
    const controller = new AbortController()
    const execute = (signal?: AbortSignal) =>
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(alias, preparation.input_binding_digest, 6, 0),
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor: (config) => {
          const executor = createLocalNativeExecutor(config)
          return {
            ...executor,
            execute: async (request, options) => {
              operations.push(request.operation)
              const count = operations.filter((item) => item === request.operation).length
              if (request.operation === "conformance" && count === 3)
                return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
              if (request.operation === "verifier" && count === during.verifier)
                during.arrive(controller)
              return executor.execute(request, options)
            },
          }
        },
        ...(signal === undefined ? {} : { signal }),
      })
    return { fixture, controller, operations, execute, alias }
  }

  it.each([
    {
      event: "signal",
      endedBy: "cancelled",
      arrive: (controller: AbortController) => controller.abort("SIGINT"),
    },
    {
      event: "thrown error",
      endedBy: "grader_error",
      arrive: () => {
        throw new Error("synthetic grader error")
      },
    },
  ])(
    "stores a stopped run after a $event while grading, and the same alias starts nothing",
    async ({ event, endedBy, arrive }) => {
      for (const verifier of [1, 2]) {
        const alias = `stopped-grading-${event.replace(" ", "-")}-${verifier}`
        const run = await stoppedWhileGrading(alias, { verifier, arrive })
        const result = await run.execute(run.controller.signal)
        const graded = verifier - 1
        expect(result).toMatchObject({
          status: "partial",
          terminal_reason: "partial",
          stop: { cause: "runner_unavailable", grading_ended_by: endedBy },
          planned_cases: 6,
          observed_cases: graded,
          observed_true: graded,
          observed_false: 0,
          missing: 6 - graded,
          fresh_runner_attempts_started: 3,
        })
        expect(run.operations).toEqual([
          ...Array(3).fill("conformance"),
          ...Array(verifier).fill("verifier"),
        ])

        const view = await inspectBaselineDiscovery({ projectRoot: run.fixture.root, alias })
        expect(view).toMatchObject({ state: "partial", result })
        const human = renderBaselineDiscovery(createBaselineInspectOutput(view))
        expect(human).toContain("Grading ended early: ")

        const started = run.operations.length
        await expect(run.execute()).resolves.toEqual(result)
        expect(run.operations).toHaveLength(started)

        const output = await freshOutput(alias)
        const receipt = await exportBaselineDiscoveryV2({
          projectRoot: run.fixture.root,
          alias,
          outputRoot: output,
        })
        expect(receipt).toMatchObject({
          rows: 6,
          run: { status: "partial", observed_cases: graded, stop: { grading_ended_by: endedBy } },
        })
      }
    },
    120_000,
  )

  it("still stores no result when a credential leak is detected while grading", async () => {
    const alias = "stopped-grading-leak"
    const run = await stoppedWhileGrading(alias, {
      verifier: 1,
      arrive: () => {
        throw new LocalDockerStageError("CREDENTIAL_LEAK_DETECTED")
      },
    })
    await expect(run.execute()).rejects.toMatchObject({ code: "CREDENTIAL_LEAK_DETECTED" })
    const view = await inspectBaselineDiscovery({ projectRoot: run.fixture.root, alias })
    expect(view.state).toBe("dispatch_recorded_activity_unknown")
    expect(view.result).toBeUndefined()
    const started = run.operations.length
    await expect(run.execute()).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_ALREADY_CONSUMED",
    })
    expect(run.operations).toHaveLength(started)
  }, 120_000)

  it("reads historical Claude cost provenance without starting a model", async () => {
    // Captured by the 9bd21386 loopback fixture before new Claude dispatch was retired.
    const output = resolve(import.meta.dirname, "../fixtures/historical-claude-baseline-v2")
    const exported = BaselineCaseExchangeExportV2Schema.parse(
      JSON.parse(await readFile(join(output, "export.json"), "utf8")),
    )
    const rows = (await readFile(join(output, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line)))
    expect(exported.source.runner).toEqual({
      profile: "claude_code_2_1_283_preview",
      support_scope: "preview_protocol",
      provider_authentication_verified: false,
      provider_billing_verified: false,
    })
    expect(JSON.stringify(exported.source.snapshot_material)).not.toMatch(
      /source_leaf_relative|\.goppi\/cache|instruction|private_truth|confirm/u,
    )
    expect(exported.aggregate_cost).toMatchObject({
      source: "source_result.runner_reported_cost_usd",
      provider_authentication_verified: false,
      provider_billing_verified: false,
    })
    expect(rows.every((row) => row.usage.source === "claude_cli_reported")).toBe(true)
    expect(JSON.stringify({ exported, rows })).not.toContain("pi_reported_runner_usage")

    const neutralExchange = await readProductBaselineExchangeV2(output)
    const neutral = interpretProductBaselineExchangeV2(neutralExchange)
    const mapping = await mapProductBaselineExchangeToEosa(output)
    const eosaResult = existsSync(join(eosa, "pyproject.toml"))
      ? validateWithEosa(mapping)
      : undefined
    expect(mapping).toMatchObject({
      counts: {
        primary_cases: rows.length,
        planned_slots: rows.length * 2,
        candidate_not_started_records: rows.length,
      },
      claims: { candidate_executed: false, paired_effect_claimed: false },
    })
    const { GOPPI_EXCHANGE_V2_EVIDENCE_ROOT: evidenceRoot } = process.env
    if (evidenceRoot !== undefined)
      await preserveConsumerEvidence(evidenceRoot, output, neutral, mapping, eosaResult, {
        fixture: "offline_claude_preview_v2",
        runnerProfile: "claude_code_2_1_283_preview",
      })
  }, 120_000)

  it("refuses missing or corrupt approved scope through the current CLI without completing an exchange", async () => {
    const source = await deterministicBaseline("exchange-v2-scope-refusal")
    const approvedRoot = join(
      source.fixture.root,
      ".goppi/evalset/approved",
      source.fixture.authored.draft.content_digest.slice("sha256:".length),
    )
    const receiptPath = join(approvedRoot, "approval-receipt.json")
    const receipt = await readFile(receiptPath)

    for (const [name, change] of [
      ["missing", () => rm(receiptPath)],
      ["corrupt", () => writeFile(receiptPath, "{not-json\n", { mode: 0o600 })],
    ] as const) {
      await change()
      const output = await freshOutput(`exchange-v2-scope-${name}`)
      const result = await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args: ["export-baseline", "--run", source.alias, "--output", output],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: source.fixture.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
      expect(result).toMatchObject({
        status: "refused",
        data: { storage_code: "BASELINE_EXCHANGE_SOURCE_INVALID" },
      })
      await expect(readFile(join(output, "manifest.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      await writeFile(receiptPath, receipt, { mode: 0o600 })
    }
  }, 120_000)
})

async function deterministicBaseline(alias: string) {
  const source = await createDeterministicBaseline(alias)
  roots.add(source.fixture.root)
  return source
}

async function freshOutput(label: string) {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return join(root, "exchange")
}

async function sha256File(path: string) {
  return `sha256:${createHash("sha256")
    .update(await readFile(path))
    .digest("hex")}`
}

function validateWithEosa(mapping: Awaited<ReturnType<typeof mapProductBaselineExchangeToEosa>>) {
  const script = `
import json,sys
from eosa.instrument.evidence.paired_binary import evaluate_paired_binary_with_groups
d=json.load(sys.stdin)
e,f=evaluate_paired_binary_with_groups(d['paired_input'],d['policy'],d['family_groups'])
_,s=evaluate_paired_binary_with_groups(d['paired_input'],d['policy'],d['source_kind_groups'])
print(json.dumps({'status':e['status'],'reason':e['reason'],'planned_slot_count':e['accounting']['planned_slot_count'],'primary_case_count':e['accounting']['primary_case_count'],'family_case_count':sum(x['case_count'] for x in f),'source_kind_case_count':sum(x['case_count'] for x in s)}))
`
  const result = spawnSync(
    "uv",
    ["run", "--frozen", "--no-sync", "--offline", "python", "-B", "-c", script],
    {
      cwd: eosa,
      input: JSON.stringify(mapping),
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    },
  )
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout)
}

async function injectScopeExtra(root: string, extra: Record<string, unknown>) {
  const scopePath = join(root, "scope.json")
  const exportPath = join(root, "export.json")
  const manifestPath = join(root, "manifest.json")
  const originalScope = JSON.parse(await readFile(scopePath, "utf8"))
  const { content_digest: _scopeDigest, ...scopePayload } = { ...originalScope, ...extra }
  const scope = {
    ...scopePayload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:baseline-case-exchange-scope:v1",
      canonicalJson(scopePayload),
    ]),
  }
  const exported = JSON.parse(await readFile(exportPath, "utf8"))
  exported.source.scope_content_digest = scope.content_digest
  const scopeText = `${canonicalJson(scope)}\n`
  const exportText = `${canonicalJson(exported)}\n`
  await writeFile(scopePath, scopeText)
  await writeFile(exportPath, exportText)
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  manifest.scope_content_digest = scope.content_digest
  for (const entry of manifest.files) {
    if (entry.path === "scope.json") Object.assign(entry, fileClaim(scopeText))
    if (entry.path === "export.json") Object.assign(entry, fileClaim(exportText))
  }
  delete manifest.content_digest
  manifest.content_digest = calculateLengthPrefixedSha256([
    "goppi:baseline-case-exchange-manifest:v2",
    canonicalJson(manifest),
  ])
  await writeFile(manifestPath, `${canonicalJson(manifest)}\n`)
}

async function injectSnapshotMaterialExtra(root: string, extra: Record<string, unknown>) {
  const exportPath = join(root, "export.json")
  const manifestPath = join(root, "manifest.json")
  const exported = JSON.parse(await readFile(exportPath, "utf8"))
  Object.assign(exported.source.snapshot_material, extra)
  const exportText = `${canonicalJson(exported)}\n`
  await writeFile(exportPath, exportText)
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  for (const entry of manifest.files)
    if (entry.path === "export.json") Object.assign(entry, fileClaim(exportText))
  delete manifest.content_digest
  manifest.content_digest = calculateLengthPrefixedSha256([
    "goppi:baseline-case-exchange-manifest:v2",
    canonicalJson(manifest),
  ])
  await writeFile(manifestPath, `${canonicalJson(manifest)}\n`)
}

function fileClaim(content: string) {
  return {
    sha256: `sha256:${createHash("sha256").update(content).digest("hex")}`,
    bytes: Buffer.byteLength(content),
  }
}

async function preserveConsumerEvidence(
  root: string,
  bundle: string,
  neutral: unknown,
  mapping: unknown,
  eosaResult: unknown,
  context: Readonly<{ fixture: string; runnerProfile: string }>,
) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const copiedBundle = join(root, "bundle")
  await cp(bundle, copiedBundle, { recursive: true })
  const neutralText = `${JSON.stringify(neutral, null, 2)}\n`
  const mappingText = `${JSON.stringify(mapping, null, 2)}\n`
  const eosaText = `${JSON.stringify(eosaResult ?? null, null, 2)}\n`
  await writeFile(join(root, "neutral-interpretation.json"), neutralText, { mode: 0o600 })
  await writeFile(join(root, "eosa-mapping.json"), mappingText, { mode: 0o600 })
  await writeFile(join(root, "eosa-readonly-result.json"), eosaText, { mode: 0o600 })
  const manifestBytes = await readFile(join(copiedBundle, "manifest.json"))
  const receipt = {
    schema: "goppi.product_baseline_exchange_v2_consumer_validation.v1",
    bundle_path: join(root, "bundle"),
    bundle_manifest_sha256: `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`,
    neutral_output_sha256: `sha256:${createHash("sha256").update(neutralText).digest("hex")}`,
    eosa_mapping_sha256: `sha256:${createHash("sha256").update(mappingText).digest("hex")}`,
    eosa_result_sha256: `sha256:${createHash("sha256").update(eosaText).digest("hex")}`,
    counts: (mapping as { counts?: unknown }).counts ?? null,
    claims: {
      fixture: context.fixture,
      runner_profile: context.runnerProfile,
      synthetic_offline_fixture_only: true,
      live_v3_efficacy_claimed: false,
      candidate_executed: false,
      paired_effect_claimed: false,
      eosa_repository_modified: false,
      provider_contacted: false,
    },
  }
  await writeFile(join(root, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, {
    mode: 0o600,
  })
}
