import { createHash } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { initializeProject } from "../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import { fillLocalExampleApproval } from "../../src/application/live-execution/example.js"
import {
  LocalNativeCyclePlanAuthoringSchema,
  loadLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import {
  createLocalDockerCyclePlan,
  LocalDockerCyclePlanAuthoringSchema,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import { LocalProposalImportSpecSchema } from "../../src/application/live-execution/proposal-import.js"
import { resolveLocalReference } from "../../src/application/live-execution/references.js"
import {
  LocalEvalsetApprovalSpecSchema,
  LocalEvalsetAuthoringSpecSchema,
} from "../../src/evalset/local-authoring.js"
import { assignSplit } from "../../src/evalset/split.js"
import { SplitPolicySchema } from "../../src/evalset/types.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"

export function createLegacyTerminalClosureFixtures(roots: Set<string>) {
  async function nativeFixture(holdout = false, repeats: 1 | 2 = 1) {
    const root = await temporaryRoot("legacy-native")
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
      approval: { reviewer_id: "legacy-test", decided_at: "2026-10-08T00:00:00.000Z" },
    })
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
    const cases = [explore, confirm]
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
        rollout_budget: { ...proposal.rollout_budget, max_runs: repeats === 2 ? 12 : 6 },
      }),
    )
    const planPath = join(root, base, "native-plan-authoring.json")
    const authoring = LocalNativeCyclePlanAuthoringSchema.parse(
      JSON.parse(await readFile(planPath, "utf8")),
    )
    const executable = await nodeLauncher()
    await writeFile(
      planPath,
      JSON.stringify({
        ...authoring,
        runner: { ...authoring.runner, executable },
        verifier: { ...authoring.verifier, executable },
        ...(repeats === 2 ? { repeats } : {}),
        ...(holdout ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
        measurement_policy: {
          ...authoring.measurement_policy,
          ...(repeats === 2 ? { expected_repeats: repeats } : {}),
          ...(holdout
            ? {
                schema: "goppi.measurement_policy.v2",
                primary_metric: {
                  kind: "paired_binary_task_success_rate",
                  success_source: "independent_verifier",
                  analysis_unit: "case",
                  contrast: "candidate_minus_baseline",
                },
              }
            : {}),
          fixed_horizon: {
            ...MeasurementPolicyV2Schema.parse(authoring.measurement_policy).fixed_horizon,
            minimum_pairs: 1,
            alpha: 0.49,
            ...(holdout ? { minimum_meaningful_improvement: 0.05 } : {}),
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
      [
        "config",
        [
          "plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          `${base}/native-plan-authoring.json`,
        ],
      ],
    ] as const) {
      const outcome = await execute(request(root, command, args))
      if (outcome.status !== "success") throw new Error(JSON.stringify(outcome))
    }
    const digest = await resolveLocalReference(
      root,
      "plan",
      "synthetic-local-better-proposal-v1-native-plan",
    )
    const plan = await loadLocalNativeCyclePlan(root, digest)
    const dockerAuthoring = LocalDockerCyclePlanAuthoringSchema.parse(
      JSON.parse(await readFile(join(root, base, "docker-plan-authoring.json"), "utf8")),
    )
    // The Docker plan stands for a historical Docker run of the single-repeat cycle, so it carries
    // the policies that cycle was measured under; the replay checks them against its evidence.
    // The repeated and held-out variants never relabel their cycle as a Docker run.
    const { content_digest: _gateDigest, ...gatePolicy } = plan.gate_policy
    const stageCases = Object.fromEntries(
      plan.arm_schedule.stages.map((stage) => [stage.stage, stage.case_ids]),
    ) as Parameters<typeof createLocalDockerCyclePlan>[1]["stageCases"]
    const dockerPlan = createLocalDockerCyclePlan(
      repeats === 2 || holdout
        ? dockerAuthoring
        : {
            ...dockerAuthoring,
            measurement_policy: plan.measurement_policy,
            gate_policy: gatePolicy,
          },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: plan.approved_draft,
        proposalDigest: plan.proposal,
        ...(stageCases === undefined ? {} : { stageCases }),
      },
    )
    await storeLocalDockerCyclePlan(root, dockerPlan, { forSelfImprovementGate: true })
    return { root, plan, dockerPlan, resolveCredential }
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
      system: {
        cwd: root,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    }
  }

  // Every native attempt reads and digests its whole executable before it spawns, so running the
  // 100+ MB Node binary itself made those digests the largest cost of a closure test. A closure
  // never reads the executable: behind this two-line launcher it keeps the same entries and roles,
  // and the recorded executable digest names the launcher instead of Node.
  async function nodeLauncher() {
    const path = join(await temporaryRoot("legacy-node-launcher"), "node")
    const bytes = `#!/bin/sh\nexec '${process.execPath.replaceAll("'", `'\\''`)}' "$@"\n`
    await writeFile(path, bytes, { mode: 0o700 })
    return { path, content_digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }
  }

  async function temporaryRoot(label: string) {
    const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
    roots.add(root)
    return root
  }

  function outputCapture() {
    let stdout = ""
    let stderr = ""
    return {
      get stdout() {
        return stdout
      },
      get stderr() {
        return stderr
      },
      writeStdout(value: string) {
        stdout += value
      },
      writeStderr(value: string) {
        stderr += value
      },
    }
  }

  function cliContext(root: string, output: ReturnType<typeof outputCapture>) {
    return {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: output.writeStdout,
      stderr: output.writeStderr,
    }
  }
  return { roots, nativeFixture, temporaryRoot, outputCapture, cliContext }
}
