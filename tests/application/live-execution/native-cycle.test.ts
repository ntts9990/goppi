import { createHmac } from "node:crypto"
import { cp, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { projectExecutionState } from "../../../src/application/execution-state.js"
import { initializeProject } from "../../../src/application/init.js"
import type { RunAttemptDiagnostics } from "../../../src/application/live-execution/attempt-diagnostics.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import {
  fillLocalExampleApproval,
  initLocalExample,
} from "../../../src/application/live-execution/example.js"
import { loadLocalExecutionScope } from "../../../src/application/live-execution/execution-scope.js"
import { FIXED_PROGRAM_VERSION } from "../../../src/application/live-execution/fixed-program-version.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
  readLocalRunInventoryPresenceMarker,
} from "../../../src/application/live-execution/inventory-presence.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import {
  type ClaudeAccountRunner,
  createClaudeAccountRunner,
} from "../../../src/application/live-execution/native-claude-account.js"
import {
  LocalNativeCyclePlanAuthoringSchema,
  loadLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import * as nativePreparation from "../../../src/application/live-execution/native-preparation.js"
import { prepareLocalNativeCycle } from "../../../src/application/live-execution/native-preparation.js"
import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import { LocalProposalImportSpecSchema } from "../../../src/application/live-execution/proposal-import.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import * as replayStore from "../../../src/application/live-execution/resume-replay-store.js"
import * as runClaim from "../../../src/application/live-execution/run-claim.js"
import {
  assertLocalRunUnclaimed,
  claimLocalRun,
} from "../../../src/application/live-execution/run-claim.js"
import { comparedNothing } from "../../../src/application/live-execution/run-classification.js"
import * as runStore from "../../../src/application/live-execution/run-store.js"
import {
  CurrentLocalRunReservationSchema,
  LocalRunResultSchema,
  loadLocalRunReservation,
  loadLocalRunResult,
  verifyLocalExecutionScopeResult,
} from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { executeApplicationCommand } from "../../../src/application/orchestration/command-service.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  LocalEvalsetApprovalSpecSchema,
  LocalEvalsetAuthoringSpecSchema,
} from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { SplitPolicySchema } from "../../../src/evalset/types.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import * as projectArtifacts from "../../../src/project/artifacts.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import * as authorityStore from "../../../src/project/workspace-authority-store.js"
import { activateWorkspaceAuthority } from "../../../src/project/workspace-authority-store.js"
import { PROCESS_HOST } from "../../../src/runtime/docker-store.js"
import {
  commandOutput,
  filesWithProviderText,
  providerTextIn,
  QUOTED_KEY_ERROR,
} from "../../support/provider-text-scan.js"
import {
  CLAUDE_LOOPBACK_ISOLATED,
  createClaudeLoopbackProvider,
  REAL_CLAUDE_CASE_TIMEOUT_MS,
} from "../fixtures/claude-loopback-provider.js"
import {
  claudeLoginRunner,
  FAKE_CLAUDE_BEHAVIOR_FILE,
  FAKE_CLAUDE_KEY,
  FAKE_CLAUDE_KEY_VARIABLE,
  FAKE_CLAUDE_PROMPTS_FILE,
  FAKE_CLAUDE_STARTED_FILE,
  type FakeClaudeBehavior,
  NO_BUBBLEWRAP_MESSAGE,
  OTHER_MODEL_ANSWERS,
  PASSING_PROVIDER_ERRORS,
  setFakeClaudeBehavior,
  writeFakeClaudeAccount,
  writeRealSizeFakeClaudeAccount,
} from "../fixtures/fake-claude-account.js"
import { claimRecords, exitedPid, writeClaimRecord } from "./run-claim-fixtures.js"

const inventoryCapacity = vi.hoisted(() => vi.fn())
const inventoryLoad = vi.hoisted(() => vi.fn())

vi.mock("../../../src/application/live-execution/run-inventories.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/application/live-execution/run-inventories.js")
    >()
  return {
    ...actual,
    assertPlannedRunInventoryCapacity: (
      input: Parameters<typeof actual.assertPlannedRunInventoryCapacity>[0],
    ) => {
      inventoryCapacity(input)
      return actual.assertPlannedRunInventoryCapacity(input)
    },
    async loadLocalRunInventories(...args: Parameters<typeof actual.loadLocalRunInventories>) {
      const injected = inventoryLoad(...args)
      if (injected instanceof Error) throw injected
      return actual.loadLocalRunInventories(...args)
    },
  }
})

const claudeEnvironment = vi.hoisted((): Record<string, string> => ({}))

// The same values, in an object to which a loopback test can add the address of its provider.
vi.mock(
  "../../../src/application/live-execution/native-claude-account.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/application/live-execution/native-claude-account.js")
      >()
    Object.assign(claudeEnvironment, actual.CLAUDE_NATIVE_ENVIRONMENT)
    return { ...actual, CLAUDE_NATIVE_ENVIRONMENT: claudeEnvironment }
  },
)

const roots = new Set<string>()
afterEach(async () => {
  inventoryCapacity.mockReset()
  inventoryLoad.mockReset()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})
