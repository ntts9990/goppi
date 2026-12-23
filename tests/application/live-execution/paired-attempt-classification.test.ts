import { describe, expect, it } from "vitest"
import {
  candidateCodeFailureReceipt,
  classifyParsedAttemptFailure,
  endedOnItsOwn,
  fixedProgramFailure,
  processDisposition,
  receiptDisposition,
  runnerReportedFailure,
  unknownTransportCost,
} from "../../../src/application/live-execution/paired-attempt-classification.js"
import type { PiLiveParseResult } from "../../../src/runner/pi-live.js"
import type {
  DockerProcessObservation,
  DockerProcessReceipt,
} from "../../../src/runtime/docker-contracts.js"
import {
  type NativeProcessReceipt,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"

const DIGEST = `sha256:${"a".repeat(64)}`

function receipt(
  terminationReason: DockerProcessReceipt["termination_reason"],
): DockerProcessReceipt {
  return {
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: "attempt-1",
    request_digest: `sha256:${"1".repeat(64)}`,
    image_repo_digest: `node@sha256:${"2".repeat(64)}`,
    image_id: `sha256:${"3".repeat(64)}`,
    platform: "linux",
    architecture: "arm64",
    container_id: "container-1",
    termination_reason: terminationReason,
    exit_code: terminationReason === "completed" ? 0 : null,
    oom_killed: terminationReason === "oom",
    output_available: true,
    stdout_digest: `sha256:${"4".repeat(64)}`,
    stderr_digest: `sha256:${"5".repeat(64)}`,
    observed_started_at: "2026-01-01T00:00:00.000Z",
    observed_finished_at: "2026-01-01T00:00:01.000Z",
    duration_ms: 1_000,
    content_digest: `sha256:${"6".repeat(64)}`,
  }
}

function exited(exitCode: number, outputAvailable = true): DockerProcessReceipt {
  return { ...receipt("completed"), exit_code: exitCode, output_available: outputAvailable }
}

function native(
  terminationReason: NativeProcessReceipt["termination_reason"],
  exitCode: number | null,
  exitSignal: string | null = null,
): NativeProcessReceipt {
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: "native-attempt",
    request_digest: DIGEST,
    executable_digest: DIGEST,
    executable_source: "private_content_snapshot",
    profile_identity_digest: DIGEST,
    snapshot_digest: DIGEST,
    platform: "linux",
    architecture: "arm64",
    process_instance_id: null,
    observed_pid: null,
    observed_pgid: null,
    observed_start_token: null,
    termination_reason: terminationReason,
    exit_code: exitCode,
    exit_signal: exitSignal,
    output_available: true,
    stdout: { bytes: 0, digest: DIGEST, truncated: false },
    stderr: { bytes: 0, digest: DIGEST, truncated: false },
    observed_started_at: "2026-01-01T00:00:00.000Z",
    observed_finished_at: "2026-01-01T00:00:01.000Z",
    duration_ms: 1_000,
  })
}

function observed(
  input: Readonly<{
    readonly terminationReason: DockerProcessReceipt["termination_reason"]
    readonly process: Extract<DockerProcessObservation, { kind: "observed" }>["process"]
  }>,
): Extract<DockerProcessObservation, { kind: "observed" }> {
  return {
    kind: "observed",
    receipt: receipt(input.terminationReason),
    process: input.process,
    output: capturedOutput(),
    cleanup: "removed",
  }
}

const completedProcess = { kind: "completed", exitCode: 0 } as const
const completedCapture = { captures: [], malformed: false, turnStarts: 1 } as const
const malformedCapture = { captures: [], malformed: true, turnStarts: 1 } as const
const budgetCapture = {
  captures: [],
  controllerCause: "agent_budget",
  malformed: false,
  turnStarts: 1,
} as const

