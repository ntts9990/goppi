import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import {
  sealPreparedCase,
  verifyPreparedCase,
} from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { createDockerObservationTrace } from "../../../src/application/live-execution/observation.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { piTraceContext } from "../../adapters/fixtures.js"
import { DIGEST_A, DIGEST_B } from "../../contracts/fixtures.js"
import { dockerObservationReceipt, dockerObservationRequest } from "./docker-observation-fixture.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture as prepared,
  withTraceAttribute,
} from "./evaluation-checkpoint-fixtures.js"

describe("isolated JSON prepared case checkpoint", () => {
  it("seals the runner input deterministically and authenticates its original project key", () => {
    const first = sealPreparedCase(prepared(), key)
    const second = sealPreparedCase(prepared(), key)

    expect(second).toEqual(first)
    expect(verifyPreparedCase(first, key)).toEqual(first)
    expect(first.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(first.authentication_tag).toMatch(/^sha256:[a-f0-9]{64}$/u)
    const bytes = `${canonicalJson(first)}\n`
    expect({
      content_digest: first.content_digest,
      authentication_tag: first.authentication_tag,
      bytes: Buffer.byteLength(bytes),
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    }).toEqual({
      content_digest: "sha256:04dfec689306f46748480b20387f31ea37df66cf21b162bf3831916b19def6e4",
      authentication_tag: "sha256:3e94a81145d605a6d5c5d4f4c794a17c6bc9a23b40592c84b8c35ee6c5d5897f",
      bytes: 3009,
      sha256: "sha256:316b33d18a23ccd065bc0bd47defc64ff1f49ab077c6d6fa02997c1d0a321426",
    })
    expect(() => verifyPreparedCase(first, new Uint8Array(32).fill(8))).toThrow(
      "PREPARED_CASE_AUTHENTICATION_FAILED",
    )
  })

  it("rejects a changed answer even when the attacker recomputes its content digest", () => {
    const altered = sealPreparedCase(prepared({ answer: "substituted patch" }), new Uint8Array(32))

    expect(() => verifyPreparedCase(altered, key)).toThrow("PREPARED_CASE_AUTHENTICATION_FAILED")
    expect(() =>
      verifyPreparedCase({ ...altered, answer: "another patch" }, new Uint8Array(32)),
    ).toThrow()
  })

  it("preserves a recorded runner failure without inventing an answer or usage", () => {
    const {
      answer: _answer,
      usage: _usage,
      ...withoutAnswer
    } = prepared({
      origin: "receipt_derived",
      disposition: "agent_timeout",
      answer: undefined,
      usage: undefined,
    })
    const failure = sealPreparedCase(withoutAnswer, key)

    expect(failure).not.toHaveProperty("answer")
    expect(failure).not.toHaveProperty("usage")
    expect(verifyPreparedCase(failure, key)).toEqual(failure)
    expect(() => sealPreparedCase({ ...withoutAnswer, disposition: "agent_budget" }, key)).toThrow()
  })

  it("accepts the actual Docker observation producer's timeout trace", () => {
    const attemptId = "c".repeat(64)
    const request = dockerObservationRequest({ attempt_id: attemptId })
    const receipt = dockerObservationReceipt(request)
    const trace = createDockerObservationTrace({
      context: {
        ...piTraceContext,
        case_id: "case-001",
        run_id: DIGEST_A,
        split: "held_in",
      },
      request,
      receipt,
      purpose: { kind: "failure", disposition: "agent_timeout" },
    })
    const {
      answer: _answer,
      usage: _usage,
      ...preparedFailure
    } = prepared({
      origin: "receipt_derived",
      disposition: "agent_timeout",
      answer: undefined,
      usage: undefined,
      runner_request_digest: receipt.request_digest,
      runner_receipt_digest: receipt.content_digest,
      trace,
      trace_digest: calculateTraceDigest(trace),
    })

    expect(() => sealPreparedCase(preparedFailure, key)).not.toThrow()
  })

  it("accepts a fixed runner's candidate code failure and its OOM over the agent's budget", () => {
    const attemptId = "c".repeat(64)
    const request = dockerObservationRequest({ attempt_id: attemptId, operation: "conformance" })
    const context = { ...piTraceContext, case_id: "case-001", run_id: DIGEST_A, split: "held_in" }
    const { content_digest: _digest, ...base } = dockerObservationReceipt(
      request,
      "completed",
      true,
    )
    const failedPrepared = (
      receipt: ReturnType<typeof dockerObservationReceipt>,
      purpose: Parameters<typeof createDockerObservationTrace>[0]["purpose"],
      failure: Readonly<{
        disposition: "agent_answer" | "agent_budget"
        detail?: "candidate_code_failed"
      }>,
    ) => {
      const trace = createDockerObservationTrace({ context, request, receipt, purpose })
      // The fixture's own trace for the same disposition, replaced below by the one under test.
      const {
        answer: _answer,
        usage: _usage,
        detail: _detail,
        ...base
      } = prepared({
        origin: "receipt_derived",
        disposition: failure.disposition,
        answer: undefined,
        usage: undefined,
      })
      return {
        ...base,
        ...failure,
        runner_request_digest: receipt.request_digest,
        runner_receipt_digest: receipt.content_digest,
        trace,
        trace_digest: calculateTraceDigest(trace),
      }
    }
    const failed = failedPrepared(
      sealDockerProcessReceipt({ ...base, exit_code: 1 }),
      { kind: "failure", disposition: "agent_answer", detail: "candidate_code_failed" },
      { disposition: "agent_answer", detail: "candidate_code_failed" },
    )
    const oom = failedPrepared(
      dockerObservationReceipt(request, "oom", true),
      { kind: "failure", disposition: "agent_budget", processCause: "candidate_code_oom" },
      { disposition: "agent_budget" },
    )

    expect(() => sealPreparedCase(failed, key)).not.toThrow()
    expect(() => sealPreparedCase(oom, key)).not.toThrow()
    const piRequest = dockerObservationRequest({ attempt_id: attemptId, operation: "runner" })
    const { content_digest: _piDigest, ...piReceipt } = dockerObservationReceipt(
      piRequest,
      "completed",
      true,
    )
    expect(() =>
      createDockerObservationTrace({
        context,
        request: piRequest,
        receipt: sealDockerProcessReceipt({ ...piReceipt, exit_code: 1 }),
        purpose: {
          kind: "failure",
          disposition: "agent_answer",
          detail: "candidate_code_failed",
        },
      }),
    ).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    // A budget stop's span must still say how the process ended: a kill of unknown cause is not one.
    const unknownKill = withTraceAttribute(
      oom.trace,
      "goppi.observation.termination_reason",
      "killed_cause_unknown",
    )
    // Docker's OOM report is over the budget only with the cause the fixed runner's marker set.
    const withoutCause = withoutTraceAttribute(oom.trace, "goppi.observation.process_cause")
    const otherCause = withTraceAttribute(oom.trace, "goppi.observation.process_cause", "other")
    for (const forged of [unknownKill, withoutCause, otherCause])
      expect(() =>
        sealPreparedCase(
          { ...oom, trace: forged, trace_digest: calculateTraceDigest(forged) },
          key,
        ),
      ).toThrow()
  })

  it("preserves a completed synthetic runner only when its observation trace agrees", () => {
    const { usage: _usage, ...completed } = prepared({
      origin: "receipt_derived",
      usage: undefined,
    })

    expect(() => sealPreparedCase(completed, key)).not.toThrow()
    expect(() => sealPreparedCase({ ...completed, usage: prepared().usage }, key)).toThrow()
    expect(() =>
      sealPreparedCase({ ...completed, disposition: "infra", answer: undefined }, key),
    ).toThrow()
    expect(() => sealPreparedCase({ ...completed, usage: undefined }, key)).toThrow()
    const forgedTrace = withTraceAttribute(
      completed.trace,
      "goppi.observation.disposition",
      "agent_timeout",
    )
    expect(() =>
      sealPreparedCase(
        { ...completed, trace: forgedTrace, trace_digest: calculateTraceDigest(forgedTrace) },
        key,
      ),
    ).toThrow()
    for (const [field, value] of [
      ["openinference.span.kind", "LLM"],
      ["eval.step.id", "pi_lifecycle"],
      ["goppi.observation.request_digest", DIGEST_A],
    ] as const) {
      const incompatible = withTraceAttribute(completed.trace, field, value)
      expect(() =>
        sealPreparedCase(
          {
            ...completed,
            trace: incompatible,
            trace_digest: calculateTraceDigest(incompatible),
          },
          key,
        ),
      ).toThrow()
    }
  })

  it("rejects a receipt-derived timeout whose trace claims normal termination", () => {
    const {
      answer: _answer,
      usage: _usage,
      ...source
    } = prepared({
      origin: "receipt_derived",
      disposition: "agent_timeout",
      answer: undefined,
      usage: undefined,
    })
    expect(() => sealPreparedCase(source, key)).not.toThrow()
    const trace = withTraceAttribute(
      source.trace,
      "goppi.observation.termination_reason",
      "completed",
    )

    expect(() =>
      sealPreparedCase({ ...source, trace, trace_digest: calculateTraceDigest(trace) }, key),
    ).toThrow()
  })

  it("keeps a reader's refusal only on an infra span, in the form its producer writes", () => {
    const request = dockerObservationRequest({ attempt_id: "c".repeat(64) })
    const span = (
      reason: "aborted" | "timeout",
      purpose: Parameters<typeof createDockerObservationTrace>[0]["purpose"],
    ) => {
      const receipt = dockerObservationReceipt(request, reason)
      const trace = createDockerObservationTrace({
        context: { ...piTraceContext, case_id: "case-001", run_id: DIGEST_A, split: "held_in" },
        request,
        receipt,
        purpose,
      })
      const {
        answer: _answer,
        usage: _usage,
        ...failure
      } = prepared({
        origin: "receipt_derived",
        disposition: purpose.kind === "failure" ? purpose.disposition : "infra",
        answer: undefined,
        usage: undefined,
        runner_request_digest: receipt.request_digest,
        runner_receipt_digest: receipt.content_digest,
        trace,
        trace_digest: calculateTraceDigest(trace),
      })
      return failure
    }
    const sealWith = (failure: ReturnType<typeof span>, key_: string, value: string) => {
      const trace = withTraceAttribute(failure.trace, key_, value)
      return () =>
        sealPreparedCase({ ...failure, trace, trace_digest: calculateTraceDigest(trace) }, key)
    }
    const refused = span("aborted", {
      kind: "failure",
      disposition: "infra",
      rejection: { reason: "event_schema", line: 9, field: "message.usage.cost.billed" },
    })
    expect(() => sealPreparedCase(refused, key)).not.toThrow()
    const unnamed = span("aborted", {
      kind: "failure",
      disposition: "infra",
      rejection: { reason: "stream_unfinished", line: 0 },
    })
    expect(() => sealPreparedCase(unnamed, key)).not.toThrow()
    const empty = span("aborted", {
      kind: "failure",
      disposition: "infra",
      rejection: { reason: "empty_trace", line: 4 },
    })
    expect(() => sealPreparedCase(empty, key)).not.toThrow()
    // A reason outside the closed set, a line that is no count, or a field that is no path.
    expect(sealWith(refused, "goppi.observation.output_rejection", "made_up")).toThrow()
    expect(sealWith(refused, "goppi.observation.output_rejection_line", "09")).toThrow()
    expect(sealWith(refused, "goppi.observation.output_rejection_field", "usage cost")).toThrow()
    // A line no reader names: 0 for a refused line, or past the safe integers.
    expect(sealWith(refused, "goppi.observation.output_rejection_line", "0")).toThrow()
    expect(
      sealWith(refused, "goppi.observation.output_rejection_line", "9007199254740992"),
    ).toThrow()
    expect(
      sealWith(unnamed, "goppi.observation.output_rejection_line", "9007199254740991"),
    ).not.toThrow()
    // A field beside a refusal that is not the event schema's.
    expect(sealWith(refused, "goppi.observation.output_rejection", "not_json")).toThrow()
    // A field with no refusal beside it, or a refusal on a span that is not infra.
    const plain = span("aborted", { kind: "failure", disposition: "infra" })
    expect(() => sealPreparedCase(plain, key)).not.toThrow()
    expect(sealWith(plain, "goppi.observation.output_rejection_field", "usage")).toThrow()
    const timeout = span("timeout", { kind: "failure", disposition: "agent_timeout" })
    expect(sealWith(timeout, "goppi.observation.output_rejection", "not_json")).toThrow()
    const timeoutTrace = withTraceAttribute(
      withTraceAttribute(timeout.trace, "goppi.observation.output_rejection", "not_json"),
      "goppi.observation.output_rejection_line",
      "3",
    )
    expect(() =>
      sealPreparedCase(
        { ...timeout, trace: timeoutTrace, trace_digest: calculateTraceDigest(timeoutTrace) },
        key,
      ),
    ).toThrow()
  })

  it("rejects impossible infrastructure termination and extra resource attributes", () => {
    const {
      answer: _answer,
      usage: _usage,
      ...source
    } = prepared({
      origin: "receipt_derived",
      disposition: "infra",
      answer: undefined,
      usage: undefined,
    })
    expect(() => sealPreparedCase(source, key)).not.toThrow()
    const impossible = withTraceAttribute(
      source.trace,
      "goppi.observation.termination_reason",
      "teleported",
    )
    expect(() =>
      sealPreparedCase(
        { ...source, trace: impossible, trace_digest: calculateTraceDigest(impossible) },
        key,
      ),
    ).toThrow()

    const extra = {
      ...source.trace,
      resourceSpans: source.trace.resourceSpans.map((resource) => ({
        ...resource,
        resource: {
          attributes: [
            ...resource.resource.attributes,
            { key: "forged.resource", value: { stringValue: "extra" } },
          ],
        },
      })),
    }
    expect(() =>
      sealPreparedCase({ ...source, trace: extra, trace_digest: calculateTraceDigest(extra) }, key),
    ).toThrow()
  })

  it("requires observed usage for a Pi budget stop as well as a completed answer", () => {
    const { answer: _answer, ...withoutAnswer } = prepared()
    const budgetStop = { ...withoutAnswer, disposition: "agent_budget" as const }

    expect(() => sealPreparedCase(budgetStop, key)).not.toThrow()
    expect(() => sealPreparedCase({ ...budgetStop, usage: undefined }, key)).toThrow()
  })

  it("rejects Pi origin dispositions the runner never produces", () => {
    const { answer: _answer, ...source } = prepared()
    for (const disposition of ["infra", "agent_timeout", "agent_transport"] as const) {
      expect(() => sealPreparedCase({ ...source, disposition }, key)).toThrow(
        "Pi lifecycle cannot produce this terminal disposition",
      )
    }
    expect(() =>
      sealPreparedCase({ ...source, disposition: "agent_answer", detail: "no_answer" }, key),
    ).toThrow("Pi lifecycle cannot produce this terminal disposition")
  })

  it("requires the original trace and coherent terminal disposition", () => {
    const otherCaseTrace = prepared({ case_id: "case-002" }).trace
    const otherStageTrace = prepared({ stage: "held_out" }).trace
    const otherArmTrace = prepared({ arm: "baseline" }).trace
    const otherRunTrace = prepared({ run_id: DIGEST_B }).trace
    const piTrace = prepared().trace
    const dockerObservationTrace = prepared({
      origin: "receipt_derived",
      disposition: "agent_timeout",
      answer: undefined,
    }).trace
    for (const invalid of [
      prepared({ trace_digest: DIGEST_B }),
      prepared({ trace: otherCaseTrace, trace_digest: calculateTraceDigest(otherCaseTrace) }),
      prepared({ trace: otherStageTrace, trace_digest: calculateTraceDigest(otherStageTrace) }),
      prepared({ trace: otherArmTrace, trace_digest: calculateTraceDigest(otherArmTrace) }),
      prepared({ trace: otherRunTrace, trace_digest: calculateTraceDigest(otherRunTrace) }),
      prepared({
        trace: dockerObservationTrace,
        trace_digest: calculateTraceDigest(dockerObservationTrace),
      }),
      prepared({ answer: undefined }),
      prepared({ disposition: "agent_answer", answer: undefined }),
      prepared({
        origin: "receipt_derived",
        trace: piTrace,
        trace_digest: calculateTraceDigest(piTrace),
      }),
      prepared({ answer: "\ud800" }),
      prepared({ answer: "€".repeat(349_526) }),
      prepared({ usage: undefined }),
      prepared({ evidence_run_id: DIGEST_B }),
      prepared({ repeat_count: 1, repeat_index: 1 }),
    ]) {
      expect(() => sealPreparedCase(invalid, key)).toThrow()
    }
    expect(() => sealPreparedCase(prepared(), new Uint8Array(2))).toThrow(
      "PREPARED_CASE_KEY_INVALID",
    )
    expect(() =>
      sealPreparedCase(prepared({ repeat_count: 2, repeat_index: 1 }), key),
    ).not.toThrow()
  })
})

/** The trace with one span attribute removed, as a forger editing the span would leave it. */
function withoutTraceAttribute(
  trace: ReturnType<typeof createDockerObservationTrace>,
  name: string,
): ReturnType<typeof createDockerObservationTrace> {
  return {
    ...trace,
    resourceSpans: trace.resourceSpans.map((resource) => ({
      ...resource,
      scopeSpans: resource.scopeSpans.map((scope) => ({
        ...scope,
        spans: scope.spans.map((span) => ({
          ...span,
          attributes: span.attributes.filter((attribute) => attribute.key !== name),
        })),
      })),
    })),
  }
}
