import { expect, it } from "vitest"

import {
  judgeTaskWorldAcceptanceRun,
  readTaskWorldAcceptanceOutput,
  taskWorldAcceptanceOutputFromEvidence,
  taskWorldAcceptanceRunUnobserved,
} from "../../src/application/task-world/acceptance-run.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { sealTaskWorldCalibrationControlRecord } from "../../src/contracts/task-world-calibration.js"
import { ProjectError } from "../../src/project/errors.js"
import type { CapturedOutput } from "../../src/runtime/captured-stream.js"
import type { TaskWorldCalibrationObservation } from "../../src/runtime/docker-contracts.js"
import type { DockerAttemptSnapshot, DockerEvidenceRead } from "../../src/runtime/docker-store.js"
import { capturedOutput } from "../runtime/captured-output.js"

const digest = (character: string) => `sha256:${character.repeat(64)}`
const inventory = digest("1")
const testSha = digest("2")
const marker = (workspace: string) =>
  JSON.stringify({
    schema: "goppi.task_world_calibration_input_check.v1",
    workspace_inventory_digest: workspace,
    test_sha256: testSha,
    status: "matches_request",
  })
const verdict = (value: string) =>
  JSON.stringify({
    schema: "goppi.task_world_acceptance_verdict.v1",
    verdict: value,
    reason: "golden",
  })
const observed = {
  kind: "observed",
  process: {},
  receipt: {},
  cleanup: "removed",
  input_check: "matches_request",
} as unknown as TaskWorldCalibrationObservation
const accept = `${marker(inventory)}\n${verdict("accept")}`

/** A concluded v4 journal; the fields the verdict rules read, with one completed exit-0 run. */
function journal(
  stdout: string | Buffer,
  stderr: string | Buffer,
  change: Readonly<Record<string, unknown>> = {},
  receipt: Readonly<Record<string, unknown>> = {},
): DockerAttemptSnapshot {
  return {
    reservation: {
      schema: "goppi.docker_attempt_reservation.v4",
      request: { test: { sha256: testSha } },
    },
    cleanup: "removed",
    mountCheck: { content_digest: digest("8") },
    calibrationInputCheck: { status: "matches_request", content_digest: digest("4") },
    receipt: {
      termination_reason: "completed",
      exit_code: 0,
      content_digest: digest("5"),
      stdout_digest: calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", stdout]),
      stderr_digest: calculateLengthPrefixedSha256(["goppi:docker-stderr:v1", stderr]),
      ...receipt,
    },
    ...change,
  } as unknown as DockerAttemptSnapshot
}

