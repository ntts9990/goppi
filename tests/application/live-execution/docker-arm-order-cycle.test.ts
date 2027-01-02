import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { initializeProject } from "../../../src/application/init.js"
import { ARM_ORDER_MISSING_PAIRS_LIMITATION } from "../../../src/application/live-execution/arm-order-view.js"
import { pairedSessionOrder } from "../../../src/application/live-execution/arm-schedule.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import {
  createLocalDockerCyclePlan,
  type LocalDockerCyclePlan,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import { cycleRunFailure } from "../../../src/application/live-execution/run-failure.js"
import type { LocalRunResult } from "../../../src/application/live-execution/run-store.js"
import {
  loadLocalRunReservation,
  loadLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { STOPPED_SCHEDULED_STAGE_NOT_A_COMPARISON } from "../../../src/application/live-execution/stopped-stage-presentation.js"
import type { TransportWaitPorts } from "../../../src/application/live-execution/transport-wait.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { SplitPolicySchema } from "../../../src/evalset/types.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"

/**
 * The cycle builds its own Docker executor. Swapping the factory lets a whole cycle run with a
 * scripted runner and verifier; the ledger, the stores, the sealed result and the views are the
 * real ones. No container, no model and no provider is used.
 */
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
const stageStoreCrash = vi.hoisted(() => ({
  afterPut: undefined as ((stage: string) => void) | undefined,
}))
vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})
vi.mock("../../../src/application/live-execution/stage-store.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../src/application/live-execution/stage-store.js")>()
  return {
    ...original,
    createLocalStageStore: (input: Parameters<typeof original.createLocalStageStore>[0]) => {
      const store = original.createLocalStageStore(input)
      return {
        ...store,
        artifactStore: {
          ...store.artifactStore,
          async put(artifact: Parameters<typeof store.artifactStore.put>[0]) {
            await store.artifactStore.put(artifact)
            stageStoreCrash.afterPut?.(artifact.stage)
          },
        },
      }
    },
  }
})

const DIGEST = `sha256:${"a".repeat(64)}`
const PI_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const CREDENTIAL = "arm-order-cycle-key-0123456789"
const STAGES = ["same_batch", "held_in", "held_out"] as const
/** Runner sessions of each stage: four explore cases and three confirm cases, two arms. */
const STAGE_SESSIONS = [8, 8, 6] as const
const CYCLE_TIMEOUT_MS = 120_000
const roots = new Set<string>()

afterEach(async () => {
  scripted.executor = undefined
  stageStoreCrash.afterPut = undefined
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

type ProjectOptions = Readonly<{
  /** The Docker plan authoring version: 5 seals an arm schedule, 3 does not. */
  authoringVersion: 3 | 5
  /** A Pi runner, whose sessions can fail at transport level, in place of the example runner. */
  pi?: Readonly<{
    maxConsecutiveTransportFailures: number
    openRouter?: boolean
    model?: string
  }>
  /** Accepts a sealed plan; the fixture changes the plan ID until one is accepted. */
  accept?: (plan: LocalDockerCyclePlan) => boolean
}>

/**
 * The generated example with four explore cases and three confirm cases, authored, approved and
 * sealed through the commands.
 */
async function project(options: ProjectOptions) {
  const root = await mkdtemp(join(tmpdir(), "goppi-arm-order-cycle-"))
  roots.add(root)
  await mkdir(join(root, "harness"))
  await initializeProject(root, "./harness")
  const execute = createLocalDockerCommandPort({
    resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
    dockerExecutable: join(root, "fake-docker.sh"),
  })
  const command = async (name: "init" | "evalset" | "propose" | "config", args: string[]) => {
    const outcome = await execute({
      schema: "goppi.command_request.v1",
      command: name,
      args,
      format: "json",
      host: { kind: "pi_extension", trusted: true, has_ui: true },
      system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
    })
    if (outcome.status !== "success") throw new Error(JSON.stringify(outcome))
    return outcome
  }
  const initialized = await command("init", ["example", "--scenario", "better"])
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
  const evalset = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const policy = SplitPolicySchema.parse(evalset.split_policy)
  const split = (name: "explore" | "confirm", count: number): { case_id: string }[] =>
    evalset.cases
      .filter((item: { case_id: string }) => assignSplit(item.case_id, policy) === name)
      .slice(0, count)
  const explore = split("explore", 4).map((item) => item.case_id)
  const confirm = split("confirm", 3).map((item) => item.case_id)
  const cases = evalset.cases.filter((item: { case_id: string }) =>
    [...explore, ...confirm].includes(item.case_id),
  )
  await writeFile(
    join(root, paths.evalset_authoring),
    JSON.stringify({
      ...evalset,
      cases: cases.map((item: { budget: object }) => ({
        ...item,
        budget: { ...item.budget, max_cost_usd: 1, max_steps: 2 },
      })),
    }),
  )
  const proposal = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  await writeFile(
    join(root, paths.proposal_import),
    JSON.stringify({
      ...proposal,
      rollout_budget: { ...proposal.rollout_budget, max_cost_usd: 5 },
    }),
  )
  await command("evalset", ["draft", "--spec", paths.evalset_authoring])
  const approval = JSON.parse(await readFile(join(root, paths.evalset_approval), "utf8"))
  await writeFile(
    join(root, paths.evalset_approval),
    JSON.stringify({
      ...approval,
      reviewer_id: "arm-order-cycle-reviewer-v1",
      decided_at: "2026-12-01T00:00:00Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: cases.map((item: { case_id: string }) => item.case_id),
    }),
  )
  await command("evalset", [
    "approve",
    "--draft",
    "synthetic-local-better-v1",
    "--spec",
    paths.evalset_approval,
  ])
  await command("propose", ["import", "--spec", paths.proposal_import])
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  await writeFile(
    join(root, "fake-docker.sh"),
    `#!/bin/sh\nprintf '%s\\n' '["${authoring.verifier.image_repo_digest}","${PI_IMAGE}"]'\n`,
  )
  await chmod(join(root, "fake-docker.sh"), 0o700)
  const sealArgs = [
    "docker-plan",
    "seal",
    "--for-self-improvement-gate",
    "--spec",
    paths.docker_plan_authoring,
  ]
  let sealed: Awaited<ReturnType<typeof command>> | undefined
  let plan: LocalDockerCyclePlan | undefined
  // The seed follows from the plan content, so another plan ID gives another sealed order.
  for (let attempt = 0; attempt < 40 && plan === undefined; attempt += 1) {
    const planId = `${authoring.plan_id}-order-${attempt}`
    await writeFile(
      join(root, paths.docker_plan_authoring),
      JSON.stringify({
        ...authoring,
        schema: `goppi.local_docker_cycle_plan_authoring.v${options.authoringVersion}`,
        plan_id: planId,
        ...(options.pi === undefined
          ? {}
          : {
              runner: {
                profile: "pi_1_8_0",
                image_repo_digest: PI_IMAGE,
                network: "bridge",
                provider: "openai_compatible",
                endpoint:
                  options.pi.openRouter === true
                    ? "https://openrouter.ai/api/v1"
                    : "https://api.example-provider.test/v1",
                model: options.pi.model ?? "example-model-1",
                ...(options.pi.openRouter === true
                  ? {}
                  : {
                      // A scripted answer has 7 output tokens, so it costs the 0.01 that it reports.
                      declared_model: exampleDeclaredModel({
                        prices: { input: 0, output: 10_000 / 7, cache_read: 0, cache_write: 0 },
                      }),
                    }),
                credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
                pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
                max_consecutive_transport_failures: options.pi.maxConsecutiveTransportFailures,
              },
            }),
        measurement_policy: {
          ...authoring.measurement_policy,
          schema: "goppi.measurement_policy.v2",
          primary_metric: {
            kind: "paired_binary_task_success_rate",
            success_source: "independent_verifier",
            analysis_unit: "case",
            contrast: "candidate_minus_baseline",
          },
          fixed_horizon: {
            ...authoring.measurement_policy.fixed_horizon,
            alpha: 0.49,
            minimum_pairs: 1,
            minimum_meaningful_improvement: 0.05,
          },
          completeness: { maximum_case_drop_rate: 0.5 },
        },
      }),
    )
    sealed = await command("config", sealArgs)
    const candidate = await loadLocalDockerCyclePlan(
      root,
      await resolveLocalReference(root, "plan", planId),
    )
    if (options.accept === undefined || options.accept(candidate)) plan = candidate
  }
  if (plan === undefined || sealed === undefined)
    throw new Error("no plan ID gave the wanted order")
  const sealedPlan = plan
  const cycle = (alias: string, transportWait?: TransportWaitPorts, signal?: AbortSignal) =>
    runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: sealedPlan,
      runAlias: alias,
      resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
      ...(transportWait === undefined ? {} : { transportWait }),
      ...(signal === undefined ? {} : { signal }),
    })
  /** Stored runner sessions of a run by attempt ID. */
  const stored = async (alias: string) => {
    const reservation = await loadLocalRunReservation(root, alias)
    const key = await loadLocalIntegrityKey(root, { create: false })
    const observations = await loadLocalObservations(root, reservation.run_id, key)
    return new Map(
      observations
        .filter((item) => item.operation === "runner")
        .map((item) => [
          item.receipt.attempt_id,
          {
            name: `${item.stage}:${"repeat_index" in item ? item.repeat_index : 0}:${item.variant}:${item.case_id}`,
            startedAt: item.receipt.observed_started_at,
          },
        ]),
    )
  }
  return {
    root,
    plan: sealedPlan,
    sealed,
    sealArgs,
    authoringPath: join(root, paths.docker_plan_authoring),
    command,
    cycle,
    stored,
    caseIds: { same_batch: explore, held_in: explore, held_out: confirm },
  }
}

