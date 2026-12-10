import { lstat, mkdir, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import * as activityInspection from "../../src/application/baseline-discovery/activity-inspection.js"
import { BaselineActivityReconciliationDataSchema } from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { BaselineVerifierControlCommandDataSchema } from "../../src/application/baseline-discovery/verifier-control-contracts.js"
import * as controlsService from "../../src/application/baseline-discovery/verifier-control-service.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { isLocalCommand } from "../../src/application/local-command.js"
import { ProjectReadBudgetExceededError } from "../../src/project/artifacts.js"
import * as nativeExecutor from "../../src/runtime/native-executor.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

let fixture: Awaited<ReturnType<typeof createNativeAaFixture>>
const port = createLocalCommandPort({})
function request(args: string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "baseline" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: {
      cwd: fixture.root,
      env: {},
      node_version: process.version,
      platform: process.platform,
    },
  }
}
beforeAll(async () => {
  fixture = await createNativeAaFixture()
  await mkdir(join(fixture.root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
  const plan = {
    schema: "goppi.baseline_discovery_plan_authoring.v1",
    plan_id: "control-command",
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native",
    runner: fixture.plan.runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0.25,
      reported_cost_is_not_provider_billing_cap: true,
    },
    retention_profile: "verdict_only",
  }
  await writeFile(join(fixture.root, ".goppi/authoring/control-plan.json"), JSON.stringify(plan), {
    mode: 0o600,
  })
  expect(
    (
      await port(
        request([
          "prepare",
          "--spec",
          ".goppi/authoring/control-plan.json",
          "--run",
          "control-command",
        ]),
      )
    ).status,
  ).toBe("success")
  const caseId = fixture.approved.partition.explore_case_ids[0]
  if (caseId === undefined) throw new Error("fixture needs an explore case")
  for (const mismatch of [false, true]) {
    const spec = {
      schema: "goppi.baseline_verifier_control_suite.v1",
      suite_id: mismatch ? "mismatch" : "matches",
      controls: [
        {
          control_id: "positive",
          case_id: caseId,
          assistant_output: mismatch ? "wrong" : `answer:${caseId}`,
          expected_outcome: { kind: "binary", value: true },
        },
        {
          control_id: "negative",
          case_id: caseId,
          assistant_output: "wrong",
          expected_outcome: { kind: "binary", value: false },
        },
      ],
    }
    await writeFile(
      join(fixture.root, `.goppi/authoring/${spec.suite_id}.json`),
      JSON.stringify(spec),
      { mode: 0o600 },
    )
  }
})
afterAll(async () => {
  if (fixture !== undefined) await rm(fixture.root, { recursive: true, force: true })
})

describe("baseline verifier command routing", () => {
  it("reports container-required policy before creating fresh verifier-control state", async () => {
    await setContainerRequired(true)
    try {
      expect(
        await port(
          request([
            "check-verifier",
            "--run",
            "control-command",
            "--spec",
            ".goppi/authoring/matches.json",
          ]),
        ),
      ).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "NATIVE_POLICY_REQUIRES_CONTAINER",
          remediation:
            "This project requires contained automation, but this verifier-only command has no Docker form. Inspect the project policy and prior activity; do not weaken the policy solely to run this command.",
        },
      })
      await expect(
        stat(
          join(
            fixture.root,
            ".goppi/baseline-discoveries/control-command/verifier-controls/matches/intent.json",
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await setContainerRequired(false)
    }
  })

  it.each(["check-verifier", "inspect-activity", "reconcile-activity"])(
    "routes malformed %s to local input validation",
    async (action) => {
      expect(isLocalCommand(request([action]))).toBe(true)
      expect(await port(request([action]))).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
      })
    },
  )
  it.each([
    [
      "check-verifier",
      "--run",
      "control-command",
      "--spec",
      "matches.json",
      "--spec",
      "other.json",
    ],
    ["check-verifier", "--run", "control-command", "--spec", "matches.json", "--unknown", "value"],
    ["inspect-activity", "--run", "control-command", "--suite", "matches", "--suite", "other"],
    ["inspect-activity", "--run", "control-command", "--spec", "matches.json"],
    ["reconcile-activity", "--run", "control-command", "--authorization", "grant.json"],
    ["reconcile-activity", "--run", "control-command", "--attestation", "claim.json", "extra"],
  ])("rejects invalid control grammar before entering a service: %j", async (...args) => {
    const check = vi.spyOn(controlsService, "checkPreparedBaselineVerifierControls")
    const inspect = vi.spyOn(activityInspection, "inspectBaselineActivity")
    const reconcile = vi.spyOn(controlsService, "reconcileBaselineActivity")
    try {
      expect(await port(request(args))).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
      })
      expect(check).not.toHaveBeenCalled()
      expect(inspect).not.toHaveBeenCalled()
      expect(reconcile).not.toHaveBeenCalled()
    } finally {
      check.mockRestore()
      inspect.mockRestore()
      reconcile.mockRestore()
    }
  })
  it("checks the configured verifier and maps mismatch separately from execution failure", async () => {
    for (const suite of ["matches", "mismatch"]) {
      const req = request([
        "check-verifier",
        "--run",
        "control-command",
        "--spec",
        `.goppi/authoring/${suite}.json`,
      ])
      expect(isLocalCommand(req)).toBe(true)
      const result = await port(req)
      expect(result).toMatchObject({
        status: suite === "matches" ? "success" : "refused",
        code: "COMMAND_COMPLETED",
        exit_code: suite === "matches" ? 0 : 3,
        data: {
          execution_status: "completed",
          controls_match: suite === "matches",
          goppi_runner_started: false,
          evaluation_outcome: false,
          approval_created: false,
          calibration_established: false,
          verifier_execution_scope: "trusted_local_unsandboxed",
        },
      })
      const projected = BaselineVerifierControlCommandDataSchema.parse(result.data)
      expect(projected.next_command).toMatch(/^goppi baseline /)
      expect(projected.next_command).toContain(suite === "matches" ? "--authorization" : "--spec")
      expect(await port(req)).toEqual(result)
    }
  })
  it("keeps operational inspection data when a check or reconciliation cannot proceed", async () => {
    const view = await activityInspection.inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: "control-command",
    })
    const data = { ...view, state: "activity_unknown" as const }
    const check = vi
      .spyOn(controlsService, "checkPreparedBaselineVerifierControls")
      .mockResolvedValue(data)
    const reconcile = vi.spyOn(controlsService, "reconcileBaselineActivity").mockResolvedValue(data)
    try {
      expect(
        await port(
          request(["check-verifier", "--run", "control-command", "--spec", "controls.json"]),
        ),
      ).toEqual({ status: "refused", code: "COMMAND_FAILED", exit_code: 3, data })
      expect(
        await port(
          request([
            "reconcile-activity",
            "--run",
            "control-command",
            "--attestation",
            "claim.json",
          ]),
        ),
      ).toEqual({ status: "refused", code: "COMMAND_FAILED", exit_code: 3, data })
    } finally {
      check.mockRestore()
      reconcile.mockRestore()
    }
  })
  it.each([
    "verifier_controls_incomplete_operator_attested",
    "verifier_preintent_operator_attested",
    "preconsumption_operator_attested",
  ])("maps %s reconciliation without implying control success", async (status) => {
    const operation =
      status === "preconsumption_operator_attested" ? "execute_baseline" : "check_verifier"
    const hasControls = status === "verifier_controls_incomplete_operator_attested"
    const digest = `sha256:${"a".repeat(64)}`
    const data = BaselineActivityReconciliationDataSchema.parse({
      schema: "goppi.baseline_activity_reconciliation_output.v1",
      action: "baseline_reconcile_activity",
      alias: "control-command",
      activity_state_digest: digest,
      reconciliation_target_digest: digest,
      preparation_digest: digest,
      admission_reservation_digest: digest,
      attestation_digest: digest,
      grant_consumed: false,
      baseline_dispatch_started: false,
      quiescence_basis: "operator_attestation",
      quiescence_observed: false,
      native_state_mutated: false,
      authority_granted: false,
      operation,
      suite_id: operation === "check_verifier" ? "matches" : null,
      reconciliation_status: status,
      ...(hasControls
        ? { controls_match: null, summary_digest: digest }
        : { reconciliation_result_digest: digest }),
      next_command:
        operation === "check_verifier"
          ? "goppi baseline check-verifier --run control-command --spec '<private-controls.json>'"
          : "goppi baseline execute --run control-command --authorization '<private-grant.json>'",
    })
    const reconcile = vi.spyOn(controlsService, "reconcileBaselineActivity").mockResolvedValue(data)
    try {
      expect(
        await port(
          request([
            "reconcile-activity",
            "--run",
            "control-command",
            "--attestation",
            "claim.json",
          ]),
        ),
      ).toEqual({
        status: hasControls ? "refused" : "success",
        code: "COMMAND_COMPLETED",
        exit_code: hasControls ? 3 : 0,
        data,
      })
    } finally {
      reconcile.mockRestore()
    }
  })
  it("reads a closed suite through explicit activity inspection", async () => {
    await completeMatchingSuite()
    expect(
      await port(request(["inspect-activity", "--run", "control-command", "--suite", "matches"])),
    ).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: { action: "baseline_inspect_activity", suite_id: "matches", state: "completed" },
    })
  })

  it("shares cumulative inspection budgets without changing files or constructing an executor", async () => {
    await completeMatchingSuite()
    const before = await snapshotProject()
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const initial = budget.remainingBytes
    const createExecutor = vi.spyOn(nativeExecutor, "createLocalNativeExecutor")
    try {
      const inspect = (readBudget = budget) =>
        activityInspection.inspectBaselineActivity({
          projectRoot: fixture.root,
          alias: "control-command",
          suiteId: "matches",
          readContext: { key, budget: readBudget },
        })
      const first = await inspect()
      const consumed = initial - budget.remainingBytes
      expect(consumed).toBeGreaterThan(0)
      expect(await inspect()).toEqual(first)
      expect(budget.remainingBytes).toBe(initial - consumed * 2)
      await expect(inspect({ remainingBytes: consumed - 1 })).rejects.toBeInstanceOf(
        ProjectReadBudgetExceededError,
      )
      expect(createExecutor).not.toHaveBeenCalled()
      expect(await snapshotProject()).toEqual(before)
    } finally {
      createExecutor.mockRestore()
    }
  })

  it("refuses missing native authentication when attempt records remain and never recreates the key", async () => {
    await completeMatchingSuite()
    const keyPath = join(fixture.root, ".goppi/native-authentication-key.json")
    const key = await readFile(keyPath)
    const before = await snapshotProject()
    expect((await readdir(join(fixture.root, ".goppi/native-attempts"))).length).toBeGreaterThan(0)
    await rm(keyPath)
    try {
      await expect(
        activityInspection.inspectBaselineActivity({
          projectRoot: fixture.root,
          alias: "control-command",
          suiteId: "matches",
        }),
      ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
      await expect(stat(keyPath)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await writeFile(keyPath, key, { mode: 0o600 })
    }
    expect(await snapshotProject()).toEqual(before)
  })
})

async function completeMatchingSuite() {
  expect(
    await port(
      request([
        "check-verifier",
        "--run",
        "control-command",
        "--spec",
        ".goppi/authoring/matches.json",
      ]),
    ),
  ).toMatchObject({ status: "success" })
}

async function snapshotProject() {
  const entries = (await readdir(fixture.root, { recursive: true })).sort()
  return Promise.all(
    entries.map(async (entry) => {
      const path = join(fixture.root, entry)
      const metadata = await lstat(path)
      const content = metadata.isSymbolicLink()
        ? await readlink(path)
        : metadata.isFile()
          ? (await readFile(path)).toString("base64")
          : null
      return { path: entry, mode: metadata.mode, content }
    }),
  )
}

async function setContainerRequired(required: boolean) {
  const path = join(fixture.root, ".goppi/policy.json")
  const policy = JSON.parse(await readFile(path, "utf8"))
  await writeFile(
    path,
    JSON.stringify({
      ...policy,
      sandbox: { ...policy.sandbox, container_required_for_automation: required },
    }),
    { mode: 0o600 },
  )
}
