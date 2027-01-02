import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  pairedSessionOrder,
  type ScheduledArm,
  scheduleFirstArms,
} from "../../../src/application/live-execution/arm-schedule.js"
import {
  executeLocalPairedEvaluation,
  type LocalRolloutBudgetLedger,
  type PairedExecutionInput,
  type PairedExecutionResult,
  type UnfinishedArm,
} from "../../../src/application/live-execution/paired-execution.js"
import type { ExternalVerifierOutcome } from "../../../src/binding/types.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
} from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const SPLIT_POLICY = {
  schema: "goppi.split_policy.v1",
  algorithm: "sha256_threshold_v1",
  salt: "arm-order-v1",
  confirm_fraction: 0.5,
} as const
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

/** One runner session as the fake provider sees it. */
type Session = Readonly<{
  /** Position among all runner sessions of the stage, from 0, in the order they really ran. */
  position: number
  arm: ScheduledArm
  caseId: string
  /** The other arm's session of the same case ran before this one. */
  secondOfCase: boolean
}>

/** A provider whose answer depends on when a session runs and never on the arm. */
type ProviderRule = (session: Session) => boolean

type Run = Readonly<{
  result: PairedExecutionResult
  sessions: readonly Session[]
  /** Every process in the order it ran: `runner:<arm>:<case>` or `verifier:<arm>:<case>`. */
  processes: readonly string[]
}>

