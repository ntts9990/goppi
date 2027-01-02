import { randomUUID } from "node:crypto"
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { StageExecutionRequest } from "../../../src/application/cycle/service.js"
import {
  admitHoldoutExposure,
  holdoutExposureReceiptExists,
  readHoldoutExposureReceipt,
} from "../../../src/application/live-execution/holdout-exposure.js"
import { materializePiProfileForDescriptor } from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  executeLocalDockerStage,
  type LocalDockerStageContext,
} from "../../../src/application/live-execution/stage.js"
import type { DevelopmentStage } from "../../../src/contracts/stage.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../../src/evalset/candidate-call-contracts.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  type LocalPrivateCase,
} from "../../../src/evalset/local-authoring.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { UNALLOCATABLE_PID } from "../../runtime/unallocatable-pid.js"
import { PI_SELECTION } from "../../support/provider-selection.js"
import { createFixture } from "../cycle-fixtures.js"
import { RECEIPT_KEY, receiptDirectory, storageInventory } from "./holdout-exposure-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const RUN_ID = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("held-out release boundary", () => {
  it("does not publish held-out exposure for an isolated method not yet executable", async () => {
    const fixture = await releaseFixture({
      plan: "v5-receipt",
      stage: "held_out",
      isolatedJson: true,
    })
    const events: string[] = []
    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        execute: recordingExecutor(events),
        admitHeldOutRelease: recordingAdmission(fixture, events),
      }),
    ).rejects.toThrow("ISOLATED_JSON_EXECUTION_NOT_READY")
    expect(events).toEqual([])
    expect(await holdoutExposureReceiptExists(fixture.root, RUN_ID)).toBe(false)
  })

  it("checks the isolated scorer plan before releasing held-out cases even with a port", async () => {
    const fixture = await releaseFixture({
      plan: "v5-receipt",
      stage: "held_out",
      isolatedJson: true,
    })
    const events: string[] = []
    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        isolatedEvidencePort: () => {
          throw new Error("invalid scorer must not request an evidence port")
        },
        execute: recordingExecutor(events),
        admitHeldOutRelease: recordingAdmission(fixture, events),
      }),
    ).rejects.toThrow("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
    expect(events).toEqual([])
    expect(await holdoutExposureReceiptExists(fixture.root, RUN_ID)).toBe(false)
  })

  it("publishes a durable receipt before any conformance runner or verifier request", async () => {
    const fixture = await releaseFixture({ plan: "v5-receipt", stage: "held_out" })
    const events: string[] = []
    const execute = recordingExecutor(events, async () => {
      expect(await holdoutExposureReceiptExists(fixture.root, RUN_ID)).toBe(true)
    })

    const result = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute,
      admitHeldOutRelease: recordingAdmission(fixture, events),
    })

    expect(result.kind).toBe("completed")
    expect(events[0]).toBe("receipt_durable")
    expect(events.filter((event) => event === "receipt_durable")).toHaveLength(1)
    expect(events.slice(1).every((event) => event.startsWith("execute:"))).toBe(true)
    expect(events).toContain("execute:conformance")
    expect(events).toContain("execute:verifier")
  })

  it("resolves a model credential only after the receipt is durable", async () => {
    const fixture = await releaseFixture({ plan: "v5-receipt", stage: "held_out", profile: "pi" })
    const events: string[] = []
    const base = recordingExecutor(events)
    const execute: LocalDockerExecutor = {
      ...base,
      async execute(request, options) {
        await options?.privateEnvironment?.()
        return base.execute(request, options)
      },
    }

    await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute,
      privateEnvironment: async () => {
        events.push("credential")
        return { EXAMPLE_PROVIDER_API_KEY: "never-a-real-key" }
      },
      admitHeldOutRelease: recordingAdmission(fixture, events),
    })

    expect(events.slice(0, 3)).toEqual(["receipt_durable", "credential", "execute:runner"])
  })

  it("releases nothing and starts no attempt when publication fails", async () => {
    const fixture = await releaseFixture({ plan: "v5-receipt", stage: "held_out" })
    const directory = receiptDirectory(fixture.root, RUN_ID)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // A dead writer's temporary that is neither crash shape: its second name is not the receipt.
    const residue = join(directory, `.receipt.json.${UNALLOCATABLE_PID}.${randomUUID()}.tmp`)
    await writeFile(residue, "{}", { mode: 0o600 })
    await link(residue, join(fixture.root, "residue-second-name"))
    const events: string[] = []
    const recordObservation = vi.fn()

    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        execute: recordingExecutor(events),
        recordObservation,
        admitHeldOutRelease: async (cases) => {
          await admitHoldoutExposure(admission(fixture, cases))
        },
      }),
    ).rejects.toMatchObject({ code: "HOLDOUT_EXPOSURE_RECEIPT_BLOCKED" })
    expect(events).toEqual([])
    expect(recordObservation).not.toHaveBeenCalled()
  })

  it("keeps a receipt published before cancellation and reuses it on retry without writes", async () => {
    const fixture = await releaseFixture({ plan: "v5-receipt", stage: "held_out" })
    const controller = new AbortController()
    const events: string[] = []

    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        signal: controller.signal,
        execute: recordingExecutor(events),
        admitHeldOutRelease: async (cases) => {
          await admitHoldoutExposure(admission(fixture, cases))
          controller.abort()
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
    expect(events).toEqual([])
    const stored = await readHoldoutExposureReceipt(fixture.root, RUN_ID, RECEIPT_KEY)
    if (stored.kind !== "valid") throw new Error("expected the published receipt to remain valid")
    const published = await storageInventory(receiptDirectory(fixture.root, RUN_ID))

    const retried = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute: recordingExecutor(events),
      admitHeldOutRelease: async (cases) => {
        expect(await admitHoldoutExposure(admission(fixture, cases))).toEqual(stored.receipt)
      },
    })

    expect(retried.kind).toBe("completed")
    expect(await storageInventory(receiptDirectory(fixture.root, RUN_ID))).toEqual(published)
  })

  it("refuses a plan-v4 held-out stage whose admission is not wired", async () => {
    const fixture = await releaseFixture({ plan: "v5-receipt", stage: "held_out" })
    const events: string[] = []

    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        execute: recordingExecutor(events),
      }),
    ).rejects.toMatchObject({ code: "HOLDOUT_EXPOSURE_ADMISSION_REQUIRED" })
    expect(events).toEqual([])
    expect(await holdoutExposureReceiptExists(fixture.root, RUN_ID)).toBe(false)
  })

  it.each([
    { plan: "v5", stage: "held_out" },
    { plan: "v5-receipt", stage: "same_batch" },
    { plan: "v5-receipt", stage: "held_in" },
  ] as const)("never admits $stage cases for plan $plan", async ({ plan, stage }) => {
    const fixture = await releaseFixture({ plan, stage })
    const admit = vi.fn(async () => undefined)

    const result = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute: recordingExecutor([]),
      admitHeldOutRelease: admit,
    })

    expect(result.kind).toBe("completed")
    expect(admit).not.toHaveBeenCalled()
    expect(await holdoutExposureReceiptExists(fixture.root, RUN_ID)).toBe(false)
  })

  it("refuses removed plan v1 authoring with VERSION_NOT_READ before held-out execution", async () => {
    const fixture = await releaseFixture({ plan: "v5", stage: "held_out" })
    const {
      content_digest: _contentDigest,
      measurement_policy_digest: _mpDigest,
      gate_policy_digest: _gpDigest,
      arm_schedule: _armSchedule,
      ...base
    } = fixture.context.plan
    expect(() =>
      createLocalDockerCyclePlan(
        {
          ...base,
          schema: "goppi.local_docker_cycle_plan_authoring.v1",
          approved_draft: "approved",
          proposal: "proposal",
        },
        {
          forSelfImprovementGate: true,
          approvedDraftDigest: fixture.context.plan.approved_draft,
          proposalDigest: DIGEST,
        },
      ),
    ).toThrow(/This document version is not read: goppi\.local_docker_cycle_plan_authoring\.v1\./u)
  })
})