async function captureClaudeExchange(name: "normal-v1" | "normal" | "cost-stop", source: string) {
  const root = process.env["GOPPI_CLAUDE_EXCHANGE_EVIDENCE_DIR"]
  if (root === undefined) return
  if (!isAbsolute(root)) throw new Error("GOPPI_CLAUDE_EXCHANGE_EVIDENCE_DIR must be absolute")
  const target = join(root, name)
  if (
    await stat(target).then(
      () => true,
      () => false,
    )
  )
    throw new Error(`Claude exchange evidence already exists: ${target}`)
  await cp(source, target, { recursive: true, force: false })
}
function request(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args:
      command === "cycle" || args[1] === "seal" ? [...args, "--for-self-improvement-gate"] : args,
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}
async function fixture(
  repeats = 1,
  holdout = false,
  candidateReplacement?: string,
  claudeAccount: boolean | "real_size" = false,
  realClaude = false,
  claudeCaseCost = 0.5,
  claudeRolloutCost = 10,
  claudeTimeoutMs = REAL_CLAUDE_CASE_TIMEOUT_MS,
  perCaseOrder = false,
  baselineFirstStages: readonly ("same_batch" | "held_in" | "held_out")[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "native-cycle-"))
  roots.add(root)
  const resolveCredential = vi.fn(async (): Promise<Readonly<Record<string, string>>> => {
    if (claudeAccount) return { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY }
    throw new Error("synthetic credential access")
  })
  const execute = createLocalDockerCommandPort({
    resolveCredential,
    dockerExecutable: "/never-access-docker",
  })
  const init = await execute(request(root, "init", ["example", "--scenario", "better"]))
  if (init.status !== "success") throw new Error(JSON.stringify(init))
  await initializeProject(root, "./harness")
  const base = ".goppi/examples/local/better"
  await fillLocalExampleApproval(root, {
    scenario: "better",
    approval: { reviewer_id: "native-test", decided_at: "2026-10-08T00:00:00.000Z" },
  })
  if (claudeAccount) {
    await rm(join(root, "harness/tools"), { recursive: true })
    await writeFile(
      join(root, "harness/system-prompt.md"),
      "Arithmetic task.\n// GOPPI:EVOLVE:arithmetic-operation:START\nUse subtraction.\n// GOPPI:EVOLVE:arithmetic-operation:END\n",
    )
  }
  const evalsetPath = join(root, base, "evalset-authoring.json")
  const evalset = LocalEvalsetAuthoringSpecSchema.parse(
    JSON.parse(await readFile(evalsetPath, "utf8")),
  )
  const explore = evalset.cases.find(
    (item) =>
      assignSplit(item.case_id, SplitPolicySchema.parse(evalset.split_policy)) === "explore",
  )
  const confirm = evalset.cases.find(
    (item) =>
      assignSplit(item.case_id, SplitPolicySchema.parse(evalset.split_policy)) === "confirm",
  )
  if (explore === undefined || confirm === undefined) throw new Error("fixture needs both splits")
  const cases = [explore, confirm].map((item) =>
    claudeAccount
      ? {
          ...item,
          budget: {
            ...item.budget,
            max_cost_usd: claudeCaseCost,
            timeout_ms: REAL_CLAUDE_CASE_TIMEOUT_MS,
          },
        }
      : item,
  )
  await writeFile(evalsetPath, JSON.stringify({ ...evalset, cases }))
  const approvalPath = join(root, base, "evalset-approval.json")
  const approval = LocalEvalsetApprovalSpecSchema.parse(
    JSON.parse(await readFile(approvalPath, "utf8")),
  )
  await writeFile(
    approvalPath,
    JSON.stringify({ ...approval, case_ids: cases.map((item) => item.case_id) }),
  )
  const proposalPath = join(root, base, "proposal-import.json")
  const proposal = LocalProposalImportSpecSchema.parse(
    JSON.parse(await readFile(proposalPath, "utf8")),
  )
  await writeFile(
    proposalPath,
    JSON.stringify({
      ...proposal,
      ...(claudeAccount
        ? {
            target: {
              component: "system_prompt",
              path: "harness/system-prompt.md",
              evolve_block: {
                id: "arithmetic-operation",
                start_marker: "// GOPPI:EVOLVE:arithmetic-operation:START",
                end_marker: "// GOPPI:EVOLVE:arithmetic-operation:END",
              },
              replacement: "Use addition.",
            },
          }
        : {}),
      ...(candidateReplacement === undefined
        ? {}
        : { target: { ...proposal.target, replacement: candidateReplacement } }),
      rollout_budget: {
        ...proposal.rollout_budget,
        max_runs: 6 * repeats,
        ...(claudeAccount ? { max_cost_usd: claudeRolloutCost } : {}),
      },
    }),
  )
  const planPath = join(root, base, "native-plan-authoring.json")
  const authoring = LocalNativeCyclePlanAuthoringSchema.parse(
    JSON.parse(await readFile(planPath, "utf8")),
  )
  let accountRunner: ClaudeAccountRunner | undefined
  let loopbackProvider: Awaited<ReturnType<typeof createClaudeLoopbackProvider>> | undefined
  if (claudeAccount) {
    if (realClaude) loopbackProvider = await createClaudeLoopbackProvider(claudeEnvironment)
    accountRunner =
      loopbackProvider?.runner ??
      createClaudeAccountRunner({
        executable: await (claudeAccount === "real_size"
          ? writeRealSizeFakeClaudeAccount
          : writeFakeClaudeAccount)(root),
        cliVersion: "2.1.341",
        model: "claude-sonnet-4-20250514",
        credentialEnvName: FAKE_CLAUDE_KEY_VARIABLE,
      })
  }
  await writeFile(
    planPath,
    JSON.stringify({
      ...authoring,
      ...(perCaseOrder ? { schema: "goppi.local_native_cycle_plan_authoring.v2" } : {}),
      ...(accountRunner === undefined ? {} : { runner: accountRunner }),
      ...(claudeAccount
        ? {
            resources: {
              ...authoring.resources,
              workload_timeout_ms: claudeTimeoutMs,
            },
          }
        : {}),
      measurement_policy: {
        ...authoring.measurement_policy,
        fixed_horizon: {
          ...MeasurementPolicyV2Schema.parse(authoring.measurement_policy).fixed_horizon,
          minimum_pairs: 1,
          alpha: 0.49,
        },
      },
    }),
  )
  for (const [command, args] of [
    ["evalset", ["draft", "--spec", `${base}/evalset-authoring.json`]],
    [
      "evalset",
      [
        "approve",
        "--draft",
        "synthetic-local-better-v1",
        "--spec",
        `${base}/evalset-approval.json`,
      ],
    ],
    ["propose", ["import", "--spec", `${base}/proposal-import.json`]],
    ["config", ["plan", "seal", "--spec", `${base}/native-plan-authoring.json`]],
  ] as const) {
    const result = await execute(request(root, command, args))
    if (result.status !== "success") throw new Error(JSON.stringify(result))
  }
  const digest = await resolveLocalReference(
    root,
    "plan",
    "synthetic-local-better-proposal-v1-native-plan",
  )
  let original = await loadLocalNativeCyclePlan(root, digest)
  if (baselineFirstStages.length > 0) {
    const matchesOrder = (plan: typeof original) =>
      baselineFirstStages.every(
        (stageName) =>
          plan.arm_schedule.stages.find((stage) => stage.stage === stageName)?.repeats[0]
            ?.first_arms[0] === "baseline",
      )
    for (let attempt = 1; !matchesOrder(original); attempt += 1) {
      const nextPlanId = `${authoring.plan_id}-${attempt}`
      const nextSpec = JSON.parse(await readFile(planPath, "utf8"))
      await writeFile(planPath, JSON.stringify({ ...nextSpec, plan_id: nextPlanId }))
      const sealed = await execute(
        request(root, "config", ["plan", "seal", "--spec", `${base}/native-plan-authoring.json`]),
      )
      if (sealed.status !== "success") throw new Error(JSON.stringify(sealed))
      const nextDigest = await resolveLocalReference(root, "plan", nextPlanId)
      original = await loadLocalNativeCyclePlan(root, nextDigest)
    }
  }
  if (repeats !== 1 || holdout) {
    const { content_digest: _digest, ...spec } = original
    const { content_digest: _gate, ...gate } = spec.gate_policy
    const {
      measurement_policy_digest: _measurement,
      gate_policy_digest: _policy,
      arm_schedule: armSchedule,
      ...authoring
    } = spec
    const { createLocalNativeCyclePlan, storeLocalNativeCyclePlan } = await import(
      "../../../src/application/live-execution/native-plan.js"
    )
    const stageCases = Object.fromEntries(
      armSchedule.stages.map((stage) => [stage.stage, stage.case_ids]),
    ) as Parameters<typeof createLocalNativeCyclePlan>[1]["stageCases"]
    const plan = createLocalNativeCyclePlan(
      {
        ...authoring,
        schema: "goppi.local_native_cycle_plan_authoring.v2",
        repeats,
        measurement_policy: holdout
          ? {
              ...spec.measurement_policy,
              schema: "goppi.measurement_policy.v2",
              expected_repeats: repeats,
              primary_metric: {
                kind: "paired_binary_task_success_rate",
                success_source: "independent_verifier",
                analysis_unit: "case",
                contrast: "candidate_minus_baseline",
              },
              fixed_horizon: {
                ...MeasurementPolicyV2Schema.parse(spec.measurement_policy).fixed_horizon,
                minimum_meaningful_improvement: 0.05,
              },
            }
          : { ...spec.measurement_policy, expected_repeats: repeats },
        gate_policy: gate,
        ...(holdout ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: spec.approved_draft,
        proposalDigest: spec.proposal,
        ...(stageCases === undefined ? {} : { stageCases }),
      },
    )
    await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
    return { root, plan, resolveCredential, execute, loopbackProvider }
  }
  return { root, plan: original, resolveCredential, execute, loopbackProvider }
}
/** Project files, stored records included, that hold a text. The private CLI copy is left out. */
async function projectFilesContaining(root: string, text: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const found: string[] = []
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name)
    if (!entry.isFile() || path.includes("/.goppi/native-runtime/executables/")) continue
    if ((await readFile(path)).includes(text)) found.push(path)
  }
  return found
}
describe("native cycle", () => {
  it("cancels a started Claude account process and preserves its run alias", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, { run: { hang: true } })
    const controller = new AbortController()
    const pending = runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "claude-cancel",
      resolveCredential: project.resolveCredential,
      signal: controller.signal,
    })
    let started = false
    for (let attempt = 0; attempt < 2_500; attempt += 1) {
      started = await stat(join(project.root, FAKE_CLAUDE_STARTED_FILE)).then(
        () => true,
        () => false,
      )
      if (started) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    controller.abort()
    expect(started).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
    const reservation = await loadLocalRunReservation(project.root, "claude-cancel")
    expect(reservation.alias).toBe("claude-cancel")
    expect(project.resolveCredential).toHaveBeenCalledTimes(1)
  }, 90_000)
  it("keeps the text of a provider error out of every file of a Claude account cycle", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, { run: { providerError: QUOTED_KEY_ERROR } })
    const result = await project.execute(
      request(project.root, "cycle", [
        "--plan",
        project.plan.plan_id,
        "--run",
        "claude-provider-error",
      ]),
    )
    expect(result).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "RUN_MEASURED_NOTHING",
        message: expect.stringContaining("(rate_limit, HTTP 429)"),
      },
    })
    const screens = [
      JSON.stringify(result),
      renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "cycle",
          ...result,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      ),
      ...(await Promise.all([
        commandOutput(project.root, "run", [
          "show",
          "--run",
          "claude-provider-error",
          "--include-attempts",
        ]),
        commandOutput(project.root, "report", ["--run", "claude-provider-error"]),
      ]).then((outputs) => outputs.map(({ text }) => text))),
    ]
    expect(screens.flatMap(providerTextIn)).toEqual([])
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-provider-error", key)
    expect(stored.cycle.status).toBe("stopped")
    // One attempt names its error once: in the report of the CLI, not also as a provider error.
    const attempts = stored.observations.filter((item) => item.operation === "runner")
    expect(attempts.length).toBeGreaterThan(0)
    for (const attempt of attempts) {
      expect(attempt.runner_report).toMatchObject({ error: "rate_limit", http_status: 429 })
      expect(attempt).not.toHaveProperty("runner_unknown_cost")
      expect(attempt).not.toHaveProperty("provider_outage")
    }
    // This file is the test's own. It holds the text that the fake CLI printed.
    await rm(join(project.root, FAKE_CLAUDE_BEHAVIOR_FILE))
    const files = await filesWithProviderText(project.root)
    expect(files.scanned).toBeGreaterThan(10)
    expect(files.found).toEqual([])
  })
  it("stops the Claude account cycle when CLI-reported case cost exceeds its budget", async () => {
    const project = await fixture(1, false, undefined, true, undefined, 0.5, 0.001)
    const result = await project.execute(
      request(project.root, "cycle", [
        "--plan",
        project.plan.plan_id,
        "--run",
        "claude-budget-stop",
      ]),
    )
    // The only attempt gave an answer, but no case has an outcome on both sides.
    expect(result).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "RUN_MEASURED_NOTHING",
        message:
          "No finished stage of this comparison has a case with an outcome on both sides (the run stopped at its budget).",
        remediation: expect.stringContaining(
          "A person must decide whether to start a new run and which limit it has.",
        ),
        accounting: { paired: 0 },
      },
    })
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-budget-stop", key)
    expect(stored.cycle.status).toBe("stopped")
    const attempts = stored.observations.filter((item) => item.operation === "runner")
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.runner_usage?.runner_reported_cost_usd).toBeGreaterThan(0.001)
    expect(comparedNothing(stored)).toBe(true)
    expect(project.resolveCredential).toHaveBeenCalledTimes(1)
    const canonicalRoot = await realpath(project.root)
    const output = join(dirname(canonicalRoot), `${basename(canonicalRoot)}-claude-budget-v2`)
    const salt = join(dirname(canonicalRoot), `${basename(canonicalRoot)}-claude-budget-salt`)
    roots.add(output)
    roots.add(salt)
    const exported = await executeApplicationCommand({
      ...request(project.root, "run", [
        "export-paired",
        "--run",
        "claude-budget-stop",
        "--output",
        output,
        "--exchange-format",
        "v2",
        "--assignment-salt-output",
        salt,
      ]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(exported).toMatchObject({ status: "success", data: { format: "v2" } })
    const verified = await executeApplicationCommand({
      ...request(project.root, "run", ["verify-paired", "--input", output]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(verified).toMatchObject({
      status: "success",
      data: { format: "v2", cycle_status: "stopped" },
    })
    const reread = await executeApplicationCommand({
      ...request(project.root, "run", ["verify-paired", "--input", output]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(reread).toEqual(verified)
    await captureClaudeExchange("cost-stop", output)
  })
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "runs the installed Claude CLI through the paired cycle against a sandboxed loopback provider",
    async () => {
      const project = await fixture(1, false, undefined, true, true)
      const provider = project.loopbackProvider
      if (provider === undefined) throw new Error("loopback provider missing")
      try {
        const result = await project.execute(
          request(project.root, "cycle", [
            "--plan",
            project.plan.plan_id,
            "--run",
            "claude-real-paired",
          ]),
        )
        if (result.status !== "success") throw new Error(JSON.stringify(result.data))
        const key = await loadLocalIntegrityKey(project.root, { create: false })
        const stored = await loadLocalRunResult(project.root, "claude-real-paired", key)
        expect(stored.profile).toBe("claude_code_2_1_341_native")
        expect(
          stored.observations.filter((item) => item.operation === "runner").length,
        ).toBeGreaterThan(1)
        expect(
          stored.observations.filter(
            (item) => item.operation === "runner" && item.runner_usage !== undefined,
          ).length,
        ).toBeGreaterThan(1)
        const reports = stored.observations
          .filter((item) => item.operation === "runner")
          .map((item) => ({ variant: item.variant, ...item.runner_report }))
        expect(new Set(reports.map((report) => report.variant))).toEqual(
          new Set(["baseline", "candidate"]),
        )
        expect(
          reports.every(
            (report) =>
              report.cli_version === provider.runner.cli_version &&
              report.authentication === "api_key",
          ),
        ).toBe(true)
        expect(await projectFilesContaining(project.root, FAKE_CLAUDE_KEY)).toEqual([])
        expect(provider.requests.length).toBeGreaterThan(1)
        expect(project.resolveCredential).toHaveBeenCalledTimes(1)
      } finally {
        await provider.close()
      }
    },
    // Goppi copies the CLI, more than 300 MB, into the project before its first run.
    300_000,
  )
  it("refuses a missing key and a 0.0.5 login plan before it uses the run alias", async () => {
    const project = await fixture(1, false, undefined, true)
    const alias = "claude-no-key"
    const args = ["--plan", project.plan.plan_id, "--run", alias]
    project.resolveCredential.mockResolvedValueOnce({})
    expect(await project.execute(request(project.root, "cycle", args))).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "CLAUDE_API_KEY_MISSING",
        message: `The variable ${FAKE_CLAUDE_KEY_VARIABLE} that this plan names has no API key for Claude Code.`,
        remediation: expect.stringContaining("goppi assessment"),
      },
    })
    // A plan that 0.0.5 sealed for a claude.ai login stays readable, but starts no run.
    const { content_digest: _digest, ...spec } = project.plan
    const { content_digest: _gate, ...gate } = spec.gate_policy
    const {
      measurement_policy_digest: _measurement,
      gate_policy_digest: _policy,
      arm_schedule: armSchedule,
      ...rest
    } = spec
    const { createLocalNativeCyclePlan, storeLocalNativeCyclePlan } = await import(
      "../../../src/application/live-execution/native-plan.js"
    )
    const stageCases = Object.fromEntries(
      armSchedule.stages.map((stage) => [stage.stage, stage.case_ids]),
    ) as Parameters<typeof createLocalNativeCyclePlan>[1]["stageCases"]
    const authoring = {
      ...rest,
      schema: "goppi.local_native_cycle_plan_authoring.v2",
      runner: claudeLoginRunner(project.plan.runner.executable, await realpath(project.root)),
      gate_policy: gate,
    }
    const login = createLocalNativeCyclePlan(authoring, {
      forSelfImprovementGate: true,
      approvedDraftDigest: spec.approved_draft,
      proposalDigest: spec.proposal,
      ...(stageCases === undefined ? {} : { stageCases }),
    })
    await storeLocalNativeCyclePlan(project.root, login, { forSelfImprovementGate: true })
    expect((await loadLocalNativeCyclePlan(project.root, login.content_digest)).runner).toEqual(
      authoring.runner,
    )
    const spec005 = ".goppi/examples/local/better/login-plan.json"
    await writeFile(join(project.root, spec005), JSON.stringify(authoring), { mode: 0o600 })
    for (const [command, refused] of [
      ["cycle", ["--plan", login.content_digest, "--run", alias]],
      ["config", ["plan", "seal", "--spec", spec005]],
    ] as const)
      expect(await project.execute(request(project.root, command, refused)), command).toMatchObject(
        {
          status: "refused",
          data: {
            failure_code: "CLAUDE_LOGIN_UNSUPPORTED",
            message: "Goppi does not run Claude Code with a claude.ai login yet.",
            remediation: expect.stringContaining("--credential-env <ENV_NAME>"),
          },
        },
      )
    await expect(stat(join(project.root, FAKE_CLAUDE_PROMPTS_FILE))).rejects.toMatchObject({
      code: "ENOENT",
    })
    // No run was reserved, so the same alias still works once the key is there.
    await expect(
      stat(join(project.root, ".goppi/runs/by-alias", `${alias}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("names Claude Code as the source of a cost that no case reported", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, { run: { result: null, exitCode: 7 } })
    const alias = "claude-no-cost"
    const failed = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
    )
    expect(failed.data).toMatchObject({
      failure_code: "CLAUDE_CLI_FAILED",
      accounting: { cost: { status: "not_measured" } },
    })
    const report = await project.execute(request(project.root, "report", ["--run", alias]))
    const { markdown } = report.data as { markdown: string }
    for (const text of [
      renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "cycle",
          ...failed,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      ),
      markdown,
    ]) {
      expect(text).toContain("Claude CLI-reported cost estimate: not measured")
      expect(text).not.toContain("Pi-reported")
    }
  })
  function stageRuns(plan: Awaited<ReturnType<typeof fixture>>["plan"]) {
    const runs = plan.arm_schedule.stages.flatMap((stage) => {
      const first = stage.repeats[0]?.first_arms[0] ?? "baseline"
      const second = first === "baseline" ? "candidate" : "baseline"
      return [
        { stage: stage.stage, arm: first },
        { stage: stage.stage, arm: second },
      ]
    })
    return (stage: "same_batch" | "held_in" | "held_out", arm: "baseline" | "candidate") =>
      runs.findIndex((item) => item.stage === stage && item.arm === arm) + 1
  }

  it.each(PASSING_PROVIDER_ERRORS)(
    "does not call a Claude comparison worse for HTTP $status in one late case",
    async ({ kind, status }) => {
      const project = await fixture(1, false, undefined, true)
      const runAt = stageRuns(project.plan)
      // The candidate is better until the last stage. There the baseline is correct, and the
      // candidate gets no answer.
      await setFakeClaudeBehavior(project.root, {
        addsNumbers: {
          exceptRuns: [runAt("same_batch", "baseline"), runAt("held_in", "baseline")],
        },
        whenPrompt: "Use addition.",
        whenRuns: [3],
        run: { providerError: { kind, status } },
      })
      const alias = "claude-busy-provider"
      const result = await project.execute(
        request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
      )
      expect(result).toMatchObject({
        status: "success",
        data: { classification: "incomplete", observed_change: "incomplete" },
      })
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "cycle",
          ...result,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      const report = await project.execute(request(project.root, "report", ["--run", alias]))
      const { markdown } = report.data as { markdown: string }
      // Claude Code does not say whether an answer was cut, and nothing may read like "none".
      expect(human).not.toMatch(/cut answers/iu)
      expect(markdown).toContain("Cut answers: not checked.")
      for (const text of [human, markdown]) {
        expect(text).toContain(
          `Claude Code reported an error in 1 attempt (${kind}, HTTP ${status}).`,
        )
        expect(text).not.toMatch(/Pass to fail: 1|: worse/u)
      }
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const stored = await loadLocalRunResult(project.root, alias, key)
      expect(stored.observations.filter((item) => item.operation === "runner")).toHaveLength(6)
    },
    90_000,
  )
  it.each([
    { subtype: "error_max_turns", reason: "agent_budget" },
    { subtype: "error_max_budget_usd", reason: "agent_budget" },
    { subtype: "error_max_structured_output_retries", reason: "agent_answer" },
    { subtype: "success", reason: "agent_answer" },
    { subtype: "max_output_tokens", reason: "agent_answer" },
  ] as const)(
    "counts a Claude case that ends with $subtype as a failure on either side",
    async ({ subtype, reason }) => {
      const run = async (
        behaviorFor: (plan: Awaited<ReturnType<typeof fixture>>["plan"]) => FakeClaudeBehavior,
        alias: string,
      ) => {
        const project = await fixture(1, false, undefined, true)
        await setFakeClaudeBehavior(project.root, behaviorFor(project.plan))
        const result = await project.execute(
          request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
        )
        const key = await loadLocalIntegrityKey(project.root, { create: false })
        const stored = await loadLocalRunResult(project.root, alias, key)
        const report = await project.execute(request(project.root, "report", ["--run", alias]))
        return { result, stored, markdown: (report.data as { markdown: string }).markdown }
      }
      // Both sides are correct in the last stage, but the candidate gives no answer there.
      const candidate = await run((plan) => {
        const runAt = stageRuns(plan)
        return {
          addsNumbers: {
            exceptRuns: [runAt("same_batch", "baseline"), runAt("held_in", "baseline")],
          },
          whenPrompt: "Use addition.",
          whenRuns: [3],
          run: { unanswered: { subtype } },
        }
      }, "claude-candidate-limit")
      expect(candidate.markdown).toContain("pass to fail 1;")
      expect(candidate.result.data).toMatchObject({ observed_change: "worse" })
      // The baseline gives no answer in its first case, and a wrong one in the others.
      const baseline = await run((plan) => {
        const runAt = stageRuns(plan)
        return {
          addsNumbers: {
            exceptRuns: [runAt("held_in", "baseline"), runAt("held_out", "baseline")],
          },
          whenPrompt: "Use subtraction.",
          whenRuns: [1],
          run: { unanswered: { subtype } },
        }
      }, "claude-baseline-limit")
      expect(baseline.result.data).toMatchObject({ observed_change: "better" })
      expect(candidate.markdown).toContain("endpoint failures: 1 (baseline 0, candidate 1)")
      expect(baseline.markdown).toContain("endpoint failures: 1 (baseline 1, candidate 0)")
      for (const { result, stored, markdown } of [candidate, baseline]) {
        expect(result.data).toMatchObject({
          accounting: { missing: 0 },
        })
        expect(markdown).toContain("in 1 attempt")
        expect(markdown).toContain("Cut answers: not checked.")
        expect(markdown).toContain("counts as a failure of the agent.")
        expect(markdown).not.toContain("It is not a failure of the agent")
        expect(
          stored.observations.flatMap((item) => item.runner_report?.agent_failure ?? []),
        ).toEqual([reason === "agent_answer" ? "no_answer" : reason])
      }
    },
    120_000,
  )
  it.each([
    [
      "time",
      { hang: true },
      "the lower value of resources.workload_timeout_ms in the plan (5000 ms) and timeout_ms in the case",
    ],
    ["stdout", { stdout: "x".repeat(100_000) }, "resources.stdout_bytes in the plan (65536 bytes)"],
  ] as const)(
    "says below a wrong worse that the %s limit stopped Claude Code",
    async (name, run, limit) => {
      const project = await fixture(1, false, undefined, true, false, 0.5, 10, 5_000, false, [
        "held_out",
      ])
      const runAt = stageRuns(project.plan)
      // Both sides are correct in the last stage, but Goppi stops the candidate there.
      await setFakeClaudeBehavior(project.root, {
        addsNumbers: {
          exceptRuns: [runAt("same_batch", "baseline"), runAt("held_in", "baseline")],
        },
        whenPrompt: "Use addition.",
        whenRuns: [3],
        run,
      })
      const alias = "claude-limit-stop"
      const result = await project.execute(
        request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
      )
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "cycle",
          ...result,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      const report = await project.execute(request(project.root, "report", ["--run", alias]))
      const { markdown } = report.data as { markdown: string }
      expect(markdown).toContain("endpoint failures: 1 (baseline 0, candidate 1)")
      for (const text of [human, markdown]) {
        const lines = text.split("\n").map((line) => line.replace(/^- /u, ""))
        const at = lines.findIndex((line) => line.startsWith("Comparison result: worse"))
        expect(lines[at + 1]).toBe(
          `Stopped by the ${name} limit: baseline 0 attempts, candidate 1 attempt. The limit is ${limit}.`,
        )
        expect(lines[at + 2]).toMatch(/counts them as failed.*can change the comparison result\.$/u)
      }
    },
    90_000,
  )
  it("sees no difference when only the last answer of the candidate has a thinking block", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, {
      addsNumbers: { exceptRuns: [] },
      blocks: ["tool_use"],
      whenPrompt: "Use addition.",
      whenRuns: [2],
      run: { blocks: ["thinking", "tool_use"] },
    })
    const alias = "claude-one-thinking"
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
    )
    const report = await project.execute(request(project.root, "report", ["--run", alias]))
    const { markdown } = report.data as { markdown: string }
    expect(result.data).toMatchObject({ observed_change: "unchanged", accounting: { missing: 0 } })
    expect(markdown).toContain("endpoint failures: 0 (baseline 0, candidate 0)")
    expect(markdown).not.toMatch(/pass to fail [1-9]/u)
    const prompts = await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts.match(/Use addition\./gu)).toHaveLength(2)
  })
  it.each([
    [
      "a limit after a provider error",
      {
        unanswered: {
          subtype: "error_max_turns",
          afterError: { kind: "overloaded", status: 529 },
        },
      },
      "incomplete",
    ],
    [
      "a stream that Goppi cannot read",
      { result: { structured_output: { answer: "other" } } },
      "CLAUDE_OUTPUT_CHANGED",
    ],
  ] as const)("does not count %s as a failure of either side", async (_label, run, expected) => {
    for (const [side, prompt] of [
      ["candidate", "Use addition."],
      ["baseline", "Use subtraction."],
    ] as const) {
      const project = await fixture(1, false, undefined, true)
      await setFakeClaudeBehavior(project.root, {
        addsNumbers: { exceptRuns: [] },
        whenPrompt: prompt,
        whenRuns: [1],
        run,
      })
      const alias = `claude-unread-${side}`
      const result = await project.execute(
        request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
      )
      expect(JSON.stringify(result.data)).toContain(expected)
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const stored = await loadLocalRunResult(project.root, alias, key)
      expect(stored.observations.some((item) => item.runner_report?.agent_failure)).toBe(false)
      expect(result.data).toMatchObject({ classification: "incomplete" })
      const report = await project.execute(request(project.root, "report", ["--run", alias]))
      expect((report.data as { markdown: string }).markdown).not.toMatch(
        /endpoint failures: [1-9]/u,
      )
    }
  })
  it.each(OTHER_MODEL_ANSWERS)(
    "stops a Claude comparison at an answer with $label",
    async ({ model, report, message, fix }) => {
      const project = await fixture(1, false, undefined, true)
      await setFakeClaudeBehavior(project.root, { run: { model } })
      const alias = "claude-other-model"
      const stopped = await project.execute(
        request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
      )
      expect(stopped).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "CLAUDE_MODEL_CHANGED",
          message,
          remediation: expect.stringContaining(fix),
        },
      })
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const stored = await loadLocalRunResult(project.root, alias, key)
      const runs = stored.observations.filter((item) => item.operation === "runner")
      expect(runs.map((item) => item.runner_report)).toEqual([
        {
          cli_version: "2.1.341",
          authentication: "api_key",
          stop: "model_changed",
          ...report,
        },
      ])
      // The report of the CLI holds the name. The model names of a Pi run are another record.
      expect(runs.every((item) => item.response_model === undefined)).toBe(true)
      expect(stopped.data).not.toHaveProperty("response_model")
      const shown = await project.execute(request(project.root, "report", ["--run", alias]))
      expect(JSON.stringify([stopped, shown])).not.toContain("MODELCANARY")
      await rm(join(project.root, FAKE_CLAUDE_BEHAVIOR_FILE))
      expect(await projectFilesContaining(project.root, "MODELCANARY")).toEqual([])
    },
  )
  it.each([
    ["at a printed key", { leakKey: "stderr", result: null, exitCode: 7 }],
    ["at a key in the model name of its answer", { model: `claude-${FAKE_CLAUDE_KEY}` }],
  ] as const)(
    "tells why a Claude comparison stopped %s, and that its alias is used",
    async (_label, behavior) => {
      const project = await fixture(1, false, undefined, true)
      await setFakeClaudeBehavior(project.root, { run: behavior })
      const args = ["--plan", project.plan.plan_id, "--run", "claude-printed-key"]
      const stopped = await project.execute(request(project.root, "cycle", args))
      expect(stopped).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "CREDENTIAL_LEAK_DETECTED",
          message: expect.stringContaining("did not store that output"),
          remediation: expect.stringMatching(
            /^Do not run the same command again: .*new run alias/u,
          ),
        },
      })
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "cycle",
          ...stopped,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(human).toMatch(/^ERROR: The output of a case contained the provider key\./u)
      expect(human).not.toContain("then retry")
      expect(JSON.stringify(stopped)).not.toContain(FAKE_CLAUDE_KEY)
      const again = await project.execute(request(project.root, "cycle", args))
      expect(again.status).toBe("refused")
      await rm(join(project.root, FAKE_CLAUDE_BEHAVIOR_FILE))
      expect(await projectFilesContaining(project.root, FAKE_CLAUDE_KEY)).toEqual([])
    },
  )
  it("refuses a comparison whose candidate side ran with another Claude Code version", async () => {
    const project = await fixture(
      1,
      false,
      undefined,
      true,
      false,
      0.5,
      10,
      REAL_CLAUDE_CASE_TIMEOUT_MS,
      false,
      ["same_batch"],
    )
    await setFakeClaudeBehavior(project.root, {
      whenPrompt: "Use addition.",
      run: { init: { claude_code_version: "2.1.354" } },
    })
    const alias = "claude-mixed-versions"
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
    )
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, alias, key)
    expect(stored.cycle).toMatchObject({ status: "stopped", classification: "indeterminate" })
    const runs = stored.observations.filter((item) => item.operation === "runner")
    expect(Object.fromEntries(runs.map((item) => [item.variant, item.runner_report]))).toEqual({
      baseline: { cli_version: "2.1.341", authentication: "api_key" },
      candidate: {
        cli_version: "2.1.354",
        authentication: "api_key",
        stop: "cli_version_changed",
      },
    })
    expect(runs).toHaveLength(2)
    // No pair is scored, and no later stage starts.
    expect(stored.cycle.stage_artifacts).toHaveLength(1)
    expect(result).toMatchObject({ status: "refused", exit_code: 3 })
    expect(result.data).toMatchObject({
      failure_code: "CLAUDE_CLI_VERSION_CHANGED",
      classification: "incomplete",
      claude_code: { version: "2.1.341", authentication: "api_key" },
      accounting: { paired: 0 },
      limitations: expect.arrayContaining([
        expect.stringContaining("another version than the one this plan names (observed 2.1.354)"),
      ]),
    })
    // A record that hides the difference cannot be stored or read either.
    const hidden = LocalRunResultSchema.safeParse({
      ...stored,
      observations: stored.observations.map((item) =>
        item.runner_report === undefined
          ? item
          : { ...item, runner_report: { cli_version: item.runner_report.cli_version } },
      ),
    })
    expect(hidden.error?.issues.map((issue) => issue.message)).toContain(
      "the two sides of a comparison must use one Claude Code version",
    )
  })
  it("fails a comparison when every case of one side is missing", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, {
      whenPrompt: "Use addition.",
      run: { providerError: { kind: "server_error", status: 500 } },
    })
    const alias = "claude-one-side"
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
    )
    expect(result).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "RUN_MEASURED_NOTHING",
        message:
          "No finished stage of this comparison has a case with an outcome on both sides (server_error, HTTP 500).",
        classification: "incomplete",
        accounting: { paired: 0 },
      },
    })
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, alias, key)
    const sides = stored.observations.filter((item) => item.operation === "verifier")
    expect(new Set(sides.map((item) => item.variant))).toEqual(new Set(["baseline"]))
  }, 60_000)
  it.each([
    [
      "an error of the payment",
      { providerError: { kind: "billing_error", status: 402 } },
      { cli_version: "2.1.341", authentication: "api_key", error: "billing_error" },
      { http_status: 402, stop: "billing_refused" },
      "CLAUDE_BILLING_REFUSED",
      "check the credit balance",
    ],
    [
      "a model or an address that the provider does not find",
      { providerError: { kind: "model_not_found", status: 404 } },
      { cli_version: "2.1.341", authentication: "api_key", error: "model_not_found" },
      { http_status: 404, stop: "model_not_found" },
      "CLAUDE_MODEL_NOT_FOUND",
      "The error does not tell which of the two it is.",
    ],
    [
      "a start without bubblewrap",
      { startFailure: { variable: "HOME", text: `${NO_BUBBLEWRAP_MESSAGE} STDERR_CANARY` } },
      { exit_code: 1 },
      { stop: "bubblewrap_required" },
      "CLAUDE_BUBBLEWRAP_REQUIRED",
      "sudo apt-get install -y bubblewrap",
    ],
    [
      "a start that fails for another reason",
      { startFailure: { variable: "HOME", text: "STDERR_CANARY" } },
      { exit_code: 1 },
      { stop: "cli_failed" },
      "CLAUDE_CLI_FAILED",
      / To run again, use a new run alias\. Command: \(D=.*exit \$\?; \}\)$/u,
    ],
  ])("stops a comparison at the first case for %s", async (_label, run, known, end, code, fix) => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, { run })
    const alias = "claude-stopped-start"
    const args = ["--plan", project.plan.plan_id, "--run", alias]
    const failed = await project.execute(request(project.root, "cycle", args))
    expect(failed).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: code,
        remediation:
          typeof fix === "string" ? expect.stringContaining(fix) : expect.stringMatching(fix),
        accounting: { paired: 0 },
      },
    })
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, alias, key)
    expect(stored.observations.map((item) => item.runner_report)).toEqual([{ ...known, ...end }])
    await rm(join(project.root, FAKE_CLAUDE_BEHAVIOR_FILE))
    expect(JSON.stringify(failed)).not.toContain("STDERR_CANARY")
    expect(await projectFilesContaining(project.root, "STDERR_CANARY")).toEqual([])
  })
  it.each([
    // Each stage has one pair. The candidate side starts after the baseline side.
    ["the first case of the candidate", "Use addition.", 1, { classification: "incomplete" }, 2, 1],
    ["the second pair", "Use subtraction.", 2, { classification: "incomplete" }, 4, 1],
  ] as const)(
    "counts an HTTP 404 in %s as missing, like an overload, and does not stop",
    async (_label, whenPrompt, nth, data, attempts, missing) => {
      const views = []
      for (const [kind, status] of [
        ["overloaded", 529],
        ["model_not_found", 404],
        ["billing_error", 402],
      ] as const) {
        const project = await fixture(
          1,
          false,
          undefined,
          true,
          false,
          0.5,
          10,
          REAL_CLAUDE_CASE_TIMEOUT_MS,
          false,
          ["same_batch"],
        )
        await setFakeClaudeBehavior(project.root, {
          addsNumbers: { exceptRuns: [] },
          whenPrompt,
          whenRuns: [nth],
          run: { providerError: { kind, status } },
        })
        const alias = "claude-late-refusal"
        const result = await project.execute(
          request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
        )
        const key = await loadLocalIntegrityKey(project.root, { create: false })
        const stored = await loadLocalRunResult(project.root, alias, key)
        const runs = stored.observations.filter((item) => item.operation === "runner")
        expect(runs.filter((item) => item.runner_report?.stop !== undefined)).toEqual([])
        expect(runs).toHaveLength(attempts)
        const { failure_code, classification, accounting } = result.data as Record<string, unknown>
        views.push({
          status: result.status,
          exit_code: result.exit_code,
          failure_code,
          classification,
          accounting: { ...(accounting as object), cost: undefined, duration: undefined },
        })
      }
      const [overload, ...late] = views
      expect(overload).toMatchObject({ ...data, accounting: { missing } })
      expect(late).toEqual([overload, overload])
    },
    90_000,
  )
  it("remembers a finished answer when it resumes a run and the provider then sends HTTP 402", async () => {
    const project = await fixture(1, false, undefined, true)
    const input = { ...project, projectRoot: project.root, runAlias: "claude-resumed-refusal" }
    const onSettledAnswer = async () => {
      throw new Error("the controller died")
    }
    await expect(
      runLocalNativeCycle({ forSelfImprovementGate: true, ...input, onSettledAnswer }),
    ).rejects.toThrow("the controller died")
    await setFakeClaudeBehavior(project.root, {
      run: { providerError: { kind: "billing_error", status: 402 } },
    })
    const resumed = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    const reports = resumed.observations.flatMap((item) => item.runner_report ?? [])
    expect(reports).toHaveLength(2)
    expect(reports.map((item) => item.http_status)).toContain(402)
    expect(reports.filter((item) => item.stop !== undefined)).toEqual([])
  }, 60_000)
  it("fails a comparison at the first case when the provider refuses the key", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, {
      run: { providerError: { kind: "authentication_failed", status: 403 } },
    })
    const alias = "claude-refused-key"
    const args = ["--plan", project.plan.plan_id, "--run", alias]
    const failed = await project.execute(request(project.root, "cycle", args))
    expect(failed).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: {
        failure_code: "CLAUDE_API_KEY_REFUSED",
        message:
          "The provider refused the API key that Goppi gave to Claude Code (authentication_failed, HTTP 403). Goppi started no later case.",
        remediation: expect.stringContaining("use a new run alias"),
        run_alias: alias,
        classification: "incomplete",
        accounting: { paired: 0 },
      },
    })
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, alias, key)
    expect(stored.observations.map((item) => item.runner_report)).toEqual([
      {
        cli_version: "2.1.341",
        authentication: "api_key",
        error: "authentication_failed",
        http_status: 403,
        stop: "api_key_refused",
      },
    ])
    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "cycle",
        ...failed,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toMatch(/^ERROR: The provider refused the API key.*\nRemediation: /u)
    expect(human).toContain(`Run: ${alias}`)
    // The stored run stays readable, and a new alias works once the key does.
    expect((await project.execute(request(project.root, "report", ["--run", alias]))).status).toBe(
      "success",
    )
    await setFakeClaudeBehavior(project.root, {})
    const again = ["--plan", project.plan.plan_id, "--run", "claude-working-key"]
    expect((await project.execute(request(project.root, "cycle", again))).status).toBe("success")
  }, 60_000)
  /**
   * Each stage has one case. The candidate wins the first stage, and the provider refuses the key
   * at its second session. The finished baseline session of that stage is graded; the part that
   * was observed looks like an improvement (1 of 1 against 0 of 2), and it must decide nothing.
   */
  it("grades the finished session of a stage that a refused key stopped, and concludes nothing", async () => {
    const project = await fixture(
      1,
      false,
      undefined,
      true,
      false,
      0.5,
      10,
      REAL_CLAUDE_CASE_TIMEOUT_MS,
      false,
      ["held_in"],
    )
    const runAt = stageRuns(project.plan)
    await setFakeClaudeBehavior(project.root, {
      addsNumbers: { exceptRuns: [runAt("same_batch", "baseline"), runAt("held_in", "baseline")] },
      whenPrompt: "Use addition.",
      whenRuns: [2],
      run: { providerError: { kind: "authentication_failed", status: 401 } },
    })
    const alias = "claude-late-refusal"
    const args = ["--plan", project.plan.plan_id, "--run", alias]
    const failed = await project.execute(request(project.root, "cycle", args))
    expect(failed).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "CLAUDE_API_KEY_REFUSED",
        classification: "incomplete",
        observed_change: "incomplete",
        comparison_result: "not_available",
        accounting: { paired: 1, effects: [], pair_outcomes: [{ fail_to_pass: 1 }] },
        stopped_stage: {
          stage: "held_in",
          reason: "partial",
          cause: "runner_stop",
          grades: {
            comparison: false,
            baseline: { planned: 1, observed_true: 0, observed_false: 1, missing: 0 },
            candidate: { planned: 1, observed_true: 0, observed_false: 0, missing: 1 },
          },
        },
      },
    })
    const prompts = () => readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect((await prompts()).match(/Arithmetic task/gu)).toHaveLength(4)
    // The key works again, but the stopped alias starts no session and gives the same result.
    await setFakeClaudeBehavior(project.root, { addsNumbers: { exceptRuns: [] } })
    const again = await project.execute(request(project.root, "cycle", args))
    expect(again).toMatchObject({ exit_code: 3, data: { failure_code: "CLAUDE_API_KEY_REFUSED" } })
    expect((await prompts()).match(/Arithmetic task/gu)).toHaveLength(4)
  }, 60_000)
  it("does not start a case again when it resumes a Claude run that a changed CLI stopped", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, { run: { init: { tools: ["Bash"] } } })
    const alias = "claude-resumed-stop"
    const input = { ...project, projectRoot: project.root, runAlias: alias }
    const stopped = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    const reports = stopped.observations.map((item) => item.runner_report)
    expect(reports).toEqual([
      { cli_version: "2.1.341", authentication: "api_key", stop: "tools_changed" },
    ])
    // As if the controller died after it stored the attempt and before it closed the stage.
    const directory = join(project.root, ".goppi/runs", stopped.reservation.run_id.slice(7))
    for (const name of ["local-result.json", "artifacts", "local-stages", "stages"])
      await rm(join(directory, name), { recursive: true })
    await setFakeClaudeBehavior(project.root, {})
    // No model call remains, so the key is not needed any more.
    project.resolveCredential.mockClear().mockRejectedValue(new Error("no key is needed"))
    const resumed = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    expect(project.resolveCredential).not.toHaveBeenCalled()
    expect(resumed.cycle.status).toBe("stopped")
    expect(resumed.observations.map((item) => item.runner_report)).toEqual(reports)
    const prompts = await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts.match(/Arithmetic task/gu)).toHaveLength(1)
  })
  it("does not call an attempt a failure when the resumed run counts it as missing", async () => {
    const project = await fixture(1, false, undefined, true)
    await setFakeClaudeBehavior(project.root, {
      run: { unanswered: { subtype: "error_max_turns" } },
    })
    const alias = "claude-resumed-limit"
    const input = { ...project, projectRoot: project.root, runAlias: alias }
    const screens = async () => {
      const shown = await executeApplicationCommand({
        ...request(project.root, "run", ["show", "--run", alias]),
        host: { kind: "cli", trusted: true, has_ui: false },
      })
      const report = await project.execute(request(project.root, "report", ["--run", alias]))
      return [JSON.stringify(shown.data), (report.data as { markdown: string }).markdown]
    }
    const first = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    expect(first.observations.map((item) => item.stage)).toEqual(
      expect.arrayContaining(["same_batch", "held_in"]),
    )
    for (const text of await screens()) {
      expect(text).toContain(
        "used up a limit of the case in 4 attempts (error_max_turns). Each one",
      )
      expect(text).not.toContain("from before the interruption")
    }
    // As if the controller died after it stored the last attempts and before it closed their stage.
    const directory = join(project.root, ".goppi/runs", first.reservation.run_id.slice(7))
    for (const name of ["local-result.json", "local-stages/held_in", "stages/held_in"])
      await rm(join(directory, name), { recursive: true })
    const resumed = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    expect(resumed.resume_replays).toHaveLength(2)
    for (const text of await screens()) {
      expect(text).toContain(
        "used up a limit of the case in 2 attempts (error_max_turns). Each one",
      )
      expect(text).toContain(
        "In 2 attempts from before the interruption, the model used up a limit of the case or gave no answer (error_max_turns). This run counts them as missing, not as failures of the agent.",
      )
    }
  }, 60_000)
  it("resumes a Claude run without a key until a new model call needs one", async () => {
    const project = await fixture(1, false, undefined, true)
    const input = { ...project, projectRoot: project.root, runAlias: "claude-late-key" }
    // One side has its answer, and the other side has not started.
    const onSettledAnswer = async () => {
      throw new Error("the controller died")
    }
    await expect(
      runLocalNativeCycle({ forSelfImprovementGate: true, ...input, onSettledAnswer }),
    ).rejects.toThrow("the controller died")
    project.resolveCredential.mockClear().mockResolvedValueOnce({})
    await expect(
      runLocalNativeCycle({ ...input, forSelfImprovementGate: true }),
    ).rejects.toMatchObject({
      code: "CLAUDE_API_KEY_MISSING",
    })
    expect(project.resolveCredential).toHaveBeenCalledTimes(1)
    const resumed = await runLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    const runs = resumed.observations.filter((item) => item.operation === "runner")
    expect(runs.map((item) => item.variant).toSorted()).toEqual(["baseline", "candidate"])
    const prompts = await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts.match(/Arithmetic task/gu)).toHaveLength(2)
  }, 60_000)
  it("runs both Claude account arms through the cycle command and seals v4 evidence", async () => {
    const project = await fixture(1, false, undefined, "real_size")
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-paired"]),
    )
    if (result.status !== "success") throw new Error(JSON.stringify(result))
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-paired", key)
    expect(stored?.profile).toBe("claude_code_2_1_341_native")
    expect(
      stored.observations.filter(
        (item) => item.operation === "runner" && item.runner_usage !== undefined,
      ).length,
    ).toBeGreaterThan(1)
    expect(await projectFilesContaining(project.root, FAKE_CLAUDE_KEY)).toEqual([])
    const prompts = await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts).toContain("Use subtraction.")
    expect(prompts).toContain("Use addition.")
    expect(project.resolveCredential).toHaveBeenCalledTimes(1)
    const view = await executeApplicationCommand({
      ...request(project.root, "run", ["show", "--run", "claude-paired"]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(view.status).toBe("success")
    expect(JSON.stringify(view.data)).toContain("runner_reported_estimate_usd")
    expect(JSON.stringify(view.data)).not.toContain("pi_reported_estimate_usd")
    const canonicalRoot = await realpath(project.root)
    const output = join(dirname(canonicalRoot), `${basename(canonicalRoot)}-claude-paired-exchange`)
    roots.add(output)
    const exported = await executeApplicationCommand({
      ...request(project.root, "run", [
        "export-paired",
        "--run",
        "claude-paired",
        "--output",
        output,
      ]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    if (exported.status !== "success") throw new Error(JSON.stringify(exported))
    const verified = await executeApplicationCommand({
      ...request(project.root, "run", ["verify-paired", "--input", output]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(verified.status).toBe("success")
    await captureClaudeExchange("normal-v1", output)
    const v2Output = join(dirname(canonicalRoot), `${basename(canonicalRoot)}-claude-paired-v2`)
    const v2Salt = join(dirname(canonicalRoot), `${basename(canonicalRoot)}-claude-paired-salt`)
    roots.add(v2Output)
    roots.add(v2Salt)
    const exportedV2 = await executeApplicationCommand({
      ...request(project.root, "run", [
        "export-paired",
        "--run",
        "claude-paired",
        "--output",
        v2Output,
        "--exchange-format",
        "v2",
        "--assignment-salt-output",
        v2Salt,
      ]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(exportedV2).toMatchObject({ status: "success", data: { format: "v2" } })
    const verifiedV2 = await executeApplicationCommand({
      ...request(project.root, "run", ["verify-paired", "--input", v2Output]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(verifiedV2).toMatchObject({ status: "success", data: { format: "v2" } })
    const v2Reread = await executeApplicationCommand({
      ...request(project.root, "run", ["verify-paired", "--input", v2Output]),
      host: { kind: "cli", trusted: true, has_ui: false },
    })
    expect(v2Reread).toEqual(verifiedV2)
    await captureClaudeExchange("normal", v2Output)
    const promptsBeforeReplay = await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    const replay = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-paired"]),
    )
    expect(replay.status).toBe("success")
    expect(await readFile(join(project.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")).toBe(
      promptsBeforeReplay,
    )
    // Two arms, four exchange commands and a replay take longer than the default on a busy machine.
  }, 60_000)
  it("runs both Claude account arms in the sealed per-case order", async () => {
    // Given a plan of the authoring version that seals the arm order, with the Claude runner
    const project = await fixture(1, false, undefined, true, false, 0.5, 10, undefined, true)
    const schedule = localPlanArmSchedule(project.plan)
    if (schedule === undefined) throw new Error("expected a sealed arm schedule")
    // When
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-order"]),
    )
    expect(result.status).toBe("success")
    // Then each case ran its sealed first arm and then the other, read from the stored times
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-order", key)
    expect(stored.profile).toBe("claude_code_2_1_341_native")
    const sessions = stored.observations.filter((item) => item.operation === "runner")
    expect(sessions.length).toBeGreaterThanOrEqual(2)
    const startOf = (stage: string, arm: string) =>
      sessions.find((item) => item.stage === stage && item.variant === arm)?.receipt
        .observed_started_at ?? ""
    for (const stage of new Set(sessions.map((item) => item.stage))) {
      const first = schedule.stages.find((item) => item.stage === stage)?.repeats[0]?.first_arms[0]
      expect(
        ["baseline", "candidate"].sort((left, right) =>
          startOf(stage, left).localeCompare(startOf(stage, right)),
        )[0],
      ).toBe(first)
    }
    const view = await localRunView(project.root, stored, "cycle", { integrityKey: key })
    // Goppi counts no images for Claude Code, so the self-improvement gate reads that it does not apply.
    expect(view.unplanned_image_failures).toEqual({ status: "not_applicable" })
    expect(view.arm_order).toMatchObject({
      planned: "sealed_first_arm_per_case",
      observed: {
        pairs_in_planned_order: sessions.length / 2,
        pairs_in_other_order: 0,
        pairs_without_two_start_times: 0,
      },
    })
  }, 60_000)
  it("stops a Claude account cycle inside a case and grades its finished first session", async () => {
    // Given the sealed per-case order and a rollout budget of exactly the cost of one session
    const project = await fixture(1, false, undefined, true, false, 0.5, 0.0125, undefined, true)
    const first = localPlanArmSchedule(project.plan)?.stages[0]?.repeats[0]?.first_arms[0]
    // When
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-stop"]),
    )
    expect(result).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: { failure_code: "RUN_MEASURED_NOTHING", accounting: { paired: 0 } },
    })
    // Then the second session of the case never started, and the first one, of the sealed first
    // arm, was graded without another session.
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-stop", key)
    expect(stored.cycle.status).toBe("stopped")
    expect(
      stored.observations.map((item) => [item.operation, item.stage, item.variant]).sort(),
    ).toEqual([
      ["runner", "same_batch", first],
      ["verifier", "same_batch", first],
    ])
    expect(stored).toMatchObject({
      stopped_stage_grades: {
        stage: "same_batch",
        rows: [{ repeat_index: 0, arm: first, reason: "verifier_binary" }],
      },
    })
    const view = await localRunView(project.root, stored, "cycle", { integrityKey: key })
    expect(view).toMatchObject({ classification: "rejected", accounting: { effects: [] } })
  }, 60_000)
  it("rejects an oversized reachable inventory before reservation or process dispatch", async () => {
    const project = await fixture()
    inventoryCapacity.mockImplementationOnce(() => {
      throw Object.assign(new Error("LOCAL_RUN_INVENTORY_PLAN_LIMIT"), {
        code: "LOCAL_RUN_INVENTORY_PLAN_LIMIT",
      })
    })

    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "oversized-inventory-plan",
        resolveCredential: project.resolveCredential,
        pauseAfterStage: "same_batch",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PLAN_LIMIT" })
    expect(inventoryCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ reachableStages: ["same_batch"] }),
    )
    await expect(
      readFile(join(project.root, ".goppi/runs/by-alias/oversized-inventory-plan.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    const nativeAttempts = await readdir(join(project.root, ".goppi/native-attempts")).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return []
        throw cause
      },
    )
    expect(nativeAttempts).toEqual([])
    expect(project.resolveCredential).not.toHaveBeenCalled()
  }, 120_000)

  it("returns preservation guidance when a reserved run's inventory exceeds the byte allowance", async () => {
    const project = await fixture()
    inventoryLoad.mockReturnValueOnce(
      Object.assign(new Error("LOCAL_RUN_INVENTORY_BYTE_LIMIT"), {
        code: "LOCAL_RUN_INVENTORY_BYTE_LIMIT",
      }),
    )

    const result = await project.execute(
      request(project.root, "cycle", [
        "--plan",
        project.plan.plan_id,
        "--run",
        "inventory-byte-limit",
      ]),
    )
    expect(result).toMatchObject({
      status: "refused",
      data: {
        failure_code: "LOCAL_RUN_INVENTORY_BYTE_LIMIT",
        remediation: expect.stringContaining("Preserve the alias"),
      },
    })
    expect(JSON.stringify(result.data)).not.toContain("then retry")
    expect(project.resolveCredential).not.toHaveBeenCalled()
  })

  it("does not seal a result after its populated observation directory disappears", async () => {
    const project = await fixture()
    const original = projectArtifacts.resolveOptionalProjectDirectoryWithIdentity
    let deleted = false
    let stageCompleted = false
    const lookup = vi
      .spyOn(projectArtifacts, "resolveOptionalProjectDirectoryWithIdentity")
      .mockImplementation(async (root, input) => {
        const observed = await original(root, input)
        if (
          !deleted &&
          stageCompleted &&
          observed !== undefined &&
          typeof input === "string" &&
          input.endsWith("/native-observations") &&
          (await readdir(observed.path)).length > 0
        ) {
          deleted = true
          await rm(observed.path, { recursive: true })
        }
        return observed
      })
    try {
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "final-inventory-loss",
          resolveCredential: project.resolveCredential,
          pauseAfterStage: "same_batch",
          onProgress: (event) => {
            if (event.phase === "stage_completed") stageCompleted = true
          },
        }),
      ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
      expect(deleted).toBe(true)
      expect(stageCompleted).toBe(true)
      expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBeGreaterThan(
        0,
      )
      const reservation = JSON.parse(
        await readFile(
          join(project.root, ".goppi/runs/by-alias/final-inventory-loss.json"),
          "utf8",
        ),
      )
      await expect(
        readFile(
          join(project.root, ".goppi/runs", reservation.run_id.slice(7), "local-result.json"),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
      expect(project.resolveCredential).not.toHaveBeenCalled()
    } finally {
      lookup.mockRestore()
    }
  })

  it("rechecks authority after asynchronous finalization reads before publishing a result", async () => {
    const project = await fixture()
    let activationStarted = false
    const read = vi.spyOn(authorityStore, "readWorkspaceAuthority").mockImplementation(async () => {
      if (activationStarted)
        throw new authorityStore.WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
      return undefined
    })
    const originalReplay = replayStore.loadLocalResumeReplays
    const replay = vi
      .spyOn(replayStore, "loadLocalResumeReplays")
      .mockImplementation(async (...args) => {
        const recorded = await originalReplay(...args)
        const [root, runId] = args
        if (
          (await readdir(join(root, ".goppi/runs", runId.slice(7), "native-observations"))).length >
          0
        )
          activationStarted = true
        return recorded
      })
    try {
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "finalization-authority",
          resolveCredential: project.resolveCredential,
          pauseAfterStage: "same_batch",
        }),
      ).rejects.toMatchObject({ code: "WORKSPACE_AUTHORITY_INCOMPLETE" })
      expect(activationStarted).toBe(true)
      expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBeGreaterThan(
        0,
      )
      const reservation = JSON.parse(
        await readFile(
          join(project.root, ".goppi/runs/by-alias/finalization-authority.json"),
          "utf8",
        ),
      )
      await expect(
        readFile(
          join(project.root, ".goppi/runs", reservation.run_id.slice(7), "local-result.json"),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
      expect(project.resolveCredential).not.toHaveBeenCalled()
    } finally {
      replay.mockRestore()
      read.mockRestore()
    }
  })

  it("preserves process evidence without accepting a result when authority changes during a stage", async () => {
    const project = await fixture()
    let checks = 0
    const read = vi.spyOn(authorityStore, "readWorkspaceAuthority").mockImplementation(async () => {
      checks += 1
      if (checks >= 4)
        throw new authorityStore.WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
      return undefined
    })
    const progress = vi.fn()
    try {
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "mid-stage-authority",
          resolveCredential: project.resolveCredential,
          onProgress: progress,
        }),
      ).rejects.toMatchObject({ code: "WORKSPACE_AUTHORITY_INCOMPLETE" })
      const reservation = JSON.parse(
        await readFile(join(project.root, ".goppi/runs/by-alias/mid-stage-authority.json"), "utf8"),
      )
      await expect(
        readFile(
          join(project.root, ".goppi/runs", reservation.run_id.slice(7), "local-result.json"),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
      expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBeGreaterThan(
        0,
      )
      expect(progress.mock.calls.some(([item]) => item.phase === "stage_completed")).toBe(false)
      expect(project.resolveCredential).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it("refuses dispatch when activation begins between preparation and durable reservation", async () => {
    const project = await fixture()
    const read = vi
      .spyOn(authorityStore, "readWorkspaceAuthority")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new authorityStore.WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE"),
      )
    try {
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "activation-race",
          resolveCredential: project.resolveCredential,
        }),
      ).rejects.toMatchObject({ code: "WORKSPACE_AUTHORITY_INCOMPLETE" })
      expect(await readdir(join(project.root, ".goppi/runs/by-alias"))).toContain(
        "activation-race.json",
      )
      await expect(readdir(join(project.root, ".goppi/native-attempts"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      expect(project.resolveCredential).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it("keeps legacy identity on data enrollment and binds explicit workspace authority", async () => {
    const project = await fixture()
    const input = { projectRoot: project.root, plan: project.plan, runAlias: "identity-probe" }
    const legacy = await prepareLocalNativeCycle({ ...input, forSelfImprovementGate: true })
    await enrollProjectDataIdentity(project.root)
    expect(
      (await prepareLocalNativeCycle({ ...input, forSelfImprovementGate: true }))
        .executionIdentityDigest,
    ).toBe(legacy.executionIdentityDigest)
    expect(legacy.workspaceAuthorityBindingDigest).toBeUndefined()
    const clean = await fixture()
    await enrollProjectDataIdentity(clean.root)
    const activation = await activateWorkspaceAuthority(clean.root)
    const activatedInput = { projectRoot: clean.root, plan: clean.plan, runAlias: "identity-probe" }
    const active = await prepareLocalNativeCycle({
      ...activatedInput,
      forSelfImprovementGate: true,
    })
    expect(active.workspaceAuthorityBindingDigest).toBe(activation.authority.binding_digest)
    expect(
      (await prepareLocalNativeCycle({ ...activatedInput, forSelfImprovementGate: true }))
        .executionIdentityDigest,
    ).toBe(active.executionIdentityDigest)
    const copiedRoot = await mkdtemp(join(tmpdir(), "native-authority-copy-"))
    roots.add(copiedRoot)
    await cp(clean.root, copiedRoot, { recursive: true })
    await expect(
      prepareLocalNativeCycle({
        forSelfImprovementGate: true,
        ...activatedInput,
        projectRoot: copiedRoot,
      }),
    ).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_ROOT_MISMATCH",
    })
    expect(project.resolveCredential).not.toHaveBeenCalled()
  })

  it("refuses native execution before preparation when project policy requires containers", async () => {
    // Given
    const project = await fixture()
    await writeFile(
      join(project.root, ".goppi/policy.json"),
      JSON.stringify({
        schema: "goppi.policy.v1",
        scheduler: { enabled: false },
        sandbox: { container_required_for_automation: true },
      }),
    )
    // When / Then
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "policy-blocked",
      }),
    ).rejects.toMatchObject({ code: "NATIVE_POLICY_REQUIRES_CONTAINER" })
    expect(project.resolveCredential).not.toHaveBeenCalled()
    await expect(readdir(join(project.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
  it("runs both arms through real processes and reopens authenticated evidence offline", async () => {
    // Given
    const project = await fixture()
    // When
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: "native-real",
    })

    const runDirectory = join(project.root, ".goppi/runs", result.cycle.run_id.slice(7))
    const beforeReplay = await treeBytes(runDirectory)
    const prepare = vi
      .spyOn(nativePreparation, "prepareLocalNativeCycle")
      .mockRejectedValue(new Error("completed replay prepared a new execution"))
    const replay = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "native-real",
      resolveCredential: async () => {
        throw new Error("completed replay resolved credentials")
      },
      nativeExecutor: {
        execute: async () => {
          throw new Error("completed replay executed a process")
        },
        recover: async () => {
          throw new Error("completed replay recovered a process")
        },
      },
    })
    expect(prepare).not.toHaveBeenCalled()
    prepare.mockRestore()
    const view = await executeReadQuery(project.root, {
      action: "get_run",
      run_alias: "native-real",
    })
    // Then
    expect(result.backend).toBe("native")
    expect(result.cycle.stage_artifacts.map((item) => item.stage)).toEqual([
      "same_batch",
      "held_in",
      "held_out",
    ])
    expect(result.observations.length).toBeGreaterThan(0)
    expect(
      result.observations.every(
        (item) => item.receipt.schema === "goppi.native_process_receipt.v1",
      ),
    ).toBe(true)
    expect(replay).toEqual(result)
    expect(await treeBytes(runDirectory)).toEqual(beforeReplay)
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-real",
        pauseAfterStage: "same_batch",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_SCOPE_CONFLICT" })
    expect(view.status).toBe("success")
    expect(view.data).toMatchObject({
      storage_state: "complete",
      view: {
        schema: "goppi.local_run_view.v6",
        evidence_scope: {
          result_authentication: "checked",
        },
      },
    })
    const sourceStages = (
      view.data as unknown as {
        view: {
          evidence_scope: {
            stages: readonly { source_binding: string; reason_codes: readonly string[] }[]
          }
        }
      }
    ).view.evidence_scope.stages
    expect(sourceStages).toHaveLength(3)
    expect(
      sourceStages.every(
        (stage) =>
          stage.source_binding === "unavailable" &&
          stage.reason_codes.includes("unsupported_profile"),
      ),
    ).toBe(true)
    expect(project.resolveCredential).not.toHaveBeenCalled()
    expect(
      await readdir(join(project.root, ".goppi/runs", result.cycle.run_id.slice(7))),
    ).toContain("native-observations")
    const persisted = await readFile(
      join(project.root, ".goppi/runs", result.cycle.run_id.slice(7), "local-result.json"),
      "utf8",
    )
    expect(persisted).not.toContain("image_repo_digest")
    expect(persisted).not.toContain("container_id")
    const summary = await loadRunSummarySource({
      projectRoot: project.root,
      alias: "native-real",
      generatedAt: "2026-10-08T00:00:00.000Z",
    })
    expect(summary.plan.schema).toBe("goppi.local_native_cycle_plan.v2")
    expect(summary.readPaths).toContain(
      `.goppi/native-plans/${project.plan.content_digest.slice(7)}.json`,
    )
    const markdown = renderMarkdown(buildRunSummaryTable(summary))
    expect(markdown).toContain("## 네이티브 프로세스 시도")
    expect(markdown).toContain("runner 실행 파일 digest")
    expect(markdown).not.toContain("컨테이너 시도")
    expect(markdown).not.toContain("runner network")
    for (const name of [
      "native-observations",
      "transport-waits",
      "resume-replays",
      "inventory-presence.json",
    ])
      await rm(join(runDirectory, name), { recursive: true, force: true })
    const beforeOfflineReplay = await treeBytes(runDirectory)
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-real",
        nativeExecutor: {
          execute: async () => {
            throw new Error("offline replay executed a process")
          },
          recover: async () => {
            throw new Error("offline replay recovered a process")
          },
        },
      }),
    ).resolves.toEqual(result)
    expect(await treeBytes(runDirectory)).toEqual(beforeOfflineReplay)
    await rm(
      join(project.root, ".goppi/native-plans", `${project.plan.content_digest.slice(7)}.json`),
    )
    await expect(
      loadRunSummarySource({
        projectRoot: project.root,
        alias: "native-real",
        generatedAt: "2026-10-08T00:00:00.000Z",
      }),
    ).rejects.toThrow("no table is written")
  }, 120000)
  it("attributes a harness runner that fails after its marker to the candidate through real processes", async () => {
    // Given a candidate whose harness runner throws for every case, run by the native kernel and
    // its supervisor, which share the runner's stderr.
    const project = await fixture(1, false, '  throw new Error("candidate runner failure")')
    const alias = "native-candidate-throws"
    // When
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
    })
    const view = await executeReadQuery(project.root, {
      action: "get_run",
      run_alias: alias,
      include_attempts: true,
    })
    // Then every candidate runner failure is the candidate's answer failure and none is missing:
    // its stderr began with the marker, so its exit 1 was the candidate's code's.
    const diagnostics = (view.data as { attempt_diagnostics: RunAttemptDiagnostics })
      .attempt_diagnostics
    if (diagnostics.status !== "available") throw new Error(JSON.stringify(diagnostics))
    const failed = diagnostics.operations.runner.terminal_counts.completed_nonzero
    expect(failed).toBeGreaterThan(0)
    expect(diagnostics.operations.runner.nonzero_exit_codes).toEqual([
      { exit_code: 1, count: failed },
    ])
    const evidence = diagnostics.evaluated_evidence
    if (evidence.status !== "available") throw new Error(JSON.stringify(evidence))
    expect(evidence.endpoint_failures.by_reason.agent_answer).toBe(failed)
    expect(evidence.missing_units.total).toBe(0)
    // The unit's detail is in the verifier evidence bundles, not the result.
    const bundles = join(project.root, ".goppi/evidence/verifier")
    const sealed = await Promise.all(
      (await readdir(bundles)).map((name) => readFile(join(bundles, name), "utf8")),
    )
    expect(sealed.join("\n")).toContain('"detail":"candidate_code_failed"')
    expect(result.cycle.stage_artifacts.length).toBeGreaterThan(0)
  }, 120_000)

  it.each([
    ["refused", 'process.kill = () => { throw new Error("EPERM") }'],
    ["dropped", "process.kill = () => true"],
  ])(
    "leaves the incomplete example's case missing natively when its own kill is %s",
    async (_how, prelude) => {
      // Given the incomplete example's candidate, whose runner cannot end itself with its kill.
      const source = await mkdtemp(join(tmpdir(), "native-cycle-incomplete-"))
      roots.add(source)
      await initLocalExample(source, { scenario: "incomplete" })
      const incomplete = LocalProposalImportSpecSchema.parse(
        JSON.parse(
          await readFile(
            join(source, ".goppi/examples/local/incomplete/proposal-import.json"),
            "utf8",
          ),
        ),
      )
      const project = await fixture(1, false, `  ${prelude}\n${incomplete.target.replacement}`)
      const alias = "native-incomplete-kill"
      // When
      const result = await runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
      })
      const view = await executeReadQuery(project.root, {
        action: "get_run",
        run_alias: alias,
        include_attempts: true,
      })
      // Then its one case stays missing, as in a container, and never fails the candidate's answer.
      const data = view.data as {
        attempt_diagnostics: RunAttemptDiagnostics
        view: { classification: string }
      }
      const diagnostics = data.attempt_diagnostics
      if (diagnostics.status !== "available") throw new Error(JSON.stringify(diagnostics))
      const evidence = diagnostics.evaluated_evidence
      if (evidence.status !== "available") throw new Error(JSON.stringify(evidence))
      expect(evidence.endpoint_failures.total).toBe(0)
      expect(evidence.missing_units.total).toBeGreaterThan(0)
      expect(evidence.missing_units.by_reason.infra).toBe(evidence.missing_units.total)
      expect(diagnostics.operations.runner.terminal_counts.completed_nonzero).toBe(0)
      expect(data.view.classification).toBe("incomplete")
      expect(result.cycle.stage_artifacts.length).toBeGreaterThan(0)
    },
    120_000,
  )

  it("keeps deterministic native receipt-only resume available without new model spend", async () => {
    const project = await fixture()
    const alias = "native-lost-observation"
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
        onSettledAnswer: () => {
          throw new Error("stop after first native observation")
        },
      }),
    ).rejects.toThrow("stop after first native observation")
    const reservation = await loadLocalRunReservation(project.root, alias)
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const observations = await loadLocalObservations(
      project.root,
      reservation.run_id,
      key,
      "native",
    )
    const runner = observations.find((item) => item.operation === "runner")
    if (runner === undefined) throw new Error("fixture requires a native runner observation")
    const attemptId = runner.receipt.attempt_id
    await rm(
      join(
        project.root,
        ".goppi/runs",
        reservation.run_id.slice(7),
        "native-observations",
        `${attemptId}.json`,
      ),
    )
    const credentialsBefore = project.resolveCredential.mock.calls.length
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
    })
    expect(result.resume_replays).toContain(attemptId)
    expect(project.resolveCredential.mock.calls).toHaveLength(credentialsBefore)
    expect(await readdir(join(project.root, ".goppi/native-attempts"))).toContain(attemptId)
  })

  it("refuses to resume a run that other fixed programs began, before any attempt", async () => {
    const project = await fixture()
    const alias = "native-other-version"
    await stopAfterFirstNativeObservation(project, alias)
    const reservation = await loadLocalRunReservation(project.root, alias)
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    if (reservation.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
    // A conformance run records the version of the fixed programs it began with.
    expect(await readLocalRunInventoryPresenceMarker(project.root, reservation, key)).toMatchObject(
      {
        schema: "goppi.local_run_inventory_presence.v2",
        fixed_program_version: FIXED_PROGRAM_VERSION,
      },
    )
    await rewriteMarker(
      project.root,
      reservation,
      createLocalRunInventoryPresenceMarker(reservation, key, FIXED_PROGRAM_VERSION + 1),
    )
    const attemptsBefore = await readdir(join(project.root, ".goppi/native-attempts"))
    const credentialsBefore = project.resolveCredential.mock.calls.length

    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_CHANGED" })
    // The command answers the alias as input to change, with the same two ways forward.
    const refused = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", alias]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: {
        failure_code: "LOCAL_RUN_FIXED_PROGRAM_CHANGED",
        remediation: expect.stringContaining(
          "Finish it with the goppi that started it, or evaluate the same plan under a new run alias.",
        ),
      },
    })
    expect(await readdir(join(project.root, ".goppi/native-attempts"))).toEqual(attemptsBefore)
    expect(project.resolveCredential.mock.calls).toHaveLength(credentialsBefore)

    // The read model offers what the refusal says: no resume, a new alias for the same plan.
    const shown = await executeReadQuery(project.root, { action: "get_run", run_alias: alias })
    expect(shown.data).toMatchObject({
      storage_state: "reserved",
      assessment_status: "unfinished",
      reason_codes: ["activity_unknown", "run_fixed_program_changed", "run_unfinished"],
      next_actions: [{ action: "edit_input", arguments: { field: "run_alias" } }],
      requires_user_decision: false,
    })
    expect(projectExecutionState(alias, shown.data)).toMatchObject({ resume_possible: "no" })
  })

  it("refuses a conformance run whose marker predates fixed program versions", async () => {
    const project = await fixture()
    const alias = "native-legacy-marker"
    await stopAfterFirstNativeObservation(project, alias)
    const reservation = await loadLocalRunReservation(project.root, alias)
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    if (reservation.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
    const payload = {
      schema: "goppi.local_run_inventory_presence.v1",
      run_id: reservation.run_id,
      reservation_digest: reservation.content_digest,
      backend: reservation.backend,
    }
    const tag = `sha256:${createHmac("sha256", key)
      .update("goppi:local-run-inventory-presence:v1\0")
      .update(canonicalJson(payload))
      .digest("hex")}`
    await rewriteMarker(project.root, reservation, { ...payload, authentication_tag: tag })

    // Such a marker is version 1 for every run but a native Pi one, and this run began under it.
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_CHANGED" })
  })

  it("checks the authenticated repeat run ID before native resume", async () => {
    const project = await fixture(2)
    const alias = "native-repeat-identity"
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
        onSettledAnswer: () => {
          throw new Error("stop after first repeated observation")
        },
      }),
    ).rejects.toThrow("stop after first repeated observation")
    const reservation = CurrentLocalRunReservationSchema.parse(
      await loadLocalRunReservation(project.root, alias),
    )
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const observations = await loadLocalObservations(
      project.root,
      reservation.run_id,
      key,
      "native",
    )
    const runner = observations.find((item) => item.operation === "runner")
    if (runner === undefined || !("repeat_run_id" in runner))
      throw new Error("fixture requires an authenticated repeated runner observation")
    await rm(
      join(
        project.root,
        ".goppi/runs",
        reservation.run_id.slice(7),
        "native-observations",
        `${runner.receipt.attempt_id}.json`,
      ),
    )
    await recordLocalObservation(
      project.root,
      reservation,
      { ...runner, repeat_run_id: `sha256:${"0".repeat(64)}` },
      key,
    )
    const execute = vi.fn(async () => {
      throw new Error("native executor must not start")
    })

    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
        nativeExecutor: {
          execute,
          recover: async () => {
            throw new Error("native recovery must not start")
          },
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(execute).not.toHaveBeenCalled()
  })

  it("pauses natively after same-batch and cannot widen or survive a deleted scope", async () => {
    const project = await fixture(1, true)
    const settledAnswers: import("../../../src/application/live-execution/stage.js").LocalSettledAnswer[] =
      []
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: "native-paused",
      pauseAfterStage: "same_batch",
      onSettledAnswer: (fact) => {
        settledAnswers.push(fact)
      },
    })
    expect(result.cycle).toMatchObject({
      status: "paused",
      next_stage: "held_in",
      stage_artifacts: [{ stage: "same_batch" }],
    })
    expect(result.schema).toBe("goppi.local_run_result.v4")
    if (result.schema !== "goppi.local_run_result.v4") throw new Error("expected holdout result")
    if (result.holdout_exposure === undefined) throw new Error("expected holdout binding")
    expect(result.holdout_exposure.status).toBe("not_reached")
    await expect(readdir(join(project.root, ".goppi/holdout-exposures"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    const runners = result.observations.filter((item) => item.operation === "runner")
    expect(runners).toHaveLength(2)
    expect(settledAnswers).toHaveLength(2)
    expect(settledAnswers.map((fact) => fact.arm).sort()).toEqual(["baseline", "candidate"])
    expect(new Set(settledAnswers.map((fact) => fact.caseId)).size).toBe(1)
    expect(
      settledAnswers.every(
        (fact) =>
          fact.run_id === result.cycle.run_id &&
          fact.stage === "same_batch" &&
          fact.repeat_index === 0 &&
          fact.answer.length > 0,
      ),
    ).toBe(true)
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const scope = await loadLocalExecutionScope(project.root, "native-paused", key)
    expect(scope).toMatchObject({
      pause_after_stage: "same_batch",
      max_fresh_runner_attempts: 2,
      scoped_execution_identity_digest: result.reservation.execution_identity_digest,
    })
    if (scope === undefined) throw new Error("expected execution scope")
    expect(() => verifyLocalExecutionScopeResult(scope, result.reservation, result)).not.toThrow()
    const { next_stage: _nextStage, ...cycleWithoutNext } = result.cycle
    expect(() =>
      verifyLocalExecutionScopeResult(scope, result.reservation, {
        ...result,
        cycle: { ...cycleWithoutNext, status: "stopped" },
      }),
    ).not.toThrow()
    expect(() =>
      verifyLocalExecutionScopeResult(scope, result.reservation, {
        ...result,
        cycle: { ...result.cycle, next_stage: "held_out" },
      }),
    ).toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    const firstObservation = result.observations[0]
    if (firstObservation === undefined) throw new Error("expected observations")
    expect(() =>
      verifyLocalExecutionScopeResult(scope, result.reservation, {
        ...result,
        observations: [...result.observations, { ...firstObservation, stage: "held_in" }],
      }),
    ).toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    const runner = result.observations.find((observation) => observation.operation === "runner")
    if (runner === undefined) throw new Error("expected runner")
    expect(() =>
      verifyLocalExecutionScopeResult(scope, result.reservation, {
        ...result,
        observations: result.observations.filter(
          (observation) => observation.receipt.attempt_id !== runner.receipt.attempt_id,
        ),
      }),
    ).toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    expect(() =>
      verifyLocalExecutionScopeResult(scope, result.reservation, {
        ...result,
        observations: [...result.observations, runner],
      }),
    ).toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    const cli = await project.execute(
      request(project.root, "cycle", [
        "--plan",
        project.plan.plan_id,
        "--run",
        "native-paused-cli",
        "--pause-after",
        "same_batch",
      ]),
    )
    expect(cli).toMatchObject({ status: "success", data: { backend: "native" } })
    const cliResult = await loadLocalRunResult(project.root, "native-paused-cli", key)
    expect(cliResult.cycle).toMatchObject({ status: "paused", next_stage: "held_in" })
    const attemptCount = (await readdir(join(project.root, ".goppi/native-attempts"))).length
    const replayedAnswers: typeof settledAnswers = []
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused",
        onSettledAnswer: (fact) => {
          replayedAnswers.push(fact)
        },
      }),
    ).resolves.toEqual(result)
    expect(replayedAnswers).toEqual([])
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused",
        pauseAfterStage: "held_in",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_SCOPE_CONFLICT" })
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(attemptCount)

    await rm(join(project.root, ".goppi/execution-scopes/native-paused.json"))
    await expect(
      executeReadQuery(project.root, { action: "get_run", run_alias: "native-paused" }),
    ).resolves.toMatchObject({
      status: "success",
      data: { storage_state: "invalid", assessment_status: "indeterminate" },
    })
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused",
      }),
    ).rejects.toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(attemptCount)
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused",
        pauseAfterStage: "same_batch",
      }),
    ).rejects.toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(attemptCount)
    await expect(
      readFile(join(project.root, ".goppi/execution-scopes/native-paused.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const beforeFailure = (await readdir(join(project.root, ".goppi/native-attempts"))).length
    let failedCallbacks = 0
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused-callback-failure",
        pauseAfterStage: "same_batch",
        onSettledAnswer: () => {
          failedCallbacks += 1
          throw new Error("private answer persistence failed")
        },
      }),
    ).rejects.toThrow("private answer persistence failed")
    expect(failedCallbacks).toBe(1)
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(
      beforeFailure + 1,
    )
  }, 120000)
  it("binds repeat and held-out admission evidence to native attempts", async () => {
    // Given
    const project = await fixture(2, true)
    // When
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: "native-repeat",
    })
    // Then
    expect(result.schema).toBe("goppi.local_run_result.v4")
    expect(result.cycle.schema).toBe("goppi.manual_cycle_result.v2")
    if (result.schema !== "goppi.local_run_result.v4") throw new Error("expected receipt result")
    if (result.holdout_exposure === undefined) throw new Error("expected holdout binding")
    expect(result.holdout_exposure.status).toBe("recorded")
    expect(result.observations.every((item) => "repeat_index" in item)).toBe(true)
    expect(
      await runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-repeat",
      }),
    ).toEqual(result)
  }, 120000)
  it("publishes a scope only when the scoped reservation wins a full-vs-scoped race", async () => {
    const project = await fixture()
    const common = { ...project, projectRoot: project.root, runAlias: "native-race" }
    const settled = await Promise.allSettled([
      runLocalNativeCycle({ ...common, forSelfImprovementGate: true }),
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...common,
        pauseAfterStage: "same_batch",
      }),
    ])
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1)
    expect(settled.filter((entry) => entry.status === "rejected")).toHaveLength(1)
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const result = await loadLocalRunResult(project.root, "native-race", key)
    const scope = await loadLocalExecutionScope(project.root, "native-race", key)
    expect(scope !== undefined).toBe(result.reservation.execution_scope_digest !== undefined)
    if (scope === undefined) {
      expect(result.cycle.stage_artifacts.map((artifact) => artifact.stage)).toEqual([
        "same_batch",
        "held_in",
        "held_out",
      ])
    } else {
      expect(result.cycle).toMatchObject({ status: "paused", next_stage: "held_in" })
      expect(scope.content_digest).toBe(result.reservation.execution_scope_digest)
    }
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(
      result.observations.length,
    )
  }, 120000)

  it("refuses a second controller of a reserved alias before it prepares or runs a unit", async () => {
    // Given: the first controller has just reserved the alias and has not run a unit yet.
    const project = await fixture()
    const alias = "native-second-controller"
    const reserveLocalRun = runStore.reserveLocalRun
    let reserved!: () => void
    let resume!: () => void
    const firstReserved = new Promise<void>((resolve) => {
      reserved = resolve
    })
    const firstResumes = new Promise<void>((resolve) => {
      resume = resolve
    })
    const reservation = vi
      .spyOn(runStore, "reserveLocalRun")
      .mockImplementationOnce(async (...args) => {
        const outcome = await reserveLocalRun(...args)
        reserved()
        await firstResumes
        return outcome
      })
    const first = runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
    })
    await firstReserved
    const prepare = vi.spyOn(nativePreparation, "prepareLocalNativeCycle")
    const secondExecutor = {
      execute: vi.fn(async () => {
        throw new Error("the second controller ran a unit")
      }),
      recover: vi.fn(async () => {
        throw new Error("the second controller recovered a unit")
      }),
    }
    // When: the same command starts again on the same alias.
    const second = runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
      nativeExecutor: secondExecutor,
    })
    // Then: it is refused as busy before preparing, reserving or running anything.
    await expect(second).rejects.toMatchObject({ code: "LOCAL_EVALUATION_ALREADY_RUNNING" })
    expect(prepare).not.toHaveBeenCalled()
    expect(reservation).toHaveBeenCalledOnce()
    expect(secondExecutor.execute).not.toHaveBeenCalled()
    expect(secondExecutor.recover).not.toHaveBeenCalled()
    prepare.mockRestore()
    resume()
    const result = await first
    reservation.mockRestore()
    // The first controller finishes as it would alone: every stage, no unit lost.
    expect(result.cycle.stage_artifacts.map((artifact) => artifact.stage)).toEqual([
      "same_batch",
      "held_in",
      "held_out",
    ])
    expect(result.resume_replays).toBeUndefined()
    const view = await executeReadQuery(project.root, { action: "get_run", run_alias: alias })
    expect(view.data).toMatchObject({
      storage_state: "complete",
      view: { observed_change: "better", accounting: { missing: 0 } },
    })
    expect(await claimRecords(project.root, alias)).toEqual([
      "00000000-claimed.json",
      "00000000-released.json",
    ])
  }, 120000)

  it("resumes an alias whose controller was killed after the run failed once", async () => {
    // Given: the first controller failed and released the alias; a second one was killed.
    const project = await fixture()
    const alias = "native-killed-controller"
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
        onSettledAnswer: () => {
          throw new Error("stop after first native observation")
        },
      }),
    ).rejects.toThrow("stop after first native observation")
    await writeClaimRecord(project.root, alias, 1, { pid: exitedPid(), hostname: PROCESS_HOST })
    const begun = await loadLocalRunReservation(project.root, alias)
    // When
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
    })
    // Then: the next generation took the alias over and sealed the run the first one began.
    expect(result.reservation).toEqual(begun)
    expect(await claimRecords(project.root, alias)).toEqual([
      "00000000-claimed.json",
      "00000000-released.json",
      "00000001-claimed.json",
      "00000002-claimed.json",
      "00000002-released.json",
    ])
  }, 120000)

  it("replays a sealed run without its claim, and refuses another host's claim before reserving", async () => {
    const project = await fixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: "native-sealed",
    })
    const held = await claimLocalRun(project.root, "native-sealed")
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-sealed",
      }),
    ).resolves.toEqual(result)
    await held.release()

    await writeClaimRecord(project.root, "native-elsewhere", 0, {
      pid: exitedPid(),
      hostname: `${PROCESS_HOST}-elsewhere`,
    })
    const prepare = vi.spyOn(nativePreparation, "prepareLocalNativeCycle")
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-elsewhere",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_CLAIM_UNCONFIRMED" })
    expect(prepare).not.toHaveBeenCalled()
    prepare.mockRestore()
    expect(await readdir(join(project.root, ".goppi/runs/by-alias"))).toEqual([
      "native-sealed.json",
    ])
  }, 120000)

  it("releases the alias after a cancellation, also with its workload cleanup pending", async () => {
    const project = await fixture()
    const cancelled = new AbortController()
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-cancelled",
        signal: cancelled.signal,
        onProgress(event) {
          if (event.phase === "stage_started") cancelled.abort()
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
    expect(await claimRecords(project.root, "native-cancelled")).toEqual([
      "00000000-claimed.json",
      "00000000-released.json",
    ])

    // A workload whose cleanup is pending stays guarded by its attempt journal, which names its live
    // owner, so the alias is released and the next controller stops at that attempt.
    const abandoned = new AbortController()
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: "native-cleanup-pending",
        signal: abandoned.signal,
        nativeExecutor: {
          execute: async () => {
            abandoned.abort()
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
          },
          recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_CANCELLATION_CLEANUP_PENDING" })
    expect(await claimRecords(project.root, "native-cleanup-pending")).toEqual([
      "00000000-claimed.json",
      "00000000-released.json",
    ])
    await expect(
      assertLocalRunUnclaimed(project.root, "native-cleanup-pending"),
    ).resolves.toBeUndefined()
  }, 120000)

  it("reads the run again under the claim and resumes what the controller before it reserved", async () => {
    // Given: no reservation when this controller checks the alias, and one when it holds the claim.
    const project = await fixture()
    const alias = "native-reserved-meanwhile"
    const takeClaim = runClaim.claimLocalRun
    const claim = vi.spyOn(runClaim, "claimLocalRun").mockImplementationOnce(async (...args) => {
      // The controller before this one reserves the alias, fails and releases it in between.
      await runLocalNativeCycle({
        forSelfImprovementGate: true,
        ...project,
        projectRoot: project.root,
        runAlias: alias,
        onSettledAnswer: () => {
          throw new Error("stop after first native observation")
        },
      }).then(
        () => {
          throw new Error("the earlier controller finished")
        },
        (cause: unknown) => {
          if (!(cause instanceof Error) || cause.message !== "stop after first native observation")
            throw cause
        },
      )
      return takeClaim(...args)
    })
    // When
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
    })
    claim.mockRestore()
    // Then: it sealed that run instead of refusing the alias as reserved by another invocation.
    expect(result.reservation).toEqual(await loadLocalRunReservation(project.root, alias))
    expect(await claimRecords(project.root, alias)).toEqual([
      "00000000-claimed.json",
      "00000000-released.json",
      "00000001-claimed.json",
      "00000001-released.json",
    ])
  }, 120000)
})

async function treeBytes(root: string): Promise<ReadonlyMap<string, string>> {
  const files: string[] = []
  const visit = async (directory: string, prefix = "") => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) await visit(join(directory, entry.name), relative)
      else files.push(relative)
    }
  }
  await visit(root)
  return new Map(
    await Promise.all(
      files.map(
        async (relative) => [relative, await readFile(join(root, relative), "utf8")] as const,
      ),
    ),
  )
}

async function stopAfterFirstNativeObservation(
  project: Awaited<ReturnType<typeof fixture>>,
  alias: string,
): Promise<void> {
  await expect(
    runLocalNativeCycle({
      forSelfImprovementGate: true,
      ...project,
      projectRoot: project.root,
      runAlias: alias,
      onSettledAnswer: () => {
        throw new Error("stop after first native observation")
      },
    }),
  ).rejects.toThrow("stop after first native observation")
}

async function rewriteMarker(
  root: string,
  reservation: Parameters<typeof deriveLocalRunInventoryPresencePaths>[0],
  marker: unknown,
): Promise<void> {
  await writeFile(
    join(root, deriveLocalRunInventoryPresencePaths(reservation).marker),
    `${canonicalJson(marker)}\n`,
    { mode: 0o600 },
  )
}
