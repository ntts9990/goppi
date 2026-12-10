import { createHash } from "node:crypto"
import { rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { readTaskWorldTaskPrivateResult } from "../../src/application/task-world/task-result.js"
import { readTaskWorldTaskSnapshot } from "../../src/application/task-world/task-service.js"
import {
  sealTaskWorldTaskPrivateResult,
  verifyTaskWorldTaskPrivateResult,
} from "../../src/contracts/task-world-task-private-result.js"
import {
  sealTaskWorldTaskResult,
  type TaskWorldTaskResult,
} from "../../src/contracts/task-world-task-result.js"
import { CapturedStream } from "../../src/runtime/captured-stream.js"
import {
  type DockerReservationV5,
  openDockerAttemptReader,
  sealTaskWorldPiLedgerRecord,
} from "../../src/runtime/docker-store.js"
import {
  cleanupPiFlowFixtures,
  confirm,
  podFixture,
} from "../runtime/task-world-pi-flow-fixture.js"
import { SYNTHETIC_PI_ATTEMPT, SYNTHETIC_TASK, syntheticTaskResult } from "./task-result-fixture.js"

vi.mock("../../src/application/task-world/task-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-service.js")>()),
  readTaskWorldTaskSnapshot: vi.fn(),
}))
const readSnapshot = vi.mocked(readTaskWorldTaskSnapshot)

beforeEach(() => {
  readSnapshot.mockReset()
})
afterEach(async () => {
  readSnapshot.mockReset()
  await cleanupPiFlowFixtures()
})

