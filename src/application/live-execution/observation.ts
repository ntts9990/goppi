import { resourceAttributes } from "../../adapters/trace-output.js"
import { PiTraceContextSchema } from "../../adapters/types.js"
import type { RunnerAnswerDetail } from "../../binding/outcome-detail.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { type ProviderError, ProviderErrorSchema } from "../../contracts/provider-error.js"
import { type EvalTrace, EvalTraceSchema } from "../../contracts/trace.js"
import type {
  AgentRunnerOutputRejection,
  AgentRunnerTransportFailure,
} from "../../runner/agent-runner.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequest,
  verifyDockerProcessReceipt,
} from "../../runtime/docker-contracts.js"
import { verifyNativeProcessReceipt } from "../../runtime/native-contracts.js"
import {
  type AnyLocalProcessRequest,
  assertLocalReceiptMatchesRequest,
  type LocalProcessReceipt,
} from "./execution-port.js"
import { candidateCodeFailureReceipt } from "./paired-attempt-classification.js"

type ObservationPurpose =
  | Readonly<{ kind: "synthetic_conformance" }>
  | Readonly<{
      kind: "failure"
      disposition: "infra" | "agent_timeout" | "agent_budget"
      controllerCause?: "agent_budget"
      /**
       * Docker's OOM report on a fixed runner after its candidate-start marker was observed, or a
       * limit of the case that the runner itself named at the end of its stream.
       */
      processCause?: "candidate_code_oom" | "runner_reported_end"
      /**
       * Why goppi's reader refused the runner's stdout, when it did: the span keeps it so that an
       * `infra` the reader caused says which rule refused which line, and which field of it. The
       * caller scans the raw streams for credentials before building the trace.
       */
      rejection?: AgentRunnerOutputRejection
    }>
  /**
   * Split from the other failures so the detail cannot drift from the disposition: a timeout
   * cannot carry a provider error, and a transport failure cannot be written without it. The span
   * is the durable record of the attempt, and without the kind of the error and the zero-message
   * fact a later reader cannot tell this apart from an attempt whose stream was absent.
   */
  | Readonly<{
      kind: "failure"
      disposition: "agent_transport"
      transport: AgentRunnerTransportFailure
    }>
  /**
   * A runner that settled on its own and produced no answer, one over the answer limit, or one
   * whose answer is not UTF-8. Its detail is a fixed token, so a reader of the span can tell it
   * from a stream goppi could not read, which stays `infra`.
   */
  | Readonly<{
      kind: "failure"
      disposition: "agent_answer"
      detail: RunnerAnswerDetail
      /** The runner itself named this end, so its exit code can be another one than 0. */
      processCause?: "runner_reported_end"
    }>

