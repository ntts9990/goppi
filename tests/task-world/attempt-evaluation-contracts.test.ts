import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import {
  classifyTaskWorldAttemptEvaluation,
  type TaskWorldAcceptanceGeneration,
  type TaskWorldExecutionAttemptState,
  type TaskWorldPiAttemptState,
  taskWorldAttemptEvaluationNextAction,
  taskWorldPatchIneligibility,
} from "../../src/application/task-world/execution-attempt.js"
import {
  sealTaskWorldAttemptAcceptance,
  sealTaskWorldEvaluationNotRun,
  sealTaskWorldPatchRefusal,
  sealTaskWorldPatchSeal,
  type TaskWorldAttemptAcceptance,
  type TaskWorldFixturePatchSeal,
  type TaskWorldPatchSeal,
  taskWorldAttemptAcceptanceId,
  taskWorldIsolatedAcceptanceId,
  verifyTaskWorldAttemptEvaluationResult,
  verifyTaskWorldEvaluationNotRun,
  verifyTaskWorldPatchSealOutcome,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { verifyTaskWorldPiAttemptResult } from "../../src/contracts/task-world-execution.js"
import {
  sealTaskWorldTaskView,
  TaskWorldAcceptanceRunSchema,
  TaskWorldExecutionGateSchema,
  TaskWorldPatchReceiptSchema,
  taskWorldAttemptEvaluationConsistent,
} from "../../src/contracts/task-world-task.js"
import type { TaskWorldPiAttemptObservation } from "../../src/runtime/docker-store.js"

const digest = (character: string) => `sha256:${character.repeat(64)}`
const sha256 = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const POLICY_ATTEMPT = `pi-${"a".repeat(32)}`

describe("patch seal contract", () => {
  it("keeps the acceptance attempt ID bound to the v4 runtime profile bytes", () => {
    expect(
      taskWorldAttemptAcceptanceId({
        policy_attempt_id: POLICY_ATTEMPT,
        patch_seal_digest: digest("b"),
        acceptance_candidate_digest: digest("c"),
        generation: 0,
      }),
    ).toBe("acc-66208a7c007edb004057f1a8c5f6283b")
  })

  it("binds the exact after bytes and refuses inconsistent or oversized changes", () => {
    const seal = sealTaskWorldPatchSeal(sealInput([modify("src/state.js", "pending\n")]))
    expect(seal.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    const rejected = (changes: unknown[]) => () => sealTaskWorldPatchSeal(sealInput(changes))
    const added = add("src/new.js", "new\n")
    expect(rejected([added, add("src/a.js", "a\n")])).toThrow(
      "TASK_WORLD_PATCH_SEAL_CHANGES_INVALID",
    )
    expect(rejected([{ ...added, before: added.after }])).toThrow(
      "TASK_WORLD_PATCH_SEAL_CHANGES_INVALID",
    )
    expect(
      rejected([{ ...remove("src/state.js"), after_base64: Buffer.from("x").toString("base64") }]),
    ).toThrow("TASK_WORLD_PATCH_SEAL_CHANGES_INVALID")
    expect(rejected([{ ...added, after_base64: `${added.after_base64}\n` }])).toThrow(
      "TASK_WORLD_PATCH_SEAL_CHANGES_INVALID",
    )
    expect(rejected([{ ...added, after: { ...added.after, size_bytes: 5 } }])).toThrow(
      "TASK_WORLD_PATCH_SEAL_CHANGES_INVALID",
    )
    const same = modify("src/state.js", "x\n")
    expect(rejected([{ ...same, before: same.after }])).toThrow(
      "TASK_WORLD_PATCH_SEAL_CHANGES_INVALID",
    )
    const large = "x".repeat(6 * 1024 * 1024)
    expect(
      rejected([add("src/a.js", large), add("src/b.js", large), add("src/c.js", large)]),
    ).toThrow("TASK_WORLD_PATCH_SEAL_TOO_LARGE")
    expect(rejected([add("src/a.js", large), add("src/b.js", large)])).not.toThrow()
    expect(() =>
      sealTaskWorldPatchSeal({ ...sealInput([]), termination_reason: "timeout" }),
    ).toThrow()
  })
})

describe("patch refusal record contract", () => {
  it("is a distinct sealing outcome with its own digest and only the recorded reasons", () => {
    const refusal = sealTaskWorldPatchRefusal(refusalInput("attempt_copy_changed"))
    expect(verifyTaskWorldPatchSealOutcome(refusal)).toEqual(refusal)
    const seal = sealTaskWorldPatchSeal(sealInput([]))
    expect(verifyTaskWorldPatchSealOutcome(seal)).toEqual(seal)
    expect(() => sealTaskWorldPatchRefusal(refusalInput("task_workspace_changed"))).toThrow()
    expect(() =>
      sealTaskWorldPatchRefusal({ ...refusalInput("controls_changed"), changes: [] }),
    ).toThrow()
    expect(() =>
      verifyTaskWorldPatchSealOutcome({ ...refusal, reason: "unexpected_git_entry" }),
    ).toThrow("TASK_WORLD_ATTEMPT_EVALUATION_DIGEST_INVALID")
  })
})

describe("attempt acceptance record contract", () => {
  it("admits an accept only as an observed verdict with its run evidence", () => {
    const record = sealTaskWorldAttemptAcceptance(acceptanceInput({}))
    expect(record).toMatchObject({
      verdict: "accept",
      verdict_integrity: "candidate_code_shares_test_process",
      merge_authority: "none",
    })
    for (const change of [
      { evidence_state: "operational_unknown" },
      { input_check_digest: null },
      { exit_code: 1 },
      { stdout_text: null, stdout_sha256: null },
      { reason_code: "apply_no_files" },
      { attempt_id: `acc-${"f".repeat(32)}` },
      // The generation is bound into the derived ID.
      { generation: 1, attempt_id: acceptanceCommon(0).attempt_id },
      { apply_status: "apply_failed" },
      // Each evidence state names only the verdict and reason the shared rules give it.
      { reason_code: "verifier_reject" },
      { reason_code: "stdout_digest_mismatch" },
      { verdict: "reject" },
      { verdict: "unknown", evidence_state: "operational_unknown", reason_code: "verifier_accept" },
      {
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "verifier_output_invalid",
      },
      { verdict: "unknown", evidence_state: "observed_unknown", reason_code: "verifier_reject" },
      { verdict: "unknown", evidence_state: "invalid_output", reason_code: "verifier_unknown" },
      {
        verdict: "unknown",
        evidence_state: "recorded_without_output",
        reason_code: "docker_unavailable",
      },
      {
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "evaluation_attempts_exhausted",
      },
    ])
      expect(() => sealTaskWorldAttemptAcceptance(acceptanceInput(change))).toThrow(
        "TASK_WORLD_ATTEMPT_ACCEPTANCE_INVALID",
      )
    for (const change of [
      {
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "verifier_process_nonzero",
      },
      {
        verdict: "unknown",
        evidence_state: "invalid_output",
        reason_code: "verifier_output_invalid",
      },
      {
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "evaluation_attempts_exhausted",
        generation: 2,
      },
    ])
      expect(sealTaskWorldAttemptAcceptance(acceptanceInput(change))).toMatchObject(change)
    const failed = sealTaskWorldAttemptAcceptance(applyFailedInput({}))
    expect(failed).toMatchObject({ apply_status: "apply_failed", evidence_state: "not_run" })
    for (const change of [
      { request_digest: digest("1") },
      { reason_code: "verifier_reject" },
      { evidence_state: "operational_unknown" },
    ])
      expect(() => sealTaskWorldAttemptAcceptance(applyFailedInput(change))).toThrow()
  })
})

describe("evaluation not-run record contract", () => {
  it("names its generation's own exercise attempt and only an executor's refusal", () => {
    const seal = sealTaskWorldPatchSeal(sealInput([]))
    const testId = `test-${"b".repeat(32)}`
    const attempt = (generation: number) =>
      taskWorldIsolatedAcceptanceId({
        policy_attempt_id: POLICY_ATTEMPT,
        test_id: testId,
        generation,
      })
    const input = {
      schema: "goppi.task_world_evaluation_not_run.v1",
      task_id: `task-${"a".repeat(32)}`,
      test_id: testId,
      policy_attempt_id: POLICY_ATTEMPT,
      patch_seal_digest: seal.content_digest,
      acceptance_candidate_digest: digest("c"),
      generation: 0,
      attempt_id: attempt(0),
      reason_code: "docker_unavailable",
    } as const
    const record = sealTaskWorldEvaluationNotRun(input)
    expect(verifyTaskWorldEvaluationNotRun(record)).toEqual(record)
    // Every executor refusal before a reservation is named, retryable or not.
    for (const reason of ["image_identity_mismatch", "test_source_invalid", "aborted"] as const)
      expect(sealTaskWorldEvaluationNotRun({ ...input, reason_code: reason }).reason_code).toBe(
        reason,
      )
    // Another generation's attempt, the retired profile's (which starts no run), a verdict's
    // reason, or an edit after sealing is refused.
    expect(() => sealTaskWorldEvaluationNotRun({ ...input, generation: 1 })).toThrow(
      "TASK_WORLD_EVALUATION_NOT_RUN_INVALID",
    )
    expect(() =>
      sealTaskWorldEvaluationNotRun({
        ...input,
        attempt_id: taskWorldAttemptAcceptanceId({
          policy_attempt_id: POLICY_ATTEMPT,
          patch_seal_digest: seal.content_digest,
          acceptance_candidate_digest: digest("c"),
          generation: 0,
        }),
      }),
    ).toThrow("TASK_WORLD_EVALUATION_NOT_RUN_INVALID")
    expect(() =>
      sealTaskWorldEvaluationNotRun({ ...input, reason_code: "verifier_reject" }),
    ).toThrow()
    expect(() =>
      verifyTaskWorldEvaluationNotRun({ ...record, reason_code: "image_unavailable" }),
    ).toThrow()
  })
})

describe("one classification of the patch receipt and acceptance run", () => {
  it("names every reason a recorded attempt cannot be sealed, in order", () => {
    expect(taskWorldPatchIneligibility(recorded, observed({}))).toBeNull()
    expect(
      taskWorldPatchIneligibility({ ...recorded, cleanup: "retained_for_operator" }, null),
    ).toBe("cleanup_not_removed")
    expect(
      taskWorldPatchIneligibility(
        { ...recorded, outcome: "outcome_unknown_after_start", exit_code: null },
        observed({}),
      ),
    ).toBe("attempt_not_completed")
    expect(taskWorldPatchIneligibility({ ...recorded, exit_code: 1 }, observed({}))).toBe(
      "attempt_exit_nonzero",
    )
    expect(taskWorldPatchIneligibility(recorded, null)).toBe("delta_unavailable")
    expect(
      taskWorldPatchIneligibility(
        recorded,
        observed({ workspace_identity: "changed", delta_status: "unavailable" }),
      ),
    ).toBe("workspace_identity_changed")
    expect(taskWorldPatchIneligibility(recorded, observed({ delta_status: "unavailable" }))).toBe(
      "delta_unavailable",
    )
    expect(taskWorldPatchIneligibility(recorded, observed({ scope: "scope_violation" }))).toBe(
      "scope_violation",
    )
    expect(
      taskWorldPatchIneligibility(
        recorded,
        observed({ delta_status: "unavailable", scope: "scope_violation" }),
      ),
    ).toBe("scope_violation")
    const large = { mode: "100644" as const, sha256: digest("9"), size_bytes: 6 * 1024 * 1024 }
    const sized = (count: number) =>
      ({
        ...observed({}),
        changes: Array.from({ length: count }, (_unused, index) => ({
          path: `src/large-${index}.js`,
          operation: "add" as const,
          before: null,
          after: large,
        })),
      }) as TaskWorldPiAttemptObservation
    // The total cap applies to the `60` after sizes before any byte is read.
    expect(taskWorldPatchIneligibility(recorded, sized(2))).toBeNull()
    expect(taskWorldPatchIneligibility(recorded, sized(3))).toBe("patch_too_large")
  })

  it("classifies seals, refusals, records and generations the same way for every surface", () => {
    const seal = sealTaskWorldPatchSeal(sealInput([]))
    const ids = [0, 1, 2].map((generation) =>
      taskWorldAttemptAcceptanceId({
        policy_attempt_id: POLICY_ATTEMPT,
        patch_seal_digest: seal.content_digest,
        acceptance_candidate_digest: digest("c"),
        generation,
      }),
    )
    expect(new Set(ids).size).toBe(3)
    const judgeTry = (
      generationIndex: number,
      index: number,
      state: TaskWorldAcceptanceGeneration["state"],
    ) =>
      ({
        judge_try: index,
        attempt_id: `acc-${String(generationIndex)}${String(index).repeat(31)}`,
        journal: {} as TaskWorldAcceptanceGeneration["journal"],
        state,
      }) as const
    const generation = (
      index: number,
      state: TaskWorldAcceptanceGeneration["state"],
      judges: TaskWorldAcceptanceGeneration["judges"] = [],
    ) =>
      ({
        generation: index,
        attempt_id: ids[index] ?? "",
        journal: {} as TaskWorldAcceptanceGeneration["journal"],
        state,
        judges,
      }) as const
    const classify = (input: Partial<Parameters<typeof classifyTaskWorldAttemptEvaluation>[0]>) =>
      classifyTaskWorldAttemptEvaluation({
        attempt: recorded,
        ineligibility: null,
        claimed: true,
        seal: null,
        acceptance: null,
        generations: [],
        firstAttemptId: null,
        testProfileRetired: false,
        ...input,
      })
    const sealed = { seal, firstAttemptId: ids[0] ?? null }
    expect(classify({})).toMatchObject({
      patch_receipt: "not_sealed",
      acceptance_run: "not_applicable",
    })
    expect(classify({ attempt: { ...recorded, gate: "attempt_recovery_needed" } })).toMatchObject({
      patch_receipt: "not_applicable",
    })
    expect(classify(sealed)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      evaluation_reason: null,
      evaluation_attempt_id: ids[0],
    })
    expect(classify({ ...sealed, generations: [generation(0, "unfinished")] })).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: null,
      evaluation_attempt_id: ids[0],
    })
    expect(classify({ ...sealed, generations: [generation(0, "concluded")] })).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: null,
    })
    // An unobserved judge start names evaluation_infrastructure_unobserved while keeping the
    // generation's exercise ID; a running or concluded judge clears the infrastructure reason.
    expect(
      classify({
        ...sealed,
        generations: [generation(0, "concluded", [judgeTry(0, 0, "unobserved")])],
      }),
    ).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: "evaluation_infrastructure_unobserved",
      evaluation_attempt_id: ids[0],
    })
    expect(
      classify({
        ...sealed,
        generations: [
          generation(0, "concluded", [judgeTry(0, 0, "unobserved"), judgeTry(0, 1, "unobserved")]),
        ],
      }),
    ).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: "evaluation_infrastructure_unobserved",
      evaluation_attempt_id: ids[0],
    })
    expect(
      classify({
        ...sealed,
        generations: [
          generation(0, "concluded", [
            judgeTry(0, 0, "unobserved"),
            judgeTry(0, 1, "unobserved"),
            judgeTry(0, 2, "unobserved"),
          ]),
        ],
      }),
    ).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: "evaluation_infrastructure_unobserved",
      evaluation_attempt_id: ids[0],
    })
    for (const judges of [
      [judgeTry(0, 0, "unfinished")],
      [judgeTry(0, 0, "unobserved"), judgeTry(0, 1, "unfinished")],
      [judgeTry(0, 0, "concluded")],
      [judgeTry(0, 0, "unobserved"), judgeTry(0, 1, "concluded")],
    ])
      expect(
        classify({ ...sealed, generations: [generation(0, "concluded", judges)] }),
      ).toMatchObject({
        acceptance_run: "in_progress",
        evaluation_reason: null,
        evaluation_attempt_id: ids[0],
      })
    // An unobserved start leaves another generation to run; the third leaves none.
    expect(classify({ ...sealed, generations: [generation(0, "unobserved")] })).toMatchObject({
      acceptance_run: "not_run",
      evaluation_reason: "evaluation_infrastructure_unobserved",
      evaluation_attempt_id: ids[0],
    })
    expect(
      classify({
        ...sealed,
        generations: [
          generation(0, "unobserved"),
          generation(1, "unobserved"),
          generation(2, "unobserved"),
        ],
      }),
    ).toMatchObject({
      acceptance_run: "in_progress",
      evaluation_reason: "evaluation_infrastructure_unobserved",
      evaluation_attempt_id: ids[2],
    })
    // A retired test starts no new run: what would start one names the retirement, and only a
    // journaled run that is not concluded as unobserved is still resumed by evaluating.
    const retired = { testProfileRetired: true }
    for (const state of [
      classify(retired),
      classify({ ...retired, ...sealed }),
      classify({ ...retired, ...sealed, generations: [generation(0, "unobserved")] }),
    ]) {
      expect(state.evaluation_reason).toBe("test_profile_retired")
      expect(taskWorldAttemptEvaluationNextAction({ ...recorded, ...state })).toBe(
        "create_new_task",
      )
    }
    for (const generations of [
      [generation(0, "unfinished")],
      [generation(0, "concluded")],
      [generation(0, "unobserved"), generation(1, "unobserved"), generation(2, "unobserved")],
    ]) {
      const state = classify({ ...retired, ...sealed, generations })
      expect(state).toMatchObject({ acceptance_run: "in_progress" })
      expect(state.evaluation_reason).not.toBe("test_profile_retired")
      expect(taskWorldAttemptEvaluationNextAction({ ...recorded, ...state })).toBe(
        "evaluate_attempt",
      )
    }
    const run = (record: Partial<TaskWorldAttemptAcceptance>) =>
      classify({ ...sealed, acceptance: { ...record } as TaskWorldAttemptAcceptance })
    expect(
      run({
        apply_status: "applied",
        verdict: "accept",
        reason_code: "verifier_accept",
        attempt_id: ids[1] ?? "",
      }),
    ).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
      evaluation_reason: "verifier_accept",
      evaluation_attempt_id: ids[1],
    })
    expect(run({ apply_status: "applied", verdict: "reject" })).toMatchObject({
      acceptance_run: "observed_reject",
    })
    expect(run({ apply_status: "applied", verdict: "unknown" })).toMatchObject({
      acceptance_run: "unknown",
    })
    expect(run({ apply_status: "apply_failed", verdict: "unknown" })).toMatchObject({
      acceptance_run: "apply_failed",
    })
    // A recorded refusal is the attempt's sealing outcome: not eligible, evidence preserved.
    const refusal = sealTaskWorldPatchRefusal(refusalInput("controls_changed"))
    const refused = classify({ seal: refusal })
    expect(refused).toMatchObject({
      patch_receipt: "not_eligible",
      acceptance_run: "not_applicable",
      evaluation_reason: "controls_changed",
      evaluation_attempt_id: null,
    })
    expect(taskWorldAttemptEvaluationNextAction({ ...recorded, ...refused })).toBe(
      "preserve_evidence",
    )
    const invalid = {
      patch_receipt: "unknown",
      acceptance_run: "unknown",
      evaluation_reason: "evaluation_evidence_invalid",
    }
    expect(classify({ seal: "invalid" })).toMatchObject(invalid)
    expect(classify({ acceptance: "invalid" })).toMatchObject(invalid)
    expect(classify({ claimed: false })).toMatchObject(invalid)
    expect(classify({ ...sealed, claimed: false })).toMatchObject(invalid)
    expect(
      classify({
        seal: refusal,
        acceptance: { apply_status: "applied" } as TaskWorldAttemptAcceptance,
      }),
    ).toMatchObject(invalid)
    expect(
      classify({ ...sealed, attempt: { ...recorded, gate: "attempt_recovery_needed" } }),
    ).toMatchObject(invalid)
    for (const broken of [{ acceptance: "invalid" }, { generations: "invalid" }] as const)
      expect(classify({ ...sealed, ...broken })).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "unknown",
        evaluation_reason: "evaluation_evidence_invalid",
      })
    expect(
      classify({ attempt: { ...recorded, gate: "execution_evidence_invalid" } }),
    ).toMatchObject({
      patch_receipt: "unknown",
      acceptance_run: "unknown",
      evaluation_reason: null,
    })
    // Every input combination yields a state every surface's invariant admits.
    for (const gate of TaskWorldExecutionGateSchema.options)
      for (const claimed of [true, false])
        for (const sealState of [null, seal, refusal, "invalid"] as const)
          for (const acceptance of [
            null,
            "invalid",
            {
              apply_status: "applied",
              verdict: "accept",
              reason_code: "verifier_accept",
              attempt_id: ids[0],
            },
          ] as const)
            for (const generations of [
              [],
              [generation(0, "unfinished")],
              [generation(0, "unobserved")],
              "invalid",
            ] as const) {
              const state = classify({
                attempt: { ...recorded, gate },
                claimed,
                seal: sealState,
                acceptance: acceptance as TaskWorldAttemptAcceptance | "invalid" | null,
                generations,
                firstAttemptId: sealState === seal ? (ids[0] ?? null) : null,
              })
              expect(
                taskWorldAttemptEvaluationConsistent(
                  gate,
                  state.patch_receipt,
                  state.acceptance_run,
                ),
              ).toBe(true)
              const full = { ...recorded, gate, ...state }
              expect(verifyTaskWorldAttemptEvaluationResult(evaluationResult(full))).toMatchObject({
                patch_receipt: state.patch_receipt,
              })
              expect(verifyTaskWorldPiAttemptResult(attemptResult(full))).toMatchObject({
                acceptance_run: state.acceptance_run,
              })
            }
  })

  it("names why a sealed patch has no run only while its first generation has none", () => {
    const seal = sealTaskWorldPatchSeal(sealInput([]))
    const first = taskWorldAttemptAcceptanceId({
      policy_attempt_id: POLICY_ATTEMPT,
      patch_seal_digest: seal.content_digest,
      acceptance_candidate_digest: digest("c"),
      generation: 0,
    })
    const sealed = {
      attempt: recorded,
      ineligibility: null,
      claimed: true,
      seal,
      acceptance: null,
      firstAttemptId: first,
      testProfileRetired: false,
      notRun: { generation: 0, reason_code: "image_unavailable" },
    } as const
    expect(classifyTaskWorldAttemptEvaluation({ ...sealed, generations: [] })).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      evaluation_reason: "image_unavailable",
      evaluation_attempt_id: first,
    })
    // A retired profile says first why no run may start; no refused call speaks for it.
    expect(
      classifyTaskWorldAttemptEvaluation({ ...sealed, testProfileRetired: true, generations: [] }),
    ).toMatchObject({ acceptance_run: "not_run", evaluation_reason: "test_profile_retired" })
    // Once that generation is journaled, its own state speaks and the note names nothing.
    expect(
      classifyTaskWorldAttemptEvaluation({
        ...sealed,
        generations: [
          {
            generation: 0,
            attempt_id: first,
            journal: {} as TaskWorldAcceptanceGeneration["journal"],
            state: "unobserved",
            judges: [],
          },
        ],
      }),
    ).toMatchObject({
      acceptance_run: "not_run",
      evaluation_reason: "evaluation_infrastructure_unobserved",
    })
  })

  it("names a run only where the policy attempt's own host records are read", () => {
    const prepared = {
      execution_gate: "policy_prepared",
      attempt_outcome: null,
      agent_execution: "not_started",
      model_execution: "not_started",
      patch_receipt: "not_applicable",
      acceptance_run: "not_applicable",
    }
    const elsewhere = { ...prepared, policy_attempt: "decided_on_policy_host" }
    expect(
      sealTaskWorldTaskView(viewInput({ ...elsewhere, next_action: "run_on_policy_host" })),
    ).toMatchObject({ policy_attempt: "decided_on_policy_host", next_action: "run_on_policy_host" })
    expect(
      sealTaskWorldTaskView(viewInput({ ...elsewhere, next_action: "check_task" })),
    ).toMatchObject({ next_action: "check_task" })
    for (const change of [
      { ...elsewhere, next_action: "run_attempt" },
      { ...prepared, policy_attempt: "available", next_action: "run_on_policy_host" },
      // Elsewhere the attempt is only prepared: no other gate admits it.
      { policy_attempt: "decided_on_policy_host" },
    ])
      expect(() => sealTaskWorldTaskView(viewInput(change))).toThrow(
        "TASK_WORLD_TASK_EXECUTION_GATE_INVALID",
      )
  })

  it("refuses a retired-model marker that the provider-neutral policy no longer produces", () => {
    expect(() => sealTaskWorldTaskView(viewInput({ policy_attempt: "model_retired" }))).toThrow()
  })

  it("refuses states no surface may show", () => {
    const allowed = new Set<string>()
    for (const gate of TaskWorldExecutionGateSchema.options)
      for (const patch of TaskWorldPatchReceiptSchema.options)
        for (const run of TaskWorldAcceptanceRunSchema.options)
          if (taskWorldAttemptEvaluationConsistent(gate, patch, run))
            allowed.add(`${gate}/${patch}/${run}`)
    expect(allowed.has("attempt_recorded/sealed/observed_accept_local_unverified")).toBe(true)
    for (const refused of [
      "not_prepared/sealed/not_run",
      "attempt_recorded/not_applicable/not_applicable",
      "attempt_recorded/sealed/not_applicable",
      "attempt_recorded/not_sealed/not_run",
      "attempt_recorded/unknown/observed_reject",
      "execution_evidence_invalid/not_applicable/not_applicable",
      "attempt_in_progress/not_eligible/not_applicable",
    ])
      expect(allowed.has(refused)).toBe(false)
    expect(sealTaskWorldTaskView(viewInput({}))).toMatchObject({ patch_receipt: "sealed" })
    for (const change of [
      { patch_receipt: "not_applicable", acceptance_run: "not_applicable" },
      { acceptance_run: "not_applicable" },
      { next_action: "evaluate_attempt" },
      { patch_receipt: "unknown" },
    ])
      expect(() => sealTaskWorldTaskView(viewInput(change))).toThrow(
        "TASK_WORLD_TASK_EXECUTION_GATE_INVALID",
      )
    expect(
      sealTaskWorldTaskView(
        viewInput({ acceptance_run: "not_run", next_action: "evaluate_attempt" }),
      ),
    ).toMatchObject({ next_action: "evaluate_attempt" })
    const result = evaluationResult({
      ...recorded,
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      evaluation_reason: null,
      evaluation_attempt_id: `acc-${"b".repeat(32)}`,
    })
    expect(verifyTaskWorldAttemptEvaluationResult(result).next_action).toBe("evaluate_attempt")
    for (const change of [
      { evaluation_attempt_id: null },
      { refusals: ["patch_too_large", "patch_too_large"] },
      { patch_receipt: "not_sealed" },
      { acceptance_run: "observed_reject", next_action: "evaluate_attempt" },
    ])
      expect(() => verifyTaskWorldAttemptEvaluationResult({ ...result, ...change })).toThrow()
    // Only `evaluate_attempt` is tied to an evaluable state; a refusal names its own next step.
    expect(
      verifyTaskWorldAttemptEvaluationResult({
        ...result,
        refusals: ["evaluation_root_invalid"],
        next_action: "repair_workspace",
      }).next_action,
    ).toBe("repair_workspace")
    // Run and recovery results refuse what their gate cannot show.
    const attempt = attemptResult({ ...recorded, ...NOT_SEALED })
    expect(verifyTaskWorldPiAttemptResult(attempt).patch_receipt).toBe("not_sealed")
    for (const change of [
      { patch_receipt: "sealed", acceptance_run: "not_applicable" },
      { execution_gate: "attempt_in_progress", outcome: null, exit_code: null },
      { patch_receipt: "not_applicable" },
    ])
      expect(() => verifyTaskWorldPiAttemptResult({ ...attempt, ...change })).toThrow(
        "TASK_WORLD_PI_ATTEMPT_RESULT_INVALID",
      )
  })
})