async function orderFixture(caseCount: number) {
  const root = await mkdtemp(join(tmpdir(), "goppi-arm-order-"))
  roots.add(root)
  // Case IDs are chosen so that exactly `caseCount` of them fall in the explore split, which is
  // the case list of the held_in stage.
  const explore: string[] = []
  const confirm: string[] = []
  for (let index = 1; explore.length < caseCount || confirm.length < 2; index += 1) {
    const caseId = `order-${index}`
    if (assignSplit(caseId, SPLIT_POLICY) === "explore") {
      if (explore.length < caseCount) explore.push(caseId)
    } else if (confirm.length < 2) confirm.push(caseId)
  }
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "arm-order-v1",
      created_at: "2026-12-01T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: SPLIT_POLICY,
      cases: [...explore, ...confirm].map((caseId) => ({
        case_id: caseId,
        family: "arm-order",
        instruction: JSON.stringify({ case_id: caseId }),
        verifier: { verifier_id: "arm-order-verifier-v1", outcome: "binary" as const },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic" as const, reference: `arm-order/${caseId}` },
        verifier_body: JSON.stringify({ expected: caseId }),
      })),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "arm-order-reviewer-v1",
    decided_at: "2026-12-01T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const privateCases = await loadLocalPrivateCases(root, approved, "held_in")
  const caseIds = privateCases.map(({ case_id }) => case_id)
  if (caseIds.length !== caseCount) throw new Error("fixture has another number of held-in cases")
  // Both arms are the same harness version: any difference between them is the order's doing.
  const snapshot = {
    bind: {
      source_leaf_relative: ".goppi/workspaces/arm-order/baseline" as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version: DIGEST,
    manifest: {
      system_prompt: DIGEST,
      tool_descriptions: DIGEST,
      tool_implementations: DIGEST,
      middleware: DIGEST,
      skills: DIGEST,
      subagents: DIGEST,
      memory: DIGEST,
    },
    files: [],
  }
  const attemptId: PairedExecutionInput["identity"]["attemptId"] = (
    arm,
    position,
    caseId,
    operation,
  ) =>
    calculateLengthPrefixedSha256([
      "arm-order-test",
      arm,
      String(position),
      caseId,
      operation,
    ]).slice(7)
  const attempts = new Map<string, Readonly<{ arm: ScheduledArm; caseId: string }>>()
  for (const [position, arm] of (["baseline", "candidate"] as const).entries())
    for (const caseId of caseIds)
      for (const operation of ["runner", "verifier"] as const)
        attempts.set(attemptId(arm, position === 0 ? 0 : 1, caseId, operation), { arm, caseId })

  /** Runs the held-in stage once with a fresh ledger, in the sealed or in the earlier order. */
  async function run(
    rule: ProviderRule,
    options: Readonly<{
      firstArms?: readonly ScheduledArm[]
      maxRunnerAttempts?: number
      ledger?: LocalRolloutBudgetLedger
      /** The runner process cannot start for the session at this position, counted from 0. */
      unavailableAt?: number
      /** The verifier process cannot start for the grading at this position, counted from 0. */
      verifierUnavailableAt?: number
    }> = {},
  ): Promise<Run> {
    const sessions: Session[] = []
    const processes: string[] = []
    const seenCases = new Set<string>()
    const execute: LocalDockerExecutor = {
      execute: async (request: DockerProcessRequest) => {
        const validated = validateDockerProcessRequest(request)
        if (!validated.ok) throw new Error(validated.code)
        const attempt = attempts.get(request.attempt_id)
        if (attempt === undefined) throw new Error("fixture does not know this attempt")
        let stdout: string
        if (request.operation === "conformance") {
          if (sessions.length === options.unavailableAt) {
            processes.push(`unavailable:${attempt.arm}:${attempt.caseId}`)
            return { kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: false }
          }
          const session = {
            position: sessions.length,
            ...attempt,
            secondOfCase: seenCases.has(attempt.caseId),
          }
          seenCases.add(attempt.caseId)
          sessions.push(session)
          processes.push(`runner:${attempt.arm}:${attempt.caseId}`)
          stdout = rule(session) ? "pass" : "fail"
        } else {
          const gradings = processes.filter((name) => name.startsWith("verifier")).length
          if (gradings === options.verifierUnavailableAt) {
            processes.push(`verifier-unavailable:${attempt.arm}:${attempt.caseId}`)
            return { kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: false }
          }
          processes.push(`verifier:${attempt.arm}:${attempt.caseId}`)
          const protocol = JSON.parse(request.stdin.content)
          stdout = JSON.stringify({
            schema: "goppi.verifier_response.v2",
            case_id: protocol.expected.case_id,
            run_id: protocol.expected.run_id,
            variant_id: protocol.expected.variant_id,
            config_hash: protocol.expected.config_hash,
            trace_digest: protocol.expected.trace_digest,
            verifier: protocol.expected.verifier,
            verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
            outcome: { kind: "binary", value: protocol.task.assistant_output === "pass" },
          })
        }
        // Every process gets its own second, so stored start times show the real order.
        const started = new Date(Date.UTC(2026, 11, 1, 2, 0, processes.length)).toISOString()
        const finished = new Date(Date.UTC(2026, 11, 1, 2, 0, processes.length, 500)).toISOString()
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
            observed_started_at: started,
            observed_finished_at: finished,
            duration_ms: 500,
          }),
        }
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
    }
    const input: PairedExecutionInput = {
      projectRoot: root,
      approved,
      privateCases,
      runner: {
        profile: "deterministic_node_conformance",
        image_repo_digest: IMAGE,
        executable: "/usr/local/bin/node",
        network: "none",
        ordinary_environment_names: [],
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
      harnesses: { baseline: snapshot, candidate: snapshot },
      identity: {
        runId: DIGEST,
        logicalStage: "held_in",
        stageInputDigest: DIGEST,
        projectConfigDigest: DIGEST,
        armOrder: ["baseline", "candidate"],
        firstArms: options.firstArms ?? caseIds.map(() => "baseline" as const),
        harnessIdentities: {
          baseline: { harnessVersion: DIGEST, manifest: snapshot.manifest },
          candidate: { harnessVersion: DIGEST, manifest: snapshot.manifest },
        },
        attemptId,
      },
      budget: { maxRunnerAttempts: options.maxRunnerAttempts ?? 1_000, maxCostUsd: 0 },
      budgetLedger: options.ledger ?? freshLedger(),
      execute,
    }
    return { result: await executeLocalPairedEvaluation(input), sessions, processes }
  }
  return { caseIds, run }
}