type Project = Awaited<ReturnType<typeof project>>

/** The sessions of one stage, or of the whole run, in the order the sealed plan gives. */
function plannedSessions(fixture: Project, stages: readonly (typeof STAGES)[number][] = STAGES) {
  const schedule = localPlanArmSchedule(fixture.plan)
  return stages.flatMap((stage) => {
    const sealed = schedule.stages.find((item) => item.stage === stage)
    const firstArms = sealed?.repeats[0]?.first_arms
    if (sealed === undefined || firstArms === undefined)
      throw new Error(`missing sealed schedule for ${stage}`)
    return pairedSessionOrder(sealed.case_ids, firstArms).map(
      ({ arm, caseId }) => `${stage}:0:${arm}:${caseId}`,
    )
  })
}

/**
 * A Docker executor that plays the runner and the verifier. Runner sessions are numbered from 1
 * in the order they run; `crashAt` throws before that session starts, as a host that lost power
 * never returns. Every process gets its own second, so stored start times show the real order.
 */
function scriptedRunner(
  script: Readonly<{
    pi?: boolean
    /** Sessions that end at transport level before any assistant message completes. */
    transportSessions?: readonly number[]
    crashAt?: number
    /** The runner process of this session cannot start; nothing is stored for it. */
    unavailableAt?: number
    /** The verifier fails every baseline answer and passes every candidate answer. */
    candidateBetter?: boolean
    /**
     * A provider whose answer depends on when a session runs and never on the arm: the first
     * half of the sessions of a stage succeeds (`falls`), the second half does (`rises`), or the
     * second session of a case does (`second_session`). The verifier passes a successful answer.
     */
    provider?: "falls" | "rises" | "second_session"
    /** Seconds added to every time, so that a second process never repeats a stored time. */
    offsetSeconds?: number
  }> = {},
) {
  const runnerAttemptIds: string[] = []
  const verifierAttemptIds: string[] = []
  /** Every request in the order it came: a runner session or a verifier. */
  const requests: ("runner" | "verifier")[] = []
  let processes = 0
  /** The instructions that the sessions of the current stage have received so far. */
  let stageInstructions: string[] = []
  let stageIndex = 0
  const executor: LocalDockerExecutor = {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      let stdout: string
      requests.push(request.operation === "verifier" ? "verifier" : "runner")
      if (request.operation === "verifier") {
        verifierAttemptIds.push(request.attempt_id)
        stdout = verifierResponse(
          request,
          script.provider !== undefined
            ? "answer"
            : script.candidateBetter === true
              ? "candidate"
              : "all",
        )
      } else {
        const session = runnerAttemptIds.length + 1
        if (session === script.crashAt) throw new Error("host crashed")
        if (session === script.unavailableAt)
          return { kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: false }
        runnerAttemptIds.push(request.attempt_id)
        const stageSessions = STAGE_SESSIONS[stageIndex] ?? 0
        const succeeds =
          script.provider === "falls"
            ? stageInstructions.length < stageSessions / 2
            : script.provider === "rises"
              ? stageInstructions.length >= stageSessions / 2
              : stageInstructions.includes(request.stdin.content)
        stageInstructions.push(request.stdin.content)
        if (stageInstructions.length === stageSessions) {
          stageInstructions = []
          stageIndex += 1
        }
        stdout =
          script.provider !== undefined
            ? succeeds
              ? "pass"
              : "fail"
            : script.pi !== true
              ? "a settled answer"
              : script.transportSessions?.includes(session) === true
                ? piStream("error")
                : piStream("stop")
        if (script.pi === true) options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      }
      processes += 1
      const at = (milliseconds: number) =>
        new Date(
          Date.UTC(2026, 11, 1) + ((script.offsetSeconds ?? 0) + processes) * 1_000 + milliseconds,
        ).toISOString()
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
          observed_started_at: at(0),
          observed_finished_at: at(500),
          duration_ms: 500,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
  return { executor, runnerAttemptIds, verifierAttemptIds, requests }
}

function verifierResponse(
  request: DockerProcessRequest,
  passes: "all" | "candidate" | "answer",
): string {
  const protocol = JSON.parse(request.stdin.content)
  const value =
    passes === "all" ||
    (passes === "candidate"
      ? protocol.expected.variant_id === "candidate"
      : protocol.task.assistant_output === "pass")
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: protocol.expected.case_id,
    run_id: protocol.expected.run_id,
    variant_id: protocol.expected.variant_id,
    config_hash: protocol.expected.config_hash,
    trace_digest: protocol.expected.trace_digest,
    verifier: protocol.expected.verifier,
    verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
    outcome: { kind: "binary", value },
  })
}