describe("paired attempt classification", () => {
  it("classifies observed process exits from receipt and process state", () => {
    expect(
      processDisposition(observed({ terminationReason: "completed", process: completedProcess })),
    ).toBe("completed")
    expect(
      processDisposition(
        observed({
          terminationReason: "completed",
          process: { ...completedProcess, exitCode: 1 },
        }),
      ),
    ).toBe("infra")
    expect(
      processDisposition(
        observed({
          terminationReason: "timeout",
          process: { kind: "timeout" },
        }),
      ),
    ).toBe("agent_timeout")
    expect(
      processDisposition(
        observed({
          terminationReason: "aborted",
          process: { kind: "aborted" },
        }),
        "agent_budget",
      ),
    ).toBe("agent_budget")
  })

  it("classifies receipt-only failures without process output", () => {
    expect(receiptDisposition(receipt("timeout"))).toBe("agent_timeout")
    expect(receiptDisposition(receipt("output_limit"))).toBe("agent_budget")
    expect(receiptDisposition(receipt("oom"))).toBe("infra")
  })

  it("requires a settled clean capture for zero-bound transport classification", () => {
    const parsed: Extract<PiLiveParseResult, { disposition: "agent_transport" }> = {
      disposition: "agent_transport",
      transport: {
        providerError: { kind: "timeout", status_code: null },
        completedAssistantMessages: 0,
      },
    }

    expect(endedOnItsOwn(receipt("completed"), completedCapture)).toBe(true)
    // A kill of unknown cause did not end on its own, whatever its stream says.
    expect(endedOnItsOwn(receipt("killed_cause_unknown"), completedCapture)).toBe(false)
    expect(
      classifyParsedAttemptFailure({
        parsed,
        receipt: receipt("completed"),
        captured: completedCapture,
      }),
    ).toEqual({
      failure: { disposition: "agent_transport", transport: parsed.transport },
      transport: parsed.transport,
    })
    expect(
      classifyParsedAttemptFailure({ parsed, receipt: receipt("oom"), captured: completedCapture }),
    ).toEqual({ failure: { disposition: "infra" } })
    expect(
      classifyParsedAttemptFailure({
        parsed,
        receipt: receipt("completed"),
        captured: malformedCapture,
      }),
    ).toEqual({ failure: { disposition: "infra" } })
  })

  it("attributes settled answer failures to the agent and unsettled ones to infrastructure", () => {
    const parsed = {
      disposition: "no_answer",
    } as const

    expect(
      classifyParsedAttemptFailure({
        parsed,
        receipt: receipt("completed"),
        captured: completedCapture,
      }),
    ).toEqual({ failure: { disposition: "agent_answer", detail: "no_answer" } })
    expect(
      classifyParsedAttemptFailure({
        parsed,
        receipt: receipt("timeout"),
        captured: completedCapture,
      }),
    ).toEqual({ failure: { disposition: "infra" } })
    expect(
      classifyParsedAttemptFailure({
        parsed,
        receipt: receipt("completed"),
        captured: budgetCapture,
      }),
    ).toEqual({ failure: { disposition: "infra", controllerCause: "agent_budget" } })
  })

  it("counts an end that the runner named only in a stream that goppi read to its end", () => {
    const diagnostic = { kind: "agent_end", reason: "error_max_turns" } as const
    const limit = { disposition: "agent_budget", diagnostic } as const
    const silence = { disposition: "no_answer", diagnostic } as const
    for (const ended of [exited(0), native("completed", 1)]) {
      const classify = (parsed: typeof limit | typeof silence) =>
        classifyParsedAttemptFailure({ parsed, receipt: ended, captured: completedCapture }).failure
      expect(classify(limit)).toEqual({
        disposition: "agent_budget",
        processCause: "runner_reported_end",
      })
      expect(classify(silence)).toEqual({
        disposition: "agent_answer",
        detail: "no_answer",
        processCause: "runner_reported_end",
      })
    }
    expect(
      classifyParsedAttemptFailure({
        parsed: silence,
        receipt: exited(0),
        captured: malformedCapture,
      }).failure,
    ).toEqual({ disposition: "infra" })
    expect(runnerReportedFailure({ disposition: "no_answer" })).toBeUndefined()
    expect(
      runnerReportedFailure({
        disposition: "infra",
        diagnostic: { kind: "runner_error", reason: "error_max_turns" },
      }),
    ).toBeUndefined()
  })

  it("leaves every end before the candidate's code started to goppi, except the agent's limits", () => {
    for (const ended of [
      exited(1),
      exited(134),
      receipt("oom"),
      receipt("killed_cause_unknown"),
      native("completed", 1),
      native("signaled", null, "SIGSEGV"),
    ])
      expect(fixedProgramFailure(ended, false, "conformance")).toEqual({ disposition: "infra" })
    for (const started of [false, true]) {
      expect(fixedProgramFailure(receipt("timeout"), started, "conformance")).toEqual({
        disposition: "agent_timeout",
      })
      expect(fixedProgramFailure(receipt("output_limit"), started, "conformance")).toEqual({
        disposition: "agent_budget",
      })
    }
  })

  it.each([
    ["an error exit", exited(1)],
    ["an exit status the code chose", exited(128)],
    ["an exit status past every signal", exited(193)],
    ["a container's SIGILL status", exited(132)],
    ["a container's SIGTRAP status", exited(133)],
    ["a container's SIGABRT status", exited(134)],
    ["a container's SIGBUS status", exited(135)],
    ["a container's SIGFPE status", exited(136)],
    ["a container's SIGSEGV status", exited(139)],
    ["a container's SIGSYS status", exited(159)],
    ["a native error exit", native("completed", 1)],
  ] as const)("counts %s after the marker as the candidate's code failure", (_name, ended) => {
    expect(candidateCodeFailureReceipt(ended, "conformance")).toBe(true)
    expect(candidateCodeFailureReceipt(ended, "runner")).toBe(false)
    expect(fixedProgramFailure(ended, true, "conformance")).toEqual({
      disposition: "agent_answer",
      detail: "candidate_code_failed",
    })
    expect(fixedProgramFailure(ended, true, "runner")).toEqual({ disposition: "infra" })
  })

  it.each([
    ["Docker's SIGKILL status without an OOM report", exited(137)],
    ["a container's SIGTERM status", exited(143)],
    ["a container's SIGINT status", exited(130)],
    ["a container's SIGHUP status", exited(129)],
    ["a container's SIGQUIT status", exited(131)],
    ["a container's SIGUSR2 status", exited(140)],
    ["a container's SIGRTMIN status", exited(162)],
    ["the last signal status", exited(192)],
    ["a kill of unknown cause", receipt("killed_cause_unknown")],
    ["an exit 0 that did not settle", exited(0)],
    ["an exit whose output was not captured", exited(1, false)],
    ["a stop goppi made", receipt("aborted")],
    // Natively any signal may come from another process of the same user, the other arm's included.
    ["a native SIGKILL", native("signaled", null, "SIGKILL")],
    ["a native SIGTERM", native("signaled", null, "SIGTERM")],
    ["a native SIGINT", native("signaled", null, "SIGINT")],
    ["a native SIGABRT, as V8 raises for its heap", native("signaled", null, "SIGABRT")],
    ["a native SIGSEGV", native("signaled", null, "SIGSEGV")],
    ["a native SIGBUS", native("signaled", null, "SIGBUS")],
    ["a native SIGFPE", native("signaled", null, "SIGFPE")],
    ["a native SIGILL", native("signaled", null, "SIGILL")],
    ["a native SIGTRAP", native("signaled", null, "SIGTRAP")],
    ["a native SIGSYS", native("signaled", null, "SIGSYS")],
    ["a native signal without a name", native("signaled", null, null)],
    ["a native end of unknown outcome", native("outcome_unknown_after_start", null)],
  ] as const)("does not assert %s after the marker to be the candidate's", (_name, ended) => {
    expect(candidateCodeFailureReceipt(ended, "conformance")).toBe(false)
    expect(fixedProgramFailure(ended, true, "conformance")).toEqual({ disposition: "infra" })
  })

  it("puts Docker's OOM report after the marker over the agent's budget, by its own cause", () => {
    expect(fixedProgramFailure(receipt("oom"), true, "conformance")).toEqual({
      disposition: "agent_budget",
      processCause: "candidate_code_oom",
    })
    expect(candidateCodeFailureReceipt(receipt("oom"), "conformance")).toBe(false)
  })

  it("preserves zero lower bound transport cost", () => {
    expect(
      unknownTransportCost({
        providerError: { kind: "connection_failed", status_code: null },
        completedAssistantMessages: 0,
      }),
    ).toEqual({
      kind: "transport_error",
      provider_error: { kind: "connection_failed", status_code: null },
      completed_assistant_messages: 0,
      lower_bound: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        pi_reported_cost_usd: 0,
      },
    })
  })
})