/** Records a host-observed process event; it never invents a model or successful Pi lifecycle. */
export function createLocalObservationTrace(input: {
  readonly context: unknown
  readonly request: AnyLocalProcessRequest
  readonly receipt: LocalProcessReceipt
  readonly purpose: ObservationPurpose
}): EvalTrace {
  const context = PiTraceContextSchema.parse(input.context)
  const receipt =
    input.receipt.schema === "goppi.native_process_receipt.v1" ||
    input.receipt.schema === "goppi.native_process_receipt.v2"
      ? verifyNativeProcessReceipt(input.receipt)
      : verifyDockerProcessReceipt(input.receipt)
  try {
    assertLocalReceiptMatchesRequest(input.request, receipt)
  } catch (error) {
    if (
      input.request.schema !== "goppi.native_process_request.v1" &&
      input.request.schema !== "goppi.native_process_request.v2"
    )
      throw new TypeError("DOCKER_OBSERVATION_IDENTITY_MISMATCH", { cause: error })
    throw error
  }
  const purpose = input.purpose
  // Only a fixed program writes the marker that shows the candidate's code started, so only its
  // attempts can carry a cause the marker established.
  const fixedProgram = input.request.operation === "conformance"
  const processCause =
    purpose.kind === "failure" && "processCause" in purpose ? purpose.processCause : undefined
  // A runner that named its own end settled by itself, and goppi read its whole stream.
  const runnerReported =
    processCause === "runner_reported_end" &&
    input.request.operation === "runner" &&
    receipt.termination_reason === "completed" &&
    receipt.output_available
  if (purpose.kind === "synthetic_conformance") {
    if (
      receipt.termination_reason !== "completed" ||
      receipt.exit_code !== 0 ||
      !receipt.output_available
    ) {
      throw new TypeError("CONFORMANCE_PROCESS_NOT_COMPLETED")
    }
  } else if (
    (purpose.disposition === "agent_timeout" && receipt.termination_reason !== "timeout") ||
    (purpose.disposition === "agent_budget" &&
      receipt.termination_reason !== "output_limit" &&
      !(
        receipt.termination_reason === "aborted" &&
        "controllerCause" in purpose &&
        purpose.controllerCause === "agent_budget"
      ) &&
      !(receipt.termination_reason === "oom" && processCause === "candidate_code_oom") &&
      !runnerReported) ||
    (processCause === "runner_reported_end" && !runnerReported) ||
    // This cause belongs to Docker's OOM report on a fixed program after its marker only.
    (processCause === "candidate_code_oom" &&
      (!fixedProgram ||
        purpose.kind !== "failure" ||
        purpose.disposition !== "agent_budget" ||
        receipt.termination_reason !== "oom")) ||
    // A killed container can never be routed here. Only a container that settled on its own
    // leaves a stream whose terminal error means the request failed rather than the runtime
    // stopping it, and a zero lower bound is only honest for the former. The exit code is
    // deliberately not constrained: a provider error may well exit non-zero.
    (purpose.disposition === "agent_transport" && receipt.termination_reason !== "completed") ||
    // Only a container that exited 0 on its own with its output captured, or a runner that named
    // this end, can say the agent finished without answering; anything the runtime stopped explains
    // the silence itself. A
    // candidate code failure needs a fixed program's attempt and an end that code chose or raised;
    // the caller has read the marker from the captured stderr this receipt says is available.
    (purpose.disposition === "agent_answer" &&
      (purpose.detail === "candidate_code_failed"
        ? !fixedProgram || !candidateCodeFailureReceipt(receipt, input.request.operation)
        : !runnerReported &&
          (receipt.termination_reason !== "completed" ||
            receipt.exit_code !== 0 ||
            !receipt.output_available)))
  )
    throw new TypeError("DOCKER_OBSERVATION_CAUSE_MISMATCH")

  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } })
  const dockerFinishMissing =
    receipt.schema === "goppi.docker_process_receipt.v1" && receipt.observed_finished_at === null
  // A point trace keeps the failure observable without inventing a Docker finish event.
  const tracePoint =
    receipt.observed_finished_at ?? receipt.observed_started_at ?? new Date().toISOString()
  return EvalTraceSchema.parse({
    schema: "goppi.eval_trace.v1",
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes(context) },
        scopeSpans: [
          {
            spans: [
              {
                spanId: receipt.attempt_id,
                startTimeUnixNano: timestamp(receipt.observed_started_at ?? tracePoint),
                endTimeUnixNano: timestamp(tracePoint),
                attributes: [
                  attribute("openinference.span.kind", "CHAIN"),
                  attribute(
                    "eval.step.id",
                    receipt.schema === "goppi.native_process_receipt.v1" ||
                      receipt.schema === "goppi.native_process_receipt.v2"
                      ? "native_process_observation"
                      : "docker_process_observation",
                  ),
                  ...(receipt.schema === "goppi.native_process_receipt.v1" ||
                  receipt.schema === "goppi.native_process_receipt.v2"
                    ? [
                        attribute("goppi.observation.backend", "native"),
                        attribute("goppi.observation.executable_digest", receipt.executable_digest),
                        attribute("goppi.observation.snapshot_digest", receipt.snapshot_digest),
                      ]
                    : []),
                  attribute("goppi.observation.kind", purpose.kind),
                  attribute("goppi.observation.evidence_class", receipt.evidence_class),
                  attribute("goppi.observation.receipt_digest", receipt.content_digest),
                  attribute("goppi.observation.request_digest", receipt.request_digest),
                  attribute("goppi.observation.termination_reason", receipt.termination_reason),
                  ...(dockerFinishMissing
                    ? [attribute("goppi.observation.docker_finish_time", "not_measured")]
                    : []),
                  ...(purpose.kind === "failure"
                    ? [attribute("goppi.observation.disposition", purpose.disposition)]
                    : []),
                  ...(processCause === undefined
                    ? []
                    : [attribute("goppi.observation.process_cause", processCause)]),
                  ...(purpose.kind === "failure" && purpose.disposition === "agent_transport"
                    ? [
                        ...providerErrorAttributes(purpose.transport.providerError).map(
                          ([key, value]) => attribute(key, value),
                        ),
                        attribute(
                          "goppi.observation.completed_assistant_messages",
                          String(purpose.transport.completedAssistantMessages),
                        ),
                      ]
                    : []),
                  ...(purpose.kind === "failure" && purpose.disposition === "agent_answer"
                    ? [attribute("goppi.observation.answer_detail", purpose.detail)]
                    : []),
                  ...(purpose.kind === "failure" &&
                  purpose.disposition === "infra" &&
                  purpose.rejection !== undefined
                    ? outputRejectionAttributes(purpose.rejection).map(([key, value]) =>
                        attribute(key, value),
                      )
                    : []),
                ],
              },
            ],
          },
        ],
      },
    ],
  })
}