/** One Pi assistant turn: a settled answer, or the provider error that ends it with nothing. */
function piStream(
  stopReason: "stop" | "error",
  overrides: Readonly<{ model?: string; costFromProvider?: boolean }> = {},
): string {
  const failed = stopReason === "error"
  const message = {
    role: "assistant",
    content: failed ? [] : [{ type: "text", text: "a settled answer" }],
    api: "openai-completions",
    provider: "openai_compatible",
    model: overrides.model ?? "example-model-1",
    usage: {
      input: failed ? 0 : 11,
      output: failed ? 0 : 7,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: failed ? 0 : 18,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: failed ? 0 : 0.01,
        ...(overrides.costFromProvider === true ? { totalFromProvider: true } : {}),
      },
    },
    stopReason,
    ...(failed ? { errorMessage: "Connection error." } : {}),
    timestamp: 0,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

/** Probes answer in order; anything past the end is unreachable. The clock moves only on sleep. */
function ports(answers: readonly boolean[]): TransportWaitPorts {
  let index = 0
  let clock = Date.UTC(2026, 11, 1, 12)
  return {
    probe: async () => answers[index++] ?? false,
    sleep: async (seconds) => {
      clock += seconds * 1_000
    },
    now: () => new Date(clock),
  }
}

function humanText(command: "config" | "run" | "report", data: unknown): string {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command,
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

describe("Docker cycle with a sealed arm schedule", () => {
  it(
    "seals through the command, runs each stage in the sealed order and shows the planned order",
    async () => {
      // Given
      const fixture = await project({ authoringVersion: 5 })
      const schedule = localPlanArmSchedule(fixture.plan)
      if (schedule === undefined) throw new Error("expected a sealed schedule")
      expect(fixture.plan.schema).toBe("goppi.local_docker_cycle_plan.v5")
      expect(schedule.stages.map((stage) => stage.case_ids)).toEqual([
        fixture.caseIds.same_batch,
        fixture.caseIds.held_in,
        fixture.caseIds.held_out,
      ])
      // Sealing the same authoring file again gives the same output and the same plan.
      expect(await fixture.command("config", fixture.sealArgs)).toEqual(fixture.sealed)
      expect(fixture.sealed.data).toMatchObject({
        plan_digest: fixture.plan.content_digest,
        arm_order: { planned: "sealed_first_arm_per_case", seed: schedule.seed },
      })
      expect(humanText("config", fixture.sealed.data)).toContain(
        "Planned order, held_in, repeat 0: baseline first in 2 cases (",
      )
      // The candidate passes and the baseline fails, so that the cycle goes on to held_out.
      const runner = scriptedRunner({ candidateBetter: true })
      scripted.executor = runner.executor

      // When
      const result = await fixture.cycle("scheduled")

      // Then
      const stored = await fixture.stored("scheduled")
      const planned = plannedSessions(fixture)
      expect(planned).toHaveLength(22)
      expect(runner.runnerAttemptIds.map((attemptId) => stored.get(attemptId)?.name)).toEqual(
        planned,
      )
      expect(result.schema).toBe("goppi.local_run_result.v4")
      expect(JSON.stringify(result)).not.toContain("arm_schedule")

      const key = await loadLocalIntegrityKey(fixture.root, { create: false })
      const view = await localRunView(fixture.root, result, "cycle", { integrityKey: key })
      expect(view.arm_order).toMatchObject({
        planned: "sealed_first_arm_per_case",
        method: "balanced_first_arm_per_case_v1",
        seed: schedule.seed,
        observed: {
          pairs_in_planned_order: 11,
          pairs_in_other_order: 0,
          pairs_without_two_start_times: 0,
        },
      })
      expect(view.limitations).not.toContain(ARM_ORDER_MISSING_PAIRS_LIMITATION)
      const report = await localRunView(fixture.root, result, "report", { integrityKey: key })
      expect(report.arm_order).toEqual(view.arm_order)
      expect(report.markdown).toContain("## Planned arm order")
      expect(report.markdown).toContain(
        `Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (balanced_first_arm_per_case_v1, seed ${schedule.seed}).`,
      )
      expect(report.markdown).toContain(
        "Stored start times: 11 of 11 session pairs with a stored session started in the planned order; 0 started in the other order; 0 have no two start times to compare. A session pair is one case in one stage and repeat.",
      )
      const text = humanText("run", view)
      expect(text).toContain(
        "Planned arm order: the two sessions of a case run one after the other",
      )
      expect(text).toContain("Planned order, same_batch, repeat 0: baseline first in 2 cases (")
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "resumes after a crash at several points in the same order, without a session twice",
    async () => {
      const fixture = await project({ authoringVersion: 5 })
      const planned = plannedSessions(fixture)
      // For each first arm, a case of the first stage that it starts: a crash before the case and
      // one between its two sessions. Then before the last session of the stage and in the next.
      const crashPoints = (["baseline", "candidate"] as const).flatMap((arm) => {
        const session = planned.findIndex(
          (name, index) => index % 2 === 0 && name.split(":")[2] === arm,
        )
        expect(session).toBeGreaterThanOrEqual(0)
        expect(session).toBeLessThan(STAGE_SESSIONS[0])
        return [session + 1, session + 2]
      })
      for (const crashAt of new Set([...crashPoints, 8, 9, 10])) {
        const alias = `crash-${crashAt}`
        const first = scriptedRunner({ crashAt })
        scripted.executor = first.executor
        // When
        await expect(fixture.cycle(alias)).rejects.toThrow("host crashed")
        const before = await fixture.stored(alias)
        expect(first.runnerAttemptIds.map((attemptId) => before.get(attemptId)?.name)).toEqual(
          planned.slice(0, crashAt - 1),
        )
        const second = scriptedRunner({ offsetSeconds: 3_600 })
        scripted.executor = second.executor
        const result = await fixture.cycle(alias)
        // Then: the second process starts no stored session and goes on where the first ended.
        expect(second.runnerAttemptIds.some((id) => first.runnerAttemptIds.includes(id))).toBe(
          false,
        )
        const after = await fixture.stored(alias)
        const ran = [...first.runnerAttemptIds, ...second.runnerAttemptIds]
        expect(new Set(ran).size).toBe(ran.length)
        expect(ran.map((attemptId) => after.get(attemptId)?.name)).toEqual(
          planned.slice(0, ran.length),
        )
        // A stored session keeps its stored start time.
        for (const attemptId of first.runnerAttemptIds)
          expect(after.get(attemptId)).toEqual(before.get(attemptId))
        // Today's resume rule: a stage that had completed is reused whole, and a stored session
        // of the stage that had not is replayed as missing, because its answer is not stored.
        const stagesBefore = STAGES.filter(
          (_, index) => plannedSessions(fixture, STAGES.slice(0, index + 1)).length < crashAt,
        )
        const reused = plannedSessions(fixture, stagesBefore).length
        expect([...(result.resume_replays ?? [])].sort()).toEqual(
          [...first.runnerAttemptIds.slice(reused)].sort(),
        )
        // The stage in which the run stopped ran to its end in the sealed order.
        expect(ran.length).toBeGreaterThanOrEqual(
          plannedSessions(fixture, STAGES.slice(0, stagesBefore.length + 1)).length,
        )
        const key = await loadLocalIntegrityKey(fixture.root, { create: false })
        const view = await localRunView(fixture.root, result, "report", { integrityKey: key })
        expect(view.arm_order).toMatchObject({
          planned: "sealed_first_arm_per_case",
          observed: { pairs_in_other_order: 0, pairs_without_two_start_times: 0 },
        })
        // The replayed sessions are missing, so the pairs that are left may not start half
        // with each arm, and the view says so. A run without a missing pair has no such line.
        expect(view.limitations.includes(ARM_ORDER_MISSING_PAIRS_LIMITATION)).toBe(
          (result.resume_replays ?? []).length > 0,
        )
        await expect(loadLocalRunResult(fixture.root, alias, key)).resolves.toEqual(result)
      }
    },
    CYCLE_TIMEOUT_MS * 3,
  )

  it.each([
    {
      name: "a transport failure in the last session of the sealed order",
      fromLast: 0,
      limit: 1,
      expectFresh: false,
    },
    {
      name: "a transport failure followed by a session with usage",
      fromLast: 1,
      limit: 2,
      expectFresh: true,
    },
  ])(
    "counts the transport streak of a reused stage in the sealed order: $name",
    async ({ fromLast, limit, expectFresh }) => {
      // Given a plan whose last same_batch case starts with candidate, so that the last session
      // of the sealed order is a baseline session. In the earlier order every candidate session
      // follows it, so counting in that order would end the first row with a streak of 0 and
      // start fresh sessions. (Checked once by counting in the earlier order: the first row
      // fails. The second row gives the same answer in both orders.)
      const fixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: limit },
        accept: (plan) =>
          localPlanArmSchedule(plan)?.stages[0]?.repeats[0]?.first_arms.at(-1) === "candidate",
      })
      const sameBatch = plannedSessions(fixture, ["same_batch"])
      expect(sameBatch.at(-1)).toBe(`same_batch:0:baseline:${fixture.caseIds.same_batch.at(-1)}`)
      const first = scriptedRunner({ pi: true, transportSessions: [sameBatch.length - fromLast] })
      scripted.executor = first.executor
      stageStoreCrash.afterPut = (stage) => {
        if (stage === "same_batch") throw new Error("crash after completed stage publication")
      }
      await expect(fixture.cycle("boundary-streak", ports([true]))).rejects.toThrow(
        "crash after completed stage publication",
      )
      expect(first.runnerAttemptIds).toHaveLength(sameBatch.length)
      const stored = await fixture.stored("boundary-streak")
      expect(first.runnerAttemptIds.map((attemptId) => stored.get(attemptId)?.name)).toEqual(
        sameBatch,
      )

      // When the run is resumed and reuses the completed stage
      stageStoreCrash.afterPut = undefined
      const second = scriptedRunner({ pi: true, offsetSeconds: 3_600 })
      scripted.executor = second.executor
      const result = await fixture.cycle("boundary-streak", ports([]))

      // Then: the session that failed at transport level is missing in the measurement of the
      // completed stage, as without a schedule. It is no pass and no failure, and its case is
      // no complete pair.
      expect(result.cycle.stage_artifacts.length).toBeGreaterThan(1)
      const lostArm = sameBatch[sameBatch.length - fromLast - 1]?.split(":")[2]
      expect(result.cycle.stage_artifacts[0]).toMatchObject({
        stage: "same_batch",
        status: "evaluated",
        measurement_receipt: {
          accounting: {
            planned_primary_pairs: 4,
            primary_complete_pairs: 3,
            missing_units: {
              total: 1,
              baseline: lostArm === "baseline" ? 1 : 0,
              candidate: lostArm === "candidate" ? 1 : 0,
              by_reason: { infra: 1 },
            },
          },
        },
      })
      // The run view says that the pairs that are left may not start half with each arm.
      const key = await loadLocalIntegrityKey(fixture.root, { create: false })
      const view = await localRunView(fixture.root, result, "cycle", { integrityKey: key })
      expect(view.limitations).toContain(ARM_ORDER_MISSING_PAIRS_LIMITATION)
      if (expectFresh) {
        expect(second.runnerAttemptIds.length).toBeGreaterThan(0)
        expect(second.runnerAttemptIds.some((id) => first.runnerAttemptIds.includes(id))).toBe(
          false,
        )
      } else {
        expect(second.runnerAttemptIds).toEqual([])
        expect(result.cycle.stage_artifacts[1]).toMatchObject({
          status: "closed",
          stop_receipt: {
            reason: "partial",
            limitations: [expect.stringContaining("1 consecutive attempts")],
          },
        })
      }
    },
    CYCLE_TIMEOUT_MS,
  )
})