describe("executor code of a run that could not conclude", () => {
  it("is read with one grammar by the attempt and the evaluation result", () => {
    const state = { ...recorded, ...NOT_SEALED }
    for (const [code, admitted] of [
      [null, true],
      ["STOP_UNCONFIRMED", true],
      [`C${"_".repeat(63)}`, true],
      [`C${"_".repeat(64)}`, false],
      ["stop_unconfirmed", false],
      ["DOCKER2", false],
    ] as const) {
      const attempt = () =>
        verifyTaskWorldPiAttemptResult({ ...attemptResult(state), executor_code: code })
      const evaluation = () =>
        verifyTaskWorldAttemptEvaluationResult({ ...evaluationResult(state), executor_code: code })
      for (const verify of [attempt, evaluation])
        if (admitted) expect(verify).not.toThrow()
        else expect(verify).toThrow()
    }
  })
})

const recorded: TaskWorldPiAttemptState = {
  gate: "attempt_recorded",
  attempt_id: POLICY_ATTEMPT,
  provider: "fixture",
  outcome: "completed",
  exit_code: 0,
  binding_check: "caller_confirmed",
  cleanup: "removed",
  delta: {
    status: "unattributed_workspace_delta",
    scope: "within_allowed_paths",
    changed_paths: ["src/state.js"],
    scope_violations: [],
  },
  ledger: { status: "collected", summary: null },
  policy_attempt: "consumed",
  agent_execution: "pi_process_receipt_only",
  model_execution: "not_performed_fixture_provider",
}

