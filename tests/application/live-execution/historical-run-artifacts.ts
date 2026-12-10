import { createHmac } from "node:crypto"
import {
  calculateLocalRunResultAuthenticationTag,
  type LocalReceiptObservation,
  LocalReceiptObservationSchema,
  type LocalRunReservation,
  LocalRunReservationSchema,
  type LocalRunResult,
  LocalRunResultSchema,
} from "../../../src/application/live-execution/run-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../../src/contracts/common.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"

type HistoricalReservation = Extract<
  LocalRunReservation,
  { readonly schema: "goppi.local_run_reservation.v1" | "goppi.local_run_reservation.v2" }
>
type HistoricalResult = Extract<
  LocalRunResult,
  {
    readonly schema:
      | "goppi.local_run_result.v1"
      | "goppi.local_run_result.v2"
      | "goppi.local_run_result.v3"
  }
>

const RESERVATION_DOMAINS = {
  "goppi.local_run_reservation.v1": "goppi:local-run-reservation:v1",
  "goppi.local_run_reservation.v2": "goppi:local-run-reservation:v2",
} as const

export function createHistoricalLocalRunReservation(input: unknown): HistoricalReservation {
  const payload = historicalReservationPayload(input)
  return LocalRunReservationSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      RESERVATION_DOMAINS[payload.schema],
      canonicalJson(payload),
    ]),
  }) as HistoricalReservation
}

export async function publishHistoricalLocalRunReservation(
  root: string,
  input: unknown,
): Promise<Readonly<{ reservation: HistoricalReservation; publication: "created" | "existing" }>> {
  const reservation = isHistoricalReservation(input)
    ? LocalRunReservationSchema.parse(input)
    : createHistoricalLocalRunReservation(input)
  const publication = await writeImmutableProjectJson(
    root,
    `.goppi/runs/by-alias/${reservation.alias}.json`,
    reservation,
  )
  return { reservation: reservation as HistoricalReservation, publication }
}

export async function publishHistoricalLocalRunResult(
  root: string,
  input: unknown,
  key: Uint8Array,
): Promise<HistoricalResult> {
  if (input === null || typeof input !== "object" || !("schema" in input))
    throw new TypeError("historical local run result payload required")
  if (
    input.schema !== "goppi.local_run_result.v1" &&
    input.schema !== "goppi.local_run_result.v2" &&
    input.schema !== "goppi.local_run_result.v3"
  )
    throw new TypeError("historical local run result schema required")
  const { authentication_tag: _authenticationTag, ...payload } = input as Record<
    string,
    unknown
  > & {
    readonly schema: HistoricalResult["schema"]
  }
  const result = LocalRunResultSchema.parse({
    ...payload,
    authentication_tag: calculateLocalRunResultAuthenticationTag(payload, key),
  }) as HistoricalResult
  await writeImmutableProjectJson(
    root,
    `.goppi/runs/${result.cycle.run_id.slice(7)}/local-result.json`,
    result,
  )
  return result
}

export async function publishHistoricalLocalObservation(
  root: string,
  runId: string,
  input: LocalReceiptObservation,
  key: Uint8Array,
): Promise<void> {
  const validatedRunId = DigestSchema.parse(runId)
  const observation = LocalReceiptObservationSchema.parse(input)
  const schema =
    "repeat_index" in observation
      ? "goppi.local_receipt_observation.v2"
      : "goppi.local_receipt_observation.v1"
  const payload = { schema, run_id: validatedRunId, observation }
  const backend =
    observation.receipt.schema === "goppi.native_process_receipt.v1" ? "native" : "docker"
  await writeImmutableProjectJson(
    root,
    `.goppi/runs/${validatedRunId.slice(7)}/${backend}-observations/${observation.receipt.attempt_id}.json`,
    { ...payload, authentication_tag: fixtureTag(observationDomain(schema), payload, key) },
  )
}

function historicalReservationPayload(input: unknown): Record<string, unknown> & {
  readonly schema: HistoricalReservation["schema"]
} {
  if (input === null || typeof input !== "object" || !("schema" in input))
    throw new TypeError("historical local run reservation payload required")
  if (
    input.schema !== "goppi.local_run_reservation.v1" &&
    input.schema !== "goppi.local_run_reservation.v2"
  )
    throw new TypeError("historical local run reservation schema required")
  const { content_digest: _contentDigest, ...payload } = input as Record<string, unknown> & {
    readonly schema: HistoricalReservation["schema"]
  }
  return payload
}

function isHistoricalReservation(input: unknown): input is HistoricalReservation {
  return (
    input !== null &&
    typeof input === "object" &&
    "content_digest" in input &&
    "schema" in input &&
    (input.schema === "goppi.local_run_reservation.v1" ||
      input.schema === "goppi.local_run_reservation.v2")
  )
}

function observationDomain(
  schema: "goppi.local_receipt_observation.v1" | "goppi.local_receipt_observation.v2",
): string {
  return schema === "goppi.local_receipt_observation.v2"
    ? "goppi:local-receipt-observation:v2\0"
    : "goppi:local-receipt-observation:v1\0"
}

function fixtureTag(domain: string, payload: unknown, key: Uint8Array): string {
  return `sha256:${createHmac("sha256", key).update(domain).update(canonicalJson(payload)).digest("hex")}`
}