/** What the stored result and the views must say about a stage that stopped at `finished`. */
async function expectStoppedSameBatch(
  fixture: Project,
  alias: string,
  runner: ReturnType<typeof scriptedRunner>,
  result: LocalRunResult,
  expected: Readonly<{
    /** The sessions that ran, as `same_batch:0:<arm>:<case>`, in the order they ran. */
    finished: readonly string[]
    /** Sessions among them that ended at transport level and so have no grade. */
    ungraded?: readonly string[]
    /** A session whose runner process could not start. */
    unavailable: boolean
    cause: string
    notAComparison: string
  }>,
): Promise<void> {
  const ungraded = new Set(expected.ungraded ?? [])
  const graded = expected.finished.filter((name) => !ungraded.has(name))
  // No model session starts for grading: the runner requests are the finished sessions and the
  // one that could not start. With a sealed schedule every verifier comes after the last of
  // them; in the earlier order the complete baseline arm is graded before the candidate runs.
  const firstVerifier = runner.requests.indexOf("verifier")
  if (expected.notAComparison === STOPPED_SCHEDULED_STAGE_NOT_A_COMPARISON)
    expect(
      runner.requests.slice(firstVerifier === -1 ? runner.requests.length : firstVerifier),
    ).toEqual(graded.map(() => "verifier"))
  expect(runner.requests.filter((kind) => kind === "verifier")).toHaveLength(graded.length)
  expect(runner.requests.filter((kind) => kind === "runner")).toHaveLength(
    expected.finished.length + (expected.unavailable ? 1 : 0),
  )
  const stored = await fixture.stored(alias)
  expect(runner.runnerAttemptIds.map((attemptId) => stored.get(attemptId)?.name)).toEqual(
    expected.finished,
  )
  // No session is graded twice.
  expect(new Set(runner.verifierAttemptIds).size).toBe(graded.length)
  const verified = result.observations
    .filter((item) => item.operation === "verifier")
    .map((item) => `${item.stage}:0:${item.variant}:${item.case_id}`)
  expect([...verified].sort()).toEqual([...graded].sort())

  // The gate gives no improvement: the stage is closed and nothing is compared, although the
  // candidate's finished sessions all passed and the baseline's all failed.
  expect(result.cycle).toMatchObject({
    status: "stopped",
    classification: "indeterminate",
    lifecycle_state: "proposed",
  })
  expect(result.cycle.stage_artifacts).toMatchObject([
    { stage: "same_batch", status: "closed", stop_receipt: { reason: "partial" } },
  ])
  const row = (name: string) => {
    const [, , arm, caseId] = name.split(":")
    return {
      repeat_index: 0,
      arm,
      case_id: caseId,
      ...(ungraded.has(name)
        ? { status: "missing", reason: "infra" }
        : {
            status: arm === "candidate" ? "observed_true" : "observed_false",
            reason: "verifier_binary",
          }),
    }
  }
  const byUnit = (left: object, right: object) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right))
  const grades = result.stopped_stage_grades
  expect(grades?.stage).toBe("same_batch")
  expect([...(grades?.rows ?? [])].sort(byUnit)).toEqual(expected.finished.map(row).sort(byUnit))

  const count = (arm: "baseline" | "candidate") =>
    graded.filter((name) => name.split(":")[2] === arm).length
  const counts = {
    baseline: { planned: 4, observed_true: 0, observed_false: count("baseline") },
    candidate: { planned: 4, observed_true: count("candidate"), observed_false: 0 },
  }
  const key = await loadLocalIntegrityKey(fixture.root, { create: false })
  const view = await localRunView(fixture.root, result, "cycle", { integrityKey: key })
  expect(view).toMatchObject({
    classification: "incomplete",
    quality_exit_code: 2,
    observed_change: "incomplete",
    accounting: { paired: 0, effects: [] },
    stopped_stage: {
      stage: "same_batch",
      reason: "partial",
      cause: expected.cause,
      grades: {
        comparison: false,
        baseline: { ...counts.baseline, missing: 4 - count("baseline") },
        candidate: { ...counts.candidate, missing: 4 - count("candidate") },
      },
    },
  })
  // A person reads the counts of both arms and that they are not a comparison.
  const lines = [
    expected.notAComparison,
    `baseline: 0 passed, ${count("baseline")} failed, ${4 - count("baseline")} missing of 4 planned`,
    `candidate: ${count("candidate")} passed, 0 failed, ${4 - count("candidate")} missing of 4 planned`,
  ]
  const text = humanText("run", view)
  const report = await localRunView(fixture.root, result, "report", { integrityKey: key })
  for (const line of lines) {
    expect(text).toContain(line)
    expect(report.markdown).toContain(line)
  }
  await expect(loadLocalRunResult(fixture.root, alias, key)).resolves.toEqual(result)
}

