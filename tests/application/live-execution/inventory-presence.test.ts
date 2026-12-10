import { createHmac } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
  LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES,
  LocalRunInventoryPresenceError,
  readLocalRunInventoryPresenceMarker,
  verifyLocalRunInventoryPresenceMarker,
} from "../../../src/application/live-execution/inventory-presence.js"
import {
  createLocalRunReservation,
  type LocalRunReservation,
} from "../../../src/application/live-execution/run-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"

const KEY = Buffer.alloc(32, 0x11)
const OTHER_KEY = Buffer.alloc(32, 0x22)
const RUN_ID = `sha256:${"1".repeat(64)}`
const OTHER_RUN_ID = `sha256:${"2".repeat(64)}`
const reservation = presenceReservation(RUN_ID, "inventory-presence", "native")
const otherRunReservation = presenceReservation(OTHER_RUN_ID, "other-run", "native")
const otherReservation = presenceReservation(RUN_ID, "other-reservation", "native")
const dockerReservation = presenceReservation(RUN_ID, "docker-reservation", "docker")

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("local run inventory presence marker", () => {
  it("creates the canonical domain-bound marker and derives only fixed paths", () => {
    const marker = createLocalRunInventoryPresenceMarker(reservation, KEY, null)
    const { authentication_tag, ...payload } = marker
    expect(authentication_tag).toBe(
      `sha256:${createHmac("sha256", KEY)
        .update("goppi:local-run-inventory-presence:v1\0")
        .update(canonicalJson(payload))
        .digest("hex")}`,
    )
    expect(verifyLocalRunInventoryPresenceMarker(marker, reservation, KEY)).toEqual(marker)
    expect(deriveLocalRunInventoryPresencePaths(reservation)).toEqual({
      marker: `.goppi/runs/${"1".repeat(64)}/inventory-presence.json`,
      observations: `.goppi/runs/${"1".repeat(64)}/native-observations`,
      transportWaits: `.goppi/runs/${"1".repeat(64)}/transport-waits`,
      resumeReplays: `.goppi/runs/${"1".repeat(64)}/resume-replays`,
    })
    expect(deriveLocalRunInventoryPresencePaths(dockerReservation)).toMatchObject({
      observations: `.goppi/runs/${"1".repeat(64)}/docker-observations`,
    })
  })

  it("still verifies a marker written before it recorded fixed program versions", () => {
    const payload = {
      schema: "goppi.local_run_inventory_presence.v1",
      run_id: reservation.run_id,
      reservation_digest: reservation.content_digest,
      backend: reservation.backend,
    }
    const marker = {
      ...payload,
      authentication_tag: `sha256:${createHmac("sha256", KEY)
        .update("goppi:local-run-inventory-presence:v1\0")
        .update(canonicalJson(payload))
        .digest("hex")}`,
    }

    expect(verifyLocalRunInventoryPresenceMarker(marker, reservation, KEY)).toEqual(marker)
    expect(createLocalRunInventoryPresenceMarker(reservation, KEY, 1)).toMatchObject({
      schema: "goppi.local_run_inventory_presence.v2",
      fixed_program_version: 1,
    })
  })

  it.each([
    ["key", createLocalRunInventoryPresenceMarker(reservation, KEY, null), reservation, OTHER_KEY],
    [
      "run",
      createLocalRunInventoryPresenceMarker(otherRunReservation, KEY, null),
      reservation,
      KEY,
    ],
    [
      "reservation",
      createLocalRunInventoryPresenceMarker(otherReservation, KEY, null),
      reservation,
      KEY,
    ],
    [
      "backend",
      createLocalRunInventoryPresenceMarker(dockerReservation, KEY, null),
      reservation,
      KEY,
    ],
    [
      "schema",
      {
        ...createLocalRunInventoryPresenceMarker(reservation, KEY, null),
        schema: "goppi.local_run_inventory_presence.v1",
      },
      reservation,
      KEY,
    ],
    [
      "fixed program version",
      { ...createLocalRunInventoryPresenceMarker(reservation, KEY, 1), fixed_program_version: 2 },
      reservation,
      KEY,
    ],
  ])(
    "rejects a marker with the wrong %s under the stable error",
    (_case, marker, expected, key) => {
      expect(() => verifyLocalRunInventoryPresenceMarker(marker, expected, key)).toThrowError(
        expect.objectContaining({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" }),
      )
    },
  )

  it("reads at most 4 KiB and translates oversize input to the stable error", async () => {
    const root = await projectRoot()
    await writeMarker(root, `${"x".repeat(LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES)}\n`)

    await expect(readLocalRunInventoryPresenceMarker(root, reservation, KEY)).rejects.toEqual(
      expect.objectContaining({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" }),
    )
  })

  it("charges actual marker bytes to a shared query budget", async () => {
    const root = await projectRoot()
    const marker = createLocalRunInventoryPresenceMarker(reservation, KEY, null)
    const text = `${canonicalJson(marker)}\n`
    await writeMarker(root, text)
    const budget = { remainingBytes: LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES }

    await expect(
      readLocalRunInventoryPresenceMarker(root, reservation, KEY, budget),
    ).resolves.toEqual(marker)
    expect(budget.remainingBytes).toBe(
      LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES - Buffer.byteLength(text, "utf8"),
    )
  })

  it("preserves QUERY_READ_BUDGET_EXCEEDED instead of reporting marker corruption", async () => {
    const root = await projectRoot()
    const marker = createLocalRunInventoryPresenceMarker(reservation, KEY, null)
    const text = `${canonicalJson(marker)}\n`
    await writeMarker(root, text)
    const budget = { remainingBytes: Buffer.byteLength(text, "utf8") - 1 }

    await expect(
      readLocalRunInventoryPresenceMarker(root, reservation, KEY, budget),
    ).rejects.toEqual(expect.objectContaining({ code: "QUERY_READ_BUDGET_EXCEEDED" }))
    expect(budget.remainingBytes).toBe(Buffer.byteLength(text, "utf8") - 1)
  })

  it("uses the stable error for missing and malformed marker data", async () => {
    const missingRoot = await projectRoot()
    await expect(
      readLocalRunInventoryPresenceMarker(missingRoot, reservation, KEY),
    ).rejects.toBeInstanceOf(LocalRunInventoryPresenceError)

    const malformedRoot = await projectRoot()
    await writeMarker(malformedRoot, "{\n")
    await expect(
      readLocalRunInventoryPresenceMarker(malformedRoot, reservation, KEY),
    ).rejects.toBeInstanceOf(LocalRunInventoryPresenceError)
  })
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-inventory-presence-"))
  roots.push(root)
  return root
}

async function writeMarker(root: string, text: string): Promise<void> {
  const path = deriveLocalRunInventoryPresencePaths(reservation).marker
  await ensurePrivateProjectDirectory(root, dirname(path))
  await writeFile(join(root, path), text, { mode: 0o600, flag: "wx" })
}

type PresenceReservation = Extract<
  LocalRunReservation,
  { schema: "goppi.local_run_reservation.v3" }
>

function presenceReservation(
  runId: string,
  alias: string,
  backend: "native" | "docker",
): PresenceReservation {
  const created = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend,
    alias,
    plan_digest: RUN_ID,
    execution_identity_digest: RUN_ID,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: RUN_ID,
    candidate_snapshot_digest: RUN_ID,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
  if (created.schema !== "goppi.local_run_reservation.v3")
    throw new Error("expected v3 reservation fixture")
  return created
}
