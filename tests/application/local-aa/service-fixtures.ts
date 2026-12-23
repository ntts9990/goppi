import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initializeProject } from "../../../src/application/init.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { createFixture } from "../cycle-fixtures.js"
import { generatedFormSalt, keepSplitSalt } from "../split-salt-canary.js"

export const AA_NODE_IMAGE =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
export const AA_PRIVATE_CANARY = "AA_PRIVATE_VERIFIER_CANARY_20260913"
const DIGEST = `sha256:${"a".repeat(64)}`

export async function createAaServiceFixture(
  options: Readonly<{
    scalar?: boolean
    longCaseId?: boolean
    maxCostUsd?: number
    maxSteps?: number
    /** Time for one case. A real CLI on a busy machine needs more than the default. */
    attemptTimeoutMs?: number
    /** A salt no output may print; the default is also this fixture's evalset_id. */
    splitSalt?: string
    /** Drafts without a salt in the spec, reusing a kept salt as for one goppi generated. */
    generatedSplitSalt?: boolean
    /** The number of explore cases. The default is 2. */
    exploreCases?: number
  }> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-aa-service-"))
  await mkdir(join(root, "harness/tools"), { recursive: true })
  await writeFile(
    join(root, "harness/tools/task-runner.mjs"),
    "export function runTask(instruction){return JSON.parse(instruction).answer}\n",
  )
  await initializeProject(root, "./harness")
  const split = {
    schema: "goppi.split_policy.v1" as const,
    algorithm: "sha256_threshold_v1" as const,
    salt: options.generatedSplitSalt
      ? generatedFormSalt("goppi-test-aa-service-generated-split-salt")
      : (options.splitSalt ?? "aa-service-fixture"),
    confirm_fraction: 0.5,
  }
  const candidates = Array.from({ length: 32 }, (_, n) => `aa-case-${String(n).padStart(3, "0")}`)
  const ids = [
    ...candidates
      .filter((id) => assignSplit(id, split) === "explore")
      .slice(0, options.exploreCases ?? 2),
    ...candidates.filter((id) => assignSplit(id, split) === "confirm").slice(0, 1),
  ].sort()
  if (options.longCaseId) {
    const index = ids.findIndex((id) => assignSplit(id, split) === "explore")
    for (let n = 0; n < 100; n += 1) {
      const id = `${"long-case-".repeat(120)}${n}`
      if (assignSplit(id, split) === "explore") {
        ids[index] = id
        break
      }
    }
    ids.sort()
  }
  if (options.generatedSplitSalt) await keepSplitSalt(root, "aa-service-fixture", split.salt)
  const { salt: _salt, ...withoutSalt } = split
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "aa-service-fixture",
      created_at: "2026-09-13T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: options.generatedSplitSalt ? withoutSalt : split,
      cases: ids.map((caseId) => ({
        case_id: caseId,
        family: "local-aa-conformance",
        instruction: JSON.stringify({ answer: `answer:${caseId}` }),
        verifier: {
          verifier_id: "local-aa-verifier-v1",
          outcome: options.scalar ? "scalar" : "binary",
        },
        budget: {
          max_steps: options.maxSteps ?? 1,
          max_tokens: 64,
          max_cost_usd: options.maxCostUsd ?? 0,
          timeout_ms: options.attemptTimeoutMs ?? 10_000,
        },
        source: { kind: "synthetic", reference: caseId },
        verifier_body: JSON.stringify({ expected: `answer:${caseId}`, marker: AA_PRIVATE_CANARY }),
      })),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "aa-fixture-reviewer",
    decided_at: "2026-09-13T01:00:00Z",
    case_ids: authored.public_case_ids,
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
  })
  const v1 = createFixture(root).ports.context.measurementPolicy
  const verifierScript = [
    "const fs=require('node:fs');const r=JSON.parse(fs.readFileSync(0,'utf8'));const e=r.expected;",
    "const ok=r.task.assistant_output===JSON.parse(r.material.verifierBody).expected;",
    "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v2',case_id:e.case_id,run_id:e.run_id,variant_id:e.variant_id,config_hash:e.config_hash,trace_digest:e.trace_digest,verifier:e.verifier,verifier_runtime_digest:e.verifier_runtime_digest,outcome:{kind:'binary',value:ok}}));",
  ].join("")
  const plan = {
    schema: "goppi.local_aa_pair_plan_authoring.v1" as const,
    plan_id: "aa-fixture",
    approved_draft: authored.draft.content_digest,
    profile: "conformance_only" as const,
    runner: {
      profile: "deterministic_node_conformance" as const,
      image_repo_digest: AA_NODE_IMAGE,
      executable: "/usr/local/bin/node" as const,
      network: "none" as const,
      ordinary_environment_names: [] as [],
      credential_environment_names: [] as [],
    },
    verifier: {
      image_repo_digest: AA_NODE_IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", verifierScript],
      protocol: "json_stdio_v2" as const,
      network: "none" as const,
    },
    resources: {
      workload_timeout_ms: 20_000,
      docker_cli_timeout_ms: 10_000,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    repeats: 1 as const,
    arm_order: ["baseline", "candidate"] as const,
    rollout_budget: { max_runner_attempts: 4, max_cost_usd: 0 },
    measurement_policy: {
      ...v1,
      schema: "goppi.measurement_policy.v2" as const,
      primary_metric: {
        kind: "paired_binary_task_success_rate" as const,
        success_source: "independent_verifier" as const,
        analysis_unit: "case" as const,
        contrast: "candidate_minus_baseline" as const,
      },
      fixed_horizon: {
        alpha: 0.05,
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 1,
      },
    },
  }
  return { root, plan, approved, authored }
}

