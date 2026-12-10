import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  createLocalRunReservation,
  type LocalReceiptObservation,
  LocalReceiptObservationV1Schema,
  LocalReceiptObservationV2Schema,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const REPEAT_RUN_ID = `sha256:${"b".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const RESERVATION = createLocalRunReservation({
  schema: "goppi.local_run_reservation.v3",
  backend: "docker",
  alias: "repeated-storage",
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
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { force: true, recursive: true })))
  roots.clear()
})

describe("repeated local observation storage", () => {
  it("round-trips an authenticated v2 envelope and retains known usage on replay", async () => {
    const root = await temporaryRoot("roundtrip")
    const observation = repeatedObservation()

    await recordLocalObservation(root, RESERVATION, observation, KEY)
    const path = observationPath(root, observation.receipt.attempt_id)
    const original = await stat(path)
    const envelope = JSON.parse(await readFile(path, "utf8"))

    expect(envelope).toMatchObject({
      schema: "goppi.local_receipt_observation.v2",
      run_id: RUN_ID,
      observation: {
        schema: "goppi.local_process_observation.v2",
        repeat_index: 1,
        repeat_run_id: REPEAT_RUN_ID,
      },
      authentication_tag: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })

    const { usage: _usage, ...replayWithoutRawUsage } = observation
    await recordLocalObservation(root, RESERVATION, replayWithoutRawUsage, KEY)

    const replayed = await stat(path)
    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([observation])
    await expect(loadLocalObservations(root, RUN_ID, new Uint8Array(32))).rejects.toThrow(
      "LOCAL_OBSERVATION_AUTHENTICATION_FAILED",
    )
  })

  it("rejects conflicting repeat identity and an authenticated-envelope version relabel", async () => {
    const root = await temporaryRoot("identity")
    const observation = repeatedObservation()
    await recordLocalObservation(root, RESERVATION, observation, KEY)

    await expect(
      recordLocalObservation(root, RESERVATION, { ...observation, repeat_index: 2 }, KEY),
    ).rejects.toThrow("LOCAL_OBSERVATION_CONFLICT")

    const path = observationPath(root, observation.receipt.attempt_id)
    const envelope = JSON.parse(await readFile(path, "utf8"))
    await writeFile(
      path,
      JSON.stringify({ ...envelope, schema: "goppi.local_receipt_observation.v1" }),
      "utf8",
    )
    await expect(loadLocalObservations(root, RUN_ID, KEY)).rejects.toThrow()
  })

  it("keeps v1 observations strict when v2 repeat fields are present", () => {
    const observation = repeatedObservation()

    expect(LocalReceiptObservationV2Schema.safeParse(observation).success).toBe(true)
    const { schema: _schema, ...v1WithRepeatFields } = observation
    expect(LocalReceiptObservationV1Schema.safeParse(v1WithRepeatFields).success).toBe(false)
  })
})

function repeatedObservation(): Extract<
  LocalReceiptObservation,
  { schema: "goppi.local_process_observation.v2" }
> {
  return LocalReceiptObservationV2Schema.parse({
    schema: "goppi.local_process_observation.v2",
    repeat_index: 1,
    repeat_run_id: REPEAT_RUN_ID,
    stage: "same_batch",
    variant: "baseline",
    case_id: "repeated-storage-case",
    operation: "runner",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "repeated-storage-attempt",
      request_digest: `sha256:${"c".repeat(64)}`,
      image_repo_digest: `node@sha256:${"d".repeat(64)}`,
      image_id: `sha256:${"e".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: "f".repeat(12),
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: `sha256:${"1".repeat(64)}`,
      stderr_digest: `sha256:${"2".repeat(64)}`,
      observed_started_at: "2026-09-10T00:00:00.000Z",
      observed_finished_at: "2026-09-10T00:00:01.000Z",
      duration_ms: 1_000,
    }),
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      pi_reported_cost_usd: 0.01,
    },
  })
}

function observationPath(root: string, attemptId: string): string {
  return join(
    root,
    ".goppi",
    "runs",
    RUN_ID.slice("sha256:".length),
    "docker-observations",
    `${attemptId}.json`,
  )
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-repeated-storage-${label}-`))
  roots.add(root)
  await reserveLocalRun(root, RESERVATION, KEY, null)
  return root
}
