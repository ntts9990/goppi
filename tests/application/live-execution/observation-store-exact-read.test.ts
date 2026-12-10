import { createHmac } from "node:crypto"
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const readRace = vi.hoisted(() => ({
  removeDirectoryAfterRead: undefined as string | undefined,
  removeFileAfterExists: undefined as string | undefined,
}))

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async projectFileExists(...args: Parameters<typeof actual.projectFileExists>) {
      const exists = await actual.projectFileExists(...args)
      const [root, input] = args
      if (exists && typeof input === "string" && input === readRace.removeFileAfterExists) {
        readRace.removeFileAfterExists = undefined
        await rm(join(root, input))
      }
      return exists
    },
    async readProjectFile(...args: Parameters<typeof actual.readProjectFile>) {
      const text = await actual.readProjectFile(...args)
      const [root, input] = args
      if (typeof input === "string" && input === readRace.removeDirectoryAfterRead) {
        readRace.removeDirectoryAfterRead = undefined
        await rm(dirname(join(root, input)), { recursive: true })
      }
      return text
    },
  }
})

import {
  loadRequiredLocalObservations,
  readLocalObservation,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  type CurrentLocalRunReservation,
  createLocalRunReservation,
  type LocalReceiptObservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const roots = new Set<string>()

afterEach(async () => {
  readRace.removeDirectoryAfterRead = undefined
  readRace.removeFileAfterExists = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("exact local observation reads", () => {
  it("reads the requested authenticated attempt without enumerating sibling entries", async () => {
    const { root, reservation } = await fixture("present")
    const expected = observation("requested-attempt")
    await recordLocalObservation(root, reservation, expected, KEY)
    await writeFile(join(observationDirectory(root), "invalid sibling.json"), "not json\n", {
      mode: 0o600,
    })
    const budget = { remainingBytes: 512 * 1024 }

    await expect(
      readLocalObservation(root, reservation, "requested-attempt", KEY, budget),
    ).resolves.toEqual(expected)
    expect(budget.remainingBytes).toBeLessThan(512 * 1024)
    await expect(
      loadRequiredLocalObservations(root, reservation, KEY, { remainingBytes: 512 * 1024 }),
    ).rejects.toThrow("LOCAL_OBSERVATION_IDENTIFIER_INVALID")
  })

  it("returns undefined only when the requested attempt is initially absent", async () => {
    const { root, reservation } = await fixture("absent")

    await expect(
      readLocalObservation(root, reservation, "missing-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).resolves.toBeUndefined()
  })

  it("rejects an observation whose authentication tag was tampered", async () => {
    const { root, reservation } = await fixture("hmac-tamper")
    await recordLocalObservation(root, reservation, observation("hmac-tampered-attempt"), KEY)
    const path = observationPath(root, "hmac-tampered-attempt")
    const envelope = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(
      path,
      `${canonicalJson({ ...envelope, authentication_tag: `sha256:${"b".repeat(64)}` })}\n`,
      { mode: 0o600 },
    )

    await expect(
      readLocalObservation(root, reservation, "hmac-tampered-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toThrow("LOCAL_OBSERVATION_AUTHENTICATION_FAILED")
  })

  it("rejects a malformed envelope before accepting its observation", async () => {
    const { root, reservation } = await fixture("malformed-envelope")
    await recordLocalObservation(root, reservation, observation("malformed-attempt"), KEY)
    const path = observationPath(root, "malformed-attempt")
    const envelope = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(path, `${canonicalJson({ ...envelope, unexpected: true })}\n`, { mode: 0o600 })

    await expect(
      readLocalObservation(root, reservation, "malformed-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toThrow()
  })

  it("rejects a correctly authenticated envelope bound to another run", async () => {
    const { root, reservation } = await fixture("run-mismatch")
    await recordLocalObservation(root, reservation, observation("run-mismatched-attempt"), KEY)
    const path = observationPath(root, "run-mismatched-attempt")
    const envelope = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    const { authentication_tag: _authenticationTag, ...originalPayload } = envelope
    const payload = { ...originalPayload, run_id: `sha256:${"b".repeat(64)}` }
    await writeFile(
      path,
      `${canonicalJson({ ...payload, authentication_tag: observationTag(payload) })}\n`,
      { mode: 0o600 },
    )

    await expect(
      readLocalObservation(root, reservation, "run-mismatched-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toThrow("LOCAL_OBSERVATION_AUTHENTICATION_FAILED")
  })

  it("rejects a valid envelope stored under a different attempt id", async () => {
    const { root, reservation } = await fixture("identity")
    await recordLocalObservation(root, reservation, observation("original-attempt"), KEY)
    await rename(
      observationPath(root, "original-attempt"),
      observationPath(root, "requested-attempt"),
    )

    await expect(
      readLocalObservation(root, reservation, "requested-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toThrow("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
  })

  it("rejects a valid Docker observation stored in a native run inventory", async () => {
    const source = await fixture("backend-source")
    await recordLocalObservation(
      source.root,
      source.reservation,
      observation("backend-mismatched-attempt"),
      KEY,
    )
    const destination = await fixture("backend-destination", "native")
    await writeFile(
      observationPath(destination.root, "backend-mismatched-attempt", "native"),
      await readFile(observationPath(source.root, "backend-mismatched-attempt")),
      { mode: 0o600 },
    )

    await expect(
      readLocalObservation(
        destination.root,
        destination.reservation,
        "backend-mismatched-attempt",
        KEY,
        { remainingBytes: 512 * 1024 },
      ),
    ).rejects.toThrow("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
  })

  it("rejects a missing required observation directory", async () => {
    const { root, reservation } = await fixture("directory-loss")
    await rm(observationDirectory(root), { recursive: true })

    await expect(
      readLocalObservation(root, reservation, "missing-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
  })

  it("rejects the required directory when it is lost after the attempt was read", async () => {
    const { root, reservation } = await fixture("observed-then-lost")
    await recordLocalObservation(root, reservation, observation("lost-attempt"), KEY)
    readRace.removeDirectoryAfterRead = observationRelativePath("lost-attempt")

    await expect(
      readLocalObservation(root, reservation, "lost-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(readRace.removeDirectoryAfterRead).toBeUndefined()
  })

  it("does not turn an observed-then-lost attempt file into an empty lookup", async () => {
    const { root, reservation } = await fixture("file-loss")
    await recordLocalObservation(root, reservation, observation("lost-file-attempt"), KEY)
    readRace.removeFileAfterExists = observationRelativePath("lost-file-attempt")

    await expect(
      readLocalObservation(root, reservation, "lost-file-attempt", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toThrow("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
    expect(readRace.removeFileAfterExists).toBeUndefined()
  })

  it("validates the attempt id before reading inventory bytes", async () => {
    const { root, reservation } = await fixture("unsafe-id")
    const budget = { remainingBytes: 512 * 1024 }

    await expect(readLocalObservation(root, reservation, "../escape", KEY, budget)).rejects.toThrow(
      "LOCAL_OBSERVATION_IDENTIFIER_INVALID",
    )
    expect(budget.remainingBytes).toBe(512 * 1024)
  })
})

async function fixture(
  label: string,
  backend: "native" | "docker" = "docker",
): Promise<{
  root: string
  reservation: CurrentLocalRunReservation
}> {
  const root = await mkdtemp(join(tmpdir(), `goppi-exact-observation-${label}-`))
  roots.add(root)
  const reservation = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend,
    alias: `exact-observation-${label}`,
    plan_digest: RUN_ID,
    execution_identity_digest: RUN_ID,
    run_id: RUN_ID,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: RUN_ID,
    candidate_snapshot_digest: RUN_ID,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
  await reserveLocalRun(root, reservation, KEY, null)
  return { root, reservation }
}

function observation(attemptId: string): LocalReceiptObservation {
  return {
    stage: "held_in",
    variant: "candidate",
    case_id: "exact-observation-case",
    operation: "runner",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: attemptId,
      request_digest: RUN_ID,
      image_repo_digest: `node@${RUN_ID}`,
      image_id: RUN_ID,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: RUN_ID,
      stderr_digest: RUN_ID,
      observed_started_at: "2026-11-08T00:00:00.000Z",
      observed_finished_at: "2026-11-08T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function observationTag(payload: Record<string, unknown>): string {
  return `sha256:${createHmac("sha256", KEY)
    .update("goppi:local-receipt-observation:v1\0")
    .update(canonicalJson(payload))
    .digest("hex")}`
}

function observationRelativePath(
  attemptId: string,
  backend: "native" | "docker" = "docker",
): string {
  return `.goppi/runs/${RUN_ID.slice(7)}/${backend}-observations/${attemptId}.json`
}

function observationDirectory(root: string, backend: "native" | "docker" = "docker"): string {
  return join(root, `.goppi/runs/${RUN_ID.slice(7)}/${backend}-observations`)
}

function observationPath(
  root: string,
  attemptId: string,
  backend: "native" | "docker" = "docker",
): string {
  return join(root, observationRelativePath(attemptId, backend))
}
