import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  taskWorldPiLiveRequestGatewaySource,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import type { DockerReservationV6 } from "../../src/runtime/docker-pi-live-journal.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import {
  checkTaskWorldPiLiveGatewayInspection,
  taskWorldPiLiveLabels,
} from "../../src/runtime/task-world-pi-live-attempt.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { taskWorldPiLiveRequest } from "./task-world-pi-live-request-fixture.js"

// The live gateway holds the provider key, so its inspection is the gate before its start intent:
// root with exactly CAP_CHOWN (to hand the socket to the candidate UID), every other capability
// dropped, no new privileges, a read-only root and nothing privileged.

const REQUEST = taskWorldPiLiveRequest()
const IMAGE_ID = `sha256:${"a".repeat(64)}`
const CONTAINER = "5".repeat(64)
const CREDENTIAL = "synthetic-credential-value"
const SOURCE = taskWorldPiLiveRequestGatewaySource(REQUEST)
let root = ""
let reservation: DockerReservationV6

beforeAll(async () => {
  root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-live-gateway-inspection-"))
  await mkdir(join(root, "project"), { mode: 0o700 })
  const store = await createDockerAttemptStore(join(root, "project"))
  const validated = validateTaskWorldPiDockerRequestV6(REQUEST)
  if (!validated.ok) throw new Error("fixture invalid")
  const reserved = await store.reserveTaskWorldPiLive(
    {
      attempt_id: REQUEST.attempt_id,
      request_digest: validated.requestDigest,
      project_scope_id: store.projectScopeId,
      request: validated.request,
      candidate_image: {
        repo_digest: REQUEST.candidate.image_repo_digest,
        image_id: IMAGE_ID,
        platform: "linux",
        architecture: "arm64",
      },
      gateway_image: { repo_digest: REQUEST.gateway.image_repo_digest, image_id: IMAGE_ID },
    },
    { context_name: "desktop-linux", engine_id: "engine-test" },
    async () => true,
  )
  if (reserved.kind !== "reserved") throw new Error(`not reserved: ${reserved.kind}`)
  reservation = reserved.reservation
})
afterAll(() => rm(root, { recursive: true, force: true }))

type Inspection = {
  Config: { User: string } & Record<string, unknown>
  HostConfig: Record<string, unknown>
  [key: string]: unknown
}

/** The gateway as the live pod owner creates it. */
function created(): Inspection {
  const limits = reservation.request.limits.gateway
  return {
    Id: CONTAINER,
    Image: reservation.gateway_image.image_id,
    Config: {
      Labels: taskWorldPiLiveLabels(reservation, "gateway"),
      User: "0:0",
      Entrypoint: [reservation.request.gateway.executable],
      Cmd: ["-e", SOURCE],
      Env: [`${reservation.request.gateway.credential_name}=${CREDENTIAL}`, "PATH=/usr/bin"],
    },
    HostConfig: {
      NetworkMode: reservation.names.internal_network,
      CapAdd: ["CAP_CHOWN"],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      ReadonlyRootfs: true,
      Privileged: false,
      Memory: limits.memory_bytes,
      MemorySwap: limits.memory_bytes,
      NanoCpus: limits.cpu_count * 1_000_000_000,
      PidsLimit: limits.pids,
    },
    Mounts: [
      {
        Type: "volume",
        Name: reservation.names.socket_volume,
        Destination: "/goppi/gateway",
        RW: true,
      },
    ],
    NetworkSettings: { Networks: { [reservation.names.internal_network]: {} } },
  }
}

const check = (value: Inspection) =>
  checkTaskWorldPiLiveGatewayInspection(reservation, [value], CONTAINER, SOURCE, CREDENTIAL)

describe("live gateway inspection", () => {
  it("accepts the gateway as the owner creates it: root with exactly CAP_CHOWN", () => {
    expect(check(created())).toBe(true)
  })

  it.each([
    ["an extra capability", { CapAdd: ["CAP_CHOWN", "CAP_SYS_ADMIN"] }],
    ["no CHOWN capability", { CapAdd: null }],
    ["capabilities not dropped", { CapDrop: [] }],
    ["no no-new-privileges", { SecurityOpt: [] }],
    ["a writable root", { ReadonlyRootfs: false }],
    ["privileged mode", { Privileged: true }],
  ] as const)("refuses %s", (_name, host) => {
    const value = created()
    Object.assign(value.HostConfig, host)
    expect(check(value)).toBe(false)
  })

  it("refuses another user", () => {
    const value = created()
    value.Config.User = "1000:1000"
    expect(check(value)).toBe(false)
  })
})
