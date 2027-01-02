import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  loadLocalResumeReplays,
  recordLocalResumeReplay,
} from "../../../src/application/live-execution/resume-replay-store.js"
import {
  createLocalRunReservation,
  type LocalReceiptObservation,
  type LocalTransportWait,
  loadLocalRunReservation,
  loadLocalRunResult,
  reserveLocalRun,
  storeLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import {
  loadLocalTransportWaits,
  recordLocalTransportWait,
} from "../../../src/application/live-execution/transport-wait-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { GOPPI_IGNORE_FILE } from "../../../src/project/layout.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./historical-run-artifacts.js"
import {
  fixtureAuthoring,
  fixtureRunId,
  runFixtureCycle,
  storeFixturePlan,
} from "./stored-run-fixtures.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const RESERVATION = createLocalRunReservation({
  schema: "goppi.local_run_reservation.v3",
  backend: "docker",
  alias: "storage-conformance-inventory",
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

describe("local live-execution storage conformance", () => {
  it("writes the largest reservation fields canonically within 64 KiB and reloads them", async () => {
    const root = await temporaryRoot("reservation-writer-bound")
    const alias = `r${"a".repeat(127)}`
    const reservation = createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      backend: "native",
      alias,
      plan_digest: RUN_ID,
      execution_identity_digest: RUN_ID,
      run_id: RUN_ID,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: RUN_ID,
      candidate_snapshot_digest: RUN_ID,
      execution_scope_digest: RUN_ID,
    })

    await publishHistoricalLocalRunReservation(root, reservation)

    const bytes = await readFile(join(root, ".goppi/runs/by-alias", `${alias}.json`))
    expect(bytes.byteLength).toBeLessThan(64 * 1024)
    expect(bytes.at(-1)).toBe(0x0a)
    expect(bytes.toString("utf8")).toBe(`${canonicalJson(reservation)}\n`)
    await expect(loadLocalRunReservation(root, alias)).resolves.toEqual(reservation)
  })

  it("reads a reservation at exactly 64 KiB and refuses one byte more", async () => {
    const root = await temporaryRoot("reservation-reader-bound")
    const { reservation } = await publishHistoricalLocalRunReservation(
      root,
      createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        alias: "bounded-reservation",
        plan_digest: RUN_ID,
        execution_identity_digest: RUN_ID,
        run_id: RUN_ID,
        workspace_namespace: "b".repeat(64),
        baseline_snapshot_digest: RUN_ID,
        candidate_snapshot_digest: RUN_ID,
      }),
    )
    const path = join(root, ".goppi/runs/by-alias/bounded-reservation.json")
    const canonical = await readFile(path, "utf8")
    const exact = padJsonToBytes(canonical, 64 * 1024)
    await writeFile(path, exact)

    await expect(loadLocalRunReservation(root, reservation.alias)).resolves.toEqual(reservation)

    await writeFile(path, `${exact} `)
    await expect(loadLocalRunReservation(root, reservation.alias)).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
  })

  it("replays and reloads an authenticated observation but rejects different facts", async () => {
    const root = await temporaryRoot("observation")
    const observation = receiptObservation()

    await recordLocalObservation(root, RESERVATION, observation, KEY)
    const path = join(
      root,
      ".goppi",
      "runs",
      RUN_ID.slice("sha256:".length),
      "docker-observations",
      `${observation.receipt.attempt_id}.json`,
    )
    const original = await stat(path)

    await recordLocalObservation(root, RESERVATION, observation, KEY)
    const replayed = await stat(path)

    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([observation])
    await expect(
      recordLocalObservation(root, RESERVATION, { ...observation, variant: "candidate" }, KEY),
    ).rejects.toThrow("LOCAL_OBSERVATION_CONFLICT")
    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([observation])
  })

  it("counts every observation directory entry before spending the file-byte budget", async () => {
    const root = await temporaryRoot("bounded-observation-listing")
    await recordLocalObservation(root, RESERVATION, receiptObservation(), KEY)
    await mkdir(
      join(
        root,
        ".goppi/runs",
        RUN_ID.slice("sha256:".length),
        "docker-observations/non-json-entry",
      ),
    )
    const budget = { remainingBytes: 1024 * 1024 }

    await expect(
      loadLocalObservations(root, RUN_ID, KEY, "docker", { maxEntries: 1, budget }),
    ).rejects.toThrow("LOCAL_OBSERVATION_ENTRY_LIMIT")
    expect(budget.remainingBytes).toBe(1024 * 1024)
  })

  it("rejects an invalid observation directory entry limit", async () => {
    const root = await temporaryRoot("invalid-observation-listing-limit")

    await expect(
      loadLocalObservations(root, RUN_ID, KEY, "docker", { maxEntries: 0 }),
    ).rejects.toThrow("LOCAL_OBSERVATION_READ_LIMIT_INVALID")
  })

  /**
   * A resumed run rebuilds its ledger from these records alone. Without the recorded unknown
   * cost, a transport failure is indistinguishable from an attempt whose cost is genuinely
   * unknown, and the resume would stop the run the old rule already stopped once.
   */
  it("round-trips a transport failure's unknown cost and keeps it through a blind replay", async () => {
    const root = await temporaryRoot("unknown-cost")
    const base = receiptObservation()
    const observation: LocalReceiptObservation = {
      ...base,
      unknown_cost: {
        kind: "transport_error",
        error_message: "Connection error.",
        completed_assistant_messages: 0,
        lower_bound: {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          pi_reported_cost_usd: 0,
        },
      },
    }

    await recordLocalObservation(root, RESERVATION, observation, KEY)
    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([observation])

    // A replay has no raw stream, so it can say nothing; it must not erase the bound.
    await recordLocalObservation(root, RESERVATION, base, KEY)
    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([observation])

    await expect(
      recordLocalObservation(
        root,
        RESERVATION,
        {
          ...observation,
          unknown_cost: { ...observation.unknown_cost, error_message: "Request timed out." },
        } as LocalReceiptObservation,
        KEY,
      ),
    ).rejects.toThrow("LOCAL_OBSERVATION_CONFLICT")
  })

  it.each([
    ["single-repeat", {}],
    [
      "repeated",
      {
        schema: "goppi.local_process_observation.v2" as const,
        repeat_index: 0,
        repeat_run_id: `sha256:${"9".repeat(64)}`,
      },
    ],
  ])(
    "refuses a %s attempt that reports both observed usage and an unknown cost",
    async (label, shape) => {
      const root = await temporaryRoot(`both-costs-${label}`)

      await expect(
        recordLocalObservation(
          root,
          RESERVATION,
          {
            ...receiptObservation(),
            ...shape,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              pi_reported_cost_usd: 0.1,
            },
            unknown_cost: {
              kind: "transport_error",
              error_message: "Connection error.",
              completed_assistant_messages: 0,
              lower_bound: {
                input_tokens: 0,
                output_tokens: 0,
                total_tokens: 0,
                pi_reported_cost_usd: 0,
              },
            },
          } as LocalReceiptObservation,
          KEY,
        ),
      ).rejects.toThrow()
    },
  )

  it("round-trips an authenticated connectivity wait and replays it as a no-op", async () => {
    const root = await temporaryRoot("transport-wait")
    const wait = {
      schema: "goppi.transport_wait.v1" as const,
      attempt_id: "local-observation-1",
      started_at: "2026-09-16T00:00:00.000Z",
      ended_at: "2026-09-16T00:01:45.000Z",
      outcome: "connected" as const,
      budget_seconds: 1_800,
      waited_seconds: 105,
      probes: [
        { delay_seconds: 0, connected: false, observed_at: "2026-09-16T00:00:00.000Z" },
        { delay_seconds: 15, connected: false, observed_at: "2026-09-16T00:00:15.000Z" },
        { delay_seconds: 30, connected: false, observed_at: "2026-09-16T00:00:45.000Z" },
        { delay_seconds: 60, connected: true, observed_at: "2026-09-16T00:01:45.000Z" },
      ],
    }

    await recordLocalTransportWait(root, RESERVATION, wait, KEY)
    await recordLocalTransportWait(root, RESERVATION, wait, KEY)
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([wait])

    // A different key is a different run's secret and must not read this one.
    await expect(loadLocalTransportWaits(root, RUN_ID, new Uint8Array(32).fill(8))).rejects.toThrow(
      "LOCAL_TRANSPORT_WAIT_AUTHENTICATION_FAILED",
    )
  })

  it("bounds study wait inspection before reading an oversized wait directory", async () => {
    const root = await temporaryRoot("bounded-transport-wait")
    await recordLocalTransportWait(root, RESERVATION, transportWait("attempt-a"), KEY)
    await recordLocalTransportWait(root, RESERVATION, transportWait("attempt-b"), KEY)
    const budget = { remainingBytes: 1024 * 1024 }
    await expect(
      loadLocalTransportWaits(root, RUN_ID, KEY, { maxEntries: 1, budget }),
    ).rejects.toThrow("LOCAL_TRANSPORT_WAIT_ENTRY_LIMIT")
    expect(budget.remainingBytes).toBe(1024 * 1024)
    await expect(
      loadLocalTransportWaits(root, RUN_ID, KEY, { maxEntries: 2, maxBytesPerRecord: 1, budget }),
    ).rejects.toBeDefined()
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY, { maxEntries: 0 })).rejects.toThrow(
      "LOCAL_TRANSPORT_WAIT_READ_LIMIT_INVALID",
    )
  })

  it("refuses an expired transport-wait scan before spending the record-byte budget", async () => {
    const root = await temporaryRoot("expired-transport-wait-scan")
    await recordLocalTransportWait(root, RESERVATION, transportWait("attempt-expired"), KEY)
    const budget = { remainingBytes: 1024 * 1024 }

    await expect(
      loadLocalTransportWaits(root, RUN_ID, KEY, {
        scanBudget: { remainingEntries: 10, deadline: -1 },
        budget,
      }),
    ).rejects.toThrow("LOCAL_TRANSPORT_WAIT_TIME_LIMIT")
    expect(budget.remainingBytes).toBe(1024 * 1024)
  })

  it("refuses an oversized transport-wait record before publishing it", async () => {
    const root = await temporaryRoot("oversized-transport-wait-writer")
    const wait = {
      ...transportWait("attempt-writer-oversized"),
      probes: [
        {
          delay_seconds: 0,
          connected: false,
          observed_at: `2026-09-16T00:00:00.000Z${"x".repeat(4 * 1024 * 1024)}`,
        },
      ],
    }
    const path = join(
      root,
      ".goppi/runs",
      RUN_ID.slice("sha256:".length),
      "transport-waits/attempt-writer-oversized.json",
    )

    await expect(recordLocalTransportWait(root, RESERVATION, wait, KEY)).rejects.toThrow(
      "LOCAL_TRANSPORT_WAIT_RECORD_LIMIT",
    )
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("bounds an ordinary transport-wait record read before parsing oversized bytes", async () => {
    const root = await temporaryRoot("oversized-transport-wait-record")
    const wait = transportWait("attempt-oversized")
    await recordLocalTransportWait(root, RESERVATION, wait, KEY)
    const path = join(
      root,
      ".goppi/runs",
      RUN_ID.slice("sha256:".length),
      "transport-waits/attempt-oversized.json",
    )
    await writeFile(path, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20), { mode: 0o600 })

    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
    await expect(recordLocalTransportWait(root, RESERVATION, wait, KEY)).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
    expect((await stat(path)).size).toBe(4 * 1024 * 1024 + 1)
  })

  it("returns no waits at all for a run that never lost the endpoint", async () => {
    const root = await temporaryRoot("no-transport-wait")

    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([])
  })

  /**
   * The store is written after every probe. A later snapshot of the same unfinished wait
   * replaces the record; a finished wait is immutable, and a different wait for the same
   * attempt is refused rather than silently merged.
   */
  it("overwrites a waiting record with later snapshots of the same wait only", async () => {
    const root = await temporaryRoot("transport-wait-progress")
    const first = transportWait("local-observation-1", "waiting", 1)
    const second = transportWait("local-observation-1", "waiting", 2)
    const final = transportWait("local-observation-1", "connected", 3)

    await recordLocalTransportWait(root, RESERVATION, first, KEY)
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([first])
    // A project of an earlier version has no ignore file: a later snapshot adds it.
    await rm(join(root, GOPPI_IGNORE_FILE.path))
    await recordLocalTransportWait(root, RESERVATION, second, KEY)
    expect(await readFile(join(root, GOPPI_IGNORE_FILE.path), "utf8")).toBe("*\n")
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([second])
    await recordLocalTransportWait(root, RESERVATION, final, KEY)
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([final])

    // An ended wait no longer changes, and an older snapshot cannot roll it back.
    await expect(recordLocalTransportWait(root, RESERVATION, second, KEY)).rejects.toThrow(
      "LOCAL_TRANSPORT_WAIT_CONFLICT",
    )
    await recordLocalTransportWait(root, RESERVATION, final, KEY)
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([final])
  })

  it("refuses a snapshot that does not continue the waiting record", async () => {
    const root = await temporaryRoot("transport-wait-conflict")
    const waiting = transportWait("local-observation-1", "waiting", 2)
    await recordLocalTransportWait(root, RESERVATION, waiting, KEY)
    const [firstProbe] = waiting.probes
    if (firstProbe === undefined) throw new Error("expected a probe")

    await expect(
      recordLocalTransportWait(
        root,
        RESERVATION,
        {
          ...transportWait("local-observation-1", "connected", 3),
          started_at: "2026-09-16T01:00:00.000Z",
        },
        KEY,
      ),
    ).rejects.toThrow("LOCAL_TRANSPORT_WAIT_CONFLICT")
    await expect(
      recordLocalTransportWait(
        root,
        RESERVATION,
        { ...waiting, probes: [firstProbe, { ...firstProbe, delay_seconds: 30 }] },
        KEY,
      ),
    ).rejects.toThrow("LOCAL_TRANSPORT_WAIT_CONFLICT")
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([waiting])
  })

  it("seals a wait that follows a recorded transport failure and loads it back", async () => {
    const root = await temporaryRoot("transport-wait-sealed")
    const input = await piRunInput(
      root,
      [transportObservation("attempt-transport"), usageObservation("attempt-settled")],
      [transportWait("attempt-transport")],
    )

    const stored = await publishHistoricalLocalRunResult(root, input, KEY)

    expect(stored.transport_waits).toEqual([transportWait("attempt-transport")])
    await expect(loadLocalRunResult(root, input.reservation.alias, KEY)).resolves.toEqual(stored)
  })

  /**
   * Each wait file is authenticated on its own; the sealed set is checked against the
   * attempts. A wait whose transport-failure record was deleted, a wait for an attempt that
   * reached the provider, and an extra wait beyond the failures are all refused.
   */
  it.each([
    [
      "the transport failure record it followed was deleted",
      [usageObservation("attempt-settled")],
      [transportWait("attempt-transport")],
    ],
    [
      "it names an attempt that reached the provider",
      [transportObservation("attempt-transport"), usageObservation("attempt-settled")],
      [transportWait("attempt-settled")],
    ],
    [
      "an extra wait was added for the same failure",
      [transportObservation("attempt-transport")],
      [transportWait("attempt-transport"), transportWait("attempt-transport")],
    ],
  ])("refuses to seal a transport wait when %s", async (_label, observations, waits) => {
    const root = await temporaryRoot("transport-wait-refused")
    const input = await piRunInput(root, observations, waits)

    await expect(publishHistoricalLocalRunResult(root, input, KEY)).rejects.toThrow(
      "a transport wait must follow a recorded transport failure or provider outage, at most once",
    )
  })

  it("records each resume replay once, authenticated, and lists them in order", async () => {
    const root = await temporaryRoot("resume-replay")

    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([])
    await recordLocalResumeReplay(root, RESERVATION, "attempt-b", KEY)
    await recordLocalResumeReplay(root, RESERVATION, "attempt-a", KEY)
    // A second resume that replays the same attempt again is a no-op, not a conflict.
    await recordLocalResumeReplay(root, RESERVATION, "attempt-b", KEY)

    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([
      "attempt-a",
      "attempt-b",
    ])
    await expect(loadLocalResumeReplays(root, RUN_ID, new Uint8Array(32).fill(8))).rejects.toThrow(
      "LOCAL_RESUME_REPLAY_AUTHENTICATION_FAILED",
    )
  })

  it("counts every resume replay directory entry before spending the file-byte budget", async () => {
    const root = await temporaryRoot("bounded-resume-replay-listing")
    await recordLocalResumeReplay(root, RESERVATION, "attempt-a", KEY)
    await mkdir(
      join(root, ".goppi/runs", RUN_ID.slice("sha256:".length), "resume-replays/non-json-entry"),
    )
    const budget = { remainingBytes: 1024 * 1024 }

    await expect(
      loadLocalResumeReplays(root, RUN_ID, KEY, { maxEntries: 1, budget }),
    ).rejects.toThrow("LOCAL_RESUME_REPLAY_ENTRY_LIMIT")
    expect(budget.remainingBytes).toBe(1024 * 1024)
  })

  it("rejects an invalid resume replay directory entry limit", async () => {
    const root = await temporaryRoot("invalid-resume-replay-listing-limit")

    await expect(loadLocalResumeReplays(root, RUN_ID, KEY, { maxEntries: 0 })).rejects.toThrow(
      "LOCAL_RESUME_REPLAY_READ_LIMIT_INVALID",
    )
  })

  it("keeps historical replay bytes and authentication domain readable and idempotent", async () => {
    const root = await temporaryRoot("resume-replay-history")
    const attempt = "attempt-history"
    const path = join(
      root,
      ".goppi/runs",
      RUN_ID.slice("sha256:".length),
      "resume-replays",
      `${attempt}.json`,
    )
    const historical =
      `{"attempt_id":"attempt-history","authentication_tag":"sha256:ebe6f0199bc65cfc3d670645dc701ab161e6125f8cf78a25657bd2177591158a",` +
      `"run_id":"${RUN_ID}","schema":"goppi.local_resume_replay.v1"}\n`

    await recordLocalResumeReplay(root, RESERVATION, attempt, KEY)
    expect(await readFile(path, "utf8")).toBe(historical)
    const original = await stat(path)

    await recordLocalResumeReplay(root, RESERVATION, attempt, KEY)

    expect(await readFile(path, "utf8")).toBe(historical)
    const replayed = await stat(path)
    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([attempt])
  })

  it("writes the longest replay id canonically within 64 KiB", async () => {
    const root = await temporaryRoot("resume-replay-writer-bound")
    const attempt = `r${"a".repeat(127)}`

    await recordLocalResumeReplay(root, RESERVATION, attempt, KEY)

    const bytes = await readFile(
      join(
        root,
        ".goppi/runs",
        RUN_ID.slice("sha256:".length),
        "resume-replays",
        `${attempt}.json`,
      ),
    )
    expect(bytes.byteLength).toBeLessThan(64 * 1024)
    expect(bytes.at(-1)).toBe(0x0a)
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([attempt])
    await expect(recordLocalResumeReplay(root, RESERVATION, "attempt-é", KEY)).rejects.toThrow(
      "LOCAL_RESUME_REPLAY_IDENTIFIER_INVALID",
    )
  })

  it("reads a replay at exactly 64 KiB and refuses one byte more", async () => {
    const root = await temporaryRoot("resume-replay-reader-bound")
    const attempt = "attempt-bounded"
    await recordLocalResumeReplay(root, RESERVATION, attempt, KEY)
    const path = join(
      root,
      ".goppi/runs",
      RUN_ID.slice("sha256:".length),
      "resume-replays",
      `${attempt}.json`,
    )
    const exact = padJsonToBytes(await readFile(path, "utf8"), 64 * 1024)
    await writeFile(path, exact)

    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([attempt])

    await writeFile(path, `${exact} `)
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
  })

  it("distinguishes absent, malformed, and resource-limited replay records", async () => {
    const root = await temporaryRoot("resume-replay-read-states")
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([])

    await recordLocalResumeReplay(root, RESERVATION, "attempt-state", KEY)
    const path = join(
      root,
      ".goppi/runs",
      RUN_ID.slice("sha256:".length),
      "resume-replays/attempt-state.json",
    )
    await writeFile(path, "{}\n")
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).rejects.toMatchObject({
      name: "ZodError",
    })

    await writeFile(path, " ".repeat(64 * 1024 + 1))
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
  })

  it("seals resume replays that name stored runner attempts and loads them back", async () => {
    const root = await temporaryRoot("resume-replay-sealed")
    const input = await piRunInput(
      root,
      [usageObservation("attempt-settled"), transportObservation("attempt-transport")],
      [],
      ["attempt-settled"],
    )

    const stored = await publishHistoricalLocalRunResult(root, input, KEY)

    expect(stored.resume_replays).toEqual(["attempt-settled"])
    await expect(loadLocalRunResult(root, input.reservation.alias, KEY)).resolves.toEqual(stored)
  })

  it.each([
    ["it names no stored attempt", ["attempt-missing"]],
    ["it names the same attempt twice", ["attempt-settled", "attempt-settled"]],
  ])("refuses to seal a resume replay when %s", async (_label, replays) => {
    const root = await temporaryRoot("resume-replay-refused")
    const input = await piRunInput(root, [usageObservation("attempt-settled")], [], replays)

    await expect(publishHistoricalLocalRunResult(root, input, KEY)).rejects.toThrow(
      "a resume replay must name a stored runner attempt, at most once",
    )
  })

  it("retries a historical signed local result byte-identically and reloads it", async () => {
    const root = await temporaryRoot("result")
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1))
    const { reservation } = await publishHistoricalLocalRunReservation(
      root,
      createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        alias: "storage-conformance",
        plan_digest: plan.content_digest,
        execution_identity_digest: RUN_ID,
        run_id: cycle.run_id,
        workspace_namespace: "b".repeat(64),
        baseline_snapshot_digest: RUN_ID,
        candidate_snapshot_digest: RUN_ID,
      }),
    )
    const input = {
      schema: "goppi.local_run_result.v1" as const,
      reservation,
      cycle,
      profile: "synthetic_conformance" as const,
      observations: [],
    }

    const first = await publishHistoricalLocalRunResult(root, input, KEY)
    const path = join(root, ".goppi", "runs", cycle.run_id.slice(7), "local-result.json")
    const original = await stat(path)
    const second = await publishHistoricalLocalRunResult(root, input, KEY)
    const replayed = await stat(path)

    expect(second).toEqual(first)
    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(loadLocalRunResult(root, reservation.alias, KEY)).resolves.toEqual(first)
  })

  it("retries a current signed local result byte-identically and reloads it", async () => {
    const root = await temporaryRoot("current-result")
    const authoring = fixtureAuthoring("v5", 1)
    const pause = { pauseAfterStage: "same_batch" as const }
    const plan = await storeFixturePlan(root, authoring)
    const reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: "docker",
      alias: "storage-conformance-current",
      plan_digest: plan.content_digest,
      execution_identity_digest: RUN_ID,
      run_id: await fixtureRunId(root, plan, pause),
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: RUN_ID,
      candidate_snapshot_digest: RUN_ID,
      result_contract: {
        schema: "goppi.local_run_result.v4",
        holdout_exposure: "prohibited",
      },
    })
    await reserveLocalRun(root, reservation, KEY, null)
    const { cycle } = await runFixtureCycle(root, authoring, pause)
    const input = {
      schema: "goppi.local_run_result.v4" as const,
      backend: "docker" as const,
      reservation,
      cycle,
      profile: "synthetic_conformance" as const,
      observations: [],
    }

    const first = await storeLocalRunResult(root, input, KEY)
    const path = join(root, ".goppi", "runs", cycle.run_id.slice(7), "local-result.json")
    const original = await stat(path)
    const originalBytes = await readFile(path)
    const second = await storeLocalRunResult(root, input, KEY)
    const replayed = await stat(path)

    expect(second).toEqual(first)
    expect(await readFile(path)).toEqual(originalBytes)
    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(loadLocalRunResult(root, reservation.alias, KEY)).resolves.toEqual(first)
  })
})

