import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import type { StageExecutionRequest } from "../../../src/application/cycle/service.js"
import { initializeProject } from "../../../src/application/init.js"
import {
  composedExecutionSignal,
  type LocalExecutionCancellationError,
  reportLocalExecutionProgress,
  throwIfLocalExecutionCancelled,
} from "../../../src/application/live-execution/cancellation.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import {
  createLocalDockerCyclePlan,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import { executeLocalDockerStage } from "../../../src/application/live-execution/stage.js"
import { createLocalStageStore } from "../../../src/application/live-execution/stage-store.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../../src/evalset/local-authoring.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import type { DockerProcessRequest } from "../../../src/runtime/docker-contracts.js"
import {
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { createFixture } from "../cycle-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const PLAN_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("local execution cancellation", () => {
  it("refuses a pre-aborted cycle before project, Docker, credential, or progress access", async () => {
    const root = join(tmpdir(), `goppi-never-created-${crypto.randomUUID()}`)
    const controller = new AbortController()
    controller.abort()
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "unused" }))
    const onProgress = vi.fn()
    const execute = createLocalDockerCommandPort({
      resolveCredential,
      signal: controller.signal,
      onProgress,
    })

    await expect(
      execute({
        schema: "goppi.command_request.v1",
        command: "cycle",
        args: ["--docker-plan", "missing", "--for-self-improvement-gate", "--run", "cancelled"],
        format: "json",
        host: { kind: "pi_extension", trusted: true, has_ui: true },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      }),
    ).resolves.toEqual({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: {
        failure_code: "LOCAL_EXECUTION_CANCELLED",
        remediation:
          "Goppi stopped the command and cleaned up. For goppi cycle, the same run alias keeps the finished stages, but it can lose the finished answers of the open stage, make more model calls, and still end as incomplete. For a complete comparison, use a new run alias. For another command, look at the stored state first (goppi baseline inspect or goppi assessment show). A baseline whose execution grant is used cannot run again with the same run alias.",
      },
    })
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(onProgress).not.toHaveBeenCalled()
  })

  it.each([
    ["removed", "LOCAL_EXECUTION_CANCELLED"],
    ["pending", "LOCAL_CANCELLATION_CLEANUP_PENDING"],
  ] as const)(
    "records an aborted receipt with %s cleanup and starts no later attempt",
    async (cleanup, expectedCode) => {
      const fixture = await stageFixture()
      const controller = new AbortController()
      const observations: unknown[] = []
      let attempts = 0

      await expect(
        executeLocalDockerStage(fixture.request, {
          ...fixture.context,
          signal: controller.signal,
          execute: {
            async execute(request, options) {
              attempts += 1
              expect(options?.signal).toBe(controller.signal)
              expect(request).not.toHaveProperty("signal")
              controller.abort()
              const validated = validateDockerProcessRequest(request)
              if (!validated.ok) {
                return { kind: "unavailable", code: validated.code, retryable: false }
              }
              return {
                kind: "observed",
                process: { kind: "aborted" },
                output: capturedOutput("partial"),
                cleanup,
                receipt: abortedReceipt(request, validated.requestDigest),
              }
            },
            async recover() {
              return { kind: "unavailable", code: "STORAGE_FAILED", retryable: true }
            },
          },
          recordObservation(observation) {
            observations.push(observation)
          },
        }),
      ).rejects.toMatchObject({
        code: expectedCode,
      } satisfies Partial<LocalExecutionCancellationError>)

      expect(attempts).toBe(1)
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({
        operation: "runner",
        receipt: { termination_reason: "aborted" },
      })
    },
  )

  it("keeps an internal budget abort distinct from host cancellation", () => {
    const external = new AbortController()
    const internal = new AbortController()
    const composed = composedExecutionSignal(external.signal, internal.signal)
    internal.abort("agent_budget")

    expect(composed?.aborted).toBe(true)
    expect(external.signal.aborted).toBe(false)
    expect(() => throwIfLocalExecutionCancelled(external.signal)).not.toThrow()
  })

  it("fails closed when cancellation cannot prove receipt durability and cleanup", async () => {
    const fixture = await stageFixture()
    const controller = new AbortController()

    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        signal: controller.signal,
        execute: {
          async execute() {
            controller.abort()
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: true }
          },
          async recover() {
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: true }
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "LOCAL_CANCELLATION_CLEANUP_PENDING",
    } satisfies Partial<LocalExecutionCancellationError>)
  })

  it("blocks stage publication after cancellation is observed", async () => {
    const controller = new AbortController()
    controller.abort()
    const put = vi.fn()
    const store = createLocalStageStore({
      projectRoot: "/not-accessed",
      key: new Uint8Array(32),
      executionIdentityDigest: DIGEST,
      baseStore: { get: vi.fn(), put },
      beforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
    })

    await expect(store.artifactStore.put({} as never)).rejects.toMatchObject({
      code: "LOCAL_EXECUTION_CANCELLED",
    } satisfies Partial<LocalExecutionCancellationError>)
    expect(put).not.toHaveBeenCalled()
  })

  it("seals neither the interrupted stage nor a final result", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cancellation-cycle-"))
    roots.add(root)
    await mkdir(join(root, "harness"))
    await initializeProject(root, "./harness")
    const dockerMarker = join(root, "docker-called")
    const docker = join(root, "fake-docker.sh")
    await writeFile(
      docker,
      `#!/bin/sh\nprintf x >> '${dockerMarker}'\nprintf '%s\\n' '["${PLAN_IMAGE}"]'\n`,
      "utf8",
    )
    await chmod(docker, 0o700)
    const controller = new AbortController()
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "unused" }))
    const execute = createLocalDockerCommandPort({
      resolveCredential,
      dockerExecutable: docker,
      signal: controller.signal,
    })
    const command = (name: "init" | "evalset" | "propose" | "config" | "cycle", args: string[]) =>
      execute({
        schema: "goppi.command_request.v1",
        command: name,
        args,
        format: "json",
        host: { kind: "pi_extension", trusted: true, has_ui: true },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })
    const initialized = await command("init", ["example", "--scenario", "better"])
    const paths = initialized.data as {
      paths: {
        evalset_authoring: string
        evalset_approval: string
        proposal_import: string
        docker_plan_authoring: string
      }
    }
    await command("evalset", ["draft", "--spec", paths.paths.evalset_authoring])
    const approval = JSON.parse(await readFile(join(root, paths.paths.evalset_approval), "utf8"))
    const evalset = JSON.parse(await readFile(join(root, paths.paths.evalset_authoring), "utf8"))
    await writeFile(
      join(root, paths.paths.evalset_approval),
      JSON.stringify({
        ...approval,
        reviewer_id: "cancellation-reviewer-v1",
        decided_at: "2026-09-11T00:00:00Z",
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
        case_ids: evalset.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
      }),
      "utf8",
    )
    await command("evalset", [
      "approve",
      "--draft",
      "synthetic-local-better-v1",
      "--spec",
      paths.paths.evalset_approval,
    ])
    await command("propose", ["import", "--spec", paths.paths.proposal_import])
    await command("config", [
      "docker-plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      paths.paths.docker_plan_authoring,
    ])
    await unlink(dockerMarker)

    const planDigest = await resolveLocalReference(
      root,
      "plan",
      "synthetic-local-better-proposal-v1-plan",
    )
    const plan = await loadLocalDockerCyclePlan(root, planDigest)
    await expect(
      runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        runAlias: "cancel-before-stage",
        dockerExecutable: docker,
        resolveCredential,
        signal: controller.signal,
        onProgress(event) {
          if (event.phase === "stage_started") controller.abort()
        },
      }),
    ).rejects.toMatchObject({
      code: "LOCAL_EXECUTION_CANCELLED",
    } satisfies Partial<LocalExecutionCancellationError>)

    expect(resolveCredential).not.toHaveBeenCalled()
    await expect(stat(dockerMarker)).rejects.toMatchObject({ code: "ENOENT" })
    const runFiles = await readdir(join(root, ".goppi/runs"), { recursive: true })
    expect(runFiles).not.toContain("local-result.json")
    expect(runFiles.every((path) => !path.includes("local-stages"))).toBe(true)
  })

  it("isolates progress callback failures from execution", () => {
    expect(() =>
      reportLocalExecutionProgress(
        () => {
          throw new Error("UI unavailable")
        },
        { phase: "preparing" },
      ),
    ).not.toThrow()
  })
})