describe("Docker cycle that stops inside a stage with a sealed arm schedule", () => {
  it(
    "grades the finished sessions of both arms, compares nothing and gives no improvement",
    async () => {
      // Given a Pi runner that stops the stage after one transport failure, and a verifier that
      // passes every candidate answer and fails every baseline answer.
      const fixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 1 },
      })
      const planned = plannedSessions(fixture, ["same_batch"])
      const firstArmOf = (caseIndex: number) => planned[2 * caseIndex]?.split(":")[2]
      for (const first of ["baseline", "candidate"] as const) {
        // A case after the first one, so that cases with both sessions finished exist.
        const caseIndex = [1, 2, 3].find((index) => firstArmOf(index) === first)
        if (caseIndex === undefined) throw new Error(`no later case starts with ${first}`)
        const before = planned.slice(0, 2 * caseIndex)
        const lastBefore = before.at(-1)
        if (lastBefore === undefined) throw new Error("no session before the case")
        const stops = [
          {
            // Before the case: the last session of the case before it fails at transport level
            // and the limit of one such failure refuses the next session.
            name: "before",
            script: { transportSessions: [before.length] },
            finished: before,
            ungraded: [lastBefore],
            unavailable: false,
            cause: "transport_streak",
          },
          {
            // Inside the first session of the case: its runner process cannot start.
            name: "first",
            script: { unavailableAt: before.length + 1 },
            finished: before,
            unavailable: true,
            cause: "runner_unavailable",
          },
          {
            // Inside the second session of the case.
            name: "second",
            script: { unavailableAt: before.length + 2 },
            finished: planned.slice(0, before.length + 1),
            unavailable: true,
            cause: "runner_unavailable",
          },
        ]
        for (const stop of stops) {
          const alias = `stop-${first}-${stop.name}`
          const runner = scriptedRunner({ pi: true, candidateBetter: true, ...stop.script })
          scripted.executor = runner.executor
          // When
          const result = await fixture.cycle(alias, ports([true]))
          // Then
          await expectStoppedSameBatch(fixture, alias, runner, result, {
            ...stop,
            notAComparison: STOPPED_SCHEDULED_STAGE_NOT_A_COMPARISON,
          })
        }
      }
    },
    2 * CYCLE_TIMEOUT_MS,
  )

  it.each([
    { event: "signal", endedBy: "cancelled" },
    { event: "grader error", endedBy: "grader_error" },
  ] as const)(
    "starts no verifier in either arm after a $event cut the grading of one",
    async ({ event, endedBy }) => {
      // Given a stop in the second session of a case, so both arms have finished sessions
      const fixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 1 },
      })
      const planned = plannedSessions(fixture, ["same_batch"])
      for (const first of ["baseline", "candidate"] as const) {
        const caseIndex = [1, 2, 3].find((index) => planned[2 * index]?.split(":")[2] === first)
        if (caseIndex === undefined) throw new Error(`no later case starts with ${first}`)
        // The arm that stopped has `caseIndex` finished sessions and is graded before the other.
        for (const cutAt of [1, caseIndex + 1]) {
          const runner = scriptedRunner({
            pi: true,
            candidateBetter: true,
            unavailableAt: 2 * caseIndex + 2,
          })
          const controller = new AbortController()
          let verifiers = 0
          scripted.executor = {
            ...runner.executor,
            execute: async (request, options) => {
              if (request.operation === "verifier") {
                verifiers += 1
                if (verifiers === cutAt) {
                  if (event === "grader error") throw new Error("synthetic grader error")
                  controller.abort("SIGINT")
                }
              }
              return runner.executor.execute(request, options)
            },
          }
          // When
          const alias = `cut-${first}-${endedBy === "cancelled" ? "signal" : "error"}-${cutAt}`
          const result = await fixture.cycle(alias, ports([true]), controller.signal)
          // Then the stop is kept, the verdicts before the cut are kept, and nothing is compared.
          expect(verifiers).toBe(cutAt)
          const { stopped_stage_grades: grades } = result
          expect(grades?.grading_ended_by).toBe(endedBy)
          const stoppedArm = first === "baseline" ? "candidate" : "baseline"
          expect(grades?.rows.map((row) => row.arm)).toEqual(
            Array.from({ length: cutAt - 1 }, () => stoppedArm),
          )
          const key = await loadLocalIntegrityKey(fixture.root, { create: false })
          const view = await localRunView(fixture.root, result, "cycle", { integrityKey: key })
          expect(view).toMatchObject({
            classification: "incomplete",
            quality_exit_code: 2,
            observed_change: "incomplete",
            accounting: { paired: 0, effects: [] },
            stopped_stage: { grades: { comparison: false, grading_ended_by: endedBy } },
          })
          // The same alias starts no session and no verifier again.
          const requests = runner.requests.length
          await expect(fixture.cycle(alias, ports([true]))).resolves.toEqual(result)
          expect(runner.requests).toHaveLength(requests)
          expect(verifiers).toBe(cutAt)
        }
      }
    },
    2 * CYCLE_TIMEOUT_MS,
  )
})

