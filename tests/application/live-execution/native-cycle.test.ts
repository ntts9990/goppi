import { createHash, createHmac } from "node:crypto"
import {
  chmod,
  cp,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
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
import { createClaudeAccountRunner } from "../../../src/application/live-execution/native-claude-account.js"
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
import * as runStore from "../../../src/application/live-execution/run-store.js"
import {
  CurrentLocalRunReservationSchema,
  loadLocalRunReservation,
  loadLocalRunResult,
  verifyLocalExecutionScopeResult,
} from "../../../src/application/live-execution/run-store.js"
import { executeApplicationCommand } from "../../../src/application/orchestration/command-service.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  LocalEvalsetApprovalSpecSchema,
  LocalEvalsetAuthoringSpecSchema,
} from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { SplitPolicySchema } from "../../../src/evalset/types.js"
import * as projectArtifacts from "../../../src/project/artifacts.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import * as authorityStore from "../../../src/project/workspace-authority-store.js"
import { activateWorkspaceAuthority } from "../../../src/project/workspace-authority-store.js"
import { PROCESS_HOST } from "../../../src/runtime/docker-store.js"
import { createClaudeLoopbackProvider } from "../fixtures/claude-loopback-provider.js"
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
    args,
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}
async function fixture(
  repeats = 1,
  holdout = false,
  candidateReplacement?: string,
  claudeAccount = false,
  realLoopback = false,
  claudeCaseCost = 0.5,
  claudeRolloutCost = 10,
) {
  const root = await mkdtemp(join(tmpdir(), "native-cycle-"))
  roots.add(root)
  const resolveCredential = vi.fn(async () => {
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
    claudeAccount ? { ...item, budget: { ...item.budget, max_cost_usd: claudeCaseCost } } : item,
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
  let accountRunner: ReturnType<typeof createClaudeAccountRunner> | undefined
  let loopbackProvider: Awaited<ReturnType<typeof createClaudeLoopbackProvider>> | undefined
  if (claudeAccount) {
    if (realLoopback) {
      loopbackProvider = await createClaudeLoopbackProvider(root)
      roots.add(loopbackProvider.configDirectory)
    }
    const executablePath = join(root, "claude-paired-fixture")
    const executableBody = realLoopback ? undefined : fakeClaudeAccountCycleExecutable()
    if (executableBody !== undefined) {
      await writeFile(executablePath, executableBody, { mode: 0o700 })
      await chmod(executablePath, 0o700)
    }
    accountRunner = createClaudeAccountRunner({
      executable: loopbackProvider?.executable ?? {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256")
          .update(executableBody ?? "")
          .digest("hex")}`,
      },
      model: "claude-sonnet-4-20250514",
      configDirectory: loopbackProvider?.configDirectory ?? (await realpath(root)),
    })
  }
  await writeFile(
    planPath,
    JSON.stringify({
      ...authoring,
      ...(accountRunner === undefined ? {} : { runner: accountRunner }),
      measurement_policy: {
        ...authoring.measurement_policy,
        fixed_horizon: {
          ...authoring.measurement_policy.fixed_horizon,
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
  const original = await loadLocalNativeCyclePlan(root, digest)
  if (repeats !== 1 || holdout) {
    const { content_digest: _digest, ...spec } = original
    const { content_digest: _gate, ...gate } = spec.gate_policy
    const {
      measurement_policy_digest: _measurement,
      gate_policy_digest: _policy,
      ...authoring
    } = spec
    const { createLocalNativeCyclePlan, storeLocalNativeCyclePlan } = await import(
      "../../../src/application/live-execution/native-plan.js"
    )
    const plan = createLocalNativeCyclePlan(
      {
        ...authoring,
        schema: "goppi.local_native_cycle_plan_authoring.v1",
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
                ...spec.measurement_policy.fixed_horizon,
                minimum_meaningful_improvement: 0.05,
              },
            }
          : { ...spec.measurement_policy, expected_repeats: repeats },
        gate_policy: gate,
        ...(holdout ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
      },
      { approvedDraftDigest: spec.approved_draft, proposalDigest: spec.proposal },
    )
    await storeLocalNativeCyclePlan(root, plan)
    return { root, plan, resolveCredential, execute, loopbackProvider }
  }
  return { root, plan: original, resolveCredential, execute, loopbackProvider }
}
describe("native cycle", () => {
  it("cancels a started Claude account process and preserves its run alias", async () => {
    const project = await fixture(1, false, undefined, true)
    await writeFile(join(project.root, "claude-hang-mode"), "")
    const controller = new AbortController()
    const pending = runLocalNativeCycle({
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "claude-cancel",
      resolveCredential: project.resolveCredential,
      signal: controller.signal,
    })
    let started = false
    for (let attempt = 0; attempt < 500; attempt += 1) {
      started = await stat(join(project.root, "claude-model-started")).then(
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
    expect(project.resolveCredential).not.toHaveBeenCalled()
  }, 20_000)
  it("stops the Claude account cycle when CLI-reported case cost exceeds its budget", async () => {
    const project = await fixture(1, false, undefined, true, false, 0.5, 0.001)
    const result = await project.execute(
      request(project.root, "cycle", [
        "--plan",
        project.plan.plan_id,
        "--run",
        "claude-budget-stop",
      ]),
    )
    expect(result.status).toBe("success")
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-budget-stop", key)
    expect(stored.cycle.status).toBe("stopped")
    const attempts = stored.observations.filter((item) => item.operation === "runner")
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.runner_usage?.runner_reported_cost_usd).toBeGreaterThan(0.001)
    expect(project.resolveCredential).not.toHaveBeenCalled()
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
  it.skipIf(process.platform !== "darwin" && process.env["GOPPI_CLAUDE_LOOPBACK_ISOLATED"] !== "1")(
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
        expect(result.status).toBe("success")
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
        expect(provider.requests.length).toBeGreaterThan(1)
        expect(project.resolveCredential).not.toHaveBeenCalled()
      } finally {
        await provider.close()
      }
    },
  )
  it("runs both Claude account arms through the cycle command and seals v4 evidence", async () => {
    const project = await fixture(1, false, undefined, true)
    const result = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-paired"]),
    )
    expect(result.status).toBe("success")
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const stored = await loadLocalRunResult(project.root, "claude-paired", key)
    expect(stored?.profile).toBe("claude_code_2_1_341_native")
    expect(
      stored.observations.filter(
        (item) => item.operation === "runner" && item.runner_usage !== undefined,
      ).length,
    ).toBeGreaterThan(1)
    const prompts = await readFile(join(project.root, "claude-prompt-observations.txt"), "utf8")
    expect(prompts).toContain("Use subtraction.")
    expect(prompts).toContain("Use addition.")
    expect(project.resolveCredential).not.toHaveBeenCalled()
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
    const promptsBeforeReplay = await readFile(
      join(project.root, "claude-prompt-observations.txt"),
      "utf8",
    )
    const replay = await project.execute(
      request(project.root, "cycle", ["--plan", project.plan.plan_id, "--run", "claude-paired"]),
    )
    expect(replay.status).toBe("success")
    expect(await readFile(join(project.root, "claude-prompt-observations.txt"), "utf8")).toBe(
      promptsBeforeReplay,
    )
  })
  it("rejects an oversized reachable inventory before reservation or process dispatch", async () => {
    const project = await fixture()
    inventoryCapacity.mockImplementationOnce(() => {
      throw Object.assign(new Error("LOCAL_RUN_INVENTORY_PLAN_LIMIT"), {
        code: "LOCAL_RUN_INVENTORY_PLAN_LIMIT",
      })
    })

    await expect(
      runLocalNativeCycle({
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
  })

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
    const legacy = await prepareLocalNativeCycle(input)
    await enrollProjectDataIdentity(project.root)
    expect((await prepareLocalNativeCycle(input)).executionIdentityDigest).toBe(
      legacy.executionIdentityDigest,
    )
    expect(legacy.workspaceAuthorityBindingDigest).toBeUndefined()
    const clean = await fixture()
    await enrollProjectDataIdentity(clean.root)
    const activation = await activateWorkspaceAuthority(clean.root)
    const activatedInput = { projectRoot: clean.root, plan: clean.plan, runAlias: "identity-probe" }
    const active = await prepareLocalNativeCycle(activatedInput)
    expect(active.workspaceAuthorityBindingDigest).toBe(activation.authority.binding_digest)
    expect((await prepareLocalNativeCycle(activatedInput)).executionIdentityDigest).toBe(
      active.executionIdentityDigest,
    )
    const copiedRoot = await mkdtemp(join(tmpdir(), "native-authority-copy-"))
    roots.add(copiedRoot)
    await cp(clean.root, copiedRoot, { recursive: true })
    await expect(
      prepareLocalNativeCycle({ ...activatedInput, projectRoot: copiedRoot }),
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
      runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: "policy-blocked" }),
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
        schema: "goppi.local_run_view.v5",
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
    expect(summary.plan.schema).toBe("goppi.local_native_cycle_plan.v1")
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
      runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: alias }),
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
      runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: alias }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_CHANGED" })
  })

  it("checks the authenticated repeat run ID before native resume", async () => {
    const project = await fixture(2)
    const alias = "native-repeat-identity"
    await expect(
      runLocalNativeCycle({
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
        ...project,
        projectRoot: project.root,
        runAlias: "native-paused",
      }),
    ).rejects.toThrow("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
    expect((await readdir(join(project.root, ".goppi/native-attempts"))).length).toBe(attemptCount)
    await expect(
      runLocalNativeCycle({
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
      runLocalNativeCycle(common),
      runLocalNativeCycle({ ...common, pauseAfterStage: "same_batch" }),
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
    const first = runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: alias })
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
      ...project,
      projectRoot: project.root,
      runAlias: "native-sealed",
    })
    const held = await claimLocalRun(project.root, "native-sealed")
    await expect(
      runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: "native-sealed" }),
    ).resolves.toEqual(result)
    await held.release()

    await writeClaimRecord(project.root, "native-elsewhere", 0, {
      pid: exitedPid(),
      hostname: `${PROCESS_HOST}-elsewhere`,
    })
    const prepare = vi.spyOn(nativePreparation, "prepareLocalNativeCycle")
    await expect(
      runLocalNativeCycle({ ...project, projectRoot: project.root, runAlias: "native-elsewhere" }),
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

function fakeClaudeAccountCycleExecutable(): string {
  return `#!${process.execPath}
const fs=require("node:fs");const args=process.argv.slice(2);
if(args.includes("--bare")&&args.includes("--version")){process.stdout.write("2.1.341 (Claude Code)\\n");process.exit(0)}
if(args[0]==="auth"&&args[1]==="status"){process.stdout.write(JSON.stringify({loggedIn:true,authMethod:"claude.ai",configDirectory:process.env.CLAUDE_CONFIG_DIR})+"\\n");process.exit(0)}
if(!process.env.CLAUDE_CONFIG_DIR||process.env.ANTHROPIC_API_KEY)process.exit(9);
const session=args[args.indexOf("--session-id")+1];const prompt=fs.readFileSync(args[args.indexOf("--system-prompt-file")+1],"utf8");
fs.appendFileSync(process.env.CLAUDE_CONFIG_DIR+"/claude-prompt-observations.txt",prompt+"\\n");
if(fs.existsSync(process.env.CLAUDE_CONFIG_DIR+"/claude-hang-mode")){
  fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR+"/claude-model-started","");
  setInterval(()=>{},1000);
}else{
const output={answer:"yes"};const id="toolu_claude_native";
const events=[
{type:"system",subtype:"init",session_id:session,tools:["StructuredOutput"]},
{type:"assistant",message:{model:"claude-sonnet-4-20250514",content:[{type:"tool_use",id,name:"StructuredOutput",input:output}]}},
{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"formatter accepted"}]}},
{type:"result",subtype:"success",is_error:false,num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},structured_output:output}
];process.stdout.write(events.map((event)=>JSON.stringify(event)).join("\\n")+"\\n");
}
`
}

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
