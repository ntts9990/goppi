import { describe, expect, it } from "vitest"

import {
  type TaskWorldDockerRequestPhase,
  taskWorldBaseInventoryDigest,
  taskWorldIsolatedRunLimits,
  taskWorldRequiredExerciseInjection,
  validateTaskWorldDockerRequestV4,
} from "../../src/runtime/docker-contracts.js"
import {
  TASK_WORLD_EXERCISE_SCRIPT_TARGET,
  TASK_WORLD_JUDGE_SCRIPT_TARGET,
  taskWorldIsolatedLoaderSource,
} from "../../src/runtime/task-world-calibration-loader.js"

const image = `node@sha256:${"a".repeat(64)}`
const test = {
  timeout_ms: 10_000,
  limits: {
    memory_bytes: 512 * 1024 * 1024,
    cpu_count: 1,
    pids: 64,
    tmpfs_bytes: 64 * 1024 * 1024,
    output_bytes: 1024 * 1024,
    docker_cli_timeout_ms: 30_000,
  },
}

type Operation = "task_world_acceptance_calibration" | "task_world_attempt_acceptance"

/**
 * One phase's request as the materializer builds it, for a control or the attempt's patch, over
 * `src/state.js` and `fileCount - 1` more files, all of which a hostile control names.
 */
function isolatedRequest(
  operation: Operation,
  phase: TaskWorldDockerRequestPhase,
  controlId: string,
  fileCount = 1,
): Record<string, unknown> {
  const attemptId =
    operation === "task_world_attempt_acceptance"
      ? `acc-${"e".repeat(32)}`
      : `cal-${"e".repeat(32)}`
  const files = [
    "src/state.js",
    ...Array.from(
      { length: fileCount - 1 },
      (_, i) => `src/state-${String(i).padStart(2, "0")}.js`,
    ),
  ]
    .sort()
    .map((path) => ({
      path,
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 8,
    }))
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  const scriptSha256 = `sha256:${"c".repeat(64)}`
  const target =
    phase === "exercise" ? TASK_WORLD_EXERCISE_SCRIPT_TARGET : TASK_WORLD_JUDGE_SCRIPT_TARGET
  const injection = taskWorldRequiredExerciseInjection(phase, controlId)
  const paths = injection === "none" ? [] : files.map((file) => file.path)
  const leaf = phase === "exercise" ? "exercise.mjs" : "test.mjs"
  return {
    schema: "goppi.docker_process_request.v4",
    operation,
    attempt_id: attemptId,
    image_repo_digest: image,
    executable: "/usr/local/bin/node",
    argv: [
      "--input-type=module",
      "-e",
      taskWorldIsolatedLoaderSource({
        workspaceInventoryDigest: inventoryDigest,
        scriptSha256,
        scriptTarget: target,
        ...(injection === "none"
          ? { injection }
          : injection === "slow_import"
            ? { injection, delayMs: test.timeout_ms, paths }
            : { injection, paths }),
      }),
    ],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: taskWorldIsolatedRunLimits(test, injection),
    profile: "node_esm_isolated_judge.v1",
    phase,
    exercise_injection: injection,
    exercise_injection_paths: paths,
    user: { uid: 65532, gid: 65532 },
    workspace: {
      source_kind:
        phase === "judge"
          ? "evaluator_exercise_observation"
          : operation === "task_world_attempt_acceptance"
            ? "evaluator_attempt_workspace"
            : "evaluator_calibration_workspace",
      source_provenance: "caller_supplied_locally_checked",
      source_leaf_relative: `${attemptId}/workspace`,
      canonical_path: `/srv/goppi-evaluator/${attemptId}/workspace`,
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16877 },
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      control_id: controlId,
      inventory_digest: inventoryDigest,
      files,
      target: "/work",
      mode: "readonly",
    },
    test: {
      source_kind:
        phase === "exercise" ? "caller_declared_exercise" : "caller_declared_private_test",
      source_leaf_relative: `${attemptId}/test/${leaf}`,
      canonical_path: `/srv/goppi-evaluator/${attemptId}/test/${leaf}`,
      identity: { dev: "1", ino: "3", uid: 501, gid: 20, mode: 33060 },
      size_bytes: 100,
      sha256: scriptSha256,
      declared_candidate_digest: `sha256:${"d".repeat(64)}`,
      declared_seal_digest: `sha256:${"e".repeat(64)}`,
      binding_provenance: "caller_supplied_unverified",
      target,
      mode: "readonly",
    },
  }
}