type ReleaseFixture = Awaited<ReturnType<typeof releaseFixture>>

function admission(fixture: ReleaseFixture, cases: readonly LocalPrivateCase[]) {
  return {
    projectRoot: fixture.root,
    key: RECEIPT_KEY,
    identity: {
      run_id: RUN_ID,
      plan_digest: fixture.context.plan.content_digest,
      execution_identity_digest: DIGEST,
      approved_draft_digest: fixture.context.plan.approved_draft,
      evalset_digest: fixture.request.approved.evalset.content_digest,
      assignment_digest: fixture.request.approved.partition.assignment_digest,
      baseline_snapshot_digest: DIGEST,
      candidate_snapshot_digest: DIGEST,
      planned_repeats: fixture.context.plan.repeats,
    },
    cases,
  }
}

function recordingAdmission(fixture: ReleaseFixture, events: string[]) {
  return async (cases: readonly LocalPrivateCase[]) => {
    await admitHoldoutExposure(admission(fixture, cases))
    if (await holdoutExposureReceiptExists(fixture.root, RUN_ID)) events.push("receipt_durable")
  }
}

function recordingExecutor(
  events: string[],
  beforeFirst?: () => Promise<void>,
): LocalDockerExecutor {
  let first = true
  return {
    async execute(request: DockerProcessRequest) {
      if (first) {
        first = false
        await beforeFirst?.()
      }
      events.push(`execute:${request.operation}`)
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) return { kind: "unavailable", code: validated.code, retryable: false }
      const stdout =
        request.operation === "verifier" ? verifierResponse(request) : JSON.stringify({ answer: 1 })
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        output: capturedOutput(stdout),
        cleanup: "removed",
        receipt: sealDockerProcessReceipt({
          schema: "goppi.docker_process_receipt.v1",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: DIGEST,
          platform: "linux",
          architecture: "amd64",
          container_id: null,
          termination_reason: "completed",
          exit_code: 0,
          oom_killed: false,
          output_available: true,
          stdout_digest: DIGEST,
          stderr_digest: DIGEST,
          observed_started_at: "2026-09-12T00:00:00.000Z",
          observed_finished_at: "2026-09-12T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function verifierResponse(request: DockerProcessRequest): string {
  const protocol = JSON.parse(request.stdin.content)
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: protocol.expected.case_id,
    run_id: protocol.expected.run_id,
    variant_id: protocol.expected.variant_id,
    config_hash: protocol.expected.config_hash,
    trace_digest: protocol.expected.trace_digest,
    verifier: protocol.expected.verifier,
    verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
    outcome: { kind: "binary", value: true },
  })
}

async function releaseFixture(options: {
  readonly plan: "v5" | "v5-receipt"
  readonly stage: DevelopmentStage
  readonly profile?: "conformance" | "pi"
  readonly isolatedJson?: boolean
}) {
  const root = await mkdtemp(join(tmpdir(), "goppi-holdout-release-"))
  roots.add(root)
  const authored = await authorLocalEvalset(root, evalsetSpec(options.isolatedJson), {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "release-reviewer-v1",
    decided_at: "2026-09-12T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const cycle = createFixture(root)
  const { content_digest: _policyDigest, ...gatePolicy } = cycle.ports.context.gatePolicy
  const declaredPolicy = {
    ...cycle.ports.context.measurementPolicy,
    fixed_horizon: {
      alpha: 0.05,
      minimum_meaningful_improvement: 0.05,
      non_inferiority_margin: 0.1,
      minimum_pairs: 1,
    },
  }
  const pi = options.profile === "pi"
  const plan = createLocalDockerCyclePlan(
    {
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      plan_id: `release-plan-${options.plan}`,
      approved_draft: "approved",
      proposal: "proposal",
      runner: pi
        ? {
            profile: "pi_1_8_0",
            image_repo_digest: IMAGE,
            network: "bridge",
            provider: "example-provider",
            model: "example-model-1",
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          }
        : {
            profile: "deterministic_node_conformance",
            image_repo_digest: IMAGE,
            executable: "/usr/local/bin/node",
            network: "none",
            credential_environment_names: [],
          },
      verifier: {
        image_repo_digest: IMAGE,
        executable: "/usr/local/bin/node",
        argv: ["-e", "verifier"],
        protocol: "json_stdio_v2",
        network: "none",
      },
      resources: {
        workload_timeout_ms: 10_000,
        docker_cli_timeout_ms: 5_000,
        output_bytes: 65_536,
        memory_bytes: 134_217_728,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 16_777_216,
        work_tmpfs_bytes: 16_777_216,
      },
      repeats: 1,
      measurement_policy: declaredPolicy,
      gate_policy: gatePolicy,
      ...(options.plan === "v5-receipt" ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
    },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: DIGEST,
      stageCases: developmentStageCaseIds(approved.partition),
    },
  )
  const request: StageExecutionRequest = {
    run_id: RUN_ID,
    stage: options.stage,
    stage_input_digest: DIGEST,
    current_state: "proposed",
    approved,
    patch: cycle.input.patch,
    policy: cycle.ports.context.gatePolicy,
    project_config_digest: DIGEST,
  }
  const snapshot = (variant: "baseline" | "candidate") => ({
    bind: {
      source_leaf_relative: `.goppi/workspaces/release/${variant}` as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version:
      variant === "baseline"
        ? request.patch.parent.harness_version
        : request.patch.candidate.harness_version,
    manifest:
      variant === "baseline" ? request.patch.parent.manifest : request.patch.candidate.manifest,
    files: [],
  })
  const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    model: "example-model-1",
    maxTokens: 64,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  })
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  const context: Omit<LocalDockerStageContext, "execute"> = {
    forSelfImprovementGate: true,
    projectRoot: root,
    plan,
    snapshots: { baseline: snapshot("baseline"), candidate: snapshot("candidate") },
    budgetLedger: {
      attempts: 0,
      piReportedCostUsd: 0,
      attemptIds: new Set<string>(),
      usageKnownAttemptIds: new Set<string>(),
      costUnknown: false,
      pendingTransportOutage: undefined,
      consecutiveTransportFailures: 0,
      transportFailures: 0,
      transportWaitedSeconds: 0,
    },
    ...(pi
      ? {
          piProfilesByCaseId: new Map(
            approved.evalset.cases.map((item) => [item.case_id, profile]),
          ),
        }
      : {}),
  }
  return { root, request, context }
}

function evalsetSpec(isolatedJson = false) {
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "release-evalset-v1",
    created_at: "2026-09-12T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: "release-evalset-v1",
      confirm_fraction: 0.5,
    },
    cases: Array.from({ length: 6 }, (_, index) => {
      const caseId = `release-${index + 1}`
      const base = {
        case_id: caseId,
        family: "release-conformance",
        instruction: JSON.stringify({ case_id: caseId }),
        verifier: { verifier_id: "release-conformance-verifier-v1", outcome: "binary" as const },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 1, timeout_ms: 5_000 },
        source: { kind: "synthetic" as const, reference: `release/${caseId}` },
        verifier_body: JSON.stringify({ expected: caseId }),
      }
      if (!isolatedJson) return base
      return {
        ...base,
        verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" as const },
        verifier_body: createCompareVerifierProgram({ kind: "json", expected: String(index + 1) })
          .body,
        candidate_call: {
          schema: "goppi.candidate_json_call.v1" as const,
          module_path: "src/answer.mjs",
          export_name: "answer",
          arguments: [] as const,
        },
      }
    }),
  }
}
