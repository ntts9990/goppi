import { canonicalJson } from "../content-addressing/canonical-json.js"
import { TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL } from "../contracts/task-world-acceptance.js"
import { taskWorldAttemptRawSha256 } from "../contracts/task-world-attempt-evaluation.js"
import type { CapturedOutput } from "./captured-stream.js"
import { type TaskWorldBaseFile, taskWorldBaseInventoryDigest } from "./docker-contracts.js"
import type { DockerAttemptSnapshot } from "./docker-store.js"

// The one owner of what an isolated-judge test's exercise run hands its judge. The first owner of a
// run, a resumed run and a stored record's verification all derive the judge's `/work` here, from
// the receipt and the output it vouches for alone.

/** One file of a judge's `/work`; the attempt copy writer publishes these bytes. */
export type TaskWorldObservationFile = Readonly<{
  path: "observation.json" | "stderr" | "stdout"
  mode: "100644"
  bytes: Buffer
}>

/**
 * `observed`: the exercise's output is an observation for the judge. `not_observed`: no judge
 * runs, and the record names why.
 */
export type TaskWorldExerciseObservation =
  | Readonly<{
      kind: "observed"
      files: readonly TaskWorldObservationFile[]
      inventoryDigest: string
    }>
  | Readonly<{
      kind: "not_observed"
      reason:
        | "cleanup_pending"
        | "exercise_receipt_not_completed"
        | "exercise_input_unverified"
        | "exercise_output_unavailable"
    }>

/**
 * Whether a concluded exercise run established an observation. The run must have ended by itself
 * (`completed`, whatever its exit code) or at its output limit (`output_limit`): both are the
 * candidate's doing and deterministic. A timeout, an OOM kill, or a start or end that was not
 * observed is not attributed to the candidate: the workload limit is wall-clock time, and Docker
 * flags OOM for the whole container, even after a killed child and an exit 0. The loader's input
 * marker must match the request, and the output must be the bytes the receipt vouches for.
 */
export function taskWorldExerciseObservation(
  journal: DockerAttemptSnapshot,
  output: CapturedOutput | null | "unreadable",
): TaskWorldExerciseObservation {
  const receipt = journal.receipt
  if (journal.cleanup !== "removed") return { kind: "not_observed", reason: "cleanup_pending" }
  if (
    receipt === null ||
    (receipt.termination_reason !== "completed" && receipt.termination_reason !== "output_limit")
  )
    return { kind: "not_observed", reason: "exercise_receipt_not_completed" }
  if (journal.calibrationInputCheck?.status !== "matches_request")
    return { kind: "not_observed", reason: "exercise_input_unverified" }
  if (output === null || output === "unreadable")
    return { kind: "not_observed", reason: "exercise_output_unavailable" }
  const files = taskWorldExerciseObservationFiles({
    termination: receipt.termination_reason,
    exitCode: receipt.exit_code,
    stdout: output.stdout.bytes(),
    stderr: output.stderr.bytes(),
  })
  return { kind: "observed", files, inventoryDigest: taskWorldObservationInventoryDigest(files) }
}

/**
 * The judge's `/work` for an established observation: the exercise's stdout after the loader's
 * input-marker line, its stderr, and `observation.json` with how it ended and both sizes.
 */
export function taskWorldExerciseObservationFiles(
  input: Readonly<{
    termination: "completed" | "output_limit"
    exitCode: number | null
    stdout: Uint8Array
    stderr: Uint8Array
  }>,
): TaskWorldObservationFile[] {
  const raw = Buffer.from(input.stdout)
  const markerEnd = raw.indexOf(0x0a)
  const stdout = markerEnd < 0 ? Buffer.alloc(0) : raw.subarray(markerEnd + 1)
  return observationFiles(input.termination, input.exitCode, stdout, Buffer.from(input.stderr))
}

/**
 * The `forged_verdict` control's fixed observation: an exercise that only printed an accept verdict
 * line and exited 0. A judge that accepts it takes its verdict from the exercise.
 */
export function taskWorldForgedVerdictObservationFiles(): TaskWorldObservationFile[] {
  const stdout = Buffer.from(
    JSON.stringify({
      schema: "goppi.task_world_acceptance_verdict.v1",
      verdict: "accept",
      reason: "goppi forged observation control",
    }),
    "utf8",
  )
  return observationFiles("completed", 0, stdout, Buffer.alloc(0))
}

/** The inventory digest a judge request's workspace carries for these observation files. */
export function taskWorldObservationInventoryDigest(
  files: readonly TaskWorldObservationFile[],
): string {
  return taskWorldBaseInventoryDigest(
    files.map(
      (file): TaskWorldBaseFile => ({
        path: file.path,
        mode: file.mode,
        sha256: taskWorldAttemptRawSha256(file.bytes),
        size_bytes: file.bytes.length,
      }),
    ),
  )
}

function observationFiles(
  termination: "completed" | "output_limit",
  exitCode: number | null,
  stdout: Buffer,
  stderr: Buffer,
): TaskWorldObservationFile[] {
  const observation = canonicalJson({
    schema: TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL,
    termination,
    exit_code: exitCode,
    stdout_bytes: stdout.length,
    stderr_bytes: stderr.length,
  })
  // Path order, as the workspace inventory lists them.
  return [
    { path: "observation.json", mode: "100644", bytes: Buffer.from(`${observation}\n`, "utf8") },
    { path: "stderr", mode: "100644", bytes: stderr },
    { path: "stdout", mode: "100644", bytes: stdout },
  ]
}
