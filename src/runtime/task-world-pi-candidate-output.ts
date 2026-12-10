import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  TASK_WORLD_PI_STDOUT_ARRIVALS_MAX,
  type TaskWorldPiStdoutArrivals,
  validatedTaskWorldPiStdoutArrivals,
} from "../contracts/task-world-pi-stdout-arrivals.js"
import { PROJECT_FILE_READ_MAX_BYTES } from "../project/contracts.js"
import { scanForCredentialLeak } from "../security/credential-leak-scan.js"
import { type CapturedOutput, CapturedStream } from "./captured-stream.js"
import type { DockerContainerCheckpoint } from "./docker-store.js"

// The v5 candidate's output record, `25-candidate-output.json`: its shape, its stdout arrival
// index, the seal its owner writes and the one verifier every write and read of it shares, and the
// largest raw output whose record a project read admits. The store places it in the journal.

/** `25` indexes the first this many stdout chunks; a later one only marks the index truncated. */
/** One index entry at most: `[end,"time"],` with an end of 9 and a time of 20 digits. */
const ARRIVAL_MAX_BYTES = 40
/** Every field but the two streams' base64 and the index, with room to spare. */
const FIELDS_MAX_BYTES = 4 * 1024
const DIGEST = /^sha256:[a-f0-9]{64}$/

export type { TaskWorldPiStdoutArrivals } from "../contracts/task-world-pi-stdout-arrivals.js"

/**
 * The reservation fields a `25` record binds, with one meaning for a v5 and a v6 candidate: the
 * attempt, its request digest and the request's raw output cap.
 */
export type TaskWorldPiCandidateOutputReservation = Readonly<{
  attempt_id: string
  request_digest: string
  request: Readonly<{ limits: Readonly<{ candidate: Readonly<{ output_bytes: number }> }> }>
}>

/**
 * The v5 candidate's two streams as the bytes it wrote, named by the digests its receipt names
 * them by. Streams that held a credential keep their digests alone. The receipt binds those two
 * digests only: the `withheld` mark and the arrival index rest on this record's own
 * `content_digest`, which no other record cites before profile v2.
 */
export type TaskWorldPiCandidateOutput = Readonly<{
  schema: "goppi.task_world_pi_candidate_output.v1"
  attempt_id: string
  request_digest: string
  container_id: string
  stdout_base64: string | null
  stderr_base64: string | null
  stdout_digest: string
  stderr_digest: string
  withheld: "credential_detected" | "scan_failed" | null
  content_digest: string
}> &
  TaskWorldPiStdoutArrivals

/** A record's two streams, null when withheld, under the receipt digests that name them. */
type CandidateStreams = Readonly<{
  stdout_digest: string
  stderr_digest: string
  output: CapturedOutput | null
  withheld: TaskWorldPiCandidateOutput["withheld"]
}>

/** A verified `25`: its streams and their stdout arrival index, and the digest naming the record. */
export type TaskWorldPiStoredCandidateOutput = CandidateStreams &
  Readonly<{ index: TaskWorldPiStdoutArrivals; content_digest: string }>

/**
 * The largest canonical `25` text for a run whose raw output cap is `rawLimit`: both streams'
 * base64 (at most 4 bytes for 3, plus padding), a full index and the fields.
 */
export function taskWorldPiCandidateOutputMaxBytes(rawLimit: number): number {
  return (
    4 * Math.ceil((rawLimit + 4) / 3) +
    TASK_WORLD_PI_STDOUT_ARRIVALS_MAX * ARRIVAL_MAX_BYTES +
    FIELDS_MAX_BYTES
  )
}

/**
 * The largest raw candidate output a v5 request may ask the Docker CLI to keep: the largest cap
 * whose `25` text fits one project file read, the exact inverse of
 * `taskWorldPiCandidateOutputMaxBytes`. A larger cap would let a run keep a record no reader reads.
 */
export const TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES =
  3 *
    Math.floor(
      (PROJECT_FILE_READ_MAX_BYTES -
        TASK_WORLD_PI_STDOUT_ARRIVALS_MAX * ARRIVAL_MAX_BYTES -
        FIELDS_MAX_BYTES) /
        4,
    ) -
  4

/**
 * Indexes the candidate's stdout as it arrives: each chunk's cumulative end offset and the time
 * the Docker CLI read it, for the first `STDOUT_ARRIVALS_MAX` chunks. That time is observed only
 * while the run is captured, so the owner records it then.
 */
export function taskWorldPiStdoutArrivals(): Readonly<{
  record(byteLength: number, observedAtUnixNano: string): void
  index(): TaskWorldPiStdoutArrivals
}> {
  const entries: (readonly [number, string])[] = []
  let end = 0
  let truncated = false
  return Object.freeze({
    record(byteLength: number, observedAtUnixNano: string): void {
      end += byteLength
      if (entries.length < TASK_WORLD_PI_STDOUT_ARRIVALS_MAX)
        entries.push([end, observedAtUnixNano])
      else truncated = true
    },
    index: (): TaskWorldPiStdoutArrivals => ({
      stdout_arrivals: [...entries],
      arrivals: truncated ? "truncated" : "complete",
    }),
  })
}