/** goppi 0.0.5 and earlier wrote the provider's own text here; it is still read, never written. */
export const LEGACY_TRANSPORT_ERROR_ATTRIBUTE = "goppi.observation.transport_error"

export const PROVIDER_ERROR_ATTRIBUTES = Object.freeze({
  kind: "goppi.observation.provider_error_kind",
  statusCode: "goppi.observation.provider_error_status_code",
})

/** The value of the status code attribute when no HTTP error status is known. */
const UNKNOWN_STATUS_CODE = "unknown"

export function providerErrorAttributes(
  error: ProviderError,
): readonly (readonly [string, string])[] {
  return [
    [PROVIDER_ERROR_ATTRIBUTES.kind, error.kind],
    [
      PROVIDER_ERROR_ATTRIBUTES.statusCode,
      error.status_code === null ? UNKNOWN_STATUS_CODE : String(error.status_code),
    ],
  ]
}

/** Whether two attribute values are ones that `providerErrorAttributes` writes. */
export function isProviderErrorAttributes(
  kind: string | undefined,
  statusCode: string | undefined,
): boolean {
  if (statusCode !== UNKNOWN_STATUS_CODE && !/^[45]\d{2}$/u.test(statusCode ?? "")) return false
  return ProviderErrorSchema.safeParse({
    kind,
    status_code: statusCode === UNKNOWN_STATUS_CODE ? null : Number(statusCode),
  }).success
}

/** The span attributes of a reader's rejection; `field` only when the schema refused a field. */
export function outputRejectionAttributes(
  rejection: AgentRunnerOutputRejection,
): readonly (readonly [string, string])[] {
  return [
    [OUTPUT_REJECTION_ATTRIBUTES.reason, rejection.reason],
    [OUTPUT_REJECTION_ATTRIBUTES.line, String(rejection.line)],
    ...(rejection.field === undefined
      ? []
      : [[OUTPUT_REJECTION_ATTRIBUTES.field, rejection.field] as const]),
  ]
}

export const OUTPUT_REJECTION_ATTRIBUTES = Object.freeze({
  reason: "goppi.observation.output_rejection",
  line: "goppi.observation.output_rejection_line",
  field: "goppi.observation.output_rejection_field",
})

/** Preserve source case order while making every span ID unique in one arm trace. */
export function aggregateCaseTraces(traces: readonly EvalTrace[]): EvalTrace {
  return EvalTraceSchema.parse({
    schema: "goppi.eval_trace.v1",
    resourceSpans: traces.flatMap((trace, traceIndex) =>
      trace.resourceSpans.map((resourceSpan) => ({
        ...resourceSpan,
        scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
          spans: scopeSpan.spans.map((span, spanIndex) => ({
            ...span,
            spanId: calculateLengthPrefixedSha256([
              "goppi:aggregate-span-id:v1",
              String(traceIndex),
              String(spanIndex),
              span.spanId,
            ]).slice("sha256:".length),
          })),
        })),
      })),
    ),
  })
}

function timestamp(value: string): string {
  const milliseconds = Date.parse(value)
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
    throw new TypeError("DOCKER_OBSERVATION_TIME_INVALID")
  return String(BigInt(milliseconds) * 1_000_000n)
}

/** Compatibility facade retains the Docker span vocabulary and receipt contracts. */
export function createDockerObservationTrace(
  input: Readonly<{
    context: unknown
    request: DockerProcessRequest
    receipt: DockerProcessReceipt
    purpose: ObservationPurpose
  }>,
): EvalTrace {
  return createLocalObservationTrace(input)
}
