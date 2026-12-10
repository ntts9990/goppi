import type {
  TaskWorldExerciseRunEvidence,
  TaskWorldJudgeRunEvidence,
} from "../../contracts/task-world-acceptance.js"
import {
  type TaskWorldAcceptanceRunReason,
  taskWorldAttemptRawSha256,
} from "../../contracts/task-world-attempt-evaluation.js"
import {
  parseTaskWorldCalibrationOutput,
  type TaskWorldCalibrationControlRecord,
  taskWorldCalibrationRawSha256,
  taskWorldOutputNamesVerdictProtocol,
} from "../../contracts/task-world-calibration.js"
import { storageFailureMayClear } from "../../project/errors.js"
import type { CapturedOutput } from "../../runtime/captured-stream.js"
import type {
  DockerErrorCode,
  TaskWorldCalibrationObservation,
  TaskWorldDockerExecutor,
  TaskWorldDockerRequestV4,
  TaskWorldDockerRequestV4Isolated,
} from "../../runtime/docker-contracts.js"
import {
  type DockerAttemptReader,
  type DockerAttemptSnapshot,
  type DockerEvidenceRead,
  dockerJournalRequiresRunObservation,
  dockerSnapshotRefused,
  inputCheckExpected,
  openDockerAttemptReader,
  taskWorldCalibrationOutputFromEvidence,
} from "../../runtime/docker-store.js"
import {
  type TaskWorldObservationFile,
  taskWorldExerciseObservation,
} from "../../runtime/task-world-exercise-observation.js"

// Every lower-cased executor code is a listed run reason; this fails to compile if either drifts.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const executorCodesListed: Same<
  Lowercase<DockerErrorCode>,
  Extract<TaskWorldAcceptanceRunReason, Lowercase<DockerErrorCode>>
> = true
void executorCodesListed

/** What one concluded v4 test run establishes; calibration controls and attempt acceptance share it. */
export type TaskWorldAcceptanceRunJudgment = Readonly<{
  verdict: "accept" | "reject" | "unknown"
  /** No new judgment is recorded without output; that state is kept only to read older records. */
  evidence_state: Exclude<
    TaskWorldCalibrationControlRecord["evidence_state"],
    "recorded_without_output"
  >
  reason_code: TaskWorldAcceptanceRunReason
  mount_check_digest: string | null
  input_check_digest: string | null
  process_receipt_digest: string | null
  stdout_sha256: string | null
  stderr_sha256: string | null
  stdout_text: string | null
  stderr_text: string | null
}>

/**
 * The verdict rules of one v4 evaluator test. Only a removed cleanup, a completed exit-0 receipt,
 * a matching loader input check, and output the receipt vouches for whose streams are UTF-8 text
 * and whose stdout parses as the input marker plus one verdict line yield accept or reject;
 * anything else is unknown with a reason code. The two streams need text for different reasons:
 * stdout holds JSON texts, which between systems are UTF-8 (RFC 8259, 8.1), and stderr because an
 * observed verdict's record keeps both streams' exact text bound to the receipt, a Goppi record
 * contract rather than JSON's. Either stream that is not UTF-8 is therefore invalid output, a
 * conservative unknown. A stream's text and digest are kept only when it is exact text; its bytes
 * stay in the stored output, which the receipt's digests name. Any other run is named by the
 * executor's refusal when it had no output, and otherwise by the first of those conditions its
 * journal fails. The executor answers a concluded run from its journal by one rule, for its first
 * owner and a resumed run alike, and an answer that may change on the next call is judged on that
 * call instead (`runTaskWorldAcceptanceTest`), so the two runs are judged alike; only a refusal
 * the journal does not record, such as a mount policy mismatch, is named by its first owner alone.
 */