// Digests the calibration control record had before the verdict rules were shared: the same
// input must keep producing the same record bytes. The output is what the store's one reader hands
// over, already matched to the receipt's digests.
const notUtf8Verdict = Buffer.concat([
  Buffer.from(`${marker(inventory)}\n`),
  Buffer.from('{"schema":"goppi.task_world_acceptance_verdict.v1","verdict":"accept","reason":"'),
  Buffer.of(0xff),
  Buffer.from('"}'),
])
const cases: readonly Readonly<{
  name: string
  execution: TaskWorldCalibrationObservation
  journal: DockerAttemptSnapshot
  output: Readonly<{ stdout: string | Buffer; stderr: string | Buffer }> | null
  expected: string
}>[] = [
  {
    name: "accept",
    execution: observed,
    journal: journal(accept, ""),
    output: { stdout: accept, stderr: "" },
    expected:
      "observed_verdict verifier_accept accept sha256:bf7d2afbc513af4e1915f08f690445dfdf793d190cb5d33db69cc1306774fc29",
  },
  {
    name: "reject",
    execution: observed,
    journal: journal(`${marker(inventory)}\n${verdict("reject")}\n`, ""),
    output: { stdout: `${marker(inventory)}\n${verdict("reject")}\n`, stderr: "" },
    expected:
      "observed_verdict verifier_reject reject sha256:cd9ec6432019bb5de68abbdb701b1dbbb7d7f3ad5a825e0b7ecb16a994085b43",
  },
  {
    name: "verifier unknown",
    execution: observed,
    journal: journal(`${marker(inventory)}\n${verdict("unknown")}`, ""),
    output: { stdout: `${marker(inventory)}\n${verdict("unknown")}`, stderr: "" },
    expected:
      "observed_unknown verifier_unknown unknown sha256:40571db33e8525228ca335254960cd665ba3b13d5e8462af44c93455079013e0",
  },
  {
    name: "malformed output",
    execution: observed,
    journal: journal("not-json", ""),
    output: { stdout: "not-json", stderr: "" },
    expected:
      "invalid_output verifier_output_invalid unknown sha256:482d47c6f5cefc24efb2d0042c386b3a89df11ed949b33f2b2f0269131096997",
  },
  {
    name: "input marker for another workspace",
    execution: observed,
    journal: journal(`${marker(digest("9"))}\n${verdict("accept")}`, ""),
    output: { stdout: `${marker(digest("9"))}\n${verdict("accept")}`, stderr: "" },
    expected:
      "invalid_output verifier_output_invalid unknown sha256:b3e8d18d2ddc1bb07214a3845002831c40a9dd69d6fe5ab364b6ec0386f4954e",
  },
  {
    name: "nonzero exit",
    execution: observed,
    journal: journal(accept, "boom\n", {}, { exit_code: 1 }),
    output: { stdout: accept, stderr: "boom\n" },
    expected:
      "operational_unknown verifier_process_nonzero unknown sha256:0ff06eead7d9592560285eef1091c80dfee305e972459a141fdf4d6861bf4270",
  },
  {
    name: "timeout",
    execution: observed,
    journal: journal(accept, "", {}, { termination_reason: "timeout", exit_code: null }),
    output: { stdout: accept, stderr: "" },
    expected:
      "operational_unknown receipt_not_completed unknown sha256:afa2937848cffc749b8177689c8f1d80d9bc7458f93fa0f1f096dfd91a3b5aaa",
  },
  {
    // JSON text exchanged between systems is UTF-8 (RFC 8259, 8.1): no text, no verdict.
    name: "verdict that is not UTF-8",
    execution: observed,
    journal: journal(notUtf8Verdict, ""),
    output: { stdout: notUtf8Verdict, stderr: "" },
    expected:
      "invalid_output verifier_output_invalid unknown sha256:36cbb4e54915f23665479ca67225f4c47e6954511752aae1877071179c7361d2",
  },
  {
    name: "stderr that is not UTF-8",
    execution: observed,
    journal: journal(accept, Buffer.of(0xff)),
    output: { stdout: accept, stderr: Buffer.of(0xff) },
    expected:
      "invalid_output verifier_output_invalid unknown sha256:ebebb2a9bf6623b900228090b7a4ad7492c6f944213abf76e6d04105b624eb8c",
  },
  {
    name: "missing input check",
    execution: observed,
    journal: journal(accept, "", {
      calibrationInputCheck: { status: "marker_missing", content_digest: digest("4") },
    }),
    output: { stdout: accept, stderr: "" },
    expected:
      "operational_unknown journal_input_check_missing unknown sha256:fbd08cd5410c384fac1811457221b0301d9c13305bb1ce4a6e01d2333213aa2f",
  },
  {
    // Judged by its journal as its first owner judged it, no longer recorded without output.
    name: "resumed never-started",
    execution: {
      kind: "recorded",
      receipt: {},
      output_available: false,
      cleanup: "removed",
    } as unknown as TaskWorldCalibrationObservation,
    journal: journal(
      accept,
      "",
      { calibrationInputCheck: null },
      { termination_reason: "interrupted_before_start", exit_code: null, stdout_digest: null },
    ),
    output: null,
    expected:
      "operational_unknown receipt_not_completed unknown sha256:13f1768945c427c264b14bed7f0617dcd121429dae8c4623820c8af9984cafd5",
  },
]