function freshLedger(): LocalRolloutBudgetLedger {
  return {
    attempts: 0,
    piReportedCostUsd: 0,
    attemptIds: new Set(),
    usageKnownAttemptIds: new Set(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
  }
}

/** Passed cases of each arm, read from the graded result. */
function passes(run: Run): Readonly<Record<ScheduledArm, number>> {
  if (run.result.kind !== "completed") throw new Error("the stage did not complete")
  const count = (arm: ScheduledArm) =>
    run.result.kind === "completed"
      ? run.result.arms[arm].outcomes.filter(
          ({ outcome }) => outcome.kind === "binary" && outcome.value,
        ).length
      : 0
  return { baseline: count("baseline"), candidate: count("candidate") }
}

/** Candidate passes minus baseline passes: the numerator of the mean difference of the pairs. */
function difference(run: Run): number {
  const counted = passes(run)
  return counted.candidate - counted.baseline
}

function sessionNames(sessions: readonly Session[]): readonly string[] {
  return sessions.map(({ arm, caseId }) => `${arm}:${caseId}`)
}

const SEED = calculateLengthPrefixedSha256(["arm-order-test-seed"])

describe("paired execution in the sealed per-case order", () => {
  it("runs the two sessions of each case together, first arm first, and grades after all sessions", async () => {
    // Given
    const fixture = await orderFixture(6)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    // When
    const run = await fixture.run(() => true, { firstArms })
    // Then
    const planned = pairedSessionOrder(fixture.caseIds, firstArms).map(
      ({ arm, caseId }) => `${arm}:${caseId}`,
    )
    expect(sessionNames(run.sessions)).toEqual(planned)
    expect(new Set(firstArms)).toEqual(new Set(["baseline", "candidate"]))
    expect(run.processes).toEqual([
      ...planned.map((name) => `runner:${name}`),
      ...fixture.caseIds.map((caseId) => `verifier:baseline:${caseId}`),
      ...fixture.caseIds.map((caseId) => `verifier:candidate:${caseId}`),
    ])
    expect(passes(run)).toEqual({ baseline: 6, candidate: 6 })
  })

  it("gives no arm an advantage when the provider's success rate falls or rises during the run", async () => {
    // Given two identical versions and a provider that fails every session from position `c` on
    // (falling), or every session before it (rising). Whatever the schedule, the two sessions of
    // a case are neighbours, so a change between two cases hits both arms alike and a change
    // inside a case hits one arm by one case. Summed over every `c`, the difference is the number
    // of cases that start with candidate minus the number that start with baseline: zero because
    // the schedule is half and half, not because of the seed.
    const cases = 8
    const fixture = await orderFixture(cases)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    for (const direction of ["falling", "rising"] as const) {
      let scheduledSum = 0
      for (let change = 0; change <= 2 * cases; change += 1) {
        const rule: ProviderRule = ({ position }) =>
          direction === "falling" ? position < change : position >= change
        // When
        const scheduled = difference(await fixture.run(rule, { firstArms }))
        // Then
        expect(Math.abs(scheduled)).toBeLessThanOrEqual(1)
        if (change % 2 === 0) expect(scheduled).toBe(0)
        scheduledSum += scheduled
      }
      expect(scheduledSum).toBe(0)
    }
  })

  it("gives no arm an advantage when the second session of a case always succeeds", async () => {
    // Given identical versions and a provider that passes exactly the second session of a case.
    const fixture = await orderFixture(8)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    const rule: ProviderRule = ({ secondOfCase }) => secondOfCase
    // When
    const scheduled = await fixture.run(rule, { firstArms })
    // Then each arm passes exactly the cases it runs second: half of them.
    expect(passes(scheduled)).toEqual({ baseline: 4, candidate: 4 })
    expect(difference(scheduled)).toBe(0)
  })

  it("holds for every balanced order, so the result does not rest on one seed", async () => {
    const fixture = await orderFixture(4)
    for (const baselineFirst of [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [2, 3],
    ]) {
      const firstArms = fixture.caseIds.map((_, index) =>
        baselineFirst.includes(index) ? ("baseline" as const) : ("candidate" as const),
      )
      expect(difference(await fixture.run(({ secondOfCase }) => secondOfCase, { firstArms }))).toBe(
        0,
      )
      let sum = 0
      for (let change = 0; change <= 8; change += 1)
        sum += difference(await fixture.run(({ position }) => position < change, { firstArms }))
      expect(sum).toBe(0)
    }
  })

  it("bounds the advantage to one case for an odd number of cases and cancels it over two repeats", async () => {
    // Given seven cases: one arm starts one case more, and the next repeat gives it to the other.
    const fixture = await orderFixture(7)
    const repeats = [0, 1].map((repeat) =>
      scheduleFirstArms(SEED, "held_in", repeat, fixture.caseIds),
    )
    const rule: ProviderRule = ({ secondOfCase }) => secondOfCase
    // When
    const differences = []
    for (const firstArms of repeats)
      differences.push(difference(await fixture.run(rule, { firstArms })))
    // Then
    expect(differences.map(Math.abs)).toEqual([1, 1])
    expect(differences.reduce((sum, value) => sum + value, 0)).toBe(0)
  })

  it("runs a stage of one case and a stage of two cases", async () => {
    const one = await orderFixture(1)
    for (const first of ["baseline", "candidate"] as const) {
      const run = await one.run(() => true, { firstArms: [first] })
      const second = first === "baseline" ? "candidate" : "baseline"
      expect(sessionNames(run.sessions)).toEqual([
        `${first}:${one.caseIds[0]}`,
        `${second}:${one.caseIds[0]}`,
      ])
      expect(passes(run)).toEqual({ baseline: 1, candidate: 1 })
    }
    const two = await orderFixture(2)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, two.caseIds)
    expect(new Set(firstArms).size).toBe(2)
    expect(difference(await two.run(({ secondOfCase }) => secondOfCase, { firstArms }))).toBe(0)
  })

  it("refuses first arms that do not cover the cases of the stage", async () => {
    const fixture = await orderFixture(4)
    await expect(
      fixture.run(() => true, { firstArms: ["baseline", "candidate"] }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
  })

  it("stops at the sealed position before a session and grades only the finished sessions", async () => {
    // Given a budget that ends before a case, inside a case after its first session, and before
    // the last session.
    const fixture = await orderFixture(4)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    const planned = pairedSessionOrder(fixture.caseIds, firstArms)
    for (const admitted of [0, 1, 2, 3, 4, 7]) {
      // When
      const run = await fixture.run(() => true, { firstArms, maxRunnerAttempts: admitted })
      // Then: the arm whose session was refused stopped, and the other arm ended with it.
      const refused = planned[admitted]
      if (refused === undefined) throw new Error("the budget admits every session")
      await expectStoppedStage(run, {
        planned,
        finished: admitted,
        reason: "budget",
        cause: "rollout_budget",
        stoppedArm: refused.arm,
      })
    }
  })

  it("stops inside the first and inside the second session of a case, for both first arms", async () => {
    // Given a runner process that cannot start for one session. Position 2k is the first session
    // of case k and position 2k + 1 its second session; the four cases have both first arms.
    const fixture = await orderFixture(4)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    expect(new Set(firstArms)).toEqual(new Set(["baseline", "candidate"]))
    const planned = pairedSessionOrder(fixture.caseIds, firstArms)
    for (const [position, lost] of planned.entries()) {
      // When: the provider passes the candidate only, so the grades look like an improvement.
      const run = await fixture.run(({ arm }) => arm === "candidate", {
        firstArms,
        unavailableAt: position,
      })
      // Then
      const outcomes = await expectStoppedStage(run, {
        planned,
        finished: position,
        reason: "partial",
        cause: "runner_unavailable",
        stoppedArm: lost.arm,
        unavailable: lost,
      })
      expect(outcomes.map((item) => [item.variant_id, item.outcome])).toEqual(
        outcomes.map((item) => [
          item.variant_id,
          { kind: "binary", value: item.variant_id === "candidate" },
        ]),
      )
    }
  })

  it("stops while grading: the other arm starts no verifier, or is already complete", async () => {
    // Given every session of both arms finished, in the sealed order
    const fixture = await orderFixture(4)
    const firstArms = scheduleFirstArms(SEED, "held_in", 0, fixture.caseIds)
    const sessions = pairedSessionOrder(fixture.caseIds, firstArms).map(
      ({ arm, caseId }) => `runner:${arm}:${caseId}`,
    )
    const [first, second, third] = fixture.caseIds

    // When the verifier is lost at the second grading of the baseline arm
    const early = await fixture.run(() => true, { firstArms, verifierUnavailableAt: 1 })
    // Then the baseline arm stopped with one grade, and the candidate arm, which had every
    // session finished, ended with it and started no verifier.
    expect(early.result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      cause: "verifier_unavailable",
      completedArms: {},
      stoppedArm: { arm: "baseline" },
      interruptedArm: { arm: "candidate", partialOutcomes: [] },
    })
    if (early.result.kind !== "stopped") throw new Error("expected a stopped stage")
    expect(early.result.stoppedArm.partialOutcomes.map((item) => item.case_id)).toEqual([first])
    expect(early.processes).toEqual([
      ...sessions,
      `verifier:baseline:${first}`,
      `verifier-unavailable:baseline:${second}`,
    ])
    // Neither arm offers a later grading: the verifier that could not start is not started again
    // for the finished sessions of the candidate arm.
    expect(early.result.stoppedArm.gradeFinished).toBeUndefined()
    expect(early.result.interruptedArm?.gradeFinished).toBeUndefined()

    // When the verifier is lost at the third grading of the candidate arm
    const late = await fixture.run(() => true, { firstArms, verifierUnavailableAt: 6 })
    // Then the baseline arm is complete and only the candidate arm is unfinished.
    if (late.result.kind !== "stopped") throw new Error("expected a stopped stage")
    expect(late.result).toMatchObject({
      reason: "partial",
      cause: "verifier_unavailable",
      stoppedArm: { arm: "candidate" },
    })
    expect("interruptedArm" in late.result).toBe(false)
    expect(late.result.completedArms.baseline?.outcomes.map((item) => item.case_id)).toEqual(
      fixture.caseIds,
    )
    expect(late.result.stoppedArm.partialOutcomes.map((item) => item.case_id)).toEqual([
      first,
      second,
    ])
    expect(late.processes).toEqual([
      ...sessions,
      ...fixture.caseIds.map((caseId) => `verifier:baseline:${caseId}`),
      `verifier:candidate:${first}`,
      `verifier:candidate:${second}`,
      `verifier-unavailable:candidate:${third}`,
    ])
  })
})

/**
 * A stage that stopped with a sealed schedule after `finished` sessions: both arms are
 * unfinished, every finished session is graded once, and grading starts no session.
 */
async function expectStoppedStage(
  run: Run,
  expected: Readonly<{
    planned: readonly Readonly<{ arm: ScheduledArm; caseId: string }>[]
    finished: number
    reason: "budget" | "partial"
    cause: string
    stoppedArm: ScheduledArm
    unavailable?: Readonly<{ arm: ScheduledArm; caseId: string }>
  }>,
): Promise<readonly ExternalVerifierOutcome[]> {
  const { result } = run
  if (result.kind !== "stopped") throw new Error("expected a stopped stage")
  const finished = expected.planned.slice(0, expected.finished)
  const interrupted = expected.stoppedArm === "baseline" ? "candidate" : "baseline"
  expect(result).toMatchObject({
    reason: expected.reason,
    cause: expected.cause,
    completedArms: {},
    stoppedArm: { arm: expected.stoppedArm },
    interruptedArm: { arm: interrupted },
  })
  const casesOf = (arm: ScheduledArm) =>
    finished.filter((session) => session.arm === arm).map((session) => session.caseId)
  // The stop comes back before any verifier ran, so the caller can store it first.
  expect(run.processes.filter((name) => name.startsWith("verifier"))).toEqual([])
  expect(result.stoppedArm.partialOutcomes).toEqual([])
  expect(result.interruptedArm?.partialOutcomes).toEqual([])
  const stoppedOutcomes = await gradedOutcomes(result.stoppedArm)
  const interruptedOutcomes = await gradedOutcomes(result.interruptedArm)
  expect(stoppedOutcomes.map((item) => item.case_id)).toEqual(casesOf(expected.stoppedArm))
  expect(interruptedOutcomes.map((item) => item.case_id)).toEqual(casesOf(interrupted))
  // The sessions ran in the sealed order, then nothing but verifiers: grading starts no session.
  const sessions = [
    ...finished.map(({ arm, caseId }) => `runner:${arm}:${caseId}`),
    ...(expected.unavailable === undefined
      ? []
      : [`unavailable:${expected.unavailable.arm}:${expected.unavailable.caseId}`]),
  ]
  expect(run.processes.slice(0, sessions.length)).toEqual(sessions)
  const grading = run.processes.slice(sessions.length)
  // Every finished session is graded once, the arm that stopped first.
  expect(grading).toEqual([
    ...casesOf(expected.stoppedArm).map((caseId) => `verifier:${expected.stoppedArm}:${caseId}`),
    ...casesOf(interrupted).map((caseId) => `verifier:${interrupted}:${caseId}`),
  ])
  return [...stoppedOutcomes, ...interruptedOutcomes]
}

/** The outcomes of an unfinished arm after the grading that the caller starts once. */
async function gradedOutcomes(
  arm: UnfinishedArm | undefined,
): Promise<readonly ExternalVerifierOutcome[]> {
  return (await arm?.gradeFinished?.())?.outcomes ?? arm?.partialOutcomes ?? []
}
