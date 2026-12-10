import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  createLocalRunReservation,
  LocalReceiptObservationSchema,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { sealNativeProcessReceipt } from "../../../src/runtime/native-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const RESERVATION = createLocalRunReservation({
  schema: "goppi.local_run_reservation.v3",
  backend: "docker",
  alias: "cache-usage",
  plan_digest: DIGEST,
  execution_identity_digest: DIGEST,
  run_id: DIGEST,
  workspace_namespace: "b".repeat(64),
  baseline_snapshot_digest: DIGEST,
  candidate_snapshot_digest: DIGEST,
  result_contract: {
    schema: "goppi.local_run_result.v4",
    holdout_exposure: "prohibited",
  },
})

function observation(attemptId: string, cacheTokens?: Readonly<{ read: number; write: number }>) {
  return {
    stage: "held_in" as const,
    variant: "candidate" as const,
    case_id: "case-1",
    operation: "runner" as const,
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: attemptId,
      request_digest: DIGEST,
      image_repo_digest: `node@${DIGEST}`,
      image_id: DIGEST,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: DIGEST,
      stderr_digest: DIGEST,
      observed_started_at: "2026-09-20T00:00:00.000Z",
      observed_finished_at: "2026-09-20T00:00:01.000Z",
      duration_ms: 1_000,
    }),
    usage: {
      input_tokens: 11,
      output_tokens: 7,
      total_tokens: 23,
      pi_reported_cost_usd: 0.25,
      ...(cacheTokens === undefined ? {} : { cache_tokens: cacheTokens }),
    },
  }
}

describe("optional authenticated Pi cache usage", () => {
  it("stores candidate output as a Docker-only attempt without model usage", async () => {
    const { usage: _usage, ...base } = observation("candidate-output")
    const candidateOutput = { ...base, operation: "candidate_output" as const }
    expect(LocalReceiptObservationSchema.parse(candidateOutput)).toEqual(candidateOutput)
    const withRaw = { ...candidateOutput, raw_stdout: { bytes: 4, sha256: DIGEST } }
    expect(LocalReceiptObservationSchema.parse(withRaw)).toEqual(withRaw)
    expect(
      LocalReceiptObservationSchema.safeParse({ ...base, raw_stdout: withRaw.raw_stdout }).success,
    ).toBe(false)
    const repeated = {
      ...candidateOutput,
      schema: "goppi.local_process_observation.v2" as const,
      repeat_index: 0,
      repeat_run_id: DIGEST,
    }
    expect(LocalReceiptObservationSchema.parse(repeated)).toEqual(repeated)
    expect(
      LocalReceiptObservationSchema.safeParse({ ...candidateOutput, usage: observation("x").usage })
        .success,
    ).toBe(false)
    const nativeReceipt = sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "candidate-output",
      request_digest: DIGEST,
      executable_digest: DIGEST,
      executable_source: "private_content_snapshot",
      profile_identity_digest: DIGEST,
      snapshot_digest: DIGEST,
      platform: "linux",
      architecture: "amd64",
      process_instance_id: "a51a2e02-ebae-4f93-bd7b-b9d23a6b12c0",
      observed_pid: 4242,
      observed_pgid: 4343,
      observed_start_token: "start-token",
      termination_reason: "completed",
      exit_code: 0,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: 0, digest: DIGEST, truncated: false },
      stderr: { bytes: 0, digest: DIGEST, truncated: false },
      observed_started_at: "2026-10-12T00:00:00.000Z",
      observed_finished_at: "2026-10-12T00:00:01.000Z",
      duration_ms: 1_000,
    })
    for (const invalid of [
      { receipt: nativeReceipt },
      {
        unknown_cost: {
          kind: "transport_error",
          error_message: "provider disconnected",
          completed_assistant_messages: 0,
          lower_bound: {
            input_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            pi_reported_cost_usd: 0,
          },
        },
      },
      {
        usage: observation("x").usage,
        provider_outage: {
          error_message: "provider disconnected",
          completed_assistant_messages: 1,
        },
      },
    ]) {
      const parsed = LocalReceiptObservationSchema.safeParse({ ...candidateOutput, ...invalid })
      expect(parsed.success).toBe(false)
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: ["operation"] })]),
        )
      }
    }
    const root = await mkdtemp(join(tmpdir(), "goppi-candidate-output-observation-"))
    try {
      await reserveLocalRun(root, RESERVATION, KEY, null)
      await recordLocalObservation(root, RESERVATION, withRaw, KEY)
      expect(await loadLocalObservations(root, DIGEST, KEY)).toEqual([withRaw])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects invalid counters, partial objects, unknown keys, and explicit undefined", () => {
    const legacy = observation("legacy")
    expect(LocalReceiptObservationSchema.parse(legacy)).toEqual(legacy)
    for (const cacheTokens of [
      { read: -1, write: 0 },
      { read: 1.5, write: 0 },
      { read: Number.MAX_SAFE_INTEGER + 1, write: 0 },
      { read: 1 },
      { read: 1, write: 2, inferred: 3 },
    ]) {
      expect(
        LocalReceiptObservationSchema.safeParse({
          ...legacy,
          usage: { ...legacy.usage, cache_tokens: cacheTokens },
        }).success,
      ).toBe(false)
    }
    expect(
      LocalReceiptObservationSchema.safeParse({
        ...legacy,
        usage: { ...legacy.usage, cache_tokens: undefined },
      }).success,
    ).toBe(false)
  })

  it("retains old absence and new counts on replay, and authenticates changed counts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cache-observation-"))
    try {
      await reserveLocalRun(root, RESERVATION, KEY, null)
      const old = observation("legacy")
      const current = observation("cache-present", { read: 0, write: 3 })
      await recordLocalObservation(root, RESERVATION, old, KEY)
      await recordLocalObservation(root, RESERVATION, current, KEY)
      await expect(
        recordLocalObservation(
          root,
          RESERVATION,
          observation("cache-present", { read: 1, write: 3 }),
          KEY,
        ),
      ).rejects.toThrow("LOCAL_OBSERVATION_CONFLICT")
      await recordLocalObservation(root, RESERVATION, { ...old, usage: undefined }, KEY)
      await recordLocalObservation(root, RESERVATION, { ...current, usage: undefined }, KEY)
      const loaded = await loadLocalObservations(root, DIGEST, KEY)
      expect(loaded).toEqual([current, old])
      expect("cache_tokens" in (loaded[1]?.usage ?? {})).toBe(false)
      const path = join(
        root,
        ".goppi",
        "runs",
        DIGEST.slice(7),
        "docker-observations",
        "cache-present.json",
      )
      const bytes = await readFile(path, "utf8")
      await writeFile(path, bytes.replace('"read":0', '"read":1'))
      await expect(loadLocalObservations(root, DIGEST, KEY)).rejects.toThrow(
        "LOCAL_OBSERVATION_AUTHENTICATION_FAILED",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