describe("gate decision when the provider changes with time and never with the arm", () => {
  it.each([{ provider: "falls" }, { provider: "rises" }, { provider: "second_session" }] as const)(
    "reads no change with the sealed order when the success rate $provider",
    async ({ provider }) => {
      // Given a scripted provider whose answer depends only on when a session runs, so the two
      // arms are the same harness as far as the result can tell.
      const fixture = await project({ authoringVersion: 5 })
      scripted.executor = scriptedRunner({ provider }).executor
      // When the whole cycle runs: seal, sessions, verifiers, measurement and gate
      const result = await fixture.cycle(`time-${provider}`)
      const key = await loadLocalIntegrityKey(fixture.root, { create: false })
      const view = await localRunView(fixture.root, result, "cycle", { integrityKey: key })
      const heldIn = view.accounting.effects.find((effect) => effect.stage === "held_in")
      // Then with the sealed order every stage has as many passes in one arm as in the other,
      // the estimate is 0 and the gate reads no change.
      expect(view.observed_change).toBe("unchanged")
      expect(heldIn).toMatchObject({ read: "fail", estimate: 0 })
      expect(result.cycle.stage_artifacts.map((artifact) => artifact.stage)).toEqual([
        "same_batch",
        "held_in",
      ])
      for (const artifact of result.cycle.stage_artifacts) {
        if (artifact.status !== "evaluated") throw new Error("expected an evaluated stage")
        const counts = artifact.measurement_receipt.missingness_sensitivity.counts.complete_case
        expect(counts.fail_pass).toBe(counts.pass_fail)
        expect(counts.fail_fail + counts.fail_pass + counts.pass_fail + counts.pass_pass).toBe(4)
      }
    },
    2 * CYCLE_TIMEOUT_MS,
  )
})

