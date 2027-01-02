import { createHash } from "node:crypto"
import { lstat, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { BASELINE_PLAN_STDOUT_BYTES } from "../../../src/application/baseline-discovery/authoring.js"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { readNativePiBaseIdentityForProfile } from "../../../src/application/live-execution/native-pi-identity.js"
import {
  LocalNativeCyclePlanAuthoringSchema,
  loadLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import {
  authorPairedPlanDraft,
  isPairedPlanCliCaseId,
} from "../../../src/application/live-execution/paired-plan-authoring.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { importLocalProposal } from "../../../src/application/live-execution/proposal-import.js"
import { storeLocalReference } from "../../../src/application/live-execution/references.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { VerifierEvidenceBundleSchema } from "../../../src/binding/types.js"
import { runCli } from "../../../src/cli/run.js"
import { loadApprovedEvalset } from "../../../src/evalset/storage.js"
import { GateClaimPolicyPayloadSchema } from "../../../src/evidence/gate-claim-policy.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../../src/runtime/native-executor.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { createFixture } from "../cycle-fixtures.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
} from "./historical-run-artifacts.js"

/** Counts the reads and changes nothing. */
vi.mock("../../../src/evalset/storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/evalset/storage.js")>()
  return { ...actual, loadApprovedEvalset: vi.fn(actual.loadApprovedEvalset) }
})

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("paired plan draft authoring", () => {
  it("refuses case IDs that cannot round-trip through the CLI before reading a source", async () => {
    expect(isPairedPlanCliCaseId("reviewed case:한글")).toBe(true)
    for (const caseId of ["--case-a", "--human", "line\nbreak", "a\u202eb"]) {
      expect(isPairedPlanCliCaseId(caseId)).toBe(false)
      await expect(
        authorPairedPlanDraft(
          {
            projectRoot: "/nonexistent-paired-plan-project",
            proposal: "proposal",
            alias: "baseline",
            caseId,
            repeats: "1",
          },
          baselineFailureSource,
        ),
      ).rejects.toMatchObject({ code: "PAIRED_PLAN_DRAFT_INPUT_INVALID" })
    }
  })

  it("presents an unaddressable imported case without a weaker next command", () => {
    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "propose",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: {
          schema: "goppi.local_command_output.v1",
          action: "proposal_import",
          next_action_limitation: "case_id_not_cli_addressable",
        },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toContain("No plan-draft command is available")
    expect(human).not.toContain("Next:")
    expect(human).not.toContain("plan seal")
  })

  it("routes a real config command and creates one private unfinished source-bound worksheet", async () => {
    const value = await pairedPlanFixture()
    const execute = createLocalCommandPort({})
    const service = createApplicationCommandService({
      executeLiveCommand: async () => ({
        status: "setup_incomplete",
        code: "ISOLATED_EXECUTION_UNAVAILABLE",
        exit_code: 2,
      }),
      executeLocalCommand: execute,
    })
    const args = [
      "plan",
      "draft",
      "--proposal",
      value.proposalAlias,
      "--run",
      value.runAlias,
      "--case",
      value.caseId,
      "--repeats",
      "2",
    ]

    const output = { stdout: "", stderr: "" }
    const exitCode = await runCli(
      ["config", ...args, "--json"],
      {
        cwd: value.root,
        env: {},
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout: (text) => {
          output.stdout += text
        },
        stderr: (text) => {
          output.stderr += text
        },
      },
      service,
    )
    expect(exitCode, JSON.stringify(output)).toBe(0)
    expect(output.stderr).toBe("")
    const outcome = JSON.parse(output.stdout)
    expect(outcome).toMatchObject({
      action: "native_plan_draft",
      draft_status: "created",
      proposal_digest: value.proposalDigest,
      source_result_digest: value.resultDigest,
      case_id: value.caseId,
      repeats: 2,
      review_fields: ["measurement_policy", "gate_policy"],
      analysis_method: "paired_binary_score_v1",
      interval_method: "tango_score_interval",
      next_action: expect.stringContaining(
        "After completing and reviewing measurement_policy and gate_policy, seal:",
      ),
    })
    const data = outcome as { output_path: string; plan_id: string }
    expect(data.output_path).toMatch(/^\.goppi\/authoring\/native-plan-[a-f0-9]{64}\.json$/u)
    expect(data.plan_id).toMatch(/^paired-plan-[a-f0-9]{64}$/u)
    const human = { stdout: "", stderr: "" }
    expect(
      await runCli(
        ["config", ...args, "--human"],
        {
          cwd: value.root,
          env: {},
          platform: process.platform,
          nodeVersion: process.versions.node,
          stdout: (text) => {
            human.stdout += text
          },
          stderr: (text) => {
            human.stderr += text
          },
        },
        service,
      ),
    ).toBe(0)
    expect(human.stderr).toBe("")
    expect(human.stdout).toContain(data.output_path)
    expect(human.stdout).toContain(data.plan_id)
    expect(human.stdout).toContain(value.resultDigest)
    expect(human.stdout).toContain("Required review fields: measurement_policy, gate_policy.")
    expect(human.stdout).toContain("paired_binary_score_v1; interval: tango_score_interval")
    expect(human.stdout).toContain(outcome.next_action)
    const path = join(value.root, data.output_path)
    expect((await lstat(path)).mode & 0o777).toBe(0o600)
    const worksheet = JSON.parse(await readFile(path, "utf8"))
    expect(worksheet).toMatchObject({
      // A new worksheet seals the per-case arm order.
      schema: "goppi.local_native_cycle_plan_authoring.v2",
      backend: "native",
      plan_id: data.plan_id,
      approved_draft: value.approvedDraftDigest,
      proposal: value.proposalDigest,
      runner: value.runner,
      verifier: value.verifier,
      // The draft copies the limits of the baseline plan, so a new plan gets the new limit.
      resources: { ...value.resources, stdout_bytes: 67_108_864 },
      repeats: 2,
      measurement_policy: {
        schema: "goppi.measurement_policy.v2",
        profile: "stable",
        expected_repeats: 2,
        stable_claims: [
          "catastrophe_absence",
          "target_improvement",
          "non_regression",
          "confirmation_readiness",
          "evaluation_reliability",
          "data_completeness",
          "selection_validity",
        ],
        primary_metric: {
          kind: "paired_binary_task_success_rate",
          success_source: "independent_verifier",
          analysis_unit: "case",
          contrast: "candidate_minus_baseline",
        },
        fixed_horizon: {
          alpha: null,
          minimum_meaningful_improvement: null,
          non_inferiority_margin: null,
          minimum_pairs: null,
        },
        completeness: { maximum_case_drop_rate: null },
        primary_inference_repeat_index: 0,
        confirmation: { mode: "disabled" },
        aa: {
          alpha: null,
          max_false_fail_probability: null,
          minimum_splits: null,
          minimum_agreement: null,
        },
      },
      gate_policy: {
        schema: "goppi.gate_claim_policy.v1",
        required_claims: { same_batch: null, held_in: null, held_out: null },
      },
    })
    expect(worksheet.measurement_policy.aa.max_false_fail_probability).toBeNull()
    expect(MeasurementPolicyV2Schema.safeParse(worksheet.measurement_policy).success).toBe(false)
    expect(GateClaimPolicyPayloadSchema.safeParse(worksheet.gate_policy).success).toBe(false)
    expect(LocalNativeCyclePlanAuthoringSchema.safeParse(worksheet).success).toBe(false)
    const refused = await execute(
      commandRequest(value.root, ["plan", "seal", "--spec", data.output_path]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        invalid_fields: [
          "measurement_policy.fixed_horizon.alpha",
          "measurement_policy.fixed_horizon.minimum_meaningful_improvement",
          "measurement_policy.fixed_horizon.non_inferiority_margin",
          "measurement_policy.fixed_horizon.minimum_pairs",
          "measurement_policy.completeness.maximum_case_drop_rate",
          "measurement_policy.aa.alpha",
          "measurement_policy.aa.max_false_fail_probability",
          "measurement_policy.aa.minimum_splits",
        ],
      },
    })
    await expect(lstat(join(value.root, ".goppi/native-plans"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      lstat(join(value.root, `.goppi/local-references/plan/${data.plan_id}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const refusedHuman = { stdout: "", stderr: "" }
    expect(
      await runCli(
        [
          "config",
          "plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          data.output_path,
          "--human",
        ],
        {
          cwd: value.root,
          env: {},
          platform: process.platform,
          nodeVersion: process.versions.node,
          stdout: (text) => {
            refusedHuman.stdout += text
          },
          stderr: (text) => {
            refusedHuman.stderr += text
          },
        },
        service,
      ),
    ).toBe(3)
    expect(refusedHuman.stderr).toBe("")
    const refusedFields =
      typeof refused.data === "object" && refused.data !== null && !Array.isArray(refused.data)
        ? Reflect.get(refused.data, "invalid_fields")
        : undefined
    expect(Array.isArray(refusedFields)).toBe(true)
    if (!Array.isArray(refusedFields)) throw new Error("missing refusal field diagnostics")
    for (const field of refusedFields) expect(refusedHuman.stdout).toContain(field)

    worksheet.measurement_policy = {
      ...value.measurementPolicy,
      expected_repeats: 2,
      aa: { ...value.measurementPolicy.aa, max_false_fail_probability: null },
    }
    worksheet.gate_policy = value.gatePolicy
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    await expect(
      execute(commandRequest(value.root, ["plan", "seal", "--spec", data.output_path])),
    ).resolves.toMatchObject({
      status: "refused",
      data: { invalid_fields: ["measurement_policy.aa.max_false_fail_probability"] },
    })
    worksheet.measurement_policy = {
      ...value.measurementPolicy,
      expected_repeats: 2,
      aa: { ...value.measurementPolicy.aa, max_false_fail_probability: 0.05 },
    }
    worksheet.gate_policy = value.gatePolicy
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    vi.mocked(loadApprovedEvalset).mockClear()
    const sealed = await execute(
      commandRequest(value.root, ["plan", "seal", "--spec", data.output_path]),
    )
    // The check of the plan and the limitations use the same approved cases.
    expect(loadApprovedEvalset).toHaveBeenCalledTimes(1)
    expect(sealed).toMatchObject({
      status: "success",
      data: { action: "native_plan_seal", alias: data.plan_id, model_contacted: false },
    })
    const resealed = await execute(
      commandRequest(value.root, ["plan", "seal", "--spec", data.output_path]),
    )
    expect(resealed).toEqual(sealed)
    // Two held-in cases and one held-out case: no result of so few pairs passes at these thresholds.
    expect(sealed.data).toHaveProperty("limitations", [
      "The improvement criterion can never pass: goppi's rule needs at least 3 complete pairs, but only 2 held-in cases are approved. The non-inferiority criterion can never pass: goppi's rule needs at least 3 complete pairs, but only 1 held-out case is approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers rejected. Approve more cases and seal a new plan.",
    ])
    await expect(lstat(join(value.root, ".goppi/runs/by-alias"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(lstat(join(value.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    worksheet.plan_id = `${data.plan_id}-second`
    worksheet.measurement_policy.fixed_horizon = {
      ...value.measurementPolicy.fixed_horizon,
      non_inferiority_margin: 0.9,
    }
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    const second = await execute(
      commandRequest(value.root, ["plan", "seal", "--spec", data.output_path]),
    )
    expect(second).toMatchObject({
      status: "success",
      data: {
        action: "native_plan_seal",
        alias: worksheet.plan_id,
        model_contacted: false,
        // With margin 0.9, one held-out case is enough. The run stops before it.
        limitations: [
          "The improvement criterion can never pass: goppi's rule needs at least 3 complete pairs, but only 2 held-in cases are approved. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers rejected. Approve more cases and seal a new plan.",
        ],
      },
    })
    await reserveGuidedRuns(value.root, [sealed.data, second.data])

    // The seal checks the executables before it reads the approved cases.
    worksheet.plan_id = `${data.plan_id}-third`
    worksheet.verifier.executable.content_digest = `sha256:${"a".repeat(64)}`
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    vi.mocked(loadApprovedEvalset).mockClear()
    await expect(
      execute(commandRequest(value.root, ["plan", "seal", "--spec", data.output_path])),
    ).resolves.toMatchObject({
      status: "refused",
      data: { failure_code: "EXECUTABLE_IDENTITY_MISMATCH" },
    })
    expect(loadApprovedEvalset).not.toHaveBeenCalled()
  }, 60_000)

  it("preserves an authored worksheet and refuses wrong sources without new output", async () => {
    const value = await pairedPlanFixture()
    const execute = createLocalCommandPort({})
    const args = [
      "plan",
      "draft",
      "--proposal",
      value.proposalDigest,
      "--run",
      value.runAlias,
      "--case",
      value.caseId,
      "--repeats",
      "2",
    ]
    const first = await execute(commandRequest(value.root, args))
    expect(first.status).toBe("success")
    const path = join(value.root, (first.data as { output_path: string }).output_path)
    const existing = JSON.parse(await readFile(path, "utf8"))
    // A removed v1 worksheet at the output path is refused without overwriting the file.
    const legacy = { ...existing, schema: "goppi.local_native_cycle_plan_authoring.v1" }
    const legacyBytes = `${JSON.stringify(legacy)}\n`
    await writeFile(path, legacyBytes, { mode: 0o600 })
    await expect(execute(commandRequest(value.root, args))).resolves.toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      },
    })
    expect(await readFile(path, "utf8")).toBe(legacyBytes)

    existing.measurement_policy = null
    existing.gate_policy = null
    const authored = `${JSON.stringify(existing)} \n`
    await writeFile(path, authored, { mode: 0o600 })

    const repeated = await execute(commandRequest(value.root, args))
    expect(repeated).toMatchObject({
      status: "success",
      data: { draft_status: "existing_preserved" },
    })
    expect(await readFile(path, "utf8")).toBe(authored)

    const alternate = await execute(commandRequest(value.root, [...args.slice(0, -1), "3"]))
    expect(alternate).toMatchObject({ status: "success", data: { draft_status: "created" } })
    const alternatePath = join(value.root, (alternate.data as { output_path: string }).output_path)
    expect(alternatePath).not.toBe(path)
    expect(JSON.parse(await readFile(alternatePath, "utf8"))).toMatchObject({ repeats: 3 })
    expect(await readFile(path, "utf8")).toBe(authored)

    const changedWorksheet = JSON.parse(authored)
    changedWorksheet.approved_draft = `sha256:${"f".repeat(64)}`
    const changedBytes = `${JSON.stringify(changedWorksheet)}\n`
    await writeFile(path, changedBytes, { mode: 0o600 })
    await expect(execute(commandRequest(value.root, args))).resolves.toMatchObject({
      status: "refused",
      data: { failure_code: "PAIRED_PLAN_DRAFT_OUTPUT_INVALID" },
    })
    expect(await readFile(path, "utf8")).toBe(changedBytes)

    for (const changedArgs of [
      args.map((item) => (item === value.caseId ? `${value.caseId}-wrong` : item)),
      args.map((item) => (item === value.runAlias ? `${value.runAlias}-wrong` : item)),
      args.map((item) => (item === "2" ? "0" : item)),
      args.map((item) => (item === "2" ? "101" : item)),
    ]) {
      await expect(execute(commandRequest(value.root, changedArgs))).resolves.toMatchObject({
        status: "refused",
      })
    }
    expect(await readFile(path, "utf8")).toBe(changedBytes)
  }, 60_000)

  it("reports reviewed policy field paths and refuses every incomplete or invalid seal before writes", async () => {
    const value = await pairedPlanFixture()
    const execute = createLocalCommandPort({})
    const drafted = await execute(
      commandRequest(value.root, [
        "plan",
        "draft",
        "--proposal",
        value.proposalDigest,
        "--run",
        value.runAlias,
        "--case",
        value.caseId,
        "--repeats",
        "2",
      ]),
    )
    expect(drafted.status).toBe("success")
    const data = drafted.data as { output_path: string; plan_id: string }
    const path = join(value.root, data.output_path)
    const worksheet = JSON.parse(await readFile(path, "utf8"))
    const completeMeasurement = { ...value.measurementPolicy, expected_repeats: 2 }

    worksheet.measurement_policy = completeMeasurement
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    await expect(
      execute(commandRequest(value.root, ["plan", "seal", "--spec", data.output_path])),
    ).resolves.toMatchObject({
      status: "refused",
      data: {
        invalid_fields: [
          "gate_policy.required_claims.same_batch",
          "gate_policy.required_claims.held_in",
          "gate_policy.required_claims.held_out",
        ],
      },
    })

    const privateCanary = "PRIVATE_POLICY_VALUE_MUST_NOT_APPEAR"
    const { primary_metric: _primaryMetric, ...missingPrimaryMetric } = completeMeasurement
    const invalidCases = [
      {
        label: "missing primary metric",
        measurement_policy: missingPrimaryMetric,
        gate_policy: value.gatePolicy,
        field: "measurement_policy.primary_metric",
      },
      {
        label: "unknown policy profile",
        measurement_policy: { ...completeMeasurement, profile: "unknown" },
        gate_policy: value.gatePolicy,
        field: "measurement_policy.profile",
      },
      {
        label: "alpha",
        measurement_policy: {
          ...completeMeasurement,
          fixed_horizon: { ...completeMeasurement.fixed_horizon, alpha: 0.5 },
        },
        gate_policy: value.gatePolicy,
        field: "measurement_policy.fixed_horizon.alpha",
      },
      {
        label: "repeat mismatch",
        measurement_policy: { ...completeMeasurement, expected_repeats: 1 },
        gate_policy: value.gatePolicy,
        field: "measurement_policy.expected_repeats",
      },
      {
        label: "duplicate gate claim",
        measurement_policy: completeMeasurement,
        gate_policy: {
          ...value.gatePolicy,
          required_claims: {
            ...value.gatePolicy.required_claims,
            same_batch: [
              { claim_id: privateCanary, effect: "validity" },
              { claim_id: privateCanary, effect: "disqualifying" },
            ],
          },
        },
        field: "gate_policy.required_claims.same_batch",
      },
      {
        label: "held-out readiness",
        measurement_policy: completeMeasurement,
        gate_policy: {
          ...value.gatePolicy,
          required_claims: {
            ...value.gatePolicy.required_claims,
            held_out: value.gatePolicy.required_claims.held_out.filter(
              (claim) => claim.claim_id !== "confirmation_readiness",
            ),
          },
        },
        field: "gate_policy.required_claims.held_out",
      },
    ] as const
    for (const invalid of invalidCases) {
      worksheet.measurement_policy = invalid.measurement_policy
      worksheet.gate_policy = invalid.gate_policy
      await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
      const result = await execute(
        commandRequest(value.root, ["plan", "seal", "--spec", data.output_path]),
      )
      expect(result, invalid.label).toMatchObject({
        status: "refused",
        data: { invalid_fields: expect.arrayContaining([invalid.field]) },
      })
      expect(JSON.stringify(result)).not.toContain(privateCanary)
    }

    worksheet.measurement_policy = {
      ...completeMeasurement,
      schema: "goppi.measurement_policy.v1",
    }
    worksheet.gate_policy = value.gatePolicy
    await writeFile(path, `${JSON.stringify(worksheet)}\n`, { mode: 0o600 })
    await expect(
      execute(commandRequest(value.root, ["plan", "seal", "--spec", data.output_path])),
    ).resolves.toMatchObject({
      status: "refused",
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6. For a new test, write the new policy.",
      },
    })

    await expect(lstat(join(value.root, ".goppi/native-plans"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      lstat(join(value.root, `.goppi/local-references/plan/${data.plan_id}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)

  it("refuses tampered and oversized stored proposals before writing a worksheet", async () => {
    for (const damage of ["tampered", "oversized"] as const) {
      const value = await pairedPlanFixture()
      const proposalPath = join(
        value.root,
        `.goppi/proposals/${value.proposalDigest.slice("sha256:".length)}.json`,
      )
      if (damage === "tampered") await writeFile(proposalPath, "{}\n", { mode: 0o600 })
      else await truncate(proposalPath, 8 * 1_024 * 1_024 + 1)
      const authoringBefore = await authoringEntries(value.root)
      // The curated draft left its split salt there, so the comparison covers file bytes.
      expect(authoringBefore.some(([, hash]) => hash !== null)).toBe(true)

      const outcome = await createLocalCommandPort({})(
        commandRequest(value.root, [
          "plan",
          "draft",
          "--proposal",
          value.proposalDigest,
          "--run",
          value.runAlias,
          "--case",
          value.caseId,
          "--repeats",
          "1",
        ]),
      )
      expect(outcome).toMatchObject({ status: "refused" })
      expect(await authoringEntries(value.root)).toEqual(authoringBefore)
    }
  }, 60_000)

  it("refuses a deterministic baseline even when its selected failure and proposal authenticate", async () => {
    const value = await pairedPlanFixture("deterministic")
    const authoringBefore = await authoringEntries(value.root)
    // The curated draft left its split salt there, so the comparison covers file bytes.
    expect(authoringBefore.some(([, hash]) => hash !== null)).toBe(true)
    const outcome = await createLocalCommandPort({})(
      commandRequest(value.root, [
        "plan",
        "draft",
        "--proposal",
        value.proposalDigest,
        "--run",
        value.runAlias,
        "--case",
        value.caseId,
        "--repeats",
        "1",
      ]),
    )
    expect(outcome).toMatchObject({
      status: "refused",
      data: { failure_code: "PAIRED_PLAN_DRAFT_SOURCE_INVALID" },
    })
    expect(await authoringEntries(value.root)).toEqual(authoringBefore)
  }, 60_000)
})

async function pairedPlanFixture(profile: "pi" | "deterministic" = "pi") {
  const fixture = await createNativeAaFixture({ maxCostUsd: 1 })
  roots.push(fixture.root)
  await writeFile(
    join(fixture.root, "harness/tools/task-runner.mjs"),
    [
      "export function runTask(instruction){",
      "// GOPPI:EVOLVE:runner:START",
      'return "recorded-baseline-failure"',
      "// GOPPI:EVOLVE:runner:END",
      "}",
      "",
    ].join("\n"),
  )
  await enrollProjectDataIdentity(fixture.root)
  const runAlias = `paired-plan-${crypto.randomUUID()}`
  const identity =
    profile === "pi"
      ? await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      : undefined
  const runner =
    identity === undefined
      ? fixture.plan.runner
      : {
          profile: "pi_1_8_0" as const,
          executable: fixture.plan.runner.executable,
          profile_identity_digest: identity.base_profile_identity_digest,
          provider: "openai_compatible" as const,
          endpoint: "https://models.example.com/v1",
          model: "example-model-1" as const,
          ordinary_environment_names: [],
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as const,
          pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
          declared_model: exampleDeclaredModel({ images: true }),
        }
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias: runAlias,
    plan: {
      schema:
        profile === "pi"
          ? "goppi.baseline_discovery_plan_authoring.v2"
          : "goppi.baseline_discovery_plan_authoring.v1",
      plan_id: `${runAlias}-baseline`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native",
      runner,
      verifier: fixture.plan.verifier,
      resources: { ...fixture.plan.resources, stdout_bytes: BASELINE_PLAN_STDOUT_BYTES },
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "audit_private",
    },
  })
  const failedCaseId = fixture.approved.partition.explore_case_ids[0]
  if (failedCaseId === undefined) throw new Error("missing explore case")
  const result = await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias: runAlias,
    authorization: {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: `${runAlias}-grant`,
      run_alias: runAlias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "paired-plan-test-reviewer",
      authorized_at: "2026-10-11T00:00:00.000Z",
      expires_at: "2026-10-12T00:00:00.000Z",
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 1,
      reported_cost_is_not_provider_billing_cap: true,
    },
    now: new Date("2026-10-11T01:00:00.000Z"),
    ...(profile === "pi"
      ? {
          resolvePrivateEnvironment: async () => ({
            EXAMPLE_PROVIDER_API_KEY: "synthetic-local-test-key-000001",
          }),
        }
      : {}),
    createExecutor: (options) => {
      const delegate = createLocalNativeExecutor(options)
      return {
        ...delegate,
        execute: async (request: AnyNativeProcessRequest, executionOptions) => {
          if (request.operation !== "runner") return delegate.execute(request, executionOptions)
          const answer = "recorded-baseline-failure"
          const stdout = pi13Stdout(answer)
          executionOptions?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
          return completedObservation(request, stdout)
        },
      }
    },
  })
  const bundle = VerifierEvidenceBundleSchema.parse(result.baseline_evidence)
  const failed = bundle.outcomes.find(
    (outcome) => outcome.outcome.kind === "binary" && outcome.outcome.value === false,
  )
  if (failed === undefined) throw new Error("missing binary failure")
  const proposalAlias = `imported-${crypto.randomUUID()}`
  const imported = await importLocalProposal(
    fixture.root,
    {
      schema: "goppi.proposal_import_spec.v2",
      proposal_id: proposalAlias,
      created_at: "2026-10-12T00:00:00.000Z",
      failure_summary: {
        summary_id: "reviewed-baseline-failure",
        evidence_strength: "strong",
        failure_code: "binary_task_failure",
        hypothesis: "The reviewed baseline runner behavior fails the selected case.",
        baseline_failure: { run: runAlias, case_id: failed.case_id },
      },
      target: {
        component: "tool_implementations",
        path: "harness/tools/task-runner.mjs",
        evolve_block: {
          id: "runner",
          start_marker: "// GOPPI:EVOLVE:runner:START",
          end_marker: "// GOPPI:EVOLVE:runner:END",
        },
        replacement: "return JSON.parse(instruction).answer",
      },
      prediction: {
        benefit: "The selected explore case should return its declared answer.",
        regressions: [
          { risk: "Other explore behavior may change.", case_ids: [`explore:${failed.case_id}`] },
        ],
      },
      rollout_budget: { max_runs: 100, max_cost_usd: 1 },
      provider: { configuration_label: "reviewed-import" },
    },
    baselineFailureSource,
  )
  if (imported.kind !== "proposal") throw new Error("proposal declined")
  await storeLocalReference(
    fixture.root,
    "proposal",
    proposalAlias,
    imported.artifact.content_digest,
  )
  const cycleFixture = createFixture(fixture.root)
  const { content_digest: _gateDigest, ...gatePolicy } = cycleFixture.ports.context.gatePolicy
  return {
    root: fixture.root,
    runAlias,
    caseId: failed.case_id,
    resultDigest: result.content_digest,
    proposalAlias,
    proposalDigest: imported.artifact.content_digest,
    approvedDraftDigest: fixture.authored.draft.content_digest,
    runner,
    verifier: fixture.plan.verifier,
    resources: { ...fixture.plan.resources, stdout_bytes: BASELINE_PLAN_STDOUT_BYTES },
    measurementPolicy: fixture.plan.measurement_policy,
    gatePolicy,
  }
}

function commandRequest(root: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "config" as const,
    args: args[1] === "seal" ? [...args, "--for-self-improvement-gate"] : args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.version, platform: process.platform },
  }
}

