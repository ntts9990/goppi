import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  BaselineCaseExchangeExportSchema,
  BaselineCaseExchangeManifestSchema,
  BaselineCaseExchangeRowSchema,
  exportBaselineDiscovery,
} from "../../src/application/baseline-discovery/export.js"
import {
  BaselineCaseExchangeExportV2Schema,
  BaselineCaseExchangeRowV2Schema,
  exportBaselineDiscoveryV2,
} from "../../src/application/baseline-discovery/export-v2.js"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { readIdentityBearingObservationArchive } from "../../src/application/observations/identity-archive.js"
import {
  createApplicationCommandService,
  executeApplicationCommand,
} from "../../src/application/orchestration/command-service.js"
import * as immutableArtifacts from "../../src/project/immutable-artifacts.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  type LocalNativeExecutor,
  sealNativeProcessReceipt,
  validateNativeProcessRequest,
} from "../../src/runtime/native-contracts.js"
import { addOrdinaryPrivateFiles } from "../project/ordinary-private-files.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"
import { canaryLocations, runCapturedCli } from "./split-salt-canary.js"

const roots = new Set<string>()

// Removing a project of over 4,096 files took more than the default 10 s on a busy host.
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
}, 60_000)

describe("baseline case exchange", () => {
  it("uses the current scoped CLI export and rejects every retired format selector", async () => {
    const source = await completedBaseline("format-cli", "audit_private")
    const output = await freshOutput("format-current")
    const result = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "run",
      args: ["export-baseline", "--run", source.alias, "--output", output],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: source.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(result.status).toBe("success")
    const beforePresentation = structuredClone(result)
    const human = renderApplicationCommand(result)
    const receiptManifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"))
    expect(human.trimEnd().split("\n")).toEqual([
      "Baseline evidence exchange complete",
      `Output: ${await realpath(output)}`,
      `Baseline run: complete; ${source.caseIds.length} of ${source.caseIds.length} planned cases observed, 0 missing.`,
      `Rows: ${source.caseIds.length}`,
      `Manifest: ${receiptManifest.content_digest}`,
      "Evaluation-set split salt: fixed by the synthetic fixture spec (public by design)",
      "Limitation: split_salt_guessable - the split_policy_digest that exports publish lets a reader guess this salt and compute the split of any guessed case ID. A new evaluation set drafted without split_policy.salt gets a generated salt.",
      "Scope: baseline arm, approved explore cases; scope.json carries case, family, source-kind, verifier, and digest labels; no paired effect is claimed.",
      "Inspect export.json to determine whether private answer bodies were included.",
    ])
    expect(result.data).toMatchObject({
      split_salt: { origin: "synthetic_fixture_fixed", limitations: ["split_salt_guessable"] },
    })
    expect(human).not.toContain("goppi run: success")
    expect(human).not.toMatch(/quality decision|quality improvement|observed_true|observed_false/iu)
    expect(result).toEqual(beforePresentation)
    expect((await readdir(output)).sort()).toEqual([
      "export.json",
      "manifest.json",
      "rows.jsonl",
      "schema.json",
      "scope.json",
    ])
    const scope = JSON.parse(await readFile(join(output, "scope.json"), "utf8"))
    const exported = BaselineCaseExchangeExportV2Schema.parse(
      JSON.parse(await readFile(join(output, "export.json"), "utf8")),
    )
    expect(exported.source.result_schema).toBe("goppi.baseline_discovery_result.v1")
    expect((await stat(output)).mode & 0o777).toBe(0o700)
    for (const filename of await readdir(output))
      expect((await stat(join(output, filename))).mode & 0o777).toBe(0o600)
    expect(scope.approved.classification).toBe("synthetic_fixture")
    expect(scope.cases.map((item: { case_id: string }) => item.case_id)).toEqual(source.caseIds)
    const data = result.data as Record<string, unknown> & { manifest: Record<string, unknown> }
    const tampered = {
      ...result,
      data: {
        ...data,
        manifest: { ...data.manifest, content_digest: `sha256:${"f".repeat(64)}` },
      },
    }
    expect(renderApplicationCommand(tampered as unknown as typeof result)).not.toContain(
      "Baseline evidence exchange complete",
    )
    const malformed = {
      ...result,
      data: { ...data, manifest: { schema: "not-a-baseline-manifest" } },
    }
    expect(renderApplicationCommand(malformed as unknown as typeof result)).not.toContain(
      "Baseline evidence exchange complete",
    )
    const refused = {
      ...result,
      status: "refused" as const,
      code: "COMMAND_FAILED" as const,
      exit_code: 3 as const,
    }
    expect(renderApplicationCommand(refused)).not.toContain("Baseline evidence exchange complete")
    const hostile = {
      ...result,
      data: { ...data, output: "/private/export\n\u001b[2Jforged" },
    }
    expect(renderApplicationCommand(hostile as unknown as typeof result)).toContain(
      "Output: /private/export\\x0a\\x1b[2Jforged",
    )
    expect(renderApplicationCommand(hostile as unknown as typeof result)).not.toContain("\u001b")

    const retiredArguments = [
      ["--format", "v1"],
      ["--format", "v2"],
      ["--format", "invalid"],
      ["--format"],
      ["--format=v1"],
      ["--format=v2"],
      ["--format", "v2", "--format", "v2"],
      ["--include-answers", "--include-answers"],
    ] as const
    for (const [index, retired] of retiredArguments.entries()) {
      const retiredOutput = await freshOutput(`format-retired-${index}`)
      const result = await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args: ["export-baseline", "--run", source.alias, "--output", retiredOutput, ...retired],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: source.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
      expect(result).toMatchObject({
        status: "refused",
        data: { application_code: "CLI_USAGE_INVALID" },
      })
      await expect(stat(retiredOutput)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("completes, inspects and exports a baseline whose object directory holds over 4,096 files", async () => {
    const source = await preparedBaseline("many-objects", "audit_private")
    const objects = await addOrdinaryPrivateFiles(
      source.root,
      ".goppi/observations/private/objects/sha256",
    )
    const before = await readdir(objects)

    await executeBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      authorization: source.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: fakeNativeExecutorFactory(),
    })

    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("a stored baseline is read without a live command")
      },
      executeLocalCommand: createLocalCommandPort({}),
    })
    const run = (command: "baseline" | "run", args: readonly string[]) =>
      service({
        schema: "goppi.command_request.v1",
        command,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: source.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
    expect(await run("baseline", ["inspect", "--run", source.alias])).toMatchObject({
      status: "success",
      data: { state: "complete", fresh_attempts_started_by_inspection: 0 },
    })
    const output = await freshOutput("many-objects")
    expect(
      await run("run", ["export-baseline", "--run", source.alias, "--output", output]),
    ).toMatchObject({ status: "success" })
    expect(await readRows(output)).toHaveLength(source.caseIds.length)
    // The other files stay where they were.
    const after = new Set(await readdir(objects))
    expect(before.filter((name) => !after.has(name))).toEqual([])
  }, 60_000)

  it("keeps the manifest contract pure and wires presentation to that owner", async () => {
    const contract = await readFile(
      new URL(
        "../../src/application/baseline-discovery/export-manifest-contract.ts",
        import.meta.url,
      ),
      "utf8",
    )
    const imports = [...contract.matchAll(/from "([^"]+)"/gu)].map((match) => match[1]).sort()
    expect(imports).toEqual([
      "../../content-addressing/canonical-json.js",
      "../../content-addressing/length-prefixed-sha256.js",
      "../../contracts/common.js",
      "zod",
    ])
    expect(contract).not.toMatch(/node:|process\.|baseline-discovery\/(?:store|service|export)/u)

    const presentation = await readFile(
      new URL("../../src/application/command-presentation.ts", import.meta.url),
      "utf8",
    )
    expect(presentation).toContain('from "./baseline-discovery/export-manifest-contract.js"')
    for (const exporter of ["export.ts", "export-v2.ts"]) {
      const source = await readFile(
        new URL(`../../src/application/baseline-discovery/${exporter}`, import.meta.url),
        "utf8",
      )
      expect(source).toContain('from "./export-manifest-contract.js"')
    }
  })

  it("archives authenticated observation references with identity only on explicit request", async () => {
    const source = await completedBaseline("identity-cli", "audit_private")
    const { identity } = await enrollProjectDataIdentity(source.root)
    const output = await freshOutput("identity-archive")
    const result = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "run",
      args: ["archive-identity", "--run", source.alias, "--output", output],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: source.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(result).toMatchObject({
      status: "success",
      data: {
        schema: "goppi.identity_observation_archive.v2",
        source_data_identity: identity,
        execution_authority: "not_included",
      },
    })
    const data = result.data as { identity_archive_id: string }
    const archive = await readIdentityBearingObservationArchive(output, data.identity_archive_id)
    expect(archive.source_data_identity).toEqual(identity)
  })

  it("exports one answer-free baseline row per planned case and binds every file", async () => {
    const source = await completedBaseline("exchange-default", "audit_private")
    const output = await freshOutput("default")
    const exported = await exportBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      outputRoot: output,
      generatedAt: "2026-10-11T12:00:00.000Z",
    })
    const legacyHuman = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "run",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        data: exported,
      }),
    )
    expect(legacyHuman).toContain("Baseline evidence exchange complete")
    expect(legacyHuman).toContain("the validated manifest has no scope.json")
    expect(legacyHuman).toContain("approved case metadata is unavailable")
    expect(legacyHuman).not.toContain("scope.json carries")

    expect(exported.rows).toBe(source.caseIds.length)
    const rows = await readRows(output)
    expect(rows.map((row) => row.case_id)).toEqual(source.caseIds)
    expect(rows.every((row) => row.arm === "baseline" && row.repeat_index === 0)).toBe(true)
    expect(rows.every((row) => row.outcome.primary_status === "observed_true")).toBe(true)
    expect(
      rows.every(
        (row) =>
          !row.answer.included &&
          row.answer.availability === "omitted_by_default" &&
          row.usage.reported_cost === null,
      ),
    ).toBe(true)
    expect(
      BaselineCaseExchangeRowSchema.safeParse({
        ...rows[0],
        usage: {
          status: "unknown",
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          cache_read_tokens: null,
          cache_write_tokens: null,
          reported_cost: 0,
          cost_unit: "USD",
          source: "runner_unknown_cost",
          lower_bound: true,
          missing_values_are_zero: false,
        },
      }).success,
    ).toBe(false)

    const manifest = BaselineCaseExchangeManifestSchema.parse(
      JSON.parse(await readFile(join(output, "manifest.json"), "utf8")),
    )
    expect(manifest.source_result_digest).toBe(source.resultDigest)
    for (const file of manifest.files) {
      const bytes = await readFile(join(output, file.path))
      expect(file.bytes).toBe(bytes.byteLength)
      expect(file.sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`)
    }
    expect(manifest.files.map((file) => file.path)).toEqual([
      "export.json",
      "rows.jsonl",
      "schema.json",
    ])
    expect(
      BaselineCaseExchangeManifestSchema.safeParse({
        ...manifest,
        files: [manifest.files[0], manifest.files[0], manifest.files[2]],
      }).success,
    ).toBe(false)
    const metadata = JSON.parse(await readFile(join(output, "export.json"), "utf8"))
    expect(BaselineCaseExchangeExportSchema.parse(metadata)).toEqual(metadata)
    expect(metadata).toMatchObject({
      counts: { planned: source.caseIds.length, observed_true: source.caseIds.length, missing: 0 },
      aggregate_cost: {
        unit: "USD",
        source: "deterministic_runner_no_model_cost",
        missing_values_are_zero: false,
      },
      claims: {
        paired_effect_claimed: false,
        human_approval_claimed: false,
        producer_scores_independently_regraded: false,
        native_receipt_authentication_checked_by_exporter: false,
      },
    })
    await expect(
      exportBaselineDiscovery({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: output,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })

    const commandOutput = await freshOutput("command")
    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("export must stay on the read-only application path")
      },
    })
    const command = await service({
      schema: "goppi.command_request.v1",
      command: "run",
      args: ["export-baseline", "--run", source.alias, "--output", commandOutput],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: source.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(command).toMatchObject({
      status: "success",
      data: { output: await realpath(commandOutput), rows: source.caseIds.length },
    })
    expect(await readRows(commandOutput)).toHaveLength(source.caseIds.length)
  })

  it("includes retained private answers only when explicitly requested", async () => {
    const source = await completedBaseline("exchange-answers", "audit_private")
    const output = await freshOutput("answers")
    await exportBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      outputRoot: output,
      includeAnswers: true,
    })

    const rows = await readRows(output)
    expect(rows.every((row) => row.answer.included)).toBe(true)
    expect(rows.map((row) => row.answer.value)).toEqual(
      source.caseIds.map((caseId) => `answer:${caseId}`),
    )

    const commandOutput = await freshOutput("answers-command")
    const command = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "run",
      args: [
        "export-baseline",
        "--run",
        source.alias,
        "--output",
        commandOutput,
        "--include-answers",
      ],
      format: "human",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: source.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    const human = renderApplicationCommand(command)
    expect(human).toContain("Baseline evidence exchange complete")
    expect(human).toContain(
      "Inspect export.json to determine whether private answer bodies were included.",
    )
    expect(human).not.toContain("Answers omitted")
    for (const caseId of source.caseIds) expect(human).not.toContain(`answer:${caseId}`)
  })

  it("classifies baseline export destination refusals consistently in JSON and human output", async () => {
    const source = await completedBaseline("exchange-destination-refusal", "audit_private")
    const existing = await freshOutput("existing-current")
    await mkdir(existing, { mode: 0o700 })
    const missingParent = await freshOutput("missing-parent-current")
    const cases = [
      { name: "existing", output: existing },
      { name: "missing-parent", output: join(missingParent, "exchange") },
    ] as const
    for (const sample of cases) {
      const result = await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args: ["export-baseline", "--run", source.alias, "--output", sample.output],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: source.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
      expect(result).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { storage_code: "BASELINE_EXCHANGE_OUTPUT_INVALID" },
      })
      const human = renderApplicationCommand(result)
      expect(human).toContain("BASELINE_EXCHANGE_OUTPUT_INVALID")
      expect(human).toContain(
        "Choose a fresh absolute output outside the project with an existing writable parent.",
      )
      expect(human).not.toContain("private destination canary")
      const unknown = {
        ...result,
        data: { storage_code: "private destination canary" },
      }
      expect(renderApplicationCommand(unknown as unknown as typeof result)).toBe(
        "goppi run: refused (COMMAND_FAILED, exit 3)\n",
      )
      if (sample.name === "existing") expect(await readdir(existing)).toEqual([])
      else await expect(stat(missingParent)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("keeps actual v1/v2 publication failures in the output category with exact prefix state", async () => {
    const source = await completedBaseline("exchange-publication-refusal", "audit_private")

    const originalBatch = immutableArtifacts.writeImmutableProjectBatch
    const batchSpy = vi
      .spyOn(immutableArtifacts, "writeImmutableProjectBatch")
      .mockImplementation(async (root, entries) => {
        await originalBatch(root, entries.slice(0, 1))
        throw new Error("private mid-batch canary")
      })
    const partialOutput = await freshOutput("publication-v1-partial")
    await expect(
      exportBaselineDiscovery({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: partialOutput,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    batchSpy.mockRestore()
    await expect(readFile(join(partialOutput, "export.json"), "utf8")).resolves.toBeTruthy()
    await expect(stat(join(partialOutput, "rows.jsonl"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(join(partialOutput, "manifest.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const originalManifest = immutableArtifacts.writeImmutableProjectJson
    const beforeManifestSpy = vi
      .spyOn(immutableArtifacts, "writeImmutableProjectJson")
      .mockRejectedValue(new Error("private pre-manifest canary"))
    const beforeManifestOutput = await freshOutput("publication-v2-before-manifest")
    await expect(
      exportBaselineDiscoveryV2({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: beforeManifestOutput,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    beforeManifestSpy.mockRestore()
    expect((await readdir(beforeManifestOutput)).sort()).toEqual([
      "export.json",
      "rows.jsonl",
      "schema.json",
      "scope.json",
    ])

    const afterManifestSpy = vi
      .spyOn(immutableArtifacts, "writeImmutableProjectJson")
      .mockImplementation(async (...args) => {
        await originalManifest(...args)
        throw new Error("private post-manifest canary")
      })
    const afterManifestOutput = await freshOutput("publication-v1-after-manifest")
    await expect(
      exportBaselineDiscovery({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: afterManifestOutput,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    afterManifestSpy.mockRestore()
    expect((await readdir(afterManifestOutput)).sort()).toEqual([
      "export.json",
      "manifest.json",
      "rows.jsonl",
      "schema.json",
    ])
  })

  it("refuses requested answers that the source retention policy did not keep", async () => {
    const source = await completedBaseline("exchange-verdict", "verdict_only")
    const output = await freshOutput("verdict")
    await expect(
      exportBaselineDiscovery({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: output,
        includeAnswers: true,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_ANSWER_UNAVAILABLE" })
    const defaultOutput = await freshOutput("verdict-default")
    await expect(
      exportBaselineDiscovery({
        projectRoot: source.root,
        alias: source.alias,
        outputRoot: defaultOutput,
      }),
    ).resolves.toMatchObject({ rows: source.caseIds.length })
    expect((await readRows(defaultOutput)).map((row) => row.answer)).toEqual(
      source.caseIds.map(() => ({ included: false, availability: "not_retained" })),
    )
  })

  it("emits explicit missing rows without turning absent cost into zero", async () => {
    const source = await preparedBaseline("exchange-missing", "audit_private")
    const result = await executeBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      authorization: { ...source.grant, max_fresh_runner_attempts: 1 },
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: fakeNativeExecutorFactory(),
    })
    // The grant admits one session. It finished, so it is graded; the other never started.
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "budget",
      stop: { cause: "rollout_budget" },
      observed_cases: 1,
      observed_true: 1,
      missing: 1,
    })
    const output = await freshOutput("missing")
    await exportBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      outputRoot: output,
      includeAnswers: true,
    })

    const rows = await readRows(output)
    expect(rows).toHaveLength(source.caseIds.length)
    // The session that never started stays missing: it is not a pass and not a failure.
    expect(rows.map((row) => [row.attempt.status, row.outcome.primary_status]).sort()).toEqual([
      ["available", "observed_true"],
      ["missing", "missing"],
    ])
    expect(rows.find((row) => row.attempt.status === "available")?.answer.availability).toBe(
      "included_private",
    )
    expect(rows.find((row) => row.attempt.status === "missing")?.answer).toEqual({
      included: false,
      availability: "missing",
    })
    const metadata = JSON.parse(await readFile(join(output, "export.json"), "utf8"))
    expect(metadata.aggregate_cost).toMatchObject({
      status: "known_zero",
      value: 0,
      source: "deterministic_runner_no_model_cost",
      missing_values_are_zero: false,
    })
  })

  it("routes a partial raw answer refusal to false while a later unavailable verifier stays missing", async () => {
    const source = await preparedBaseline("exchange-partial-refusal", "audit_private")
    const result = await executeBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      authorization: source.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: fakeNativeExecutorFactory({
        verifierOutcomes: [{ kind: "indeterminate", reason: "answer_malformed" }],
        unavailableVerifierAt: 2,
      }),
    })
    expect(result).toMatchObject({ observed_false: 1, missing: 1 })
    const output = await freshOutput("partial-refusal")
    await exportBaselineDiscovery({
      projectRoot: source.root,
      alias: source.alias,
      outputRoot: output,
    })
    const rows = await readRows(output)
    expect(rows.map((row) => row.outcome.primary_status)).toEqual(["observed_false", "missing"])
    expect(rows.every((row) => row.attempt.status === "available")).toBe(true)
  })

  it("fails cumulative source bounds before publishing the completion manifest", async () => {
    const source = await completedBaseline("exchange-source-limit", "audit_private")
    const output = await freshOutput("source-limit")
    await expect(
      exportBaselineDiscovery(
        { projectRoot: source.root, alias: source.alias, outputRoot: output },
        { maxSourceBytes: 1 },
      ),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_SOURCE_INVALID" })
    await expect(stat(join(output, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe("baseline exchanges, observation archives and the evaluation-set split salt", () => {
  it("keeps the salt out of every output tree and of both output forms", async () => {
    const salt = "split-salt-canary-6b1e93c0d7a54f28"
    const source = await completedBaseline("salt-canary", "audit_private", { splitSalt: salt })
    await enrollProjectDataIdentity(source.root)
    expect(await canaryLocations(join(source.root, ".goppi/evalset/approved"), salt)).not.toEqual(
      [],
    )
    const parent = await mkdtemp(join(tmpdir(), "goppi-baseline-salt-canary-"))
    roots.add(parent)
    const commands = (format: string) => [
      ["export-baseline", "--run", source.alias, "--output", join(parent, `baseline${format}`)],
      [
        "export-baseline",
        "--run",
        source.alias,
        "--output",
        join(parent, `baseline-answers${format}`),
        "--include-answers",
      ],
      ["archive", "--run", source.alias, "--output", join(parent, `archive${format}`)],
      [
        "archive-identity",
        "--run",
        source.alias,
        "--output",
        join(parent, `archive-identity${format}`),
      ],
      ["archive-store", "--output", join(parent, `archive-store${format}`), "--writers-quiesced"],
    ]

    const runs = []
    for (const format of ["--json", "--human"])
      for (const args of commands(format))
        runs.push(await runCapturedCli(["run", ...args, format], source.root))

    expect(runs.map(({ exit }) => exit)).toEqual(runs.map(() => 0))
    for (const { stdout, stderr } of runs) expect(`${stdout}${stderr}`).not.toContain(salt)
    expect(await readdir(parent)).toHaveLength(10)
    expect(await canaryLocations(parent, salt)).toEqual([])
  }, 60_000)

  it("names a generated salt as generated and outside the exchange, in JSON and human form", async () => {
    const source = await completedBaseline("generated-salt", "audit_private", {
      generatedSplitSalt: true,
    })
    const parent = await mkdtemp(join(tmpdir(), "goppi-baseline-generated-salt-"))
    roots.add(parent)
    const exported = (format: string) =>
      runCapturedCli(
        ["run", "export-baseline", "--run", source.alias, "--output", join(parent, format), format],
        source.root,
      )

    const json = await exported("--json")
    const human = await exported("--human")

    expect([json.exit, human.exit]).toEqual([0, 0])
    expect(JSON.parse(json.stdout).data.split_salt).toEqual({
      origin: "csprng_generated",
      limitations: [],
    })
    expect(human.stdout).toContain(
      "\nEvaluation-set split salt: generated by goppi; not in this exchange\nScope: ",
    )
    expect(human.stdout).not.toContain("Limitation:")
  }, 60_000)
})

async function completedBaseline(
  alias: string,
  retention: "audit_private" | "verdict_only",
  fixtureOptions: Parameters<typeof createNativeAaFixture>[0] = {},
) {
  const source = await preparedBaseline(alias, retention, fixtureOptions)
  const result = await executeBaselineDiscovery({
    projectRoot: source.root,
    alias,
    authorization: source.grant,
    now: new Date("2026-10-11T01:00:00.000Z"),
    createExecutor: fakeNativeExecutorFactory(),
  })
  return { ...source, resultDigest: result.content_digest }
}

async function preparedBaseline(
  alias: string,
  retention: "audit_private" | "verdict_only",
  fixtureOptions: Parameters<typeof createNativeAaFixture>[0] = {},
) {
  const fixture = await createNativeAaFixture(fixtureOptions)
  roots.add(fixture.root)
  const plan = {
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
    retention_profile: retention,
  }
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan,
  })
  return {
    root: fixture.root,
    alias,
    caseIds: [...preparation.approved.explore_case_ids],
    grant: {
      schema: "goppi.baseline_execution_grant.v1" as const,
      authorization_id: `${alias}-grant`,
      run_alias: alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "exchange-test-reviewer",
      authorized_at: "2026-10-11T00:00:00.000Z",
      expires_at: "2026-10-12T00:00:00.000Z",
      max_fresh_runner_attempts: preparation.approved.explore_case_ids.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
  }
}

async function freshOutput(name: string): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), `goppi-${name}-`))
  roots.add(parent)
  return join(parent, "exchange")
}

async function readRows(output: string) {
  const lines = (await readFile(join(output, "rows.jsonl"), "utf8")).trimEnd().split("\n")
  return lines.map((line) => {
    const value = JSON.parse(line)
    return value.schema === "goppi.baseline_case_exchange.row.v2"
      ? BaselineCaseExchangeRowV2Schema.parse(value)
      : BaselineCaseExchangeRowSchema.parse(value)
  })
}

function fakeNativeExecutorFactory(
  options: Readonly<{
    verifierOutcomes?: readonly unknown[]
    unavailableVerifierAt?: number
  }> = {},
) {
  return (): LocalNativeExecutor => {
    let verifierCalls = 0
    return {
      execute: async (request) => {
        const validated = validateNativeProcessRequest(request)
        if (!validated.ok) throw new Error(validated.code)
        let stdout: string
        if (request.operation === "verifier") {
          verifierCalls += 1
          if (verifierCalls === options.unavailableVerifierAt)
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
          const protocol = JSON.parse(request.stdin.content)
          const expected = protocol.expected
          stdout = JSON.stringify({
            schema: "goppi.verifier_response.v2",
            case_id: expected.case_id,
            run_id: expected.run_id,
            variant_id: expected.variant_id,
            config_hash: expected.config_hash,
            trace_digest: expected.trace_digest,
            verifier: expected.verifier,
            verifier_runtime_digest: expected.verifier_runtime_digest,
            outcome: options.verifierOutcomes?.[verifierCalls - 1] ?? {
              kind: "binary",
              value: true,
            },
          })
        } else {
          stdout = String(JSON.parse(request.stdin.content).answer)
        }
        const stdoutDigest = digest(stdout)
        const stderrDigest = digest("")
        return {
          kind: "observed",
          process: { kind: "completed", exitCode: 0, stdout, stderr: "" },
          output: capturedOutput(stdout),
          cleanup: "complete",
          receipt: sealNativeProcessReceipt({
            schema: "goppi.native_process_receipt.v1",
            backend: "native",
            evidence_class: "trusted_local_operator_observation",
            attempt_id: request.attempt_id,
            request_digest: validated.requestDigest,
            executable_digest: request.executable.content_digest,
            executable_source: "verified_host_system_path",
            profile_identity_digest: request.profile_identity_digest,
            snapshot_digest: request.harness_snapshot.source_digest,
            platform: process.platform === "linux" ? "linux" : "darwin",
            architecture: process.arch,
            process_instance_id: null,
            observed_pid: null,
            observed_pgid: null,
            observed_start_token: null,
            termination_reason: "completed",
            exit_code: 0,
            exit_signal: null,
            output_available: true,
            stdout: {
              bytes: Buffer.byteLength(stdout),
              digest: stdoutDigest,
              truncated: false,
            },
            stderr: { bytes: 0, digest: stderrDigest, truncated: false },
            observed_started_at: "2026-10-11T00:00:00.000Z",
            observed_finished_at: "2026-10-11T00:00:01.000Z",
            duration_ms: 1_000,
          }),
        }
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
    }
  }
}

function digest(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