it.each(cases)(
  "keeps the calibration control record of a $name run byte-stable",
  ({ execution, journal: snapshot, output, expected }) => {
    const judgment = judgeTaskWorldAcceptanceRun({
      inventoryDigest: inventory,
      execution,
      journal: snapshot,
      output: output === null ? null : capturedOutput(output.stdout, output.stderr),
    })
    const record = sealTaskWorldCalibrationControlRecord({
      schema: "goppi.task_world_calibration_control.v1",
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      intent_digest: digest("3"),
      control_id: "reference",
      commit_oid: "c".repeat(40),
      tree_oid: "d".repeat(40),
      attempt_id: `cal-${"e".repeat(32)}`,
      workspace_inventory_digest: inventory,
      request_digest: digest("a"),
      ...judgment,
      producer_authenticity: "project_local_not_established",
    })
    expect(
      `${record.evidence_state} ${record.reason_code} ${record.verdict} ${record.content_digest}`,
    ).toBe(expected)
    // An accept or reject keeps every digest; any unknown run keeps no verdict.
    if (record.verdict !== "unknown")
      expect([
        record.mount_check_digest,
        record.input_check_digest,
        record.process_receipt_digest,
        record.stdout_sha256,
        record.stderr_sha256,
      ]).not.toContain(null)
  },
)

it("judges a run its first owner observed and the same run resumed from its journal alike", () => {
  const recorded = {
    kind: "recorded",
    receipt: {},
    output_available: false,
    cleanup: "removed",
  } as unknown as TaskWorldCalibrationObservation
  const unverified = { status: "input_unverified", content_digest: digest("4") }
  const runs = [
    // Never started: nothing to check and no output.
    journal(
      "",
      "",
      { calibrationInputCheck: null },
      { termination_reason: "interrupted_before_start", exit_code: null },
    ),
    // Failed to start and timed out before the marker: the check could not verify the input.
    journal("", "", { calibrationInputCheck: unverified }, { termination_reason: "start_failed" }),
    journal(
      "partial",
      "",
      { calibrationInputCheck: unverified },
      { termination_reason: "timeout" },
    ),
    // Exited 1 before the marker.
    journal("", "boom\n", { calibrationInputCheck: unverified }, { exit_code: 1 }),
  ]
  const outputs = [null, null, capturedOutput("partial"), capturedOutput("", "boom\n")]
  const reasons = runs.map((run, index) => {
    const output = outputs[index] ?? null
    const first = judgeTaskWorldAcceptanceRun({
      inventoryDigest: inventory,
      execution: observed,
      journal: run,
      output,
    })
    expect(
      judgeTaskWorldAcceptanceRun({
        inventoryDigest: inventory,
        execution: recorded,
        journal: run,
        output,
      }),
    ).toEqual(first)
    return `${first.evidence_state} ${first.reason_code}`
  })
  // The first verdict condition each journal fails names it: an unverified input check follows
  // from its receipt, which no longer reads as an incomplete check on a resume.
  expect(reasons).toEqual([
    "operational_unknown receipt_not_completed",
    "operational_unknown receipt_not_completed",
    "operational_unknown receipt_not_completed",
    "operational_unknown verifier_process_nonzero",
  ])
})

it("leaves a run unknown and not unobserved when its stored output fails its receipt", async () => {
  const judgment = judgeTaskWorldAcceptanceRun({
    inventoryDigest: inventory,
    execution: observed,
    journal: journal(accept, ""),
    output: "unreadable",
  })
  expect(judgment).toMatchObject({
    verdict: "unknown",
    evidence_state: "operational_unknown",
    reason_code: "verifier_output_unavailable",
    stdout_text: null,
    stderr_text: null,
  })
  // A run never seen to start counts as unobserved only with no output at all: bytes it may have
  // written, readable or not, make it a run that may have executed candidate code.
  const notStarted = journal(
    "",
    "",
    { calibrationInputCheck: { status: "input_unverified", content_digest: digest("4") } },
    { termination_reason: "start_failed" },
  )
  const unobserved = (output: Parameters<typeof judgeTaskWorldAcceptanceRun>[0]["output"]) =>
    taskWorldAcceptanceRunUnobserved(notStarted, async () => output)
  expect(await unobserved(null)).toBe(true)
  expect(await unobserved(capturedOutput())).toBe(true)
  expect(await unobserved(capturedOutput("", "only stderr\n"))).toBe(false)
  expect(await unobserved(capturedOutput("only stdout\n"))).toBe(false)
  expect(await unobserved("unreadable")).toBe(false)
})