function observed(
  change: Partial<
    Pick<TaskWorldPiAttemptObservation, "workspace_identity" | "delta_status" | "scope">
  >,
): TaskWorldPiAttemptObservation {
  return {
    workspace_identity: "unchanged",
    delta_status: "unattributed_workspace_delta",
    scope: "within_allowed_paths",
    changes: [],
    ...change,
  } as unknown as TaskWorldPiAttemptObservation
}

const NOT_SEALED = {
  patch_receipt: "not_sealed",
  acceptance_run: "not_applicable",
  evaluation_reason: null,
  evaluation_attempt_id: null,
} as const

function attemptResult(state: TaskWorldExecutionAttemptState) {
  return {
    schema: "goppi.task_world_pi_attempt_result.v1",
    operation: "recover",
    task_id: `task-${"a".repeat(32)}`,
    attempt_id: state.attempt_id,
    provider: state.provider,
    execution_gate: state.gate,
    refusals: [],
    execution: "recorded",
    executor_code: null,
    outcome: state.outcome,
    exit_code: state.exit_code,
    binding_check: state.binding_check,
    cleanup: state.cleanup,
    delta: state.delta,
    ledger: state.ledger,
    policy_attempt: state.policy_attempt,
    agent_execution: state.agent_execution,
    model_execution: state.model_execution,
    attribution: "unattributed",
    patch_receipt: state.patch_receipt,
    acceptance_run: state.acceptance_run,
  }
}

