import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  DOCKER_CONTAINER_CREATE_INTENTS_MAX,
  PROCESS_PID_NAMESPACE_IDENTITY,
} from "../../src/runtime/docker-store.js"

const OWNER_SCOPE_ARTIFACT = "01-owner-pid-namespace.json"
const RESERVATION_ARTIFACT = "00-reserved.json"
const OWNER_SCOPE_DOMAIN = "goppi:docker-owner-pid-namespace:v1"

type DockerOwnerScopeFixtureRecord = Readonly<{
  schema: "goppi.docker_owner_pid_namespace.v1"
  attempt_id: string
  owner_instance_id: string
  reservation_record_sha256: string
  pid_namespace_identity: string | null
  content_digest: string
}>

/** Writes a valid attempt-local owner-scope fixture for the reservation's current exact bytes. */
export async function writeDockerOwnerScopeFixture(
  journalPath: string,
  pidNamespaceIdentity: string | null = PROCESS_PID_NAMESPACE_IDENTITY,
): Promise<void> {
  const reservationText = await readFile(join(journalPath, RESERVATION_ARTIFACT), "utf8")
  await publishDockerOwnerScopeFixture(journalPath, reservationText, pidNamespaceIdentity)
}

/** Rebinds a coherent synthetic owner rewrite while checking its previous sidecar binding. */
export async function rebindDockerOwnerScopeFixture(
  journalPath: string,
  previousReservationText: string,
): Promise<void> {
  const currentReservationText = await readFile(join(journalPath, RESERVATION_ARTIFACT), "utf8")
  const oldIdentity = reservationIdentity(previousReservationText)
  const newIdentity = reservationIdentity(currentReservationText)
  if (
    oldIdentity.attemptId !== newIdentity.attemptId ||
    oldIdentity.ownerInstanceId !== newIdentity.ownerInstanceId
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_IDENTITY_CHANGED")

  const sidecarText = await readFile(join(journalPath, OWNER_SCOPE_ARTIFACT), "utf8")
  const sidecar = parseOwnerScopeRecord(sidecarText)
  if (
    sidecar.attempt_id !== oldIdentity.attemptId ||
    sidecar.owner_instance_id !== oldIdentity.ownerInstanceId ||
    sidecar.reservation_record_sha256 !== sha256(previousReservationText)
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_BINDING_INVALID")

  await publishDockerOwnerScopeFixture(
    journalPath,
    currentReservationText,
    sidecar.pid_namespace_identity,
  )
}

/** Rebinds the create intents and outcome to a synthetic owner rewrite's new envelope digest. */
export async function rebindDockerCreateRecordsFixture(
  journalPath: string,
  envelopeDigest: string,
): Promise<void> {
  for (let ordinal = 1; ordinal <= DOCKER_CONTAINER_CREATE_INTENTS_MAX; ordinal += 1) {
    const path = join(
      journalPath,
      `05-container-create-intent-${String(ordinal).padStart(8, "0")}.json`,
    )
    if (existsSync(path))
      await rebindDockerCreateArtifactFixture(
        path,
        "goppi:docker-container-create-intent:v1",
        envelopeDigest,
      )
  }
  const outcomePath = join(journalPath, "06-container-create-outcome.json")
  if (existsSync(outcomePath))
    await rebindDockerCreateArtifactFixture(
      outcomePath,
      "goppi:docker-container-create-outcome:v1",
      envelopeDigest,
    )
}

async function rebindDockerCreateArtifactFixture(
  path: string,
  domain: string,
  envelopeDigest: string,
): Promise<void> {
  const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  const { content_digest: _contentDigest, ...payload } = stored
  const reboundPayload = { ...payload, reservation_envelope_digest: envelopeDigest }
  await writeFile(
    path,
    `${canonicalJson({
      ...reboundPayload,
      content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(reboundPayload)]),
    })}\n`,
  )
}

async function publishDockerOwnerScopeFixture(
  journalPath: string,
  reservationText: string,
  pidNamespaceIdentity: string | null,
): Promise<void> {
  if (
    pidNamespaceIdentity !== null &&
    (typeof pidNamespaceIdentity !== "string" || pidNamespaceIdentity.length === 0)
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_NAMESPACE_INVALID")
  const { attemptId, ownerInstanceId } = reservationIdentity(reservationText)
  const payload = {
    schema: "goppi.docker_owner_pid_namespace.v1" as const,
    attempt_id: attemptId,
    owner_instance_id: ownerInstanceId,
    reservation_record_sha256: sha256(reservationText),
    pid_namespace_identity: pidNamespaceIdentity,
  }
  const record: DockerOwnerScopeFixtureRecord = {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([OWNER_SCOPE_DOMAIN, canonicalJson(payload)]),
  }
  await writeFile(join(journalPath, OWNER_SCOPE_ARTIFACT), `${canonicalJson(record)}\n`, {
    mode: 0o600,
  })
}

function parseOwnerScopeRecord(text: string): DockerOwnerScopeFixtureRecord {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_INVALID")
  }
  if (
    text !== `${canonicalJson(value)}\n` ||
    !isRecord(value) ||
    value["schema"] !== "goppi.docker_owner_pid_namespace.v1" ||
    typeof value["attempt_id"] !== "string" ||
    typeof value["owner_instance_id"] !== "string" ||
    typeof value["reservation_record_sha256"] !== "string" ||
    (value["pid_namespace_identity"] !== null &&
      typeof value["pid_namespace_identity"] !== "string") ||
    typeof value["content_digest"] !== "string"
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_INVALID")
  const { content_digest: _contentDigest, ...payload } = value
  if (
    value["content_digest"] !==
    calculateLengthPrefixedSha256([OWNER_SCOPE_DOMAIN, canonicalJson(payload)])
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_INVALID")
  return value as DockerOwnerScopeFixtureRecord
}

function reservationIdentity(text: string): Readonly<{
  attemptId: string
  ownerInstanceId: string
}> {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_RESERVATION_INVALID")
  }
  if (!isRecord(value)) throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_RESERVATION_INVALID")
  const reservation = isRecord(value["reservation"]) ? value["reservation"] : value
  const owner = isRecord(reservation["owner"]) ? reservation["owner"] : null
  if (
    typeof reservation["attempt_id"] !== "string" ||
    owner === null ||
    typeof owner["instance_id"] !== "string"
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_FIXTURE_RESERVATION_INVALID")
  return { attemptId: reservation["attempt_id"], ownerInstanceId: owner["instance_id"] }
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