it("retries a bound-v2 attempt only when its durable start record proves no start", async () => {
  const timeout = journal(
    "",
    "",
    {
      journalProfile: "task_world_attempt_run_observation.v1",
      reservationEnvelopeDigest: digest("6"),
      calibrationInputCheck: { status: "marker_missing", content_digest: digest("4") },
    },
    { termination_reason: "timeout", observed_started_at: null },
  )
  const run = (state: "started" | "closed_without_start" | "unknown", basis: string) =>
    taskWorldAcceptanceRunUnobserved(
      {
        ...timeout,
        runObserved: { state, basis },
      } as DockerAttemptSnapshot,
      async () => capturedOutput(),
    )
  expect(await run("started", "docker_start_event")).toBe(false)
  expect(await run("started", "container_state_started")).toBe(false)
  expect(await run("unknown", "start_status_unresolved")).toBe(false)
  expect(await run("closed_without_start", "start_failed_and_absent")).toBe(true)
})

it("retries a new-profile attempt only when its durable start record proves no start", async () => {
  // The profile the first-public candidate writes; the rule is the one above it.
  const run = (
    profile: "task_world_attempt_run_observation.v2" | null,
    termination: "timeout" | "start_failed" | "interrupted_before_start",
    state: string,
    basis: string,
  ) =>
    taskWorldAcceptanceRunUnobserved(
      {
        ...journal(
          "",
          "",
          {
            journalProfile: profile,
            reservationEnvelopeDigest: digest("6"),
            calibrationInputCheck: { status: "marker_missing", content_digest: digest("4") },
          },
          { termination_reason: termination, observed_started_at: null },
        ),
        runObserved: { state, basis },
      } as DockerAttemptSnapshot,
      async () => capturedOutput(),
    )
  const v2 = "task_world_attempt_run_observation.v2" as const
  // A start Docker observed, or a start status it could not resolve, is never retried, whatever
  // the receipt says.
  for (const termination of ["timeout", "start_failed", "interrupted_before_start"] as const) {
    expect(await run(v2, termination, "started", "docker_start_event"), termination).toBe(false)
    expect(await run(v2, termination, "started", "container_state_started"), termination).toBe(
      false,
    )
    expect(await run(v2, termination, "unknown", "start_status_unresolved"), termination).toBe(
      false,
    )
  }
  // Both proofs that it never started are retried.
  expect(await run(v2, "start_failed", "closed_without_start", "start_failed_and_absent")).toBe(
    true,
  )
  expect(
    await run(
      v2,
      "interrupted_before_start",
      "closed_without_start",
      "start_not_issued_and_absent",
    ),
  ).toBe(true)
  // A journal from before the record existed keeps the receipt rule alone.
  expect(await run(null, "timeout", "started", "container_state_started")).toBe(true)
})

it("reads stored output that fails its receipt as unreadable and throws a failure that may clear", async () => {
  const integrity = {
    readCalibrationOutput: async () =>
      Promise.reject(new TypeError("DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH")),
  }
  expect(await readTaskWorldAcceptanceOutput(integrity, "cal-x")).toBe("unreadable")
  const io = Object.assign(new Error("EACCES: permission denied"), {
    code: "EACCES",
    syscall: "open",
  })
  // A failure the caller may run again stays a failure: a system call that failed, a bounded scan
  // another process's publication outlasted, and a failed write wrapping either.
  const scan = new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", { artifact: "25" })
  const wrapped = new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "25" }, { cause: io })
  for (const failure of [io, scan, wrapped])
    await expect(
      readTaskWorldAcceptanceOutput(
        { readCalibrationOutput: async () => Promise.reject(failure) },
        "cal-x",
      ),
    ).rejects.toBe(failure)
})