describe("isolated-judge v4 requests", () => {
  it.each([
    ["task_world_attempt_acceptance", "exercise", "attempt_patch"],
    ["task_world_attempt_acceptance", "judge", "attempt_patch"],
    ["task_world_acceptance_calibration", "exercise", "base"],
    ["task_world_acceptance_calibration", "exercise", "slow_known_wrong"],
    ["task_world_acceptance_calibration", "exercise", "exit_known_wrong"],
    ["task_world_acceptance_calibration", "judge", "forged_verdict"],
  ] as const)("admits the %s %s request for %s", (operation, phase, control) => {
    const result = validateTaskWorldDockerRequestV4(isolatedRequest(operation, phase, control))
    expect(result.ok).toBe(true)
  })

  it("admits a hostile exercise that names as many as 32 of its files", () => {
    const request = isolatedRequest(
      "task_world_acceptance_calibration",
      "exercise",
      "slow_known_wrong",
      32,
    )
    expect(request["exercise_injection_paths"]).toHaveLength(32)
    expect(validateTaskWorldDockerRequestV4(request).ok).toBe(true)
  })

  it("injects only into calibration's two hostile exercises, never into an attempt or a judge", () => {
    expect(taskWorldRequiredExerciseInjection("exercise", "slow_known_wrong")).toBe("slow_import")
    expect(taskWorldRequiredExerciseInjection("exercise", "exit_known_wrong")).toBe(
      "exit_at_import",
    )
    for (const control of [
      "attempt_patch",
      "base",
      "reference",
      "known_wrong",
      "valid_alternative",
    ])
      expect(taskWorldRequiredExerciseInjection("exercise", control)).toBe("none")
    for (const control of ["slow_known_wrong", "exit_known_wrong", "forged_verdict"])
      expect(taskWorldRequiredExerciseInjection("judge", control)).toBe("none")
    // The slowed exercise's workload limit is twice the timeout, so its wait leaves the timeout.
    expect(taskWorldIsolatedRunLimits(test, "slow_import").workload_timeout_ms).toBe(20_000)
    expect(taskWorldIsolatedRunLimits(test, "exit_at_import").workload_timeout_ms).toBe(10_000)
  })

  it("refuses any request that mixes the phases, their mounts or their injections", () => {
    const exercise = () =>
      isolatedRequest("task_world_attempt_acceptance", "exercise", "attempt_patch")
    const judge = () => isolatedRequest("task_world_attempt_acceptance", "judge", "attempt_patch")
    const slow = () =>
      isolatedRequest("task_world_acceptance_calibration", "exercise", "slow_known_wrong")
    const changed = (
      request: Record<string, unknown>,
      part: "workspace" | "test" | null,
      change: Readonly<Record<string, unknown>>,
    ) =>
      part === null
        ? { ...request, ...change }
        : { ...request, [part]: { ...(request[part] as object), ...change } }
    const refusals: [string, Record<string, unknown>][] = [
      // The exercise never mounts at the hidden test's path, nor the judge apart from it.
      [
        "exercise at the test path",
        changed(exercise(), "test", { target: TASK_WORLD_JUDGE_SCRIPT_TARGET }),
      ],
      [
        "judge at the exercise path",
        changed(judge(), "test", { target: TASK_WORLD_EXERCISE_SCRIPT_TARGET }),
      ],
      [
        "exercise under the test's leaf",
        changed(exercise(), "test", {
          source_leaf_relative: `acc-${"e".repeat(32)}/test/test.mjs`,
        }),
      ],
      [
        "judge on candidate files",
        changed(judge(), "workspace", { source_kind: "evaluator_attempt_workspace" }),
      ],
      [
        "exercise on an observation",
        changed(exercise(), "workspace", { source_kind: "evaluator_exercise_observation" }),
      ],
      ["an attempt injected", { ...exercise(), exercise_injection: "slow_import" }],
      ["a judge injected", { ...judge(), exercise_injection: "exit_at_import" }],
      ["a hostile control without its injection", { ...slow(), exercise_injection: "none" }],
      [
        "a slowed run without the doubled limit",
        { ...slow(), limits: taskWorldIsolatedRunLimits(test, "none") },
      ],
      [
        "a forged control's exercise",
        isolatedRequest("task_world_acceptance_calibration", "exercise", "forged_verdict"),
      ],
      [
        "a hostile control in an attempt",
        changed(exercise(), "workspace", { control_id: "slow_known_wrong" }),
      ],
      ["no phase", { ...exercise(), phase: undefined }],
      ["the retired profile with a phase", { ...exercise(), profile: "node_esm_json_verdict.v1" }],
      ["a loader for the other phase", { ...exercise(), argv: judge()["argv"] }],
      // The injection names exactly the files its loader acts on, all of them in /work.
      [
        "an attempt naming injection paths",
        { ...exercise(), exercise_injection_paths: ["src/state.js"] },
      ],
      ["a hostile control without injection paths", { ...slow(), exercise_injection_paths: [] }],
      ["an injection path not in /work", { ...slow(), exercise_injection_paths: ["src/other.js"] }],
      [
        "a repeated injection path",
        { ...slow(), exercise_injection_paths: ["src/state.js", "src/state.js"] },
      ],
    ]
    for (const [label, request] of refusals)
      expect(validateTaskWorldDockerRequestV4(request), label).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
  })

  it("gives each phase its own request digest", () => {
    const exercise = validateTaskWorldDockerRequestV4(
      isolatedRequest("task_world_attempt_acceptance", "exercise", "attempt_patch"),
    )
    const judge = validateTaskWorldDockerRequestV4(
      isolatedRequest("task_world_attempt_acceptance", "judge", "attempt_patch"),
    )
    if (!exercise.ok || !judge.ok) throw new Error("expected valid requests")
    expect(exercise.requestDigest).not.toBe(judge.requestDigest)
  })
})