export function judgeTaskWorldAcceptanceRun(
  input: Readonly<{
    inventoryDigest: string
    execution: TaskWorldCalibrationObservation
    journal: DockerAttemptSnapshot
    output: TaskWorldAcceptanceOutput
  }>,
): TaskWorldAcceptanceRunJudgment {
  const { execution, journal } = input
  const output = input.output === "unreadable" ? null : input.output
  const stdoutText = output?.stdout.exactText() ?? null
  const stderrText = output?.stderr.exactText() ?? null
  let verdict: "accept" | "reject" | "unknown" = "unknown"
  let evidenceState: TaskWorldAcceptanceRunJudgment["evidence_state"] = "operational_unknown"
  let reasonCode: TaskWorldAcceptanceRunReason
  if (
    journal.cleanup === "removed" &&
    journal.receipt?.termination_reason === "completed" &&
    journal.receipt.exit_code === 0 &&
    journal.calibrationInputCheck?.status === "matches_request" &&
    output !== null
  ) {
    try {
      if (stdoutText === null || stderrText === null)
        throw new TypeError("TASK_WORLD_CALIBRATION_OUTPUT_NOT_UTF8")
      const parsed = parseTaskWorldCalibrationOutput(
        stdoutText,
        input.inventoryDigest,
        journal.reservation.schema === "goppi.docker_attempt_reservation.v4"
          ? journal.reservation.request.test.sha256
          : "",
      )
      if (parsed.verdict === "unknown") {
        evidenceState = "observed_unknown"
        reasonCode = "verifier_unknown"
      } else {
        verdict = parsed.verdict
        evidenceState = "observed_verdict"
        reasonCode = parsed.verdict === "accept" ? "verifier_accept" : "verifier_reject"
      }
    } catch {
      evidenceState = "invalid_output"
      reasonCode = "verifier_output_invalid"
    }
  } else
    reasonCode =
      execution.kind === "unavailable" && input.output === null
        ? (execution.code.toLowerCase() as Lowercase<DockerErrorCode>)
        : journal.cleanup !== "removed"
          ? "cleanup_pending"
          : journal.receipt?.termination_reason !== "completed"
            ? "receipt_not_completed"
            : journal.receipt.exit_code !== 0
              ? "verifier_process_nonzero"
              : journal.calibrationInputCheck?.status !== "matches_request"
                ? "journal_input_check_missing"
                : "verifier_output_unavailable"
  return {
    verdict,
    evidence_state: evidenceState,
    reason_code: reasonCode,
    mount_check_digest: journal.mountCheck?.content_digest ?? null,
    input_check_digest: journal.calibrationInputCheck?.content_digest ?? null,
    process_receipt_digest: journal.receipt?.content_digest ?? null,
    stdout_sha256: stdoutText === null ? null : taskWorldCalibrationRawSha256(stdoutText),
    stderr_sha256: stderrText === null ? null : taskWorldCalibrationRawSha256(stderrText),
    stdout_text: stdoutText,
    stderr_text: stderrText,
  }
}

/**
 * What one concluded exercise run of an isolated-judge test established. `observed`: its output is
 * an observation for the judge (`taskWorldExerciseObservation`). `unknown`: no observation, so no
 * judge runs, with the reason the record names.
 */
export type TaskWorldExerciseJudgment =
  | Readonly<{
      kind: "observed"
      evidence: TaskWorldExerciseRunEvidence
      files: readonly TaskWorldObservationFile[]
      observationInventoryDigest: string
    }>
  | Readonly<{
      kind: "unknown"
      evidence: TaskWorldExerciseRunEvidence
      reasonCode: TaskWorldAcceptanceRunReason
    }>

/**
 * The exercise half of the shared verdict rules: the executor's refusal without output names the
 * run as it does a judge's, and otherwise the one observation rule decides. `recordsProtocol` keeps
 * whether the output names the verdict protocol, which calibration needs of an honest control.
 */