describe("Docker cycle with a schedule sealed for other cases", () => {
  it.each([["same_batch", "held_in"], ["held_out"]] as const)(
    "refuses the run before any session when the sealed case order of %s is not the approved one",
    async (...stages) => {
      // Given a plan that is whole and consistent in itself, but whose schedule was calculated
      // for the cases of these stages in another order than the approved evaluation set gives. The
      // held-out stage alone is refused as early as the first one: no session is paid for before.
      const fixture = await project({ authoringVersion: 5 })
      const sealedCases = (stage: (typeof STAGES)[number]) =>
        stages.some((item) => item === stage)
          ? [...fixture.caseIds[stage]].reverse()
          : fixture.caseIds[stage]
      const foreign = await storeLocalDockerCyclePlan(
        fixture.root,
        createLocalDockerCyclePlan(JSON.parse(await readFile(fixture.authoringPath, "utf8")), {
          forSelfImprovementGate: true,
          approvedDraftDigest: fixture.plan.approved_draft,
          proposalDigest: fixture.plan.proposal,
          stageCases: {
            same_batch: sealedCases("same_batch"),
            held_in: sealedCases("held_in"),
            held_out: sealedCases("held_out"),
          },
        }),
        { forSelfImprovementGate: true },
      )
      expect(foreign.content_digest).not.toBe(fixture.plan.content_digest)
      const runner = scriptedRunner()
      scripted.executor = runner.executor
      // When, Then
      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: fixture.root,
          plan: foreign,
          runAlias: "foreign-schedule",
          resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
        }),
      ).rejects.toMatchObject({ code: "ARM_SCHEDULE_CASES_MISMATCH" })
      expect(runner.runnerAttemptIds).toEqual([])
    },
    CYCLE_TIMEOUT_MS,
  )
})

