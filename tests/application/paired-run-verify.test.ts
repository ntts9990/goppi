import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, test } from "vitest"
import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { commandUsage } from "../../src/application/command-usage.js"
import { parseStageExecution } from "../../src/application/cycle/boundaries.js"
import { executionBindingDigest } from "../../src/application/cycle/execution-attestation.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { initializeProject } from "../../src/application/init.js"
import {
  calculateArmScheduleSeed,
  createArmSchedule,
} from "../../src/application/live-execution/arm-schedule.js"
import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import { fillLocalExampleApproval } from "../../src/application/live-execution/example.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createLocalNativeCyclePlan,
  LocalNativeCyclePlanSchema,
  loadLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import { resolveLocalReference } from "../../src/application/live-execution/references.js"
import { loadLocalRunResult } from "../../src/application/live-execution/run-store.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import {
  calculatePairedManifestDigest,
  PairedRunExchangeExecutionSchema,
  PairedRunExchangeManifestSchema,
  PairedRunExchangeRowSchema,
  pairedExchangeSchemaBytes,
  pairedExecutionBytes,
  pairedFileClaim,
  pairedManifestBytes,
  pairedRowsBytes,
} from "../../src/application/paired-run-exchange.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { createFileStageArtifactStore } from "../../src/artifacts/store.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { partitionForDevelopmentStage } from "../../src/evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../src/evalset/storage.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import {
  sealMeasurementReceiptReference,
  sealStageExecutionAttestation,
} from "../../src/measurement/receipts.js"
import { sealStoredArtifactAttestation } from "../../src/measurement/stored-artifact-attestation.js"
import { ProjectConfigSchema } from "../../src/project/contracts.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { loadStoredProposal } from "../../src/proposals/load.js"
import { createVerifierBundle } from "../evidence/fixtures.js"
import { binaryBundle, runBundle } from "./cycle-verifier-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./live-execution/historical-run-artifacts.js"

