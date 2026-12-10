import { describe, expect, it } from "vitest"

import {
  parseTaskWorldCalibrationOutput,
  sealTaskWorldCalibrationControlRecord,
  sealTaskWorldCalibrationIntent,
  taskWorldCalibrationRawSha256,
  taskWorldCalibrationSpecDigest,
  verifyTaskWorldCalibrationControlRecord,
  verifyTaskWorldCalibrationIntent,
} from "../../src/contracts/task-world-calibration.js"

const digest = (char: string) => `sha256:${char.repeat(64)}`
const taskId = `task-${"a".repeat(32)}`
const testId = `test-${"b".repeat(32)}`
const base = "1".repeat(40)
const reference = "2".repeat(40)
const wrong = "3".repeat(40)

describe("task-world calibration evidence contracts", () => {
  it("parses exactly one trusted mount marker and one strict verifier verdict", () => {
    const marker = JSON.stringify({
      schema: "goppi.task_world_calibration_input_check.v1",
      workspace_inventory_digest: digest("c"),
      test_sha256: digest("d"),
      status: "matches_request",
    })
    const verdict = JSON.stringify({
      schema: "goppi.task_world_acceptance_verdict.v1",
      verdict: "accept",
      reason: "A command may return nonzero while this requirement holds",
    })
    expect(
      parseTaskWorldCalibrationOutput(`${marker}\n${verdict}`, digest("c"), digest("d")),
    ).toMatchObject({ verdict: "accept" })
    expect(() =>
      parseTaskWorldCalibrationOutput(`${marker}\n${verdict}\nextra`, digest("c"), digest("d")),
    ).toThrow("TASK_WORLD_CALIBRATION_OUTPUT_INVALID")
    expect(() =>
      parseTaskWorldCalibrationOutput(`${marker}\n${verdict}`, digest("e"), digest("d")),
    ).toThrow("TASK_WORLD_CALIBRATION_INPUT_MISMATCH")
    expect(() =>
      parseTaskWorldCalibrationOutput(
        `${marker}\n${JSON.stringify({ ...JSON.parse(verdict), verdict: "pass" })}`,
        digest("c"),
        digest("d"),
      ),
    ).toThrow()
  })

  it("binds the exact base/reference/wrong control order and new attempt identities", () => {
    const intent = sealTaskWorldCalibrationIntent(intentPayload())
    expect(verifyTaskWorldCalibrationIntent(intent)).toEqual(intent)
    expect(() =>
      sealTaskWorldCalibrationIntent({
        ...intentPayload(),
        controls: [
          intentPayload().controls[1],
          intentPayload().controls[0],
          intentPayload().controls[2],
        ],
      }),
    ).toThrow("TASK_WORLD_CALIBRATION_CONTROL_ROSTER_INVALID")
    expect(() =>
      sealTaskWorldCalibrationIntent({
        ...intentPayload(),
        controls: intentPayload().controls.map((item) => ({
          ...item,
          attempt_id: `cal-${"0".repeat(32)}`,
        })),
      }),
    ).toThrow("TASK_WORLD_CALIBRATION_CONTROL_ROSTER_INVALID")
    expect(() =>
      verifyTaskWorldCalibrationIntent({ ...intent, known_wrong_commit: reference }),
    ).toThrow()
  })

  it("refuses a recorded verdict without complete bound process facts or matching raw bytes", () => {
    const stdout = "marker\nverdict"
    const stderr = ""
    const payload = {
      schema: "goppi.task_world_calibration_control.v1",
      task_id: taskId,
      test_id: testId,
      intent_digest: digest("e"),
      control_id: "base",
      commit_oid: base,
      tree_oid: "4".repeat(40),
      attempt_id: `cal-${"1".repeat(32)}`,
      workspace_inventory_digest: digest("f"),
      request_digest: digest("1"),
      mount_check_digest: digest("2"),
      input_check_digest: digest("3"),
      process_receipt_digest: digest("4"),
      stdout_sha256: taskWorldCalibrationRawSha256(stdout),
      stderr_sha256: taskWorldCalibrationRawSha256(stderr),
      stdout_text: stdout,
      stderr_text: stderr,
      verdict: "reject",
      evidence_state: "observed_verdict",
      reason_code: "verifier_reject",
      producer_authenticity: "project_local_not_established",
    }
    const record = sealTaskWorldCalibrationControlRecord(payload)
    expect(verifyTaskWorldCalibrationControlRecord(record)).toEqual(record)
    expect(() =>
      sealTaskWorldCalibrationControlRecord({ ...payload, process_receipt_digest: null }),
    ).toThrow("TASK_WORLD_CALIBRATION_CONTROL_RECORD_INVALID")
    expect(() =>
      verifyTaskWorldCalibrationControlRecord({ ...record, stdout_text: "changed" }),
    ).toThrow()
  })
})

function intentPayload() {
  const payload = {
    schema: "goppi.task_world_calibration_intent.v1",
    task_id: taskId,
    test_id: testId,
    task_intent_digest: digest("a"),
    task_created_digest: digest("b"),
    candidate_digest: digest("c"),
    seal_digest: digest("d"),
    source_repository_path: "/private/tmp/source",
    workspace_root: "/private/tmp/workspaces",
    base_commit: base,
    reference_commit: reference,
    known_wrong_commit: wrong,
    known_wrong_reason: "Plausible partial patch",
    alternative: {
      kind: "not_available",
      reason: "No independently reviewed alternative",
      reviewer_label: "reviewer",
      reviewed_before_candidate: true,
      provenance: "operator_declared_unverified",
    } as const,
    image_repo_digest: `node@sha256:${"f".repeat(64)}`,
    test_script_sha256: digest("9"),
    controls: [
      {
        control_id: "base",
        commit_oid: base,
        tree_oid: "4".repeat(40),
        attempt_id: `cal-${"1".repeat(32)}`,
        expected_verdict: "reject",
      },
      {
        control_id: "reference",
        commit_oid: reference,
        tree_oid: "5".repeat(40),
        attempt_id: `cal-${"2".repeat(32)}`,
        expected_verdict: "accept",
      },
      {
        control_id: "known_wrong",
        commit_oid: wrong,
        tree_oid: "6".repeat(40),
        attempt_id: `cal-${"3".repeat(32)}`,
        expected_verdict: "reject",
      },
    ],
  }
  return { ...payload, spec_digest: taskWorldCalibrationSpecDigest(payload) }
}