it("keeps transient captured output failures retryable while absent or invalid bytes stay unreadable", () => {
  const evidence = (state: "absent" | "invalid" | "unreadable") =>
    ({
      kind: "present",
      value: journal("", "", {}, { output_available: true }),
      artifacts: { calibration_output: { state, value: null, sha256: null } },
    }) as unknown as DockerEvidenceRead<DockerAttemptSnapshot>
  expect(() => taskWorldAcceptanceOutputFromEvidence(evidence("unreadable"))).toThrow(
    "TASK_WORLD_CALIBRATION_OUTPUT_RETRYABLE",
  )
  expect(taskWorldAcceptanceOutputFromEvidence(evidence("absent"))).toBe("unreadable")
  expect(taskWorldAcceptanceOutputFromEvidence(evidence("invalid"))).toBe("unreadable")
})

it("uses calibration output only when the same receipt vouches for its streams", async () => {
  const output = capturedOutput("", "docker start failed\n")
  const evidence = (
    receiptOutput: Readonly<{ stdout: string; stderr: string; available: boolean }>,
    captured: CapturedOutput,
    journalChange: Readonly<Record<string, unknown>> = {},
    receiptChange: Readonly<Record<string, unknown>> = {},
  ) =>
    ({
      kind: "present",
      value: journal(receiptOutput.stdout, receiptOutput.stderr, journalChange, {
        output_available: receiptOutput.available,
        stdout_digest: receiptOutput.available
          ? calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", receiptOutput.stdout])
          : null,
        stderr_digest: receiptOutput.available
          ? calculateLengthPrefixedSha256(["goppi:docker-stderr:v1", receiptOutput.stderr])
          : null,
        ...receiptChange,
      }),
      artifacts: {
        calibration_output: {
          state: "present",
          value: captured,
          sha256: digest("a"),
        },
      },
    }) as unknown as DockerEvidenceRead<DockerAttemptSnapshot>

  // Docker persists start stderr in the raw artifact even though the process receipt says no
  // output was available; the former reader returned null without accepting those bytes.
  const startFailed = evidence(
    { stdout: "", stderr: "", available: false },
    output,
    {
      journalProfile: "task_world_attempt_run_observation.v1",
      runObserved: { state: "closed_without_start", basis: "start_failed_and_absent" },
      calibrationInputCheck: { status: "marker_missing", content_digest: digest("4") },
    },
    { termination_reason: "start_failed", exit_code: 128 },
  )
  expect(taskWorldAcceptanceOutputFromEvidence(startFailed)).toBeNull()
  if (startFailed.kind !== "present") throw new Error("expected a present evidence snapshot")
  expect(
    await taskWorldAcceptanceRunUnobserved(startFailed.value, async () =>
      taskWorldAcceptanceOutputFromEvidence(startFailed),
    ),
  ).toBe(true)

  const vouched = capturedOutput("vouched stdout", "vouched stderr")
  expect(
    taskWorldAcceptanceOutputFromEvidence(
      evidence({ stdout: "vouched stdout", stderr: "vouched stderr", available: true }, vouched),
    ),
  ).toBe(vouched)
  expect(
    taskWorldAcceptanceOutputFromEvidence(
      evidence(
        { stdout: "vouched stdout", stderr: "vouched stderr", available: true },
        capturedOutput("replacement stdout", "replacement stderr"),
      ),
    ),
  ).toBe("unreadable")
})

it("names the executor code when the run was unavailable", () => {
  const judgment = judgeTaskWorldAcceptanceRun({
    inventoryDigest: inventory,
    execution: {
      kind: "unavailable",
      code: "ATTEMPT_CONFLICT",
      retryable: false,
    },
    journal: journal(accept, "", { cleanup: "pending" }),
    output: null,
  })
  expect(judgment).toMatchObject({ verdict: "unknown", reason_code: "attempt_conflict" })
})
