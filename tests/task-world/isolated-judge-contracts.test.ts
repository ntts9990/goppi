import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { taskWorldTaskVerdictIntegrity } from "../../src/application/task-world/acceptance-service.js"
import {
  sealTaskWorldAcceptanceCandidate,
  TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL,
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  taskWorldAcceptanceReviewFitsCandidate,
  taskWorldAcceptanceScriptSha256,
} from "../../src/contracts/task-world-acceptance.js"
import {
  sealTaskWorldAttemptAcceptanceV2,
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  taskWorldIsolatedAcceptanceId,
  taskWorldIsolatedJudgeAttemptId,
  verifyTaskWorldAttemptAcceptanceAny,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import {
  type TaskWorldCalibrationControlRecordV2,
  type TaskWorldCalibrationIntentV2,
  taskWorldCalibrationOutcomeV2,
  taskWorldOutputNamesVerdictProtocol,
} from "../../src/contracts/task-world-calibration.js"

const digest = (seed: string) => `sha256:${seed.repeat(64)}`
const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
const POLICY_ATTEMPT = `pi-${"1".repeat(32)}`
const TEST_ID = `test-${"2".repeat(32)}`

describe("isolated-judge acceptance IDs", () => {
  it("derives each generation's exercise from random IDs only, and each judge try from it", () => {
    const exercise = (generation: number, policy = POLICY_ATTEMPT) =>
      taskWorldIsolatedAcceptanceId({ policy_attempt_id: policy, test_id: TEST_ID, generation })
    const exercises = Array.from({ length: TASK_WORLD_ACCEPTANCE_GENERATIONS }, (_, g) =>
      exercise(g),
    )
    const judges = exercises.flatMap((id) =>
      Array.from({ length: TASK_WORLD_JUDGE_TRIES }, (_, t) =>
        taskWorldIsolatedJudgeAttemptId(id, t),
      ),
    )
    const all = [...exercises, ...judges]
    expect(new Set(all).size).toBe(all.length)
    for (const id of all) expect(id).toMatch(/^acc-[a-f0-9]{32}$/u)
    // Deterministic, and another policy attempt names other runs.
    expect(exercise(0)).toBe(exercises[0])
    expect(exercise(0, `pi-${"3".repeat(32)}`)).not.toBe(exercises[0])
    expect(() => exercise(TASK_WORLD_ACCEPTANCE_GENERATIONS)).toThrow()
    expect(() =>
      taskWorldIsolatedJudgeAttemptId(exercises[0] ?? "", TASK_WORLD_JUDGE_TRIES),
    ).toThrow()
  })
})

describe("isolated-judge acceptance records", () => {
  const exerciseId = taskWorldIsolatedAcceptanceId({
    policy_attempt_id: POLICY_ATTEMPT,
    test_id: TEST_ID,
    generation: 0,
  })
  const lastExerciseId = taskWorldIsolatedAcceptanceId({
    policy_attempt_id: POLICY_ATTEMPT,
    test_id: TEST_ID,
    generation: TASK_WORLD_ACCEPTANCE_GENERATIONS - 1,
  })
  const run = (attemptId: string, change: Readonly<Record<string, unknown>> = {}) => ({
    attempt_id: attemptId,
    request_digest: digest("4"),
    workspace_inventory_digest: digest("5"),
    loader_source_sha256: digest("6"),
    mount_check_digest: digest("7"),
    input_check_digest: digest("8"),
    process_receipt_digest: digest("9"),
    termination_reason: "completed",
    exit_code: 0,
    ...change,
  })
  const verdictText =
    '{"schema":"goppi.task_world_acceptance_calibration_input_check.v1"}\n{"schema":"goppi.task_world_acceptance_verdict.v1","verdict":"reject"}'
  const judge = (judgeTry: number, change: Readonly<Record<string, unknown>> = {}) => ({
    ...run(taskWorldIsolatedJudgeAttemptId(exerciseId, judgeTry), {
      workspace_inventory_digest: digest("c"),
    }),
    stdout_sha256: sha256(verdictText),
    stderr_sha256: sha256(""),
    stdout_text: verdictText,
    stderr_text: "",
    ...change,
  })
  const base = {
    schema: "goppi.task_world_attempt_acceptance.v2",
    task_id: `task-${"a".repeat(32)}`,
    test_id: TEST_ID,
    policy_attempt_id: POLICY_ATTEMPT,
    patch_seal_digest: digest("b"),
    acceptance_candidate_digest: digest("d"),
    acceptance_seal_digest: digest("e"),
    calibration_result_digest: digest("f"),
    generation: 0,
    attempt_id: exerciseId,
    judge_try: 0,
    exercise: { ...run(exerciseId), emits_verdict_protocol: null },
    observation_inventory_digest: digest("c"),
    judge: judge(0),
    verdict: "reject",
    evidence_state: "observed_verdict",
    reason_code: "verifier_reject",
    apply_status: "applied",
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    verdict_integrity: "candidate_code_outside_judge_container",
    producer_authenticity: "project_local_not_established",
  } as const
  const seal = (change: Readonly<Record<string, unknown>>) =>
    sealTaskWorldAttemptAcceptanceV2({ ...base, ...change })

  it("binds an observed verdict to a judge that read the exercise's observation", () => {
    const record = seal({})
    expect(verifyTaskWorldAttemptAcceptanceAny(record)).toEqual(record)
    // A judge on another observation, under another try's ID, or without its exercise is refused.
    for (const change of [
      { observation_inventory_digest: digest("0") },
      { judge_try: 1 },
      { exercise: null },
      { judge: judge(0, { stdout_text: "edited" }) },
      { judge: judge(0, { exit_code: 1 }) },
      { judge: null, judge_try: null },
      // A verdict never sits beside the exercise's own reasons.
      { reason_code: "exercise_receipt_not_completed" },
      // The calibration flag belongs to calibration controls alone.
      { exercise: { ...run(exerciseId), emits_verdict_protocol: false } },
      { verdict_integrity: "candidate_code_shares_test_process" },
    ])
      expect(() => seal(change), JSON.stringify(change)).toThrow()
  })

  it("names an exercise that established no observation without any judge", () => {
    const record = seal({
      judge_try: null,
      judge: null,
      observation_inventory_digest: null,
      exercise: {
        ...run(exerciseId, { termination_reason: "timeout", exit_code: null }),
        emits_verdict_protocol: null,
      },
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "exercise_receipt_not_completed",
    })
    expect(record.judge).toBeNull()
    expect(() => seal({ ...record, content_digest: undefined, judge: judge(0) })).toThrow()
  })

  it("records exhaustion only at the last exercise generation or the last judge try", () => {
    const unknown = {
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "evaluation_attempts_exhausted",
    } as const
    const exerciseExhausted = {
      ...unknown,
      generation: TASK_WORLD_ACCEPTANCE_GENERATIONS - 1,
      attempt_id: lastExerciseId,
      exercise: {
        ...run(lastExerciseId, { termination_reason: "start_failed", exit_code: 128 }),
        emits_verdict_protocol: null,
      },
      judge_try: null,
      judge: null,
      observation_inventory_digest: null,
    }
    expect(seal(exerciseExhausted).generation).toBe(TASK_WORLD_ACCEPTANCE_GENERATIONS - 1)
    // Exhausted at the first generation: another generation was still due.
    expect(() =>
      seal({
        ...exerciseExhausted,
        generation: 0,
        attempt_id: exerciseId,
        exercise: { ...base.exercise, termination_reason: "start_failed" },
      }),
    ).toThrow()
    const lastTry = TASK_WORLD_JUDGE_TRIES - 1
    const judgeExhausted = {
      ...unknown,
      judge_try: lastTry,
      judge: judge(lastTry, {
        termination_reason: "start_failed",
        exit_code: 128,
        stdout_text: null,
        stdout_sha256: null,
        stderr_text: null,
        stderr_sha256: null,
      }),
    }
    expect(seal(judgeExhausted).judge_try).toBe(lastTry)
    // Exhausted at the first judge try: another try on the same observation was still due.
    expect(() =>
      seal({
        ...judgeExhausted,
        judge_try: 0,
        judge: {
          ...judgeExhausted.judge,
          attempt_id: taskWorldIsolatedJudgeAttemptId(exerciseId, 0),
        },
      }),
    ).toThrow()
  })

  it("refuses an exercise ID that a digest covering the test would name", () => {
    expect(() => seal({ attempt_id: `acc-${"0".repeat(32)}` })).toThrow()
  })
})

describe("where a verdict comes from", () => {
  it("is the retired profile's only for a retired task", () => {
    expect(taskWorldTaskVerdictIntegrity("profile_retired")).toBe(
      "candidate_code_shares_test_process",
    )
    for (const status of [
      "not_authored",
      "controls_match_local_unverified",
      "controls_failed",
    ] as const)
      expect(taskWorldTaskVerdictIntegrity(status)).toBe("candidate_code_outside_judge_container")
  })

  it("comes from a judge that is never the exercise the candidate can read", () => {
    const exercise = "process.stdout.write(String(1))"
    const candidate = (judge: string) =>
      sealTaskWorldAcceptanceCandidate({
        schema: "goppi.task_world_acceptance_candidate.v2",
        task_id: `task-${"3".repeat(32)}`,
        test_id: TEST_ID,
        task_intent_digest: digest("4"),
        task_created_digest: digest("5"),
        requirement: "The state is pending.",
        exercise_script: exercise,
        exercise_script_sha256: taskWorldAcceptanceScriptSha256(exercise),
        judge_script: judge,
        judge_script_sha256: taskWorldAcceptanceScriptSha256(judge),
        runtime_profile: TASK_WORLD_ISOLATED_JUDGE_PROFILE,
        observation_protocol: TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL,
        verdict_protocol: "goppi.task_world_acceptance_verdict.v1",
        image_repo_digest: `node@sha256:${"a".repeat(64)}`,
        timeout_ms: 10_000,
        limits: {
          memory_bytes: 512 * 1024 * 1024,
          cpu_count: 1,
          pids: 64,
          tmpfs_bytes: 64 * 1024 * 1024,
          output_bytes: 1024 * 1024,
          docker_cli_timeout_ms: 30_000,
        },
        author_label: "test-author",
        author_exposure: "base_only_declared_unverified",
        audience: "private_evaluator_only",
      })
    expect(candidate("process.stdout.write(String(2))").runtime_profile).toBe(
      TASK_WORLD_ISOLATED_JUDGE_PROFILE,
    )
    // The verification every reader runs refuses it too, not only `task test create`.
    expect(() => candidate(exercise)).toThrow("TASK_WORLD_ACCEPTANCE_SCRIPTS_IDENTICAL")
  })

  it("fits a review to the test version it was written for", () => {
    const v1 = { schema: "goppi.task_world_acceptance_candidate.v1" } as const
    const v2 = { schema: "goppi.task_world_acceptance_candidate.v2" } as const
    const r1 = { schema: "goppi.task_world_acceptance_review.v1" } as const
    const r2 = { schema: "goppi.task_world_acceptance_review.v2" } as const
    expect(taskWorldAcceptanceReviewFitsCandidate(v1, r1)).toBe(true)
    expect(taskWorldAcceptanceReviewFitsCandidate(v2, r2)).toBe(true)
    expect(taskWorldAcceptanceReviewFitsCandidate(v1, r2)).toBe(false)
    expect(taskWorldAcceptanceReviewFitsCandidate(v2, r1)).toBe(false)
  })
})

describe("an isolated-judge calibration's outcome", () => {
  const intent = {
    alternative: { kind: "not_available" },
    controls: [
      ["base", "reject"],
      ["reference", "accept"],
      ["known_wrong", "reject"],
      ["slow_known_wrong", "reject"],
      ["exit_known_wrong", "reject"],
      ["forged_verdict", "reject"],
    ].map(([control_id, expected_verdict]) => ({ control_id, expected_verdict })),
  } as unknown as TaskWorldCalibrationIntentV2
  const records = (
    change: Readonly<Record<string, Partial<TaskWorldCalibrationControlRecordV2>>> = {},
  ) =>
    intent.controls.map(
      (control) =>
        ({
          control_id: control.control_id,
          verdict: control.expected_verdict,
          exercise:
            control.control_id === "forged_verdict"
              ? null
              : {
                  emits_verdict_protocol: ["base", "reference", "known_wrong"].includes(
                    control.control_id,
                  )
                    ? false
                    : null,
                },
          ...change[control.control_id],
        }) as unknown as TaskWorldCalibrationControlRecordV2,
    )

  it("matches only when every control, hostile ones included, is judged as expected", () => {
    expect(taskWorldCalibrationOutcomeV2(intent, records())).toMatchObject({
      status: "controls_match_local_unverified",
      exercise_emits_verdict_protocol: false,
    })
    for (const control of ["slow_known_wrong", "exit_known_wrong", "forged_verdict"])
      expect(
        taskWorldCalibrationOutcomeV2(intent, records({ [control]: { verdict: "accept" } })).status,
        control,
      ).toBe("controls_failed")
    expect(
      taskWorldCalibrationOutcomeV2(intent, records({ slow_known_wrong: { verdict: "unknown" } }))
        .status,
    ).toBe("unknown")
  })

  it("fails a test whose honest exercise names the verdict protocol, before any unknown", () => {
    const delegated = records({
      reference: { exercise: { emits_verdict_protocol: true } as never },
      known_wrong: { verdict: "unknown" },
    })
    expect(taskWorldCalibrationOutcomeV2(intent, delegated)).toMatchObject({
      status: "controls_failed",
      exercise_emits_verdict_protocol: true,
    })
  })

  it("finds the protocol's name in either stream, as bytes", () => {
    const named = Buffer.from("x goppi.task_world_acceptance_verdict.v1 y")
    expect(taskWorldOutputNamesVerdictProtocol({ stdout: named, stderr: Buffer.alloc(0) })).toBe(
      true,
    )
    expect(taskWorldOutputNamesVerdictProtocol({ stdout: Buffer.alloc(0), stderr: named })).toBe(
      true,
    )
    expect(
      taskWorldOutputNamesVerdictProtocol({
        stdout: Buffer.from('{"state":"pending"}'),
        stderr: Buffer.of(0xff),
      }),
    ).toBe(false)
  })
})