describe("Docker cycle refuses removed fixed-order authoring versions", () => {
  it.each([3, 4] as const)(
    "refuses sealing Docker authoring v%i with VERSION_NOT_READ",
    async (version) => {
      const fixture = await project({ authoringVersion: 5 })
      const raw = JSON.parse(await readFile(fixture.authoringPath, "utf8")) as Record<
        string,
        unknown
      >
      const removedPath = join(fixture.root, `.goppi/removed-docker-v${version}.json`)
      await writeFile(
        removedPath,
        JSON.stringify({
          ...raw,
          schema: `goppi.local_docker_cycle_plan_authoring.v${version}`,
          ...(version === 4 ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
        }),
        { mode: 0o600 },
      )
      const execute = createLocalDockerCommandPort({})
      const refused = await execute({
        schema: "goppi.command_request.v1",
        command: "config",
        args: [
          "docker-plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          `.goppi/removed-docker-v${version}.json`,
        ],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: fixture.root,
          env: {},
          node_version: "24.20.0",
          platform: process.platform,
        },
      })
      expect(refused).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
        },
      })
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "aborts a price-declared Docker Pi stream on out-of-plan model and keeps OpenRouter running (mock executor)",
    async () => {
      const makeStreamingExecutor = (
        switchSession: number,
        costFromProvider: boolean,
      ): Readonly<{
        executor: LocalDockerExecutor
        runnerCalls: () => number
        verifierCalls: () => number
        abortedDuringStream: () => boolean
      }> => {
        let runners = 0
        let verifiers = 0
        let aborted = false
        let processes = 0
        const executor: LocalDockerExecutor = {
          execute: async (request, options) => {
            const validated = validateDockerProcessRequest(request)
            if (!validated.ok) throw new Error(validated.code)
            processes += 1
            const at = (ms: number) =>
              new Date(Date.UTC(2026, 11, 1) + processes * 1_000 + ms).toISOString()
            if (request.operation === "verifier") {
              verifiers += 1
              const stdout = verifierResponse(request, "all")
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
                  observed_started_at: at(0),
                  observed_finished_at: at(500),
                  duration_ms: 500,
                }),
              }
            }
            runners += 1
            const stream = piStream("stop", {
              ...(runners >= switchSession ? { model: "bigger-model" } : {}),
              costFromProvider,
            })
            const encoder = new TextEncoder()
            const emitted: string[] = []
            for (const line of stream.trimEnd().split("\n")) {
              const chunk = `${line}\n`
              emitted.push(chunk)
              options?.onStdoutChunk?.(encoder.encode(chunk), "1000")
              if (options?.signal?.aborted === true) {
                aborted = true
                break
              }
            }
            const stdout = emitted.join("")
            return {
              kind: "observed",
              process: aborted
                ? { kind: "aborted", reason: "caller" }
                : { kind: "completed", exitCode: 0 },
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
                termination_reason: aborted ? "aborted" : "completed",
                exit_code: aborted ? null : 0,
                oom_killed: false,
                output_available: true,
                stdout_digest: DIGEST,
                stderr_digest: DIGEST,
                observed_started_at: at(0),
                observed_finished_at: at(500),
                duration_ms: 500,
              }),
            }
          },
          recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
        }
        return {
          executor,
          runnerCalls: () => runners,
          verifierCalls: () => verifiers,
          abortedDuringStream: () => aborted,
        }
      }

      // 1. Price-declared Docker Pi: aborts immediately on session 1, runs no verifier, persists selected_model.
      const pricedFixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 2 },
      })
      const pricedMock = makeStreamingExecutor(1, false)
      scripted.executor = pricedMock.executor
      const pricedResult = await pricedFixture.cycle("docker-pi-stop")
      expect(pricedMock.abortedDuringStream()).toBe(true)
      expect(pricedMock.runnerCalls()).toBe(1)
      expect(pricedMock.verifierCalls()).toBe(0)
      expect(pricedResult.cycle.status).toBe("stopped")
      expect(cycleRunFailure(pricedResult)).toMatchObject({
        failure_code: "SELECTED_MODEL_CHANGED",
      })
      const pricedKey = await loadLocalIntegrityKey(pricedFixture.root, { create: false })
      const pricedView = await localRunView(pricedFixture.root, pricedResult, "report", {
        integrityKey: pricedKey,
      })
      expect(pricedView.stopped_stage?.cause).toBe("selected_model_changed")
      expect(pricedView.selected_model).toMatchObject({
        backend: "docker",
        status: "other_model",
        cost_can_be_wrong: "yes",
      })
      expect(pricedView.markdown).toContain("`openai_compatible/bigger-model`")

      // 2. OpenRouter Docker Pi: does not abort on model change, completes all sessions, records selected_model.
      const openRouterFixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 2, openRouter: true },
      })
      const openRouterMock = makeStreamingExecutor(1, true)
      scripted.executor = openRouterMock.executor
      const openRouterResult = await openRouterFixture.cycle("docker-pi-openrouter")
      expect(openRouterMock.abortedDuringStream()).toBe(false)
      expect(cycleRunFailure(openRouterResult)).toBeUndefined()
      expect(openRouterMock.runnerCalls()).toBeGreaterThanOrEqual(8)
      const orKey = await loadLocalIntegrityKey(openRouterFixture.root, { create: false })
      const orView = await localRunView(openRouterFixture.root, openRouterResult, "report", {
        integrityKey: orKey,
      })
      expect(orView.selected_model).toMatchObject({
        backend: "docker",
        status: "other_model",
        cost_can_be_wrong: "not_seen",
      })
      expect(orView.markdown).toContain("`openai_compatible/bigger-model`")
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "keeps an interrupted attempt with a redacted plan model as cannot_tell rather than false plan_model",
    async () => {
      const hiddenPlanModel = "token-plan-1"
      const hiddenOtherModel = "token-other-2"
      const turnOneOnlyStream = (model: string) => {
        const message = {
          role: "assistant",
          content: [{ type: "text", text: "partial turn" }],
          api: "openai-completions",
          provider: "openai_compatible",
          model,
          usage: {
            input: 11,
            output: 7,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
            reasoning: 0,
            totalTokens: 18,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
          },
          stopReason: "stop",
          timestamp: 0,
        }
        return `${[
          { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_end", message },
          { type: "turn_end", message, toolResults: [] },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`
      }
      const makeInterruptedExecutor = (model: string): LocalDockerExecutor => {
        let processes = 0
        return {
          execute: async (request, options) => {
            const validated = validateDockerProcessRequest(request)
            if (!validated.ok) throw new Error(validated.code)
            processes += 1
            const at = (ms: number) =>
              new Date(Date.UTC(2026, 11, 1) + processes * 1_000 + ms).toISOString()
            if (request.operation === "verifier") {
              const stdout = verifierResponse(request, "all")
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
                  observed_started_at: at(0),
                  observed_finished_at: at(500),
                  duration_ms: 500,
                }),
              }
            }
            const stdout = turnOneOnlyStream(model)
            options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
            const aborted = options?.signal?.aborted === true
            return {
              kind: "observed",
              process: aborted ? { kind: "aborted", reason: "caller" } : { kind: "timeout" },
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
                termination_reason: aborted ? "aborted" : "timeout",
                exit_code: null,
                oom_killed: false,
                output_available: true,
                stdout_digest: DIGEST,
                stderr_digest: DIGEST,
                observed_started_at: at(0),
                observed_finished_at: at(500),
                duration_ms: 500,
              }),
            }
          },
          recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
        }
      }

      // 1. Redacted plan model completes turn 1, then times out before turn 2 message_start:
      // must NOT store `selected_model` or report false `plan_model` certainty.
      const fixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 2, model: hiddenPlanModel },
      })
      scripted.executor = makeInterruptedExecutor(hiddenPlanModel)
      const result = await fixture.cycle("redacted-plan-timeout")
      expect(cycleRunFailure(result)).toBeUndefined()
      const runnerObs = result.observations.filter((obs) => obs.operation === "runner")
      expect(runnerObs.length).toBeGreaterThan(0)
      expect(runnerObs.every((obs) => obs.selected_model === undefined)).toBe(true)
      const key = await loadLocalIntegrityKey(fixture.root, { create: false })
      const view = await localRunView(fixture.root, result, "report", { integrityKey: key })
      expect(view.selected_model).toMatchObject({
        backend: "docker",
        requested: { provider: "openai_compatible", model: "redacted" },
        status: "cannot_tell",
      })
      expect(view.selected_model?.baseline.unknown_answers).toBeGreaterThan(0)
      expect(view.selected_model?.candidate.unknown_answers).toBeGreaterThan(0)

      // 2. When a different hidden model answered before stopping, selected_model IS preserved and stops the run.
      const switchedFixture = await project({
        authoringVersion: 5,
        pi: { maxConsecutiveTransportFailures: 2, model: hiddenPlanModel },
      })
      scripted.executor = makeInterruptedExecutor(hiddenOtherModel)
      const switchedResult = await switchedFixture.cycle("redacted-plan-switched")
      expect(cycleRunFailure(switchedResult)).toMatchObject({
        failure_code: "SELECTED_MODEL_CHANGED",
      })
      const switchedKey = await loadLocalIntegrityKey(switchedFixture.root, { create: false })
      const switchedView = await localRunView(switchedFixture.root, switchedResult, "report", {
        integrityKey: switchedKey,
      })
      expect(switchedView.selected_model?.status).toBe("other_model")
      expect(JSON.stringify(switchedView.selected_model)).not.toContain(hiddenPlanModel)
      expect(JSON.stringify(switchedView.selected_model)).not.toContain(hiddenOtherModel)
      expect(JSON.stringify(switchedView)).not.toContain(hiddenOtherModel)
    },
    CYCLE_TIMEOUT_MS,
  )
})