function refusalInput(reason: string) {
  const { changes: _changes, ...binding } = sealInput([])
  return {
    schema: "goppi.task_world_patch_refusal.v1",
    task_id: binding.task_id,
    attempt_id: binding.attempt_id,
    policy_digest: binding.policy_digest,
    claim_digest: binding.claim_digest,
    request_digest: binding.request_digest,
    receipt_digest: binding.receipt_digest,
    observation_digest: binding.observation_digest,
    base_inventory_digest: binding.base_inventory_digest,
    reason,
    writer_exclusivity: "same_user_not_excluded",
    producer_authenticity: "project_local_not_established",
  }
}

function evaluationResult(state: TaskWorldExecutionAttemptState) {
  return {
    schema: "goppi.task_world_attempt_evaluation_result.v1",
    task_id: `task-${"a".repeat(32)}`,
    attempt_id: state.attempt_id,
    evaluation_attempt_id: state.evaluation_attempt_id,
    execution_gate: state.gate,
    patch_receipt: state.patch_receipt,
    acceptance_run: state.acceptance_run,
    reason_code: state.evaluation_reason,
    refusals: [],
    executor_code: null,
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    verdict_integrity: "candidate_code_shares_test_process",
    next_action: taskWorldAttemptEvaluationNextAction(state) ?? "show_task",
  }
}