function receiptObservation(attemptId = "local-observation-1"): LocalReceiptObservation {
  const receipt = sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: attemptId,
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
  })
  return {
    stage: "same_batch",
    variant: "baseline",
    case_id: "storage-conformance-case",
    operation: "runner",
    receipt,
  }
}

const TRANSPORT_COST = {
  kind: "transport_error",
  error_message: "Connection error.",
  completed_assistant_messages: 0,
  lower_bound: { input_tokens: 0, output_tokens: 0, total_tokens: 0, pi_reported_cost_usd: 0 },
} as const

function transportObservation(attemptId: string): LocalReceiptObservation {
  return { ...receiptObservation(attemptId), unknown_cost: TRANSPORT_COST }
}

function usageObservation(attemptId: string): LocalReceiptObservation {
  return {
    ...receiptObservation(attemptId),
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0.1 },
  }
}

function transportWait(
  attemptId: string,
  outcome: LocalTransportWait["outcome"] = "connected",
  probes = 2,
): LocalTransportWait {
  return {
    schema: "goppi.transport_wait.v1",
    attempt_id: attemptId,
    started_at: "2026-09-16T00:00:00.000Z",
    ended_at: "2026-09-16T00:00:15.000Z",
    outcome,
    budget_seconds: 1_800,
    waited_seconds: 15,
    probes: Array.from({ length: probes }, (_, index) => ({
      delay_seconds: index === 0 ? 0 : 15,
      connected: outcome === "connected" && index === probes - 1,
      observed_at: `2026-09-16T00:00:${String(index * 15).padStart(2, "0")}.000Z`,
    })),
  }
}

