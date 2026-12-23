import { describe, expect, it } from "vitest"

import { createDockerObservationTrace } from "../../../src/application/live-execution/observation.js"
import {
  type DockerTerminalReason,
  sealDockerProcessReceipt,
} from "../../../src/runtime/docker-contracts.js"
import { piTraceContext } from "../../adapters/fixtures.js"
import { dockerObservationReceipt, dockerObservationRequest } from "./docker-observation-fixture.js"

const request = dockerObservationRequest()
const receipt = (reason: DockerTerminalReason = "timeout", outputAvailable = false) =>
  dockerObservationReceipt(request, reason, outputAvailable)

describe("host Docker observation traces", () => {
  it("retains planned identity and actual timing without inventing model usage", () => {
    const value = receipt()
    expect(value.content_digest).toBe(
      "sha256:00c50779505d7e1d6ebdf6de1f4c3a99d7f8ef28930426a5810f09ab05e5281f",
    )
    const trace = createDockerObservationTrace({
      context: piTraceContext,
      request,
      receipt: value,
      purpose: { kind: "failure", disposition: "agent_timeout" },
    })
    const serialized = JSON.stringify(trace)
    expect(serialized).toContain(value.content_digest)
    expect(serialized).toContain(piTraceContext.case_id)
    expect(serialized).toContain("agent_timeout")
    expect(serialized).not.toMatch(/private-task-canary|llm\.|gen_ai\.|agent_settled/u)
    const span = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.startTimeUnixNano).toBe(
      String(BigInt(Date.parse(value.observed_started_at ?? "")) * 1000000n),
    )
  })

  it("marks a missing Docker finish as an untimed point trace", () => {
    const value = receipt()
    const { content_digest: _digest, ...payload } = value
    const missingFinish = sealDockerProcessReceipt({
      ...payload,
      observed_finished_at: null,
      duration_ms: null,
      duration_unavailable_reason: "docker_finish_time_missing",
    })
    const trace = createDockerObservationTrace({
      context: piTraceContext,
      request,
      receipt: missingFinish,
      purpose: { kind: "failure", disposition: "agent_timeout" },
    })
    const span = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.startTimeUnixNano).toBe(span?.endTimeUnixNano)
    expect(span?.attributes).toContainEqual({
      key: "goppi.observation.docker_finish_time",
      value: { stringValue: "not_measured" },
    })
  })

  /**
   * The span is the durable record of the attempt, so a later reader has to be able to tell a
   * transport failure from an attempt whose stream was absent. The kind of the provider error and
   * the zero completed-message count are what make that possible.
   */
  it("records the provider error and the zero completed-message count of a transport failure", () => {
    const trace = createDockerObservationTrace({
      context: piTraceContext,
      request,
      receipt: receipt("completed"),
      purpose: {
        kind: "failure",
        disposition: "agent_transport",
        transport: {
          providerError: { kind: "connection_failed", status_code: null },
          completedAssistantMessages: 0,
        },
      },
    })

    const attributes = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? []
    expect(attributes).toEqual(
      expect.arrayContaining([
        { key: "goppi.observation.disposition", value: { stringValue: "agent_transport" } },
        {
          key: "goppi.observation.provider_error_kind",
          value: { stringValue: "connection_failed" },
        },
        { key: "goppi.observation.provider_error_status_code", value: { stringValue: "unknown" } },
        {
          key: "goppi.observation.completed_assistant_messages",
          value: { stringValue: "0" },
        },
      ]),
    )
    expect(JSON.stringify(trace)).not.toMatch(/private-task-canary|llm\.|gen_ai\./u)
  })

  it("leaves a failure with no transport detail free of transport attributes", () => {
    const trace = createDockerObservationTrace({
      context: piTraceContext,
      request,
      receipt: receipt(),
      purpose: { kind: "failure", disposition: "agent_timeout" },
    })

    expect(JSON.stringify(trace)).not.toContain("transport")
  })

  it("requires a matching request receipt and initiating cause", () => {
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request: { ...request, attempt_id: "other" },
        receipt: receipt(),
        purpose: { kind: "failure", disposition: "infra" },
      }),
    ).toThrow("DOCKER_OBSERVATION_IDENTITY_MISMATCH")
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: receipt("completed"),
        purpose: { kind: "failure", disposition: "agent_timeout" },
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: receipt("aborted"),
        purpose: { kind: "failure", disposition: "agent_budget" },
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: receipt("aborted"),
        purpose: { kind: "failure", disposition: "agent_budget", controllerCause: "agent_budget" },
      }),
    ).not.toThrow()
  })

  /**
   * A transport failure is the only failure that lets a run continue past an unknown cost, on a
   * zero lower bound that is honest only for a request that failed on its own. A container the
   * runtime killed or timed out explains its own error text, so it can never be routed here.
   */
  it.each([
    "timeout",
    "output_limit",
    "aborted",
    "oom",
    "killed_cause_unknown",
    "outcome_unknown_after_start",
  ] as const)("refuses a transport failure recorded against a %s receipt", (reason) => {
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: receipt(reason),
        purpose: {
          kind: "failure",
          disposition: "agent_transport",
          transport: {
            providerError: { kind: "connection_failed", status_code: null },
            completedAssistantMessages: 0,
          },
        },
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
  })

  it("accepts a transport failure from a container that exited on its own with a non-zero code", () => {
    const { content_digest: _digest, ...completed } = receipt("completed", true)
    const exited = sealDockerProcessReceipt({ ...completed, exit_code: 1 })

    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: exited,
        purpose: {
          kind: "failure",
          disposition: "agent_transport",
          transport: {
            providerError: { kind: "connection_failed", status_code: null },
            completedAssistantMessages: 0,
          },
        },
      }),
    ).not.toThrow()
  })

  it("records a runner that settled without an answer under agent_answer", () => {
    const trace = createDockerObservationTrace({
      context: piTraceContext,
      request,
      receipt: receipt("completed", true),
      purpose: { kind: "failure", disposition: "agent_answer", detail: "no_answer" },
    })

    const attributes = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? []
    expect(attributes).toEqual(
      expect.arrayContaining([
        { key: "goppi.observation.disposition", value: { stringValue: "agent_answer" } },
        { key: "goppi.observation.answer_detail", value: { stringValue: "no_answer" } },
      ]),
    )
    expect(JSON.stringify(trace)).not.toContain("transport")
  })

  /**
   * Missing text is the agent's only when the container settled by itself with its output in
   * hand. A receipt the runtime cut, or one whose output is gone, explains the silence itself.
   */
  it.each([
    ["timeout", true],
    ["output_limit", true],
    ["aborted", true],
    ["oom", true],
    ["killed_cause_unknown", true],
    ["completed", false],
  ] as const)(
    "refuses agent_answer recorded against a %s receipt (output %s)",
    (reason, output) => {
      expect(() =>
        createDockerObservationTrace({
          context: piTraceContext,
          request,
          receipt: receipt(reason, output),
          purpose: { kind: "failure", disposition: "agent_answer", detail: "no_answer" },
        }),
      ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    },
  )

  it("refuses agent_answer from a container that exited non-zero", () => {
    const { content_digest: _digest, ...completed } = receipt("completed", true)
    const exited = sealDockerProcessReceipt({ ...completed, exit_code: 1 })

    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: exited,
        purpose: { kind: "failure", disposition: "agent_answer", detail: "no_answer" },
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
  })

  /**
   * A fixed program's candidate code failure (판-14) needs its attempt and an end that code chose or
   * raised; a kill of unknown cause never reaches it, and no other attempt can carry it.
   */
  it("records a candidate code failure only for a fixed program's end its code chose", () => {
    const conformance = dockerObservationRequest({ operation: "conformance" })
    const { content_digest: _digest, ...completed } = dockerObservationReceipt(
      conformance,
      "completed",
      true,
    )
    const exitedWith = (code: number, output = true) =>
      sealDockerProcessReceipt({ ...completed, exit_code: code, output_available: output })
    const record = (ended: ReturnType<typeof receipt>, attempt: typeof conformance = conformance) =>
      createDockerObservationTrace({
        context: piTraceContext,
        request: attempt,
        receipt: ended,
        purpose: { kind: "failure", disposition: "agent_answer", detail: "candidate_code_failed" },
      })

    const attributes = record(exitedWith(1)).resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
    expect(attributes).toEqual(
      expect.arrayContaining([
        { key: "goppi.observation.disposition", value: { stringValue: "agent_answer" } },
        { key: "goppi.observation.answer_detail", value: { stringValue: "candidate_code_failed" } },
        { key: "goppi.observation.termination_reason", value: { stringValue: "completed" } },
      ]),
    )
    expect(() => record(exitedWith(134))).not.toThrow()
    for (const ended of [
      exitedWith(0),
      exitedWith(137),
      exitedWith(143),
      exitedWith(1, false),
      dockerObservationReceipt(conformance, "killed_cause_unknown", true),
      dockerObservationReceipt(conformance, "oom", true),
      dockerObservationReceipt(conformance, "timeout", true),
    ])
      expect(() => record(ended)).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    // A Pi runner writes no marker, so its exit is never the candidate's code failure.
    const { content_digest: _runner, ...runnerCompleted } = receipt("completed", true)
    expect(() =>
      record(sealDockerProcessReceipt({ ...runnerCompleted, exit_code: 1 }), request),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
  })

  it("puts Docker's OOM report over the agent's budget only with a fixed program's cause", () => {
    const conformance = dockerObservationRequest({ operation: "conformance" })
    const record = (
      ended: ReturnType<typeof receipt>,
      purpose: Parameters<typeof createDockerObservationTrace>[0]["purpose"],
      attempt: typeof conformance = conformance,
    ) =>
      createDockerObservationTrace({
        context: piTraceContext,
        request: attempt,
        receipt: ended,
        purpose,
      })
    const oom = dockerObservationReceipt(conformance, "oom", true)
    const caused = {
      kind: "failure",
      disposition: "agent_budget",
      processCause: "candidate_code_oom",
    } as const

    const attributes = record(oom, caused).resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
    expect(attributes).toEqual(
      expect.arrayContaining([
        { key: "goppi.observation.disposition", value: { stringValue: "agent_budget" } },
        { key: "goppi.observation.termination_reason", value: { stringValue: "oom" } },
        { key: "goppi.observation.process_cause", value: { stringValue: "candidate_code_oom" } },
      ]),
    )
    expect(() => record(oom, { kind: "failure", disposition: "agent_budget" })).toThrow(
      "DOCKER_OBSERVATION_CAUSE_MISMATCH",
    )
    expect(() =>
      record(oom, {
        kind: "failure",
        disposition: "agent_budget",
        controllerCause: "agent_budget",
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    // The cause belongs to that report alone: not on another end, nor on an attempt without a marker.
    expect(() =>
      record(dockerObservationReceipt(conformance, "output_limit", true), caused),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    expect(() => record(receipt("oom", true), caused, request)).toThrow(
      "DOCKER_OBSERVATION_CAUSE_MISMATCH",
    )
    expect(() =>
      record(oom, { kind: "failure", disposition: "infra", processCause: "candidate_code_oom" }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    // Without the cause the span keeps no such attribute.
    const plain = record(dockerObservationReceipt(conformance, "output_limit", true), {
      kind: "failure",
      disposition: "agent_budget",
    })
    expect(JSON.stringify(plain)).not.toContain("goppi.observation.process_cause")
  })

  it("labels conformance honestly and refuses unavailable completed output", () => {
    expect(() =>
      createDockerObservationTrace({
        context: piTraceContext,
        request,
        receipt: receipt("completed"),
        purpose: { kind: "synthetic_conformance" },
      }),
    ).toThrow("CONFORMANCE_PROCESS_NOT_COMPLETED")
    expect(
      JSON.stringify(
        createDockerObservationTrace({
          context: piTraceContext,
          request,
          receipt: receipt("completed", true),
          purpose: { kind: "synthetic_conformance" },
        }),
      ),
    ).toContain("synthetic_conformance")
  })
})