function dockerRead(
  candidateOutput: unknown,
  gatewayExchange?: unknown,
  attemptId = SYNTHETIC_PI_ATTEMPT,
) {
  const output = candidateOutput as Readonly<{ kind: string; content_digest?: string }>
  const stored = output.kind === "recorded" || output.kind === "withheld"
  const hasGateway = gatewayExchange !== undefined
  const profile = hasGateway ? "pi_socket_v2" : "pi_socket_fixture_v1"
  const requestDigest = `sha256:${"c".repeat(64)}`
  const reservation = {
    schema: "goppi.docker_attempt_reservation.v5",
    attempt_id: attemptId,
    request_digest: requestDigest,
    request: { profile },
  } as DockerReservationV5
  const ledgerText = [
    { task_id: SYNTHETIC_TASK, attempt_id: attemptId, request: 1, state: "admitted" },
    {
      task_id: SYNTHETIC_TASK,
      attempt_id: attemptId,
      request: 1,
      state: "forwarded",
      received_sha256: `sha256:${"a".repeat(64)}`,
      request_sha256: `sha256:${"b".repeat(64)}`,
    },
    {
      task_id: SYNTHETIC_TASK,
      attempt_id: attemptId,
      request: 1,
      state: "upstream_completed",
      upstream_status: 200,
      response_bytes: 1,
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")
    .concat("\n")
  const ledger = hasGateway
    ? sealTaskWorldPiLedgerRecord(reservation, {
        status: "collected",
        text: ledgerText,
        exchange: {
          artifact: "47-gateway-exchange.json",
          status: "collected",
          reason: null,
          content_digest: (gatewayExchange as { content_digest: string }).content_digest,
        },
        candidate_output: stored
          ? {
              artifact: "25-candidate-output.json",
              state: output.kind as "recorded" | "withheld",
              content_digest: output.content_digest ?? `sha256:${"b".repeat(64)}`,
            }
          : {
              artifact: "25-candidate-output.json",
              state: "missing",
              reason: "output_unavailable_after_recovery",
              content_digest: null,
            },
      })
    : sealTaskWorldPiLedgerRecord(reservation, {
        status: "collected",
        text: ledgerText,
      })
  const snapshot = {
    reservation: {
      schema: "goppi.docker_attempt_reservation.v5",
      attempt_id: attemptId,
      request: { profile },
    },
    startIntended: stored || hasGateway,
    terminalObserved: hasGateway ? { output_available: false } : null,
    receipt: stored ? { output_available: true } : hasGateway ? { output_available: false } : null,
    pod: {
      exchange: gatewayExchange ?? null,
      ledger,
    },
  }
  return {
    evidence: {
      kind: "present",
      attempt_id: attemptId,
      project_scope_id: "project-scope",
      value: snapshot,
      snapshot_digest: `sha256:${"a".repeat(64)}`,
      namespace_identity: { docker_attempts: null, attempt: null },
      record_digests: [],
      artifacts: {
        pi_candidate_output: stored
          ? {
              state: "present",
              value: candidateOutput,
              sha256: `sha256:${"b".repeat(64)}`,
            }
          : { state: "absent", value: null, sha256: null },
      },
    },
  } as never
}

describe("private task result snapshot", () => {
  it("projects pinned candidate output into both public and private views", async () => {
    const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    const stdout = CapturedStream.of(Buffer.from([0xff, 0x00, 0xc3]))
    const stderr = CapturedStream.of(Buffer.from([0x80]))
    const recordDigest = `sha256:${"e".repeat(64)}`
    readSnapshot.mockResolvedValue({
      view: publicFixture.view,
      execution: {
        gate: publicFixture.view.execution_gate,
        attempt_id: publicFixture.attempt.attempt_id,
        evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
        provider: publicFixture.attempt.provider,
        exit_code: publicFixture.attempt.exit_code,
        cleanup: publicFixture.attempt.cleanup,
        binding_check: publicFixture.attempt.binding_check,
        delta: publicFixture.attempt.delta,
        ledger: publicFixture.attempt.ledger,
        evaluation_reason: publicFixture.attempt.reason_code,
      },
      dockerRead: dockerRead({
        kind: "recorded",
        output: { stdout, stderr },
        stdout_arrivals: [[stdout.byteLength, "7"]],
        arrivals: "complete",
        content_digest: recordDigest,
      }),
      journal: null,
    } as never)
    const result = await readTaskWorldTaskPrivateResult("/evidence/project", SYNTHETIC_TASK)
    expect(readSnapshot).toHaveBeenCalledTimes(1)
    expect(readSnapshot).toHaveBeenCalledWith("/evidence/project", SYNTHETIC_TASK, false, {
      includeTraceEvidence: true,
    })
    expect(result).toMatchObject({
      result: {
        attempt_trace: {
          candidate_output: { state: "recorded", size_bytes: 4, sha256: recordDigest },
        },
        limits: { merge_authorized: false },
      },
      private_trace: {
        candidate_output: {
          state: "recorded",
          stdout_base64: stdout.base64(),
          stderr_base64: stderr.base64(),
          stdout_arrivals: [[stdout.byteLength, "7"]],
          arrivals: "complete",
          record_digest: recordDigest,
        },
        gateway_exchange: { state: "not_recorded" },
      },
    })
  })

  it("projects gateway exchange bytes from the same verified evidence", async () => {
    const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    const request = Buffer.from([0xff, 0x00, 0xc3])
    const response = Buffer.from([0x80, 0x61])
    const recordDigest = `sha256:${"e".repeat(64)}`
    const slots = [
      {
        request: 1,
        request_side: {
          state: "recorded" as const,
          base64: request.toString("base64"),
          size_bytes: request.byteLength,
          sha256: `sha256:${createHash("sha256").update(request).digest("hex")}`,
        },
        response_side: {
          state: "recorded" as const,
          base64: response.toString("base64"),
          size_bytes: response.byteLength,
          sha256: `sha256:${createHash("sha256").update(response).digest("hex")}`,
        },
      },
    ]
    const exchange = {
      schema: "goppi.task_world_pi_gateway_exchange.v2",
      attempt_id: SYNTHETIC_PI_ATTEMPT,
      request_digest: `sha256:${"c".repeat(64)}`,
      status: "collected",
      reason: null,
      empty_reason: null,
      slots,
      content_digest: recordDigest,
    }
    readSnapshot.mockResolvedValue({
      view: publicFixture.view,
      execution: {
        gate: publicFixture.view.execution_gate,
        attempt_id: publicFixture.attempt.attempt_id,
        evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
        provider: publicFixture.attempt.provider,
        exit_code: publicFixture.attempt.exit_code,
        cleanup: publicFixture.attempt.cleanup,
        binding_check: publicFixture.attempt.binding_check,
        delta: publicFixture.attempt.delta,
        ledger: publicFixture.attempt.ledger,
        evaluation_reason: publicFixture.attempt.reason_code,
      },
      dockerRead: dockerRead({ kind: "not_recorded" }, exchange),
      journal: null,
    } as never)

    const result = await readTaskWorldTaskPrivateResult("/evidence/project", SYNTHETIC_TASK)
    expect(result).toMatchObject({
      result: {
        attempt_trace: {
          gateway_exchange: {
            state: "recorded",
            size_bytes: request.byteLength + response.byteLength,
            sha256: recordDigest,
            reason_code: null,
          },
        },
      },
      private_trace: {
        gateway_exchange: { state: "recorded", slots, record_digest: recordDigest },
      },
    })
  })

  it("refuses trace evidence for another attempt", async () => {
    const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    const otherAttempt = `pi-${"0".repeat(32)}`
    readSnapshot.mockResolvedValue({
      view: publicFixture.view,
      execution: {
        gate: publicFixture.view.execution_gate,
        attempt_id: SYNTHETIC_PI_ATTEMPT,
        evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
        provider: publicFixture.attempt.provider,
        exit_code: publicFixture.attempt.exit_code,
        cleanup: publicFixture.attempt.cleanup,
        binding_check: publicFixture.attempt.binding_check,
        delta: publicFixture.attempt.delta,
        ledger: publicFixture.attempt.ledger,
        evaluation_reason: publicFixture.attempt.reason_code,
      },
      dockerRead: dockerRead({ kind: "not_recorded" }, undefined, otherAttempt),
      journal: null,
    } as never)

    const result = await readTaskWorldTaskPrivateResult("/evidence/project", SYNTHETIC_TASK)
    expect(result?.result.attempt_trace.candidate_output.state).toBe("invalid")
    expect(result?.result.attempt_trace.gateway_exchange.state).toBe("invalid")
  })

  it("marks gateway evidence invalid when an attempt has no pinned Docker read", async () => {
    const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    readSnapshot.mockResolvedValue({
      view: publicFixture.view,
      execution: {
        gate: publicFixture.view.execution_gate,
        attempt_id: SYNTHETIC_PI_ATTEMPT,
        evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
        provider: publicFixture.attempt.provider,
        exit_code: publicFixture.attempt.exit_code,
        cleanup: publicFixture.attempt.cleanup,
        binding_check: publicFixture.attempt.binding_check,
        delta: publicFixture.attempt.delta,
        ledger: publicFixture.attempt.ledger,
        evaluation_reason: publicFixture.attempt.reason_code,
      },
      dockerRead: undefined,
      journal: null,
    } as never)

    const result = await readTaskWorldTaskPrivateResult("/evidence/project", SYNTHETIC_TASK)

    expect(result?.result.attempt_trace.gateway_exchange).toEqual({
      state: "invalid",
      size_bytes: null,
      sha256: null,
      reason_code: null,
    })
    expect(result?.private_trace.gateway_exchange).toEqual({ state: "invalid" })
  })
})

const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

describeFlow("historical fixture-v1 private result evidence (fake Docker)", () => {
  it("projects recorded, vouched-missing and unvouched-missing output from the real store", async () => {
    const projectEvidence = async (attemptId: string, evidence: unknown) => {
      const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
        attempt_id: attemptId,
        reason_code: "verifier_reject",
      })
      readSnapshot.mockResolvedValue({
        view: publicFixture.view,
        execution: {
          gate: publicFixture.view.execution_gate,
          attempt_id: attemptId,
          evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
          provider: "fixture",
          exit_code: 0,
          cleanup: "removed",
          binding_check: "caller_confirmed",
          delta: publicFixture.attempt.delta,
          ledger: publicFixture.attempt.ledger,
          evaluation_reason: publicFixture.attempt.reason_code,
        },
        dockerRead: { evidence },
        journal: null,
      } as never)
      const result = await readTaskWorldTaskPrivateResult("/evidence/project", SYNTHETIC_TASK)
      if (result === null) throw new Error("the mocked task view is present")
      return result
    }

    const recordedPod = await podFixture({
      collector: "ok",
      candidateStdout: '{"type":"agent_settled"}\n',
      candidateStderrHex: Buffer.from("pi: provider note\n").toString("hex"),
    })
    const recordedRun = await recordedPod
      .executor()
      .executeTaskWorldPi(recordedPod.request, confirm)
    expect(recordedRun).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed", output_available: true },
    })
    const recordedEvidence = await (
      await openDockerAttemptReader(recordedPod.projectRoot)
    ).inspectEvidence(recordedPod.attemptId)
    if (recordedEvidence.kind !== "present") throw new Error("the v1 journal is readable")
    if (recordedEvidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("the historical attempt uses a v5 reservation")
    expect(recordedEvidence.value.reservation.request.profile).toBe("pi_socket_fixture_v1")
    expect(recordedEvidence.value.pod?.ledger?.schema).toBe("goppi.task_world_pi_gateway_ledger.v1")
    expect(recordedEvidence.artifacts.pi_candidate_output.state).toBe("present")
    const recorded = await projectEvidence(recordedPod.attemptId, recordedEvidence)
    expect(recorded.result.attempt_trace.candidate_output.state).toBe("recorded")
    expect(recorded.private_trace.candidate_output.state).toBe("recorded")

    await rm(join(recordedPod.journal, "25-candidate-output.json"))
    const vouchedMissingEvidence = await (
      await openDockerAttemptReader(recordedPod.projectRoot)
    ).inspectEvidence(recordedPod.attemptId)
    if (vouchedMissingEvidence.kind !== "present")
      throw new Error("the v1 receipt remains readable after the older output slot is absent")
    expect(vouchedMissingEvidence.value.receipt?.output_available).toBe(true)
    expect(vouchedMissingEvidence.artifacts.pi_candidate_output.state).toBe("absent")
    const vouchedMissing = await projectEvidence(recordedPod.attemptId, vouchedMissingEvidence)
    expect(vouchedMissing.result.attempt_trace.candidate_output.state).toBe("not_recorded")
    expect(vouchedMissing.private_trace.candidate_output.state).toBe("not_recorded")

    const unvouchedPod = await podFixture(
      { collector: "ok", startDelayMs: 3_000 },
      { workloadTimeoutMs: 1_000 },
    )
    const unvouchedRun = await unvouchedPod
      .executor()
      .executeTaskWorldPi(unvouchedPod.request, confirm)
    expect(unvouchedRun).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "start_failed", output_available: false },
    })
    const unvouchedEvidence = await (
      await openDockerAttemptReader(unvouchedPod.projectRoot)
    ).inspectEvidence(unvouchedPod.attemptId)
    if (unvouchedEvidence.kind !== "present") throw new Error("the v1 journal is readable")
    if (unvouchedEvidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("the historical attempt uses a v5 reservation")
    expect(unvouchedEvidence.value.reservation.request.profile).toBe("pi_socket_fixture_v1")
    expect(unvouchedEvidence.value.receipt?.output_available).toBe(false)
    expect(unvouchedEvidence.artifacts.pi_candidate_output.state).toBe("absent")
    const unvouched = await projectEvidence(unvouchedPod.attemptId, unvouchedEvidence)
    expect(unvouched.result.attempt_trace.candidate_output.state).toBe("not_available")
    expect(unvouched.private_trace.candidate_output.state).toBe("not_available")
  }, 45_000)
})

