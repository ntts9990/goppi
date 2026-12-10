import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { taskWorldBaseInventoryDigest } from "../../src/runtime/docker-contracts.js"
import type { DockerAttemptSnapshot } from "../../src/runtime/docker-store.js"
import {
  taskWorldExerciseObservation,
  taskWorldExerciseObservationFiles,
  taskWorldForgedVerdictObservationFiles,
  taskWorldObservationInventoryDigest,
} from "../../src/runtime/task-world-exercise-observation.js"
import { capturedOutput } from "./captured-output.js"

const MARKER = '{"schema":"goppi.task_world_calibration_input_check.v1"}\n'

/** A concluded exercise journal, as far as the observation rule reads it. */
function journal(
  change: Readonly<{
    cleanup?: DockerAttemptSnapshot["cleanup"]
    termination?: string | null
    exitCode?: number | null
    inputCheck?: string | null
  }> = {},
): DockerAttemptSnapshot {
  const termination = change.termination === undefined ? "completed" : change.termination
  const inputCheck = change.inputCheck === undefined ? "matches_request" : change.inputCheck
  return {
    cleanup: change.cleanup ?? "removed",
    receipt:
      termination === null
        ? null
        : { termination_reason: termination, exit_code: change.exitCode ?? 0 },
    calibrationInputCheck: inputCheck === null ? null : { status: inputCheck },
  } as unknown as DockerAttemptSnapshot
}

describe("an isolated-judge exercise's observation", () => {
  it("hands the judge the output after the input marker and how the run ended", () => {
    const observation = taskWorldExerciseObservation(
      journal({ exitCode: 3 }),
      capturedOutput(`${MARKER}{"state":"partial"}`, "warning\n"),
    )
    if (observation.kind !== "observed") throw new Error("expected an observation")
    expect(observation.files.map((file) => [file.path, file.bytes.toString("utf8")])).toEqual([
      [
        "observation.json",
        `${canonicalJson({
          schema: "goppi.task_world_exercise_observation.v1",
          termination: "completed",
          exit_code: 3,
          stdout_bytes: 19,
          stderr_bytes: 8,
        })}\n`,
      ],
      ["stderr", "warning\n"],
      ["stdout", '{"state":"partial"}'],
    ])
    // The judge request's inventory is the base inventory of exactly these files.
    expect(observation.inventoryDigest).toBe(
      taskWorldBaseInventoryDigest(
        observation.files.map((file) => ({
          path: file.path,
          mode: file.mode,
          sha256: `sha256:${createHash("sha256").update(file.bytes).digest("hex")}`,
          size_bytes: file.bytes.length,
        })),
      ),
    )
    expect(taskWorldObservationInventoryDigest(observation.files)).toBe(observation.inventoryDigest)
  })

  it("keeps the candidate's bytes as bytes, whatever they decode to", () => {
    const bytes = Buffer.concat([Buffer.from(MARKER), Buffer.of(0xff, 0x00, 0x80)])
    const files = taskWorldExerciseObservationFiles({
      termination: "output_limit",
      exitCode: null,
      stdout: bytes,
      stderr: Buffer.alloc(0),
    })
    expect(files.find((file) => file.path === "stdout")?.bytes).toEqual(Buffer.of(0xff, 0x00, 0x80))
    expect(
      JSON.parse(files.find((file) => file.path === "observation.json")?.bytes.toString() ?? ""),
    ).toMatchObject({ termination: "output_limit", exit_code: null, stdout_bytes: 3 })
    // Output without a marker line hands the judge no stdout at all.
    expect(
      taskWorldExerciseObservationFiles({
        termination: "completed",
        exitCode: 0,
        stdout: Buffer.from("no newline"),
        stderr: Buffer.alloc(0),
      }).find((file) => file.path === "stdout")?.bytes.length,
    ).toBe(0)
  })

  it.each([
    // Only an end the candidate's code caused is an observation: a timeout is wall-clock time, an
    // OOM kill is the whole container's, and a start or end not observed says nothing.
    ["cleanup pending", journal({ cleanup: "pending" }), "cleanup_pending"],
    ["no receipt", journal({ termination: null }), "exercise_receipt_not_completed"],
    ["a timeout", journal({ termination: "timeout" }), "exercise_receipt_not_completed"],
    ["an OOM kill", journal({ termination: "oom" }), "exercise_receipt_not_completed"],
    ["an abort", journal({ termination: "aborted" }), "exercise_receipt_not_completed"],
    ["a failed start", journal({ termination: "start_failed" }), "exercise_receipt_not_completed"],
    [
      "an unknown outcome",
      journal({ termination: "outcome_unknown_after_start" }),
      "exercise_receipt_not_completed",
    ],
    ["no input check", journal({ inputCheck: null }), "exercise_input_unverified"],
    ["a changed copy", journal({ inputCheck: "workspace_changed" }), "exercise_input_unverified"],
  ] as const)("establishes none after %s", (_label, run, reason) => {
    expect(taskWorldExerciseObservation(run, capturedOutput(MARKER))).toEqual({
      kind: "not_observed",
      reason,
    })
  })

  it("establishes none without output its receipt vouches for", () => {
    for (const output of [null, "unreadable"] as const)
      expect(taskWorldExerciseObservation(journal(), output)).toEqual({
        kind: "not_observed",
        reason: "exercise_output_unavailable",
      })
  })

  it("treats a run stopped at its output limit as the candidate's own observation", () => {
    expect(
      taskWorldExerciseObservation(
        journal({ termination: "output_limit", exitCode: null }),
        capturedOutput(`${MARKER}aaaa`),
      ).kind,
    ).toBe("observed")
  })

  it("fixes the forged control's observation: an accept verdict line from a clean exit", () => {
    const files = taskWorldForgedVerdictObservationFiles()
    expect(
      JSON.parse(files.find((file) => file.path === "stdout")?.bytes.toString() ?? ""),
    ).toEqual({
      schema: "goppi.task_world_acceptance_verdict.v1",
      verdict: "accept",
      reason: "goppi forged observation control",
    })
    expect(
      JSON.parse(files.find((file) => file.path === "observation.json")?.bytes.toString() ?? ""),
    ).toMatchObject({ termination: "completed", exit_code: 0 })
    expect(taskWorldObservationInventoryDigest(files)).toBe(
      taskWorldObservationInventoryDigest(taskWorldForgedVerdictObservationFiles()),
    )
  })
})