export function judgeTaskWorldExerciseRun(
  input: Readonly<{
    request: TaskWorldDockerRequestV4Isolated
    requestDigest: string
    execution: TaskWorldCalibrationObservation
    journal: DockerAttemptSnapshot
    output: TaskWorldAcceptanceOutput
    recordsProtocol: boolean
  }>,
): TaskWorldExerciseJudgment {
  const { journal, request } = input
  const output = input.output === "unreadable" ? null : input.output
  const receipt = journal.receipt
  const evidence: TaskWorldExerciseRunEvidence = {
    attempt_id: request.attempt_id,
    request_digest: input.requestDigest,
    workspace_inventory_digest: request.workspace.inventory_digest,
    loader_source_sha256: taskWorldAttemptRawSha256(request.argv[2]),
    mount_check_digest: journal.mountCheck?.content_digest ?? null,
    input_check_digest: journal.calibrationInputCheck?.content_digest ?? null,
    process_receipt_digest: receipt?.content_digest ?? null,
    termination_reason: receipt?.termination_reason ?? null,
    exit_code: receipt?.exit_code ?? null,
    emits_verdict_protocol:
      input.recordsProtocol && output !== null
        ? taskWorldOutputNamesVerdictProtocol({
            stdout: output.stdout.bytes(),
            stderr: output.stderr.bytes(),
          })
        : null,
  }
  // As the shared verdict rules name a run the executor refused without output.
  if (input.execution.kind === "unavailable" && input.output === null)
    return {
      kind: "unknown",
      evidence,
      reasonCode: input.execution.code.toLowerCase() as Lowercase<DockerErrorCode>,
    }
  const observation = taskWorldExerciseObservation(journal, input.output)
  return observation.kind === "observed"
    ? {
        kind: "observed",
        evidence,
        files: observation.files,
        observationInventoryDigest: observation.inventoryDigest,
      }
    : { kind: "unknown", evidence, reasonCode: observation.reason }
}

/** A concluded judge run's evidence for a v2 record: its request, journal and the shared judgment. */
export function taskWorldJudgeRunEvidence(
  input: Readonly<{
    request: TaskWorldDockerRequestV4Isolated
    requestDigest: string
    journal: DockerAttemptSnapshot
    judgment: TaskWorldAcceptanceRunJudgment
  }>,
): TaskWorldJudgeRunEvidence {
  const { journal, judgment, request } = input
  return {
    attempt_id: request.attempt_id,
    request_digest: input.requestDigest,
    workspace_inventory_digest: request.workspace.inventory_digest,
    loader_source_sha256: taskWorldAttemptRawSha256(request.argv[2]),
    mount_check_digest: judgment.mount_check_digest,
    input_check_digest: judgment.input_check_digest,
    process_receipt_digest: judgment.process_receipt_digest,
    termination_reason: journal.receipt?.termination_reason ?? null,
    exit_code: journal.receipt?.exit_code ?? null,
    stdout_sha256: judgment.stdout_sha256,
    stderr_sha256: judgment.stderr_sha256,
    stdout_text: judgment.stdout_text,
    stderr_text: judgment.stderr_text,
  }
}

/**
 * A concluded v4 run whose start was never observed, so it established nothing about the code it
 * would have run: Docker reports it interrupted before its start, failed to start, or timed out
 * with no observed start; the fixed loader's input marker was not seen; and the receipt vouches for
 * no output beyond empty streams. Any other concluded run may have executed candidate code. For a
 * journal that records its start, only a record of `closed_without_start` counts as never started.
 * The start is Docker's report: a container that ran briefly without output while Docker reported
 * no start would count as unobserved and be run again, a narrow race this cannot rule out. The
 * stored output is read only when the rest leaves the answer open; bytes that fail their receipt's
 * vouching are output the run may have written, so such a run is not unobserved.
 */
export async function taskWorldAcceptanceRunUnobserved(
  journal: DockerAttemptSnapshot,
  readOutput: () => Promise<TaskWorldAcceptanceOutput>,
): Promise<boolean> {
  const receipt = journal.receipt
  if (receipt === null || journal.cleanup !== "removed") return false
  if (
    dockerJournalRequiresRunObservation(journal.journalProfile) &&
    journal.runObserved?.state !== "closed_without_start"
  )
    return false
  const notStarted =
    receipt.termination_reason === "interrupted_before_start" ||
    receipt.termination_reason === "start_failed" ||
    // Reads receipts sealed before E4a-0, whose deadline counted from the start call: one that
    // passed before any start is a timeout without a start time. It also takes a later timeout that
    // followed Docker's start event but whose end only the removal confirmed, so it has no start
    // time either. Such a run counts only without the input marker and with empty output: the fixed
    // loader prints that marker before it imports the test, so the test never ran. The journal's
    // start record tells the two apart where the journal carries one: a record of `started` or
    // `unknown` is settled above, and what follows decides a journal without a record or with
    // one of `closed_without_start`.
    (receipt.termination_reason === "timeout" && receipt.observed_started_at === null)
  if (!notStarted || journal.calibrationInputCheck?.status === "matches_request") return false
  const output = await readOutput()
  if (output === "unreadable") return false
  return output === null || output.stdout.byteLength + output.stderr.byteLength === 0
}