async function piRunInput(
  root: string,
  observations: readonly LocalReceiptObservation[],
  waits: readonly LocalTransportWait[],
  resumeReplays: readonly string[] = [],
) {
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1))
  const { reservation } = await publishHistoricalLocalRunReservation(
    root,
    createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      alias: "transport-wait-seal",
      plan_digest: plan.content_digest,
      execution_identity_digest: RUN_ID,
      run_id: cycle.run_id,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: RUN_ID,
      candidate_snapshot_digest: RUN_ID,
    }),
  )
  return {
    schema: "goppi.local_run_result.v1" as const,
    reservation,
    cycle,
    profile: "pi_0_84_4" as const,
    observations,
    ...(waits.length === 0 ? {} : { transport_waits: waits }),
    ...(resumeReplays.length === 0 ? {} : { resume_replays: resumeReplays }),
  }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-local-${label}-conformance-`))
  roots.add(root)
  await reserveLocalRun(root, RESERVATION, KEY, null)
  return root
}

function padJsonToBytes(source: string, targetBytes: number): string {
  if (!source.endsWith("\n")) throw new Error("expected canonical JSON newline")
  const padding = targetBytes - Buffer.byteLength(source, "utf8")
  if (padding < 0) throw new Error("target is smaller than source")
  return `${source.slice(0, -1)}${" ".repeat(padding)}\n`
}