const fixtureRoot = new URL("../fixtures/paired-exchange/full-stage-v1/", import.meta.url)
const attestedRepeatFixtureRoot = new URL(
  "../fixtures/paired-exchange/attested-repeat-v1/",
  import.meta.url,
)
const roots: string[] = []
const execFileAsync = promisify(execFile)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("portable paired exchange verification", () => {
  test("keeps the first public paired contract bytes and digest domain fixed", async () => {
    const expected = {
      "rows.jsonl": "0dc5ffd5b1267351babaca97d2da7db0db2bcee431009c7e609addda8761d46f",
      "execution.json": "f9687f14ee5820eb39a15755f8765c28a0b20d8fde9cef01e1146af9eee2ce41",
      "schema.json": "0e76595668255eecea653090b66d9948626fa55a01c2f947c1b5463440fe1c81",
      "manifest.json": "cc35a931d7ea1937b5c32c3d035f56b2bdd3d701485bd0f3697a988e48c87870",
    } as const
    for (const name of Object.keys(expected) as (keyof typeof expected)[]) {
      const bytes = await readFile(new URL(`${name}.raw`, fixtureRoot))
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(expected[name])
    }
    const manifest = PairedRunExchangeManifestSchema.parse(
      JSON.parse(await readFile(new URL("manifest.json.raw", fixtureRoot), "utf8")),
    )
    const { content_digest: _digest, ...payload } = manifest
    expect(calculatePairedManifestDigest(payload)).toBe(manifest.content_digest)
  })

  test("verifies the frozen C5 bytes without a project or any write", async () => {
    const claims = JSON.parse(
      await readFile(
        new URL("../fixtures/paired-exchange/full-stage-v1-claims.json", import.meta.url),
        "utf8",
      ),
    ) as Readonly<Record<string, Readonly<{ bytes: number; sha256: string }>>>
    for (const name of ["rows.jsonl", "execution.json", "schema.json", "manifest.json"] as const) {
      const bytes = await readFile(new URL(`${name}.raw`, fixtureRoot))
      expect(claims[name]).toEqual({
        bytes: bytes.byteLength,
        sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      })
    }
    const exchange = await fixture()
    const before = await inventory(exchange)
    const result = await verifyPairedRunExchange({ inputRoot: exchange })
    expect(result).toMatchObject({
      schema: "goppi.paired_run_verification_result.v2",
      status: "valid",
      format_scope: "terminal_native_paired_run",
      cycle_status: "stopped",
      row_count: 10,
      integrity_scope: "self_consistent_content_closure",
      source_local_authentication_independently_reverified: false,
      independent_provenance_established: false,
      privacy_status: "private_defaults_match",
    })
    expect(await inventory(exchange)).toEqual(before)
    expect(await readFile(join(exchange, "schema.json"))).toEqual(
      await readFile(new URL("schema.json.raw", fixtureRoot)),
    )

    const taskRoot = await mkdtemp(join(tmpdir(), "goppi-paired-empty-cwd-"))
    roots.push(taskRoot)
    const taskBefore = await readdir(taskRoot)
    const command = await executeApplicationCommand(
      request(taskRoot, ["verify-paired", "--input", exchange]),
    )
    expect(command).toMatchObject({ status: "success", code: "COMMAND_COMPLETED", exit_code: 0 })
    expect(renderApplicationCommand(command)).toContain("Format: v1")
    expect(renderApplicationCommand(command)).toContain("selected portable content and cross-links")
    expect(await readdir(taskRoot)).toEqual(taskBefore)
  })

  test("does not claim Pi 1.5 support from the frozen historical schema bytes", async () => {
    const exchange = await fixture(
      new URL("../fixtures/paired-trajectory/native-pi-v1/paired/", import.meta.url),
    )
    const execution = PairedRunExchangeExecutionSchema.parse(
      JSON.parse(await readFile(join(exchange, "execution.json"), "utf8")),
    )
    const bytes = pairedExecutionBytes({
      ...execution,
      source: { ...execution.source, runner: { ...execution.source.runner, profile: "pi_1_8_0" } },
    })
    await writeFile(join(exchange, "execution.json"), bytes, { mode: 0o600 })
    await rewriteManifestClaim(exchange, "execution.json", bytes)
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  test("accepts all supported current and historical runner identities in one paired v1 closure", async () => {
    for (const profile of [
      "deterministic_node_conformance",
      "pi_0_84_4",
      "pi_1_3_0",
      "pi_1_8_0",
    ] as const) {
      const exchange = await fixture()
      const schema = pairedExchangeSchemaBytes()
      await writeFile(join(exchange, "schema.json"), schema, { mode: 0o600 })
      await rewriteManifestClaim(exchange, "schema.json", schema)
      await rewriteClosure(exchange, (rows, execution) => ({
        rows,
        execution: {
          ...execution,
          source: {
            ...execution.source,
            runner: { ...execution.source.runner, profile },
          },
        },
      }))
      await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
        schema: "goppi.paired_run_verification_result.v2",
        format: "v1",
        status: "valid",
      })
    }
    const unsupported = PairedRunExchangeExecutionSchema.parse(
      JSON.parse(await readFile(new URL("execution.json.raw", fixtureRoot), "utf8")),
    )
    expect(
      PairedRunExchangeExecutionSchema.safeParse({
        ...unsupported,
        source: {
          ...unsupported.source,
          runner: { ...unsupported.source.runner, profile: "pi_future" },
        },
      }).success,
    ).toBe(false)
  })

  test.each(["pi_1_3_0", "pi_1_8_0"] as const)(
    "exports and verifies v1 from an authenticated terminal %s stored run",
    async (profile) => {
      const stored = await authenticatedPiStoredRun(profile)
      const automaticRoot = join(stored.root, "automatic-v1")
      const automatic = await exportPairedRun({
        projectRoot: stored.project,
        alias: stored.alias,
        outputRoot: automaticRoot,
      })
      expect(automatic).toMatchObject({
        schema: "goppi.paired_run_export_result.v2",
        format: "v1",
        split_salt: { origin: "synthetic_fixture_fixed", limitations: ["split_salt_guessable"] },
      })
      const execution = PairedRunExchangeExecutionSchema.parse(
        JSON.parse(await readFile(join(automaticRoot, "paired", "execution.json"), "utf8")),
      )
      const manifest = PairedRunExchangeManifestSchema.parse(
        JSON.parse(await readFile(join(automaticRoot, "paired", "manifest.json"), "utf8")),
      )
      expect(execution.source).toMatchObject({
        runner: { profile },
        result_authentication_tag: stored.authenticationTag,
      })
      expect(await readFile(join(automaticRoot, "paired", "schema.json"))).toEqual(
        pairedExchangeSchemaBytes(),
      )
      expect(manifest.source_result_authentication_tag).toBe(stored.authenticationTag)
      await expect(verifyPairedRunExchange({ inputRoot: automaticRoot })).resolves.toMatchObject({
        schema: "goppi.paired_run_verification_result.v2",
        format: "v1",
        status: "valid",
        row_count: automatic.row_count,
      })

      const commandRoot = join(stored.root, "command-v1")
      const command = await executeApplicationCommand(
        request(stored.project, ["export-paired", "--run", stored.alias, "--output", commandRoot]),
      )
      expect(command).toMatchObject({
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: { schema: "goppi.paired_run_export_result.v2", format: "v1" },
      })
      expect(renderApplicationCommand(command)).toContain(
        "Paired run exchange complete\nFormat: v1\n",
      )
      expect(renderApplicationCommand(command)).toMatch(
        /\nManifest: sha256:[0-9a-f]{64}\nEvaluation-set split salt: fixed by the synthetic fixture spec \(public by design\)\nLimitation: split_salt_guessable - the split_policy_digest that exports publish lets a reader guess this salt/u,
      )
      await expect(verifyPairedRunExchange({ inputRoot: commandRoot })).resolves.toMatchObject({
        format: "v1",
        status: "valid",
      })
      expect((await lstat(commandRoot)).mode & 0o777).toBe(0o700)
      for (const child of ["paired", "trajectory"]) {
        expect((await lstat(join(commandRoot, child))).mode & 0o777).toBe(0o700)
        for (const name of await readdir(join(commandRoot, child))) {
          expect((await lstat(join(commandRoot, child, name))).mode & 0o777).toBe(0o600)
          expect(await readFile(join(commandRoot, child, name))).toEqual(
            await readFile(join(automaticRoot, child, name)),
          )
        }
      }
      const incomplete = join(stored.root, "partial-trajectory")
      await expect(
        exportPairedRun(
          { projectRoot: stored.project, alias: stored.alias, outputRoot: incomplete },
          {
            beforeWrite(name) {
              if (name === "trajectory/manifest.json")
                throw new Error("synthetic companion write failure")
            },
          },
        ),
      ).rejects.toMatchObject({ code: "PAIRED_EXPORT_OUTPUT_INVALID" })
      await expect(verifyPairedRunExchange({ inputRoot: incomplete })).rejects.toMatchObject({
        code: "PAIRED_VERIFY_INPUT_INVALID",
      })
      await expect(
        verifyPairedRunExchange({ inputRoot: join(incomplete, "paired") }),
      ).resolves.toMatchObject({
        status: "valid",
        trajectory: { status: "not_supplied" },
      })
    },
    30_000,
  )

  test("exports an eligible stored Pi 0.84 record without changing its source", async () => {
    const stored = await authenticatedPiStoredRun("pi_0_84_4")
    const resultPath = join(
      stored.project,
      ".goppi/runs",
      stored.runId.slice(7),
      "local-result.json",
    )
    const before = await readFile(resultPath)
    const output = join(stored.root, "historical-v1")

    const exported = await exportPairedRun({
      projectRoot: stored.project,
      alias: stored.alias,
      outputRoot: output,
    })
    const execution = PairedRunExchangeExecutionSchema.parse(
      JSON.parse(await readFile(join(output, "paired", "execution.json"), "utf8")),
    )
    expect(exported).toMatchObject({ schema: "goppi.paired_run_export_result.v2", format: "v1" })
    expect(execution.source.runner).toMatchObject({
      profile: "pi_0_84_4",
      profile_identity_digest: `sha256:${"d".repeat(64)}`,
    })
    await expect(verifyPairedRunExchange({ inputRoot: output })).resolves.toMatchObject({
      status: "valid",
      format: "v1",
    })
    expect(await readFile(resultPath)).toEqual(before)
  }, 30_000)

  test("refuses a stored result whose runner profile contradicts its sealed plan", async () => {
    const stored = await authenticatedPiStoredRun("pi_0_84_4", "pi_1_3_0")
    const output = join(stored.root, "mismatched-runner")
    await expect(
      exportPairedRun({ projectRoot: stored.project, alias: stored.alias, outputRoot: output }),
    ).rejects.toMatchObject({ code: "PAIRED_EXPORT_SOURCE_INVALID" })
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  test("advertises v1 as the default paired format and v2 through v4 only as an explicit choice", () => {
    const usage = commandUsage("run")
    expect(usage).toContain(
      "goppi run export-paired --run <safe-alias> --output <new-absolute-directory> [--exchange-format v1 | --exchange-format <v2|v3|v4> --assignment-salt-output <new-absolute-directory>] [--json|--human|--json-envelope]",
    )
    expect(usage).toContain(
      "goppi run export-baseline --run <baseline-alias> --output <new-absolute-directory> [--include-answers] [--json|--human|--json-envelope]",
    )
    expect(usage).toContain("goppi run storage-check [--json|--human|--json-envelope]")
    expect(usage).not.toContain("--format v1|v2")
    expect(usage).not.toContain("storage-check [--format")
    expect(usage).not.toContain("Omit --format to select from the authenticated runner profile")
    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "run",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: {
          schema: "goppi.paired_run_export_result.v2",
          format: "v1",
          layout: "paired_trajectory_handoff",
          output: "/private/exchange",
          paired_output: "/private/exchange/paired",
          trajectory: {
            status: "exported",
            output: "/private/exchange/trajectory",
            format: "v1",
            manifest_digest: `sha256:${"b".repeat(64)}`,
            capture_profile: "native_pi_1_3_lifecycle.v1",
            availability_counts: {
              retained: 0,
              not_retained: 4,
              unsupported: 0,
              interrupted: 0,
              malformed: 0,
              storage_failure: 0,
              total: 4,
            },
          },
          local_checks: {
            source_authentication: "checked",
            retained_trace_binding: "checked_for_retained_units",
          },
          portable_checks: { content_closure: "valid" },
          independent_provenance_established: false,
          row_count: 4,
          manifest_digest: `sha256:${"a".repeat(64)}`,
          split_salt: { origin: "csprng_generated", limitations: [] },
        },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toContain("Paired run exchange complete\nFormat: v1\n")
    expect(human).toContain(
      `Manifest: sha256:${"a".repeat(64)}\nEvaluation-set split salt: generated by goppi; not in this exchange\nPrivate review artifact:`,
    )
  })

  test("rejects an unsupported execution schema even with recomputed file claims", async () => {
    const exchange = await fixture()
    const current = PairedRunExchangeExecutionSchema.parse(
      JSON.parse(await readFile(join(exchange, "execution.json"), "utf8")),
    )
    const bytes = Buffer.from(
      `${canonicalJson({ ...current, schema: "goppi.paired_run_exchange.execution.v2" })}\n`,
    )
    await writeFile(join(exchange, "execution.json"), bytes, { mode: 0o600 })
    await rewriteManifestClaim(exchange, "execution.json", bytes)
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  test("reports different private defaults separately from valid integrity", async () => {
    const exchange = await fixture()
    await chmod(join(exchange, "rows.jsonl"), 0o400)
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_differ",
    })
    const command = await executeApplicationCommand(
      request(tmpdir(), ["verify-paired", "--input", exchange]),
    )
    expect(renderApplicationCommand(command)).toContain(
      "Privacy warning: observed owner or modes differ",
    )
    await chmod(exchange, 0o750)
    await chmod(join(exchange, "rows.jsonl"), 0o600)
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_differ",
    })
  })

  test("refuses tampering, semantic contradictions, and a replaced schema", async () => {
    const tampered = await fixture()
    await writeFile(join(tampered, "rows.jsonl"), "{}\n", { mode: 0o600 })
    await expect(verifyPairedRunExchange({ inputRoot: tampered })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const repeat = await fixture()
    await rewriteRows(repeat, (rows) => [
      { ...rows[0], repeat_run_id: `sha256:${"0".repeat(64)}` },
      ...rows.slice(1),
    ])
    await expect(verifyPairedRunExchange({ inputRoot: repeat })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const reordered = await fixture()
    await rewriteRows(reordered, (rows) => [rows[1], rows[0], ...rows.slice(2)])
    await expect(verifyPairedRunExchange({ inputRoot: reordered })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const duplicate = await fixture()
    await rewriteRows(duplicate, (rows) => [rows[0], rows[0], ...rows.slice(2)])
    await expect(verifyPairedRunExchange({ inputRoot: duplicate })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const schema = await fixture()
    const changed = Buffer.from(`${canonicalJson({ schema: "loosened" })}\n`)
    await writeFile(join(schema, "schema.json"), changed, { mode: 0o600 })
    await rewriteManifestClaim(schema, "schema.json", changed)
    await expect(verifyPairedRunExchange({ inputRoot: schema })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  test("allows a forged but internally consistent closure only under limited trust claims", async () => {
    const exchange = await fixture()
    await rewriteRows(exchange, (rows) =>
      rows.map((row) => ({ ...row, case_id: `forged-${row.case_id}` })),
    )
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      integrity_scope: "self_consistent_content_closure",
      source_local_authentication_independently_reverified: false,
      independent_provenance_established: false,
    })
  })

  test("verifies attested repeat derivation and rejects a recomputed wrong repeat id", async () => {
    const exchange = await fixture(attestedRepeatFixtureRoot)
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      row_count: 20,
    })
    await rewriteRows(exchange, (rows) =>
      rows.map((row, index) =>
        index === 0 ? { ...row, repeat_run_id: `sha256:${"1".repeat(64)}` } : row,
      ),
    )
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  test("refuses mixed and nonuniform run-wide repeat policies", async () => {
    const oneRepeatAttested = await fixture(attestedRepeatFixtureRoot)
    await rewriteClosure(oneRepeatAttested, (rows, execution) => {
      const nextRows = rows.filter((row) => row.stage !== "same_batch" || row.repeat_index === 0)
      const nextStages = execution.stages.map((stage) =>
        stage.stage === "same_batch" && stage.execution_status === "evaluated"
          ? { ...stage, authenticated_repeat_count: 1, exported_row_count: 4 }
          : stage,
      )
      return {
        rows: nextRows,
        execution: {
          ...execution,
          stages: nextStages,
          counts: {
            ...execution.counts,
            authenticated_repeat_count_total: execution.counts.authenticated_repeat_count_total - 1,
            row_count: nextRows.length,
          },
        },
      }
    })
    await expect(verifyPairedRunExchange({ inputRoot: oneRepeatAttested })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const mixed = await fixture(attestedRepeatFixtureRoot)
    await rewriteClosure(mixed, (rows, execution) => {
      const stage = execution.stages.find((item) => item.stage === "same_batch")
      if (stage === undefined) throw new Error("missing stage")
      const nextRows = rows
        .filter((row) => row.stage !== "same_batch" || row.repeat_index === 0)
        .map((row) =>
          row.stage === "same_batch"
            ? {
                ...row,
                repeat_proof: "v1_primary_only" as const,
                repeat_run_id: stage.stage_run_id,
                primary_inference: true,
              }
            : row,
        )
      const nextStages = execution.stages.map((item) =>
        item.stage === "same_batch" && item.execution_status === "evaluated"
          ? {
              ...item,
              authenticated_repeat_count: 1,
              primary_inference_repeat_index: 0,
              exported_row_count: 4,
            }
          : item,
      )
      return {
        rows: nextRows,
        execution: {
          ...execution,
          stages: nextStages,
          counts: {
            ...execution.counts,
            authenticated_repeat_count_total: execution.counts.authenticated_repeat_count_total - 1,
            row_count: nextRows.length,
          },
          claims: { ...execution.claims, outcome_harness_binding: "v1_not_reverified" as const },
        },
      }
    })
    await expect(verifyPairedRunExchange({ inputRoot: mixed })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })

    const primary = await fixture(attestedRepeatFixtureRoot)
    await rewriteClosure(primary, (rows, execution) => ({
      rows: rows.map((row) =>
        row.stage === "held_in" ? { ...row, primary_inference: row.repeat_index === 1 } : row,
      ),
      execution: {
        ...execution,
        stages: execution.stages.map((stage) =>
          stage.stage === "held_in" && stage.execution_status === "evaluated"
            ? { ...stage, primary_inference_repeat_index: 1 }
            : stage,
        ),
      },
    }))
    await expect(verifyPairedRunExchange({ inputRoot: primary })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  test("verifies an exact empty rows file for a first-stage closed terminal source", async () => {
    const exchange = await fixture()
    const current = PairedRunExchangeExecutionSchema.parse(
      JSON.parse(await readFile(join(exchange, "execution.json"), "utf8")),
    )
    const first = current.stages[0]
    if (first === undefined) throw new Error("expected first stage")
    const execution = PairedRunExchangeExecutionSchema.parse({
      ...current,
      stages: [
        {
          execution_status: "closed",
          stage: "same_batch",
          split: "explore",
          stage_run_id: first.stage_run_id,
          stage_input_digest: first.stage_input_digest,
          stage_artifact_digest: first.stage_artifact_digest,
          classification: "rejected",
          stop_receipt_digest: first.stage_artifact_digest,
          stop_reason: "hard_failure",
          reason_code: "hard_failure",
          planned_case_count: first.planned_case_count,
          authenticated_repeat_count: 0,
          exported_row_count: 0,
        },
      ],
      counts: {
        stage_artifact_count: 1,
        evaluated_stage_count: 0,
        closed_stage_count: 1,
        planned_stage_case_count_total: first.planned_case_count,
        authenticated_repeat_count_total: 0,
        row_count: 0,
      },
      claims: {
        ...current.claims,
        outcome_harness_binding: "not_applicable_no_evaluated_stages",
      },
    })
    const rows = Buffer.alloc(0)
    const executionBytes = pairedExecutionBytes(execution)
    await writeFile(join(exchange, "rows.jsonl"), rows, { mode: 0o600 })
    await writeFile(join(exchange, "execution.json"), executionBytes, { mode: 0o600 })
    await rewriteManifestClaims(
      exchange,
      [
        ["rows.jsonl", rows],
        ["execution.json", executionBytes],
      ],
      0,
    )
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      row_count: 0,
    })
  })

  test("refuses unstable topology and ordinary mutation races with zero repairs", async () => {
    const extra = await fixture()
    await writeFile(join(extra, "extra.json"), "{}\n", { mode: 0o600 })
    await expect(verifyPairedRunExchange({ inputRoot: extra })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })
    const refused = await executeApplicationCommand(
      request(tmpdir(), ["verify-paired", "--input", extra]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      data: {
        storage_code: "PAIRED_VERIFY_INPUT_INVALID",
        remediation: expect.stringContaining("missing, added"),
      },
    })
    expect(JSON.stringify(refused)).not.toContain(extra)

    const nested = await fixture()
    await mkdir(join(nested, "nested"))
    await expect(verifyPairedRunExchange({ inputRoot: nested })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const missing = await fixture()
    await rm(join(missing, "manifest.json"))
    await expect(verifyPairedRunExchange({ inputRoot: missing })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const linked = await fixture()
    await rm(join(linked, "schema.json"))
    await link(join(linked, "execution.json"), join(linked, "schema.json"))
    await expect(verifyPairedRunExchange({ inputRoot: linked })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const symbolic = await fixture()
    await rm(join(symbolic, "schema.json"))
    await symlink("execution.json", join(symbolic, "schema.json"))
    await expect(verifyPairedRunExchange({ inputRoot: symbolic })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const special = await fixture()
    await rm(join(special, "schema.json"))
    await execFileAsync("mkfifo", [join(special, "schema.json")])
    await expect(verifyPairedRunExchange({ inputRoot: special })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const target = await fixture()
    const linkParent = await mkdtemp(join(tmpdir(), "goppi-paired-root-link-"))
    roots.push(linkParent)
    const rootLink = join(linkParent, "exchange")
    await symlink(target, rootLink)
    await expect(verifyPairedRunExchange({ inputRoot: rootLink })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })

    const raced = await fixture()
    await expect(
      verifyPairedRunExchange(
        { inputRoot: raced },
        {
          async afterRead(name) {
            if (name === "rows.jsonl")
              await writeFile(join(raced, name), await readFile(join(raced, name)), { mode: 0o600 })
          },
        },
      ),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_INPUT_INVALID" })
  })

  test("enforces directory, byte, row, and normalized-path bounds", async () => {
    const exchange = await fixture()
    await expect(
      verifyPairedRunExchange({ inputRoot: exchange, maxBytes: 1 }),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_LIMIT_EXCEEDED" })
    await expect(
      verifyPairedRunExchange({ inputRoot: exchange, maxRows: 9 }),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_LIMIT_EXCEEDED" })
    const firstRow = PairedRunExchangeRowSchema.parse(
      JSON.parse((await readFile(join(exchange, "rows.jsonl"), "utf8")).split("\n")[0] ?? ""),
    )
    expect(() => pairedRowsBytes([firstRow], 1)).toThrow("PAIRED_EXCHANGE_ROWS_LIMIT")
    const newlineBomb = await fixture()
    await writeFile(join(newlineBomb, "rows.jsonl"), "{}\n".repeat(10_001), { mode: 0o600 })
    const bombBefore = await inventory(newlineBomb)
    await expect(verifyPairedRunExchange({ inputRoot: newlineBomb })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_LIMIT_EXCEEDED",
    })
    expect(await inventory(newlineBomb)).toEqual(bombBefore)
    await expect(
      verifyPairedRunExchange(
        { inputRoot: exchange, maxReadMs: 1 },
        { afterRead: () => new Promise((resolve) => setTimeout(resolve, 5)) },
      ),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_LIMIT_EXCEEDED" })
    for (const limits of [
      { maxBytes: 64 * 1_024 * 1_024 + 1 },
      { maxReadMs: 30_001 },
      { maxRows: 10_001 },
    ])
      await expect(
        verifyPairedRunExchange({ inputRoot: exchange, ...limits }),
      ).rejects.toMatchObject({ code: "PAIRED_VERIFY_LIMIT_EXCEEDED" })
    await expect(
      verifyPairedRunExchange({ inputRoot: `${exchange}/../${exchange.split("/").at(-1)}` }),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_INPUT_INVALID" })
  })

  test("reports an over-limit rows file before an invalid manifest, as v1 always has", async () => {
    // v1 parses rows, then execution, then manifest; a later contract must not reorder refusals.
    const exchange = await fixture()
    const manifest = JSON.parse(await readFile(join(exchange, "manifest.json"), "utf8"))
    await writeFile(
      join(exchange, "manifest.json"),
      `${JSON.stringify({ ...manifest, unexpected: true })}\n`,
      { mode: 0o600 },
    )
    await writeFile(join(exchange, "rows.jsonl"), "{}\n".repeat(10_001), { mode: 0o600 })
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_LIMIT_EXCEEDED",
    })
    await writeFile(join(exchange, "rows.jsonl"), "{}\n", { mode: 0o600 })
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })
})

async function authenticatedPiStoredRun(
  profile: "pi_0_84_4" | "pi_1_3_0" | "pi_1_8_0" = "pi_1_8_0",
  resultProfile: "pi_0_84_4" | "pi_1_3_0" | "pi_1_8_0" = profile,
): Promise<{
  readonly root: string
  readonly project: string
  readonly alias: string
  readonly authenticationTag: string
  readonly runId: string
}> {
  const root = await mkdtemp(join(tmpdir(), "goppi-paired-pi13-store-"))
  roots.push(root)
  const project = join(root, "project")
  await mkdir(project)
  const execute = createLocalDockerCommandPort({
    resolveCredential: async () => {
      throw new Error("stored-run fixture must remain offline")
    },
    dockerExecutable: "/never-access-docker",
  })
  const runCommand = async (
    command: ApplicationCommandRequest["command"],
    args: readonly string[],
  ) => {
    const result = await execute(commandRequest(project, command, args))
    if (result.status !== "success") throw new Error(JSON.stringify(result))
  }
  await runCommand("init", ["example", "--scenario", "better"])
  await initializeProject(project, "./harness")
  await fillLocalExampleApproval(project, {
    scenario: "better",
    approval: { reviewer_id: "paired-pi13-test", decided_at: "2026-10-17T00:00:00.000Z" },
  })
  const base = ".goppi/examples/local/better"
  await runCommand("evalset", ["draft", "--spec", `${base}/evalset-authoring.json`])
  await runCommand("evalset", [
    "approve",
    "--draft",
    "synthetic-local-better-v1",
    "--spec",
    `${base}/evalset-approval.json`,
  ])
  await runCommand("propose", ["import", "--spec", `${base}/proposal-import.json`])
  await runCommand("config", [
    "plan",
    "seal",
    "--for-self-improvement-gate",
    "--spec",
    `${base}/native-plan-authoring.json`,
  ])

  const originalDigest = await resolveLocalReference(
    project,
    "plan",
    "synthetic-local-better-proposal-v1-native-plan",
  )
  const original = await loadLocalNativeCyclePlan(project, originalDigest)
  const { content_digest: _digest, ...storedPlan } = original
  const { content_digest: _gateDigest, ...gatePolicy } = storedPlan.gate_policy
  const {
    measurement_policy_digest: _measurementDigest,
    gate_policy_digest: _policyDigest,
    arm_schedule: armSchedule,
    ...authoring
  } = storedPlan
  const stageCases = Object.fromEntries(
    armSchedule.stages.map((stage) => [stage.stage, stage.case_ids]),
  ) as NonNullable<Parameters<typeof createLocalNativeCyclePlan>[1]["stageCases"]>
  const selectedPlan = createLocalNativeCyclePlan(
    {
      ...authoring,
      schema: "goppi.local_native_cycle_plan_authoring.v2",
      plan_id: "paired-pi13-export",
      runner: {
        ...authoring.runner,
        profile: "pi_1_8_0",
        provider: "example-provider",
        model: "example-model-1",
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
      },
      gate_policy: gatePolicy,
    },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: original.approved_draft,
      proposalDigest: original.proposal,
      stageCases,
    },
  )
  let plan = selectedPlan
  if (profile !== "pi_1_8_0") {
    // Model already-stored profile identities; historical runtimes are never installed or executed.
    const { content_digest: _digest, arm_schedule: _schedule, ...content } = selectedPlan
    const historicalContent = {
      ...content,
      runner: {
        ...content.runner,
        profile,
        profile_identity_digest: `sha256:${"d".repeat(64)}`,
      },
    }
    const historicalPayload = {
      ...historicalContent,
      arm_schedule: createArmSchedule({
        seed: calculateArmScheduleSeed(historicalContent),
        repeats: historicalContent.repeats,
        stageCases,
      }),
    }
    plan = LocalNativeCyclePlanSchema.parse({
      ...historicalPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:local-native-cycle-plan:v2",
        canonicalJson(historicalPayload),
      ]),
    })
  }
  await storeLocalNativeCyclePlan(project, plan, { forSelfImprovementGate: true })
  const approved = await loadApprovedEvalset(`${project}/goppi.project.json`, plan.approved_draft)
  const proposal = await loadStoredProposal(project, plan.proposal)
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readFile(join(project, ".goppi/config.json"), "utf8")),
  )
  const executionIdentity = `sha256:${"e".repeat(64)}`
  const artifactKey = new Uint8Array(32).fill(19)
  const key = await loadLocalIntegrityKey(project, { create: true })
  const storedArtifacts = new Set<string>()
  const fileStore = createFileStageArtifactStore(join(project, ".goppi"))
  const cycle = await runManualCycle(
    {
      schema: "goppi.manual_cycle_request.v2",
      approved_draft_digest: plan.approved_draft,
      patch: proposal.manifest,
      execution_identity_digest: executionIdentity,
    },
    {
      context: {
        projectFile: join(project, "goppi.project.json"),
        projectConfigDigest: config.content_digest,
        measurementPolicy: MeasurementPolicyV2Schema.parse(plan.measurement_policy),
        gatePolicy: plan.gate_policy,
        artifactAttestationKey: artifactKey,
      },
      artifactStore: {
        ...fileStore,
        async put(artifact) {
          await fileStore.put(artifact)
          storedArtifacts.add(artifact.content_digest)
        },
      },
      loadApproved: async () => approved,
      executeStage: async (stageRequest) => {
        const caseIds = approved.partition.assignments
          .filter(
            (assignment) => assignment.split === partitionForDevelopmentStage(stageRequest.stage),
          )
          .map((assignment) => assignment.case_id)
        const bundle = (variant: "baseline" | "candidate") =>
          createVerifierBundle(variant, {
            stage: stageRequest.stage,
            harnessVersion:
              variant === "baseline"
                ? proposal.manifest.parent.harness_version
                : proposal.manifest.candidate.harness_version,
            manifest:
              variant === "baseline"
                ? proposal.manifest.parent.manifest
                : proposal.manifest.candidate.manifest,
            evalsetDigest: approved.evalset.content_digest,
            splitPolicyDigest: approved.partition.split_policy_digest,
            assignmentDigest: approved.partition.assignment_digest,
            configHash: config.content_digest,
            caseIds,
          })
        const baseline = bundle("baseline")
        const execution = {
          kind: "completed" as const,
          baseline: runBundle(
            stageRequest.stage === "held_in" ? binaryBundle(baseline, false) : baseline,
            stageRequest.run_id,
          ),
          candidate: runBundle(bundle("candidate"), stageRequest.run_id),
        }
        return {
          ...execution,
          baseline: bindFixtureVerifiers(execution.baseline, approved),
          candidate: bindFixtureVerifiers(execution.candidate, approved),
        }
      },
      attestExecution: async (raw, stageRequest) => {
        const execution = parseStageExecution(raw)
        if (execution.kind !== "completed") throw new Error("expected completed fixture stage")
        for (const bundle of [execution.baseline, execution.candidate])
          await writeImmutableProjectJson(
            project,
            `.goppi/evidence/verifier/${bundle.content_digest.slice(7)}.json`,
            bundle,
          )
        const variant = (bundle: typeof execution.baseline) => ({
          evidence_digest: bundle.content_digest,
          trace_digest: bundle.trace_digest,
          binding_digest: executionBindingDigest(bundle),
        })
        return sealStageExecutionAttestation({
          schema: "goppi.stage_execution_attestation.v1",
          run_id: stageRequest.run_id,
          stage: stageRequest.stage,
          stage_input_digest: stageRequest.stage_input_digest,
          project_config_digest: stageRequest.project_config_digest,
          case_ids: execution.baseline.outcomes.map((outcome) => outcome.case_id),
          baseline: variant(execution.baseline),
          candidate: variant(execution.candidate),
        })
      },
      storeMeasurementReceipt: async (receipt) => {
        await writeImmutableProjectJson(
          project,
          `.goppi/evidence/measurements/${receipt.content_digest.slice(7)}.json`,
          receipt,
        )
        return sealMeasurementReceiptReference({
          schema: "goppi.measurement_receipt_reference.v1",
          run_id: receipt.run_id,
          stage: receipt.stage,
          stage_input_digest: receipt.stage_input_digest,
          receipt_digest: receipt.content_digest,
          storage_key_digest: plan.content_digest,
        })
      },
      attestStoredArtifact: async (artifact) =>
        storedArtifacts.has(artifact.content_digest)
          ? sealStoredArtifactAttestation(
              {
                schema: "goppi.stored_artifact_attestation.v1",
                run_id: artifact.run_id,
                stage: artifact.stage,
                stage_input_digest: artifact.stage_input_digest,
                artifact_digest: artifact.content_digest,
                ledger_digest: plan.content_digest,
              },
              artifactKey,
            )
          : false,
    },
  )
  const alias = `authenticated-${profile}`
  const { reservation } = await publishHistoricalLocalRunReservation(
    project,
    createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      backend: "native",
      alias,
      plan_digest: plan.content_digest,
      execution_identity_digest: executionIdentity,
      run_id: cycle.run_id,
      workspace_namespace: "a".repeat(64),
      baseline_snapshot_digest: `sha256:${"b".repeat(64)}`,
      candidate_snapshot_digest: `sha256:${"c".repeat(64)}`,
    }),
  )
  const result = await publishHistoricalLocalRunResult(
    project,
    {
      schema: "goppi.local_run_result.v1",
      backend: "native",
      reservation,
      cycle,
      profile: resultProfile,
      observations: [],
    },
    key,
  )
  expect(await loadLocalRunResult(project, alias, key)).toEqual(result)
  return { root, project, alias, authenticationTag: result.authentication_tag, runId: cycle.run_id }
}

function bindFixtureVerifiers(
  bundle: ReturnType<typeof runBundle>,
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>,
): ReturnType<typeof runBundle> {
  const { content_digest: _digest, ...payload } = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => {
      const verifier = approved.evalset.cases.find(
        (evalCase) => evalCase.case_id === outcome.case_id,
      )?.verifier
      if (verifier === undefined) throw new Error("fixture verifier missing")
      return {
        ...outcome,
        verifier: {
          verifier_id: verifier.verifier_id,
          verifier_digest: verifier.verifier_digest,
        },
      }
    }),
  }
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}

async function fixture(source = fixtureRoot): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-paired-verify-"))
  roots.push(root)
  await chmod(root, 0o700)
  for (const name of ["rows.jsonl", "execution.json", "schema.json", "manifest.json"] as const) {
    await copyFile(new URL(`${name}.raw`, source), join(root, name))
    await chmod(join(root, name), 0o600)
  }
  return root
}

async function rewriteRows(
  root: string,
  mutate: (
    rows: readonly ReturnType<typeof PairedRunExchangeRowSchema.parse>[],
  ) => readonly unknown[],
): Promise<void> {
  const rows = (await readFile(join(root, "rows.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => PairedRunExchangeRowSchema.parse(JSON.parse(line)))
  const bytes = pairedRowsBytes(mutate(rows).map((row) => PairedRunExchangeRowSchema.parse(row)))
  await writeFile(join(root, "rows.jsonl"), bytes, { mode: 0o600 })
  await rewriteManifestClaim(root, "rows.jsonl", bytes)
}

async function rewriteClosure(
  root: string,
  mutate: (
    rows: readonly ReturnType<typeof PairedRunExchangeRowSchema.parse>[],
    execution: ReturnType<typeof PairedRunExchangeExecutionSchema.parse>,
  ) => Readonly<{ rows: readonly unknown[]; execution: unknown }>,
): Promise<void> {
  const rows = (await readFile(join(root, "rows.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => PairedRunExchangeRowSchema.parse(JSON.parse(line)))
  const execution = PairedRunExchangeExecutionSchema.parse(
    JSON.parse(await readFile(join(root, "execution.json"), "utf8")),
  )
  const changed = mutate(rows, execution)
  const nextRows = changed.rows.map((row) => PairedRunExchangeRowSchema.parse(row))
  const nextExecution = PairedRunExchangeExecutionSchema.parse(changed.execution)
  const rowBytes = pairedRowsBytes(nextRows)
  const executionBytes = pairedExecutionBytes(nextExecution)
  await writeFile(join(root, "rows.jsonl"), rowBytes, { mode: 0o600 })
  await writeFile(join(root, "execution.json"), executionBytes, { mode: 0o600 })
  await rewriteManifestClaims(
    root,
    [
      ["rows.jsonl", rowBytes],
      ["execution.json", executionBytes],
    ],
    nextRows.length,
  )
}

async function rewriteManifestClaim(
  root: string,
  path: "rows.jsonl" | "execution.json" | "schema.json",
  bytes: Buffer,
): Promise<void> {
  await rewriteManifestClaims(root, [[path, bytes]])
}

async function rewriteManifestClaims(
  root: string,
  changes: readonly (readonly ["rows.jsonl" | "execution.json" | "schema.json", Buffer])[],
  rowCount?: number,
): Promise<void> {
  const manifest = PairedRunExchangeManifestSchema.parse(
    JSON.parse(await readFile(join(root, "manifest.json"), "utf8")),
  )
  const changed = new Map(changes)
  const payload = {
    ...manifest,
    ...(rowCount === undefined ? {} : { row_count: rowCount }),
    files: manifest.files.map((claim) => {
      const bytes = changed.get(claim.path)
      return bytes === undefined ? claim : pairedFileClaim(claim.path, bytes)
    }),
  }
  const { content_digest: _old, ...withoutDigest } = payload
  const next = PairedRunExchangeManifestSchema.parse({
    ...withoutDigest,
    content_digest: calculatePairedManifestDigest(withoutDigest),
  })
  await writeFile(join(root, "manifest.json"), pairedManifestBytes(next), { mode: 0o600 })
}

async function inventory(root: string) {
  return Promise.all(
    (await readdir(root)).sort().map(async (name) => {
      const path = join(root, name)
      const stat = await lstat(path)
      const bytes = await readFile(path)
      return [
        name,
        stat.mode & 0o777,
        bytes.length,
        createHash("sha256").update(bytes).digest("hex"),
      ]
    }),
  )
}

function request(cwd: string, args: readonly string[]): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  }
}

function commandRequest(
  cwd: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return { ...request(cwd, args), command }
}