function abortedReceipt(request: DockerProcessRequest, requestDigest: string) {
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: DIGEST,
    platform: "linux",
    architecture: "amd64",
    container_id: "a".repeat(64),
    termination_reason: "aborted",
    exit_code: null,
    oom_killed: false,
    output_available: true,
    stdout_digest: DIGEST,
    stderr_digest: DIGEST,
    observed_started_at: "2026-09-11T00:00:00.000Z",
    observed_finished_at: "2026-09-11T00:00:01.000Z",
    duration_ms: 1_000,
  })
}

async function stageFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-cancellation-stage-"))
  roots.add(root)
  const authored = await authorLocalEvalset(root, authoringSpec(), {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "cancellation-reviewer-v1",
    decided_at: "2026-09-11T00:00:00Z",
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
  const plan = createLocalDockerCyclePlan(
    {
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      plan_id: "cancellation-plan-v1",
      approved_draft: "approved",
      proposal: "proposal",
      runner: {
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
      measurement_policy: cycle.ports.context.measurementPolicy,
      gate_policy: gatePolicy,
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
  const snapshot = (variant: "baseline" | "candidate") => ({
    bind: {
      source_leaf_relative: `.goppi/workspaces/cancellation/${variant}` as const,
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
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  return {
    request,
    context: {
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
    },
  }
}

function authoringSpec() {
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "cancellation-evalset-v1",
    created_at: "2026-09-11T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: "cancellation-evalset-v1",
      confirm_fraction: 0.5,
    },
    cases: Array.from({ length: 6 }, (_, index) => {
      const caseId = `cancel-${index + 1}`
      return {
        case_id: caseId,
        family: "cancellation-conformance",
        instruction: JSON.stringify({ case_id: caseId }),
        verifier: { verifier_id: "cancellation-verifier-v1", outcome: "binary" as const },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic" as const, reference: `cancel/${caseId}` },
        verifier_body: JSON.stringify({ expected: caseId }),
      }
    }),
  }
}