async function reserveGuidedRuns(root: string, outputs: readonly unknown[]): Promise<void> {
  const emitted: { planDigest: string; selector: string; alias: string }[] = []
  for (const [index, output] of outputs.entries()) {
    const parsed = z
      .object({
        plan_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        next_command: z.string(),
      })
      .parse(output)
    const match =
      /^goppi cycle --plan ([A-Za-z0-9:._-]+) --run ([A-Za-z0-9._-]+) --for-self-improvement-gate$/.exec(
        parsed.next_command,
      )
    const selector = match?.[1]
    const alias = match?.[2]
    if (selector === undefined || alias === undefined)
      throw new Error("missing digest-bound native cycle guidance")
    expect((await loadLocalNativeCyclePlan(root, selector)).content_digest).toBe(parsed.plan_digest)
    emitted.push({ planDigest: parsed.plan_digest, selector, alias })
    await publishHistoricalLocalRunReservation(
      root,
      createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        backend: "native",
        alias,
        plan_digest: parsed.plan_digest,
        execution_identity_digest: `sha256:${String(index + 1).repeat(64)}`,
        run_id: `sha256:${String(index + 3).repeat(64)}`,
        workspace_namespace: String(index + 5).repeat(64),
        baseline_snapshot_digest: `sha256:${String(index + 7).repeat(64)}`,
        candidate_snapshot_digest: `sha256:${String(index + 8).repeat(64)}`,
      }),
    )
  }
  for (const item of emitted) {
    expect(item.selector).toBe(item.planDigest)
    expect(item.alias).toBe(`run-${item.planDigest.slice(7)}`)
  }
  expect(new Set(emitted.map((item) => item.alias)).size).toBe(emitted.length)
}

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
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

function pi13Stdout(answer: string): string {
  const system = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = { role: "user", content: "fixture", timestamp: 2 }
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    api: "openai-responses",
    provider: "openai_compatible",
    endpoint: "https://models.example.com/v1",
    model: "example-model-1",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 3,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/fixture" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message: assistant },
    { type: "turn_end", message: assistant, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

/**
 * Each entry under `.goppi/authoring` with the SHA-256 of a file's bytes (null for a directory).
 * Drafting a curated evalset keeps its split salt under `.goppi/authoring/private/split-salts/`,
 * so a refused or read-only command must leave these paths and bytes as it found them rather
 * than leave no directory at all.
 */
async function authoringEntries(
  root: string,
): Promise<readonly (readonly [string, string | null])[]> {
  const base = join(root, ".goppi/authoring")
  let names: string[]
  try {
    names = (await readdir(base, { recursive: true })).sort()
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return []
    throw cause
  }
  return Promise.all(
    names.map(async (name) => {
      const path = join(base, name)
      if (!(await lstat(path)).isFile()) return [name, null] as const
      return [
        name,
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      ] as const
    }),
  )
}
