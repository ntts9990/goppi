import { createHmac } from "node:crypto"
import {
  type CurrentLocalRunReservation,
  calculateLocalRunResultAuthenticationTag,
  createLocalRunReservation,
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

const RESERVATION_DOMAINS = {
  "goppi.local_run_reservation.v1": "goppi:local-run-reservation:v1",
  "goppi.local_run_reservation.v2": "goppi:local-run-reservation:v2",
} as const

const REMOVED_RESULT_DOMAINS = {
  "goppi.local_run_result.v1": "goppi:local-run-result:v1\0",
  "goppi.local_run_result.v2": "goppi:local-run-result:v2\0",
  "goppi.local_run_result.v3": "goppi:local-run-result:v3\0",
} as const

export type RemovedLocalRunResultSchema = keyof typeof REMOVED_RESULT_DOMAINS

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

/**
 * Writes a raw removed `goppi.local_run_result.v1..v3` fixture (with its historical HMAC tag)
 * directly to `.goppi/runs/<run_id>/local-result.json` so readers can be tested for `VERSION_NOT_READ`.
 */
export async function writeRemovedLocalRunResultFixture(
  root: string,
  input: Readonly<Record<string, unknown>> & {
    readonly schema: RemovedLocalRunResultSchema
    readonly cycle: Readonly<{ run_id: string }>
  },
  key: Uint8Array,
): Promise<Readonly<Record<string, unknown> & { readonly authentication_tag: string }>> {
  const { authentication_tag: _authenticationTag, ...payload } = input
  const authentication_tag = fixtureTag(REMOVED_RESULT_DOMAINS[input.schema], payload, key)
  const record = { ...payload, authentication_tag }
  await writeImmutableProjectJson(
    root,
    `.goppi/runs/${DigestSchema.parse(input.cycle.run_id).slice(7)}/local-result.json`,
    record,
  )
  return record
}

/**
 * Publishes a current `goppi.local_run_result.v4` (and promotes an accompanying reservation to v3
 * if needed) for tests that inspect stored run views, reports, diagnostics, or replay checks.
 */
export async function publishHistoricalLocalRunResult(
  root: string,
  input: unknown,
  key: Uint8Array,
): Promise<LocalRunResult> {
  if (input === null || typeof input !== "object" || !("reservation" in input))
    throw new TypeError("local run result payload required")
  const raw = input as Record<string, unknown> & {
    readonly reservation: LocalRunReservation
    readonly backend?: "native" | "docker"
    readonly holdout_exposure?: unknown
  }
  const backend: "native" | "docker" =
    raw.backend ?? (raw.reservation.backend === "native" ? "native" : "docker")
  const holdoutRequired = raw.holdout_exposure !== undefined
  let reservation: CurrentLocalRunReservation
  if (raw.reservation.schema === "goppi.local_run_reservation.v3") {
    reservation = raw.reservation
  } else {
    reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend,
      alias: raw.reservation.alias,
      plan_digest: raw.reservation.plan_digest,
      execution_identity_digest: raw.reservation.execution_identity_digest,
      run_id: raw.reservation.run_id,
      workspace_namespace: raw.reservation.workspace_namespace,
      baseline_snapshot_digest: raw.reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: raw.reservation.candidate_snapshot_digest,
      ...(raw.reservation.execution_scope_digest === undefined
        ? {}
        : { execution_scope_digest: raw.reservation.execution_scope_digest }),
      ...(raw.reservation.schema === "goppi.local_run_reservation.v2"
        ? { trajectory_admission: raw.reservation.trajectory_admission }
        : {}),
      result_contract: {
        schema: "goppi.local_run_result.v4",
        holdout_exposure: holdoutRequired ? "required" : "prohibited",
      },
    })
    await writeImmutableProjectJson(
      root,
      `.goppi/runs/by-alias/${reservation.alias}.json`,
      reservation,
    ).catch(async () => {
      const { writeFile } = await import("node:fs/promises")
      const { join } = await import("node:path")
      await writeFile(
        join(root, `.goppi/runs/by-alias/${reservation.alias}.json`),
        `${canonicalJson(reservation)}\n`,
        { mode: 0o600 },
      )
    })
  }
  const { authentication_tag: _authenticationTag, ...rest } = raw
  const payload = {
    ...rest,
    schema: "goppi.local_run_result.v4" as const,
    backend,
    reservation,
  }
  const result = LocalRunResultSchema.parse({
    ...payload,
    authentication_tag: calculateLocalRunResultAuthenticationTag(payload, key),
  })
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
