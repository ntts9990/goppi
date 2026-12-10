import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initializeProject } from "../../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../../src/evalset/candidate-call-contracts.js"
import { assignSplit } from "../../../src/evalset/split.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"
import { capturedOutput } from "../../runtime/captured-output.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const PLAN_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"

export type IsolatedExecutorCalls = Readonly<{
  runner: readonly string[]
  producer: readonly string[]
  scorer: readonly string[]
}>

export async function isolatedCycleProject(
  input: Readonly<{
    caseCount: number
    repeats: number
    holdoutExposure?: boolean
    realDockerRunner?: boolean
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-isolated-cycle-"))
  await mkdir(join(root, "harness"))
  await initializeProject(root, "./harness")
  const docker = join(root, "fake-docker.sh")
  await writeFile(docker, `#!/bin/sh\nprintf '%s\\n' '["${PLAN_IMAGE}"]'\n`, "utf8")
  await chmod(docker, 0o700)
  const execute = createLocalDockerCommandPort({
    resolveCredential: async () => ({}),
    dockerExecutable: docker,
  })
  const command = (name: "init" | "evalset" | "propose" | "config", args: string[]) =>
    execute({
      schema: "goppi.command_request.v1",
      command: name,
      args,
      format: "json",
      host: { kind: "pi_extension", trusted: true, has_ui: true },
      system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
    })
  const initialized = await command("init", ["example", "--scenario", "better"])
  if (input.realDockerRunner === true) {
    const runnerPath = join(root, "harness/tools/task-runner.mjs")
    const runner = await readFile(runnerPath, "utf8")
    const anchor = "  const task = JSON.parse(instruction)\n"
    if (!runner.includes(anchor)) throw new Error("synthetic runner template changed")
    await writeFile(
      runnerPath,
      runner.replace(
        anchor,
        `${anchor}  if (task.schema === "goppi.companion_test_candidate_answer.v1") return instruction\n`,
      ),
      "utf8",
    )
  }
  const paths = (
    initialized.data as {
      paths: {
        evalset_authoring: string
        evalset_approval: string
        proposal_import: string
        docker_plan_authoring: string
      }
    }
  ).paths
  const caseIds = Array.from(
    { length: input.caseCount },
    (_, index) => `isolated-${String(index + 1).padStart(3, "0")}`,
  )
  const splitPolicy = splitPolicyFor(caseIds, input.caseCount > 10 ? 20 : 1)
  const verifierProgram = createCompareVerifierProgram({ kind: "json", expected: '{"value":1}' })
  const evalsetId = `isolated-cycle-${input.caseCount}`
  await writeFile(
    join(root, paths.evalset_authoring),
    JSON.stringify({
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: evalsetId,
      created_at: "2026-09-10T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: splitPolicy,
      cases: caseIds.map((caseId) => ({
        case_id: caseId,
        family: "isolated-cycle-conformance",
        instruction: JSON.stringify({
          schema: "goppi.companion_test_candidate_answer.v1",
          case_id: caseId,
          files: [
            {
              path: "src/answer.mjs",
              content: "export function answer() { return { value: 1 } }",
            },
          ],
        }),
        verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic", reference: `isolated-cycle/${caseId}` },
        verifier_body: verifierProgram.body,
        candidate_call: {
          schema: "goppi.candidate_json_call.v1",
          module_path: "src/answer.mjs",
          export_name: "answer",
          arguments: [],
        },
      })),
    }),
    "utf8",
  )
  await command("evalset", ["draft", "--spec", paths.evalset_authoring])
  await writeFile(
    join(root, paths.evalset_approval),
    JSON.stringify({
      schema: "goppi.evalset_approval_spec.v1",
      decision: "approved",
      reviewer_id: "isolated-cycle-reviewer-v1",
      decided_at: "2026-09-10T01:00:00Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: caseIds,
    }),
    "utf8",
  )
  await command("evalset", ["approve", "--draft", evalsetId, "--spec", paths.evalset_approval])

  const proposal = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  const proposalId = proposal.proposal_id as string
  await writeFile(
    join(root, paths.proposal_import),
    JSON.stringify({
      ...proposal,
      rollout_budget: { ...proposal.rollout_budget, max_runs: 10_000 },
    }),
    "utf8",
  )
  const imported = await command("propose", ["import", "--spec", paths.proposal_import])
  if (imported.status !== "success") throw new Error(JSON.stringify(imported))

  const generated = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const measurementPolicy =
    input.holdoutExposure === true
      ? {
          ...generated.measurement_policy,
          schema: "goppi.measurement_policy.v2",
          expected_repeats: input.repeats,
          primary_metric: {
            kind: "paired_binary_task_success_rate",
            success_source: "independent_verifier",
            analysis_unit: "case",
            contrast: "candidate_minus_baseline",
          },
          fixed_horizon: {
            ...generated.measurement_policy.fixed_horizon,
            minimum_meaningful_improvement: 0.05,
          },
        }
      : { ...generated.measurement_policy, expected_repeats: input.repeats }
  const planAuthoring = {
    ...generated,
    schema:
      input.holdoutExposure === true
        ? "goppi.local_docker_cycle_plan_authoring.v4"
        : input.repeats === 1
          ? "goppi.local_docker_cycle_plan_authoring.v1"
          : "goppi.local_docker_cycle_plan_authoring.v2",
    plan_id: `isolated-plan-${input.caseCount}-${input.repeats}`,
    approved_draft: evalsetId,
    proposal: proposalId,
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: PLAN_IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: PLAN_IMAGE,
      executable: verifierProgram.executable,
      argv: verifierProgram.argv,
      protocol: "json_stdio_v2",
      network: "none",
    },
    repeats: input.repeats,
    measurement_policy: measurementPolicy,
    ...(input.holdoutExposure === true ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
  }
  await writeFile(join(root, paths.docker_plan_authoring), JSON.stringify(planAuthoring), "utf8")
  const sealed = await command("config", [
    "docker-plan",
    "seal",
    "--spec",
    paths.docker_plan_authoring,
  ])
  if (sealed.status !== "success") throw new Error(JSON.stringify(sealed))
  const planDigest = (sealed.data as { plan_digest: string }).plan_digest
  const storedPlan = await loadLocalDockerCyclePlan(root, planDigest)
  return { caseIds, plan: storedPlan, root }
}

export function isolatedScriptedExecutor(
  options: Readonly<{ separateArms?: boolean }> = {},
): Readonly<{
  executor: LocalDockerExecutor
  calls: IsolatedExecutorCalls
}> {
  const runner: string[] = []
  const producer: string[] = []
  const scorer: string[] = []
  const executor: LocalDockerExecutor = {
    async execute(request) {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      let stdout: string
      switch (request.operation) {
        case "conformance": {
          runner.push(request.attempt_id)
          stdout = request.stdin.content
          break
        }
        case "candidate_output":
          producer.push(request.attempt_id)
          stdout = '{"value":1}'
          break
        case "verifier": {
          scorer.push(request.attempt_id)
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
            outcome: {
              kind: "binary",
              value: options.separateArms !== true || expected.variant_id === "candidate",
            },
          })
          break
        }
        default:
          throw new Error(`unexpected operation: ${request.operation}`)
      }
      return completed(request, validated.requestDigest, stdout)
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
  return { executor, calls: { runner, producer, scorer } }
}

function completed(
  request: DockerProcessRequest,
  requestDigest: string,
  stdout: string,
): Awaited<ReturnType<LocalDockerExecutor["execute"]>> {
  const output = capturedOutput(stdout)
  return {
    kind: "observed",
    process: { kind: "completed", exitCode: 0 },
    output,
    cleanup: "removed",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: DIGEST,
      platform: "linux",
      architecture: "amd64",
      container_id: "a".repeat(64),
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: output.stdout.digest("stdout"),
      stderr_digest: output.stderr.digest("stderr"),
      observed_started_at: "2026-09-10T00:00:00.000Z",
      observed_finished_at: "2026-09-10T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function splitPolicyFor(caseIds: readonly string[], minimumExploreCases: number) {
  for (let index = 0; index < 10_000; index += 1) {
    const policy = {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: `isolated-cycle-${index}`,
      confirm_fraction: 0.1,
    }
    const confirm = caseIds.filter((caseId) => assignSplit(caseId, policy) === "confirm").length
    if (confirm > 0 && caseIds.length - confirm >= minimumExploreCases) return policy
  }
  throw new Error("unable to construct isolated cycle split")
}