/**
 * A run's stored output as the shared rules read it: the streams its receipt vouches for, null when
 * it vouches for none, or `unreadable` when the stored bytes fail that vouching, which no retry
 * repairs: a verdict then stays unknown and the run counts as one that may have run. A failure that
 * may clear (`storageFailureMayClear`) is thrown, as is a snapshot the reader refused, which is the
 * caller's error and says nothing about the run.
 */
export type TaskWorldAcceptanceOutput = CapturedOutput | null | "unreadable"

export async function readTaskWorldAcceptanceOutput(
  reader: Pick<DockerAttemptReader, "readCalibrationOutput">,
  attemptId: string,
  snapshot?: DockerAttemptSnapshot,
): Promise<TaskWorldAcceptanceOutput> {
  try {
    return await reader.readCalibrationOutput(attemptId, snapshot)
  } catch (cause) {
    if (storageFailureMayClear(cause) || dockerSnapshotRefused(cause)) throw cause
    return "unreadable"
  }
}

/** The output captured by the same Docker evidence read that supplied the concluded journal. */
export function taskWorldAcceptanceOutputFromEvidence(
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
): TaskWorldAcceptanceOutput {
  return taskWorldCalibrationOutputFromEvidence(evidence)
}

/**
 * Runs one v4 test, or resumes it under its attempt ID, the way calibration controls and attempt
 * acceptance share: an unfinished journal whose owner may be gone, or a pending cleanup, is
 * recovered once and the attempt re-read. `concluded` stays null until the journal has a receipt,
 * a removed cleanup and, while one is expected (`inputCheckExpected`), its input check, and while
 * the executor's answer is one that may change on the next call (`retryable`); nothing may be
 * recorded before then. Its output is read only through the store's vouched reader. An aborted
 * `signal` reserves nothing new, and stops a started run through the executor's own end.
 */
export async function runTaskWorldAcceptanceTest(
  input: Readonly<{
    executor: TaskWorldDockerExecutor
    projectRoot: string
    request: TaskWorldDockerRequestV4
    signal?: AbortSignal
  }>,
): Promise<
  Readonly<{
    execution: TaskWorldCalibrationObservation
    concluded: Readonly<{
      journal: DockerAttemptSnapshot
      evidence: DockerEvidenceRead<DockerAttemptSnapshot>
    }> | null
    /** Whether the attempt has a journal: a refusal without one ended before its reservation. */
    journaled: boolean
  }>
> {
  const { executor, request } = input
  const options = input.signal === undefined ? undefined : { signal: input.signal }
  // The v4 owner runs a calibration control and a sealed attempt patch alike.
  let execution = await executor.executeTaskWorldCalibration(request, options)
  const reader = await openDockerAttemptReader(input.projectRoot)
  let evidence = await reader.inspectEvidence(request.attempt_id)
  let journal = evidence.kind === "present" ? evidence.value : null
  if (
    (journal !== null &&
      journal.receipt === null &&
      execution.kind === "unavailable" &&
      execution.code === "ATTEMPT_IN_PROGRESS") ||
    (journal?.receipt !== null && journal?.cleanup === "pending")
  ) {
    const recovered = await executor.recoverTaskWorldCalibration(request.attempt_id)
    execution =
      recovered.kind === "unavailable" &&
      recovered.code === "MOUNT_POLICY_MISMATCH" &&
      recovered.detail === "PRE_MOUNT_START_PROFILE_UNSUPPORTED" &&
      recovered.retryable === false
        ? recovered
        : await executor.executeTaskWorldCalibration(request, options)
    evidence = await reader.inspectEvidence(request.attempt_id)
    journal = evidence.kind === "present" ? evidence.value : null
  }
  if (
    journal === null ||
    journal.receipt === null ||
    journal.cleanup !== "removed" ||
    (journal.calibrationInputCheck === null && inputCheckExpected(journal.receipt)) ||
    (execution.kind === "unavailable" && execution.retryable)
  )
    return { execution, concluded: null, journaled: journal !== null }
  return { execution, concluded: { journal, evidence }, journaled: true }
}