export function createAaFakeExecutor(
  input: {
    beforeExecute?: (request: DockerProcessRequest) => Promise<void> | void
    /** Replaces the verifier's binary verdict for a case and arm; `undefined` keeps it. */
    verifierOutcome?: (caseId: string, arm: string) => unknown
  } = {},
) {
  const requests: DockerProcessRequest[] = []
  const receipts = new Map<string, DockerProcessReceipt>()
  const executor: LocalDockerExecutor = {
    async execute(request) {
      await input.beforeExecute?.(request)
      const old = receipts.get(request.attempt_id)
      if (old)
        return { kind: "recorded", receipt: old, output_available: false, cleanup: "removed" }
      requests.push(request)
      const valid = validateDockerProcessRequest(request)
      if (!valid.ok) return { kind: "unavailable", code: valid.code, retryable: false }
      let stdout: string
      if (request.operation === "conformance") {
        stdout = JSON.parse(request.stdin.content).answer
      } else {
        const body = JSON.parse(request.stdin.content)
        const e = body.expected
        stdout = JSON.stringify({
          schema: "goppi.verifier_response.v2",
          case_id: e.case_id,
          run_id: e.run_id,
          variant_id: e.variant_id,
          config_hash: e.config_hash,
          trace_digest: e.trace_digest,
          verifier: e.verifier,
          verifier_runtime_digest: e.verifier_runtime_digest,
          outcome: input.verifierOutcome?.(e.case_id, e.variant_id) ?? {
            kind: "binary",
            value: body.task.assistant_output === JSON.parse(body.material.verifierBody).expected,
          },
        })
      }
      const receipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: request.attempt_id,
        request_digest: valid.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: DIGEST,
        platform: "linux",
        architecture: "arm64",
        container_id: request.attempt_id,
        termination_reason: "completed",
        exit_code: 0,
        oom_killed: false,
        output_available: true,
        stdout_digest: calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", stdout]),
        stderr_digest: calculateLengthPrefixedSha256(["goppi:docker-stderr:v1", ""]),
        observed_started_at: "2026-09-13T02:00:00Z",
        observed_finished_at: "2026-09-13T02:00:01Z",
        duration_ms: 1000,
      })
      receipts.set(request.attempt_id, receipt)
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        output: capturedOutput(stdout),
        receipt,
        cleanup: "removed",
      }
    },
    async recover() {
      return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
    },
  }
  return { executor, requests, receipts }
}