function fileState(content: string) {
  const bytes = Buffer.from(content)
  return { mode: "100644" as const, sha256: sha256(bytes), size_bytes: bytes.length }
}

function add(path: string, content: string) {
  return {
    path,
    operation: "add" as const,
    before: null,
    after: fileState(content),
    after_base64: Buffer.from(content).toString("base64"),
  }
}

function modify(path: string, content: string) {
  return { ...add(path, content), operation: "modify" as const, before: fileState("base\n") }
}

function remove(path: string) {
  return {
    path,
    operation: "delete" as const,
    before: fileState("base\n"),
    after: null,
    after_base64: null,
  }
}

function sealInput(changes: readonly unknown[]): Omit<TaskWorldFixturePatchSeal, "content_digest"> {
  return {
    schema: "goppi.task_world_patch_seal.v1",
    task_id: `task-${"a".repeat(32)}`,
    attempt_id: POLICY_ATTEMPT,
    policy_digest: digest("1"),
    claim_digest: digest("2"),
    request_digest: digest("3"),
    receipt_digest: digest("4"),
    observation_digest: digest("5"),
    termination_reason: "completed",
    exit_code: 0,
    base_inventory_digest: digest("6"),
    changes: changes as TaskWorldPatchSeal["changes"],
    attempt_copy: "matches_observation",
    controls: "matches_request",
    git_entry: "absent",
    task_workspace: "matches_record",
    producer: "pi_process_fixture_provider",
    attribution: "unattributed",
    writer_exclusivity: "same_user_not_excluded",
    producer_authenticity: "project_local_not_established",
  }
}