/**
 * Seals the v5 candidate's two streams for `25-candidate-output.json`: their canonical base64
 * (RFC 4648, 4) under the digests its receipt names them by, and its stdout arrival index. When
 * either stream holds one of the attempt's credentials in a form `scanForCredentialLeak` finds,
 * both are withheld and only their digests and index are kept.
 */
export function sealTaskWorldPiCandidateOutput(
  reservation: TaskWorldPiCandidateOutputReservation,
  input: Readonly<{
    containerId: string
    output: CapturedOutput
    index: TaskWorldPiStdoutArrivals
    credentials: readonly string[]
  }>,
): TaskWorldPiCandidateOutput {
  const { stdout, stderr } = input.output
  const scan =
    input.credentials.length === 0
      ? ({ status: "clean" } as const)
      : scanForCredentialLeak(input.credentials, [stdout.bytes(), stderr.bytes()])
  const withheld = scan.status === "clean" ? null : scan.status
  return candidateOutputRecord(reservation, input.containerId, input.index, {
    stdout_digest: stdout.digest("stdout"),
    stderr_digest: stderr.digest("stderr"),
    output: withheld === null ? input.output : null,
    withheld,
  })
}

/** The one text a `25` record is written as and read back from: canonical JSON and a newline. */
export function serializeTaskWorldPiCandidateOutput(record: TaskWorldPiCandidateOutput): string {
  return `${canonicalJson(record)}\n`
}

/**
 * Checks a `25` text against its reservation and candidate, before it is written and whenever it
 * is read: within the largest text the run's raw cap allows, the very text its bytes rebuild,
 * with at most that cap of bytes, and an index that ends at the last stdout byte, or before it
 * once truncated. Throws when it fails.
 */
export function verifyTaskWorldPiCandidateOutput(
  text: string,
  reservation: TaskWorldPiCandidateOutputReservation,
  container: DockerContainerCheckpoint | null,
): TaskWorldPiStoredCandidateOutput {
  const rawLimit = reservation.request.limits.candidate.output_bytes
  // The bound a reader reads within, stated where a text is written too: a verified record never
  // passes it while the formula above holds, and the request's cap keeps it within one file read.
  const maxBytes = taskWorldPiCandidateOutputMaxBytes(rawLimit)
  if (container === null || Buffer.byteLength(text, "utf8") > maxBytes)
    throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
  const input: unknown = JSON.parse(text)
  if (!isRecord(input)) throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
  const stdout = CapturedStream.ofBase64(input["stdout_base64"])
  const stderr = CapturedStream.ofBase64(input["stderr_base64"])
  const index = validatedTaskWorldPiStdoutArrivals(input["stdout_arrivals"], input["arrivals"], {
    maxOffset: rawLimit,
    ...(stdout === null ? {} : { stdoutBytes: stdout.byteLength }),
  })
  if (index === null) throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
  const digest = (value: unknown): string => {
    if (typeof value !== "string" || !DIGEST.test(value))
      throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
    return value
  }
  // Kept bytes are named by their own digests; withheld streams by the digests the record keeps.
  const withheld = input["withheld"]
  const streams: CandidateStreams =
    stdout !== null && stderr !== null
      ? {
          stdout_digest: stdout.digest("stdout"),
          stderr_digest: stderr.digest("stderr"),
          output: { stdout, stderr },
          withheld: null,
        }
      : {
          stdout_digest: digest(input["stdout_digest"]),
          stderr_digest: digest(input["stderr_digest"]),
          output: null,
          withheld:
            withheld === "credential_detected" || withheld === "scan_failed" ? withheld : null,
        }
  const output = streams.output
  const record = candidateOutputRecord(reservation, container.container_id, index, streams)
  if (
    (output === null && streams.withheld === null) ||
    (output !== null && streams.withheld !== null) ||
    (output !== null && output.stdout.byteLength + output.stderr.byteLength > rawLimit) ||
    text !== serializeTaskWorldPiCandidateOutput(record)
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
  return { ...streams, index, content_digest: record.content_digest }
}

/** The one shape of a `25` record, which its seal and its verifier both build. */
function candidateOutputRecord(
  reservation: TaskWorldPiCandidateOutputReservation,
  containerId: string,
  index: TaskWorldPiStdoutArrivals,
  streams: CandidateStreams,
): TaskWorldPiCandidateOutput {
  const payload: Omit<TaskWorldPiCandidateOutput, "content_digest"> = {
    schema: "goppi.task_world_pi_candidate_output.v1",
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    container_id: containerId,
    stdout_base64: streams.output?.stdout.base64() ?? null,
    stderr_base64: streams.output?.stderr.base64() ?? null,
    stdout_digest: streams.stdout_digest,
    stderr_digest: streams.stderr_digest,
    stdout_arrivals: index.stdout_arrivals,
    arrivals: index.arrivals,
    withheld: streams.withheld,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-candidate-output:v1",
      canonicalJson(payload),
    ]),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
