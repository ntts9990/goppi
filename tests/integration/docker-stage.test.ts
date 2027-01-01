import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import { executeLocalDockerStage } from "../../src/application/live-execution/stage.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { assignSplit } from "../../src/evalset/split.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { createFixture } from "../application/cycle-fixtures.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeDocker = enabled ? describe : describe.skip
const NODE_IMAGE =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const DIGEST = `sha256:${"a".repeat(64)}`
const roots = new Set<string>()

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

describeDocker("real Docker stage", () => {
  recordStartHolds()
  it("runs an unchanged baseline/candidate pair and independent v2 verifiers", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-stage-"))
    roots.add(root)
    const taskRunner = join(root, "harness/tools/task-runner.mjs")
    await mkdir(dirname(taskRunner), { recursive: true })
    await writeFile(taskRunner, "export function runTask(instruction){return instruction}\n")
    const goppi = join(root, ".goppi")
    const workspaces = join(goppi, "workspaces")
    const runRoot = join(workspaces, "Xstage")
    for (const directory of [goppi, workspaces, runRoot]) {
      await mkdir(directory, { mode: 0o700 })
      await chmod(directory, 0o700)
    }
    const baseline = await exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))
    const baselinePath = join(root, baseline.bind.source_leaf_relative)
    const candidatePath = join(runRoot, "candidate")
    await cp(baselinePath, candidatePath, { recursive: true, preserveTimestamps: true })
    const candidate = {
      ...baseline,
      bind: { ...baseline.bind, source_leaf_relative: ".goppi/workspaces/Xstage/candidate" },
    }

    const salt = splitSalt()
    const authored = await authorLocalEvalset(root, authoringSpec(salt), {
      hasEarlierDraft: async () => false,
    })
    const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
      schema: "goppi.evalset_approval_spec.v1",
      decision: "approved",
      reviewer_id: "docker-stage-reviewer-v1",
      decided_at: "2026-09-10T01:00:00Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: authored.public_case_ids,
    })
    const cycle = createFixture(root)
    const { content_digest: _digest, ...gate } = cycle.ports.context.gatePolicy
    const verifierScript = [
      "const fs=require('node:fs');",
      "const r=JSON.parse(fs.readFileSync(0,'utf8'));",
      "const e=r.expected;",
      "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v2',case_id:e.case_id,run_id:e.run_id,variant_id:e.variant_id,config_hash:e.config_hash,trace_digest:e.trace_digest,verifier:e.verifier,verifier_runtime_digest:e.verifier_runtime_digest,outcome:{kind:'binary',value:true}}));",
    ].join("")
    const plan = createLocalDockerCyclePlan(
      {
        schema: "goppi.local_docker_cycle_plan_authoring.v5",
        plan_id: "docker-stage-v1",
        approved_draft: "approved",
        proposal: "proposal",
        runner: {
          profile: "deterministic_node_conformance",
          image_repo_digest: NODE_IMAGE,
          executable: "/usr/local/bin/node",
          network: "none",
          credential_environment_names: [],
        },
        verifier: {
          image_repo_digest: NODE_IMAGE,
          executable: "/usr/local/bin/node",
          argv: ["-e", verifierScript],
          protocol: "json_stdio_v2",
          network: "none",
        },
        resources: {
          workload_timeout_ms: 20_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
          output_bytes: 65_536,
          memory_bytes: 134_217_728,
          cpu_count: 1,
          pids: 64,
          tmpfs_bytes: 16_777_216,
          work_tmpfs_bytes: 16_777_216,
        },
        repeats: 1,
        measurement_policy: {
          ...cycle.ports.context.measurementPolicy,
          fixed_horizon: {
            ...cycle.ports.context.measurementPolicy.fixed_horizon,
            alpha: 0.05,
            non_inferiority_margin: 0.1,
            minimum_pairs: 1,
          },
        },
        gate_policy: gate,
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: authored.draft.content_digest,
        proposalDigest: DIGEST,
        stageCases: developmentStageCaseIds(approved.partition),
      },
    )
    const request: StageExecutionRequest = {
      run_id: DIGEST,
      stage: "same_batch",
      stage_input_digest: DIGEST,
      current_state: "proposed",
      approved,
      patch: cycle.input.patch,
      policy: cycle.ports.context.gatePolicy,
      project_config_digest: DIGEST,
    }

    await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
    const result = await executeLocalDockerStage(request, {
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      snapshots: { baseline, candidate },
      execute: createLocalDockerExecutor({ projectRoot: root, dockerExecutable: "docker" }),
      budgetLedger: {
        attempts: 0,
        piReportedCostUsd: 0,
        attemptIds: new Set(),
        usageKnownAttemptIds: new Set(),
        costUnknown: false,
        pendingTransportOutage: undefined,
        consecutiveTransportFailures: 0,
        transportFailures: 0,
        transportWaitedSeconds: 0,
      },
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected completed Docker stage")
    expect(result.baseline.outcomes).toHaveLength(1)
    expect(result.baseline.outcomes[0]?.outcome).toEqual({ kind: "binary", value: true })
    expect(result.candidate.outcomes[0]?.outcome).toEqual({ kind: "binary", value: true })
  }, 120_000)
})

function splitSalt(): string {
  for (let index = 0; index < 10_000; index += 1) {
    const salt = `docker-stage-${index}`
    const policy = {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt,
      confirm_fraction: 0.5,
    }
    if (assignSplit("docker-stage-explore", policy) !== assignSplit("docker-stage-confirm", policy))
      return salt
  }
  throw new Error("unable to derive deterministic split salt")
}

function authoringSpec(salt: string) {
  const policy = {
    schema: "goppi.split_policy.v1" as const,
    algorithm: "sha256_threshold_v1" as const,
    salt,
    confirm_fraction: 0.5,
  }
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "docker-stage-v1",
    created_at: "2026-09-10T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: policy,
    cases: ["docker-stage-explore", "docker-stage-confirm"].map((caseId) => ({
      case_id: caseId,
      family: "docker-stage",
      instruction: JSON.stringify({ case_id: caseId }),
      verifier: { verifier_id: "docker-stage-verifier-v1", outcome: "binary" as const },
      budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 10_000 },
      source: { kind: "synthetic" as const, reference: caseId },
      verifier_body: JSON.stringify({ expected: caseId }),
    })),
  }
}