function acceptanceCommon(generation = 0) {
  const sealDigest = digest("7")
  return {
    schema: "goppi.task_world_attempt_acceptance.v1",
    task_id: `task-${"a".repeat(32)}`,
    test_id: `test-${"b".repeat(32)}`,
    policy_attempt_id: POLICY_ATTEMPT,
    patch_seal_digest: sealDigest,
    acceptance_candidate_digest: digest("c"),
    acceptance_seal_digest: digest("d"),
    calibration_result_digest: digest("e"),
    generation,
    attempt_id: taskWorldAttemptAcceptanceId({
      policy_attempt_id: POLICY_ATTEMPT,
      patch_seal_digest: sealDigest,
      acceptance_candidate_digest: digest("c"),
      generation,
    }),
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    verdict_integrity: "candidate_code_shares_test_process",
    producer_authenticity: "project_local_not_established",
  }
}

function acceptanceInput(change: Readonly<Record<string, unknown>>) {
  const stdout = "marker\nverdict\n"
  const generation = typeof change["generation"] === "number" ? change["generation"] : 0
  return {
    ...acceptanceCommon(generation),
    request_digest: digest("1"),
    workspace_inventory_digest: digest("2"),
    loader_source_sha256: digest("3"),
    mount_check_digest: digest("4"),
    input_check_digest: digest("5"),
    process_receipt_digest: digest("6"),
    termination_reason: "completed",
    exit_code: 0,
    stdout_sha256: sha256(Buffer.from(stdout)),
    stderr_sha256: sha256(Buffer.from("")),
    stdout_text: stdout,
    stderr_text: "",
    verdict: "accept",
    evidence_state: "observed_verdict",
    reason_code: "verifier_accept",
    apply_status: "applied",
    ...change,
  }
}