describe("profile-v2 private gateway exchange contract", () => {
  const recordDigest = `sha256:${"e".repeat(64)}`
  const rawDigest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  const publicWithGateway = (gateway_exchange: Readonly<Record<string, unknown>>) => {
    const legacy = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    const { content_digest: _digest, ...payload } = legacy
    return sealTaskWorldTaskResult({
      ...payload,
      attempt_trace: { ...payload.attempt_trace, gateway_exchange },
    })
  }
  type PrivateGatewayExchange = Readonly<Record<string, unknown>>
  const sealPrivate = sealTaskWorldTaskPrivateResult as unknown as (
    input: Readonly<{
      result: TaskWorldTaskResult
      candidate_output: Readonly<{ state: "not_recorded" }>
      gateway_exchange: PrivateGatewayExchange
    }>,
  ) => ReturnType<typeof sealTaskWorldTaskPrivateResult>

  it("round-trips only canonical bounded recorded bytes and binds them to public metadata", () => {
    const request = Buffer.from([0xff, 0x00, 0xc3, 0x80])
    const publicResult = publicWithGateway({
      state: "partial",
      size_bytes: request.byteLength,
      sha256: recordDigest,
      reason_code: "response_commit_failed",
    })
    const gateway_exchange = {
      state: "partial",
      slots: [
        {
          request: 1,
          request_side: {
            state: "recorded",
            base64: request.toString("base64"),
            size_bytes: request.byteLength,
            sha256: rawDigest(request),
          },
          response_side: { state: "missing", reason: "response_commit_failed" },
        },
      ],
      record_digest: recordDigest,
    } as const

    const sealed = sealPrivate({
      result: publicResult,
      candidate_output: { state: "not_recorded" },
      gateway_exchange,
    })
    expect(verifyTaskWorldTaskPrivateResult(sealed)).toEqual(sealed)
    expect(sealed.result.content_digest).toBe(publicResult.content_digest)
    expect(sealed.private_trace.gateway_exchange).toEqual(gateway_exchange)

    for (const invalid of [
      { ...gateway_exchange, record_digest: `sha256:${"f".repeat(64)}` },
      {
        ...gateway_exchange,
        slots: [
          {
            ...gateway_exchange.slots[0],
            request_side: { ...gateway_exchange.slots[0].request_side, base64: "/w" },
          },
        ],
      },
      {
        ...gateway_exchange,
        slots: [
          {
            ...gateway_exchange.slots[0],
            request_side: { ...gateway_exchange.slots[0].request_side, size_bytes: 3 },
          },
        ],
      },
    ])
      expect(() =>
        sealPrivate({
          result: publicResult,
          candidate_output: { state: "not_recorded" },
          gateway_exchange: invalid,
        }),
      ).toThrow("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  })

  it("binds withheld peers, all-missing evidence and unavailable reasons to public state", () => {
    const recorded = Buffer.from("request", "utf8")
    const cases = [
      {
        publicSlot: {
          state: "withheld",
          size_bytes: null,
          sha256: recordDigest,
          reason_code: "credential_detected",
        },
        privateSlot: {
          state: "withheld",
          slots: [
            {
              request: 1,
              request_side: {
                state: "recorded",
                base64: recorded.toString("base64"),
                size_bytes: recorded.byteLength,
                sha256: rawDigest(recorded),
              },
              response_side: {
                state: "withheld",
                reason: "credential_detected",
                sha256: `sha256:${"f".repeat(64)}`,
              },
            },
          ],
          record_digest: recordDigest,
        },
      },
      {
        publicSlot: {
          state: "unavailable",
          size_bytes: null,
          sha256: null,
          reason_code: "exchange_unreadable",
        },
        privateSlot: { state: "unavailable", reason: "exchange_unreadable" },
      },
    ] as const

    for (const { publicSlot, privateSlot } of cases) {
      const sealed = sealPrivate({
        result: publicWithGateway(publicSlot),
        candidate_output: { state: "not_recorded" },
        gateway_exchange: privateSlot,
      })
      expect(verifyTaskWorldTaskPrivateResult(sealed).private_trace.gateway_exchange).toEqual(
        privateSlot,
      )
    }
  })

  it("keeps sealed all-missing reasons without accepting an unexposed record digest", () => {
    const publicResult = publicWithGateway({
      state: "not_recorded",
      size_bytes: null,
      sha256: null,
      reason_code: "request_commit_failed",
    })
    const missing = {
      state: "not_recorded",
      slots: [
        {
          request: 1,
          request_side: { state: "missing", reason: "request_commit_failed" },
          response_side: { state: "missing", reason: "request_not_forwarded" },
        },
      ],
    } as const
    const input = {
      result: publicResult,
      candidate_output: { state: "not_recorded" as const },
    }

    expect(
      verifyTaskWorldTaskPrivateResult(sealPrivate({ ...input, gateway_exchange: missing }))
        .private_trace.gateway_exchange,
    ).toEqual(missing)
    expect(() =>
      sealPrivate({
        ...input,
        gateway_exchange: { ...missing, record_digest: `sha256:${"a".repeat(64)}` },
      }),
    ).toThrow("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  })

  it("rejects duplicate, reversed and public/private state mismatches", () => {
    const bytes = Buffer.from("a", "utf8")
    const side = {
      state: "recorded" as const,
      base64: bytes.toString("base64"),
      size_bytes: bytes.byteLength,
      sha256: rawDigest(bytes),
    }
    const publicResult = publicWithGateway({
      state: "recorded",
      size_bytes: 4,
      sha256: recordDigest,
      reason_code: null,
    })
    const entry = (request: number) => ({ request, request_side: side, response_side: side })
    for (const invalid of [
      { state: "recorded", slots: [entry(1), entry(1)], record_digest: recordDigest },
      { state: "recorded", slots: [entry(2), entry(1)], record_digest: recordDigest },
      {
        state: "partial",
        slots: [entry(1), entry(2)],
        record_digest: recordDigest,
      },
    ])
      expect(() =>
        sealPrivate({
          result: publicResult,
          candidate_output: { state: "not_recorded" },
          gateway_exchange: invalid,
        }),
      ).toThrow("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  })

  it("accepts exactly 512 KiB and rejects one byte more", () => {
    const atLimit = Buffer.alloc(512 * 1024, 0x61)
    const empty = Buffer.alloc(0)
    const exactPublic = publicWithGateway({
      state: "recorded",
      size_bytes: atLimit.byteLength,
      sha256: recordDigest,
      reason_code: null,
    })
    expect(() =>
      sealPrivate({
        result: exactPublic,
        candidate_output: { state: "not_recorded" },
        gateway_exchange: {
          state: "recorded",
          slots: [
            {
              request: 1,
              request_side: {
                state: "recorded",
                base64: atLimit.toString("base64"),
                size_bytes: atLimit.byteLength,
                sha256: rawDigest(atLimit),
              },
              response_side: {
                state: "recorded",
                base64: "",
                size_bytes: 0,
                sha256: rawDigest(empty),
              },
            },
          ],
          record_digest: recordDigest,
        },
      }),
    ).not.toThrow()

    const overLimit = Buffer.alloc(512 * 1024 + 1, 0x61)
    const publicResult = publicWithGateway({
      state: "recorded",
      size_bytes: overLimit.byteLength,
      sha256: recordDigest,
      reason_code: null,
    })
    expect(() =>
      sealPrivate({
        result: publicResult,
        candidate_output: { state: "not_recorded" },
        gateway_exchange: {
          state: "recorded",
          slots: [
            {
              request: 1,
              request_side: {
                state: "recorded",
                base64: overLimit.toString("base64"),
                size_bytes: overLimit.byteLength,
                sha256: rawDigest(overLimit),
              },
              response_side: {
                state: "recorded",
                base64: "",
                size_bytes: 0,
                sha256: rawDigest(empty),
              },
            },
          ],
          record_digest: recordDigest,
        },
      }),
    ).toThrow("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  })
})
