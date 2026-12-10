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
  validateBaselineExchangeOutcomeIdentityV2,
  validateBaselineExchangeReceiptV2,
} from "../../src/application/baseline-discovery/export-v2.js"
import {
  BaselineCaseExchangeScopeSchema,
  createBaselineCaseExchangeScope,
} from "../../src/application/baseline-discovery/scope.js"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import {
  CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
} from "../../src/application/live-execution/native-claude-preview.js"
import { readBaselineObservation } from "../../src/application/observations/store.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import * as nativeExecutor from "../../src/runtime/native-executor.js"
import { capturedOutput } from "../runtime/captured-output.js"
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

  it("preserves generic Claude cost provenance without Pi labels", async () => {
    const source = await claudeBaseline("exchange-v2-claude")
    const output = await freshOutput("exchange-v2-claude")
    expect(
      await executeApplicationCommand({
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
      }),
    ).toMatchObject({
      status: "success",
      data: { manifest: { schema: "goppi.baseline_case_exchange.manifest.v2" } },
    })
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
    const authenticated = await loadAuthenticatedBaselineExchangeSource(
      source.fixture.root,
      source.alias,
    )
    if (authenticated.preparation.schema !== "goppi.baseline_discovery_preparation.v2")
      throw new Error("expected baseline-v2 preparation")
    const reference = authenticated.preparation.harness.reference
    expect(exported.source.snapshot_material).toEqual({
      bind_schema: reference.schema,
      source_digest: reference.source_digest,
      graph_digest: reference.graph_digest,
      materialization_binding_digest: reference.materialization_binding_digest,
      data_identity_digest: reference.data_identity_digest,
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

    const resultSource = authenticated
    const scope = await createBaselineCaseExchangeScope(
      source.fixture.root,
      resultSource.preparation,
    )
    const observationRef = resultSource.result.observation_refs[0]
    if (observationRef === undefined) throw new Error("missing observation")
    const observation = await readBaselineObservation(
      source.fixture.root,
      observationRef.observation_id,
    )
    if (observation === undefined) throw new Error("missing stored observation")
    const receipt = observation.artifacts.receipt as Record<string, unknown>
    expect(() =>
      validateBaselineExchangeReceiptV2(
        {
          ...receipt,
          runner_usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            pi_reported_cost_usd: 0.01,
          },
        },
        "claude_code_2_1_283_preview",
      ),
    ).toThrow("BASELINE_EXCHANGE_SOURCE_INVALID")
    const bundle = VerifierEvidenceBundleSchema.parse(resultSource.result.baseline_evidence)
    const outcome = bundle.outcomes[0]
    const scopeCase = scope.cases[0]
    if (outcome === undefined || scopeCase === undefined) throw new Error("missing outcome")
    expect(() =>
      validateBaselineExchangeOutcomeIdentityV2(
        {
          ...outcome,
          verifier: {
            ...outcome.verifier,
            verifier_digest: `sha256:${"f".repeat(64)}`,
          },
        },
        resultSource,
        scopeCase,
        scope.approved.split_policy_digest,
      ),
    ).toThrow("BASELINE_EXCHANGE_SOURCE_INVALID")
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
  const fixture = await createNativeAaFixture()
  roots.add(fixture.root)
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: baselinePlan(fixture, alias),
  })
  await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: grant(
      alias,
      preparation.input_binding_digest,
      preparation.approved.explore_case_ids.length,
      0,
    ),
    now: new Date("2026-10-11T01:00:00.000Z"),
  })
  return { fixture, alias }
}

async function claudeBaseline(alias: string) {
  const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
  roots.add(fixture.root)
  await rm(join(fixture.root, "harness/tools"), { recursive: true, force: true })
  await writeFile(
    join(fixture.root, "harness/system-prompt.md"),
    "Return the requested deterministic fixture answer.\n",
  )
  const providerPolicy = createClaudePreviewProviderPolicy({
    selectedBaseUrl: "http://127.0.0.1:43123",
    allowedBaseUrls: ["http://127.0.0.1:43123"],
    endpointClass: "loopback_conformance",
  })
  const runner = createClaudePreviewRunner({
    executable: fixture.plan.runner.executable,
    providerPolicy,
  })
  const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (config) => {
    const delegate = nativeExecutor.createLocalNativeExecutor(config)
    return {
      ...delegate,
      execute: async (request, options) => {
        if (
          request.operation === "conformance" &&
          request.argv.length === 2 &&
          request.argv[0] === "--bare" &&
          request.argv[1] === "--version"
        )
          return completedObservation(request, CLAUDE_CODE_EXPECTED_VERSION_OUTPUT)
        if (request.operation !== "runner") return delegate.execute(request, options)
        const index = request.argv.indexOf("--session-id")
        const session = request.argv[index + 1]
        if (index < 0 || session === undefined) throw new Error("missing Claude session")
        const stream = claudeSuccessStream(session)
        options?.onStdoutChunk?.(new TextEncoder().encode(stream), "100")
        return completedObservation(request, stream)
      },
    }
  }
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      plan_id: `${alias}-plan`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native",
      runner,
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "audit_private",
    },
    createExecutor,
  })
  await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: grant(
      alias,
      preparation.input_binding_digest,
      preparation.approved.explore_case_ids.length,
      1,
    ),
    now: new Date("2026-10-11T01:00:00.000Z"),
    createExecutor,
    resolveClaudeCredential: async () => ({ ANTHROPIC_API_KEY: "offline-canary" }),
  })
  return { fixture, alias }
}

function baselinePlan(fixture: Awaited<ReturnType<typeof createNativeAaFixture>>, alias: string) {
  return {
    schema: "goppi.baseline_discovery_plan_authoring.v1" as const,
    plan_id: `${alias}-plan`,
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner: fixture.plan.runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: "audit_private" as const,
  }
}

function grant(alias: string, binding: string, attempts: number, cost: number) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: binding,
    authorized_by: "exchange-v2-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: attempts,
    max_reported_cost_usd: cost,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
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

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
    output: capturedOutput(stdout),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: calculateAnyNativeRequestDigest(request),
      executable_digest: request.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: request.profile_identity_digest,
      snapshot_digest: request.harness_snapshot.source_digest,
      platform: process.platform === "darwin" ? "darwin" : "linux",
      architecture: process.arch,
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "completed",
      exit_code: 0,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
      stderr: { bytes: 0, digest: digest(""), truncated: false },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function claudeSuccessStream(sessionId: string) {
  const output = { answer: "yes" }
  const id = "toolu_product_preview"
  return `${[
    { type: "system", subtype: "init", session_id: sessionId, tools: ["StructuredOutput"] },
    {
      type: "assistant",
      message: {
        model: "claude-sonnet-4-20250514",
        content: [{ type: "tool_use", id, name: "StructuredOutput", input: output }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: "formatter accepted" }],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      session_id: sessionId,
      total_cost_usd: 0.0125,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
      },
      result: "unused prose",
      structured_output: output,
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}