function applyFailedInput(change: Readonly<Record<string, unknown>>) {
  return {
    ...acceptanceCommon(),
    request_digest: null,
    workspace_inventory_digest: null,
    loader_source_sha256: null,
    mount_check_digest: null,
    input_check_digest: null,
    process_receipt_digest: null,
    termination_reason: null,
    exit_code: null,
    stdout_sha256: null,
    stderr_sha256: null,
    stdout_text: null,
    stderr_text: null,
    verdict: "unknown",
    evidence_state: "not_run",
    reason_code: "apply_no_files",
    apply_status: "apply_failed",
    ...change,
  }
}

function viewInput(change: Readonly<Record<string, unknown>>) {
  return {
    schema: "goppi.task_world_task_view.v1",
    task_id: `task-${"a".repeat(32)}`,
    state: "workspace_ready",
    problem: "problem",
    action: "action",
    expected: "expected",
    source_base_commit: "1".repeat(40),
    source_base_tree_oid: "2".repeat(40),
    derived_tree_oid: "3".repeat(40),
    selected_file_count: 1,
    workspace_path: "/private/tmp/goppi-view-workspace",
    scope_digest: digest("4"),
    workspace_integrity: "matches_record",
    content_review: "declared_acceptable_current",
    file_review_provenance: "operator_declared_unverified",
    independent_acceptance: "controls_match_local_unverified",
    acceptance_test_count: 1,
    execution_gate: "attempt_recorded",
    attempt_outcome: "completed",
    policy_attempt: "consumed",
    candidate_access: "not_authorized",
    agent_execution: "pi_process_receipt_only",
    model_execution: "not_performed_fixture_provider",
    patch_receipt: "sealed",
    acceptance_run: "observed_reject",
    readiness: "blocked",
    missing: ["independent_acceptance"],
    next_action: "inspect_attempt_result",
    ...change,
  }
}
