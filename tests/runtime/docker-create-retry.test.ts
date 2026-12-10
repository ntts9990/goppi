import { randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import { executeOrRecover } from "../../src/application/live-execution/paired-process.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { DOCKER_DAEMON_SESSION_CALL_FACTOR } from "../../src/runtime/docker-cli.js"
import {
  END_ATTEMPT_DOCKER_CALLS,
  LATE_OOM_REPORT_WAIT_MS,
} from "../../src/runtime/docker-container-ops.js"
import type {
  DockerProcessRequestV1,
  DockerProcessRequestV2,
} from "../../src/runtime/docker-contracts.js"
import {
  DOCKER_CREATE_UNRESOLVED_DETAIL,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  createDockerAttemptStore,
  DOCKER_CONTAINER_CREATE_INTENTS_MAX,
  type DockerAttemptStoreTestOptions,
  dockerContainerName,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { rebindDockerOwnerScopeFixture } from "./docker-owner-scope-fixture.js"
import {
  createFakeDockerPi,
  type FakeDockerPiCall,
  type FakeDockerPiConfig,
} from "./fake-docker-pi.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const IMAGE = `node@sha256:${"a".repeat(64)}`
const IMAGE_ID = `sha256:${"1".repeat(64)}`
const IMAGES = { [IMAGE]: { id: IMAGE_ID, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] } }
const DAEMON_BINDING = { context_name: "default", engine_id: "fake-engine" } as const
// The CLI limit every call of these runs gets, and how late a create the test holds answers: five
// seconds past the limit, so the executor kills that create first even on a slow host.
const CLI_LIMIT_MS = 3_000
const LATE_MS = CLI_LIMIT_MS + 5_000
const CANCEL_CLI_LIMIT_MS = 15_000
const CANCEL_CREATE_MS = CANCEL_CLI_LIMIT_MS + 5_000
const roots = new Set<string>()
// The fake Docker CLI is a Node script.
const describeFake = process.platform === "win32" ? describe.skip : describe

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describeFake("v1 create that Docker answers after the CLI limit (fake Docker CLI)", () => {
  it("keeps the normal first-create receipt and checkpoint serialization", async () => {
    const run = await v1Run({})
    const result = await run.execute()

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    const snapshot = await run.journal()
    expect(snapshot?.container).not.toBeNull()
    expect(Object.keys(result.receipt).sort()).toEqual(
      [
        "architecture",
        "content_digest",
        "container_id",
        "duration_ms",
        "evidence_class",
        "exit_code",
        "image_id",
        "image_repo_digest",
        "observed_finished_at",
        "observed_started_at",
        "oom_killed",
        "output_available",
        "platform",
        "request_digest",
        "schema",
        "stderr_digest",
        "stdout_digest",
        "termination_reason",
        "attempt_id",
      ].sort(),
    )
    expect(Object.keys(snapshot?.container ?? {}).sort()).toEqual(
      ["container_id", "container_name", "image_id", "schema"].sort(),
    )
    expect(snapshot?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: false,
      container_id: snapshot?.container?.container_id,
      owner_instance_id: snapshot?.reservation.owner.instance_id,
    })
    expect(result.receipt).not.toHaveProperty("container_create")
    expect(await readFile(join(run.journalPath, "06-container-create-outcome.json"), "utf8")).toBe(
      `${canonicalJson(snapshot?.containerCreateOutcome)}\n`,
    )
    expect(await readFile(join(run.journalPath, "10-container-created.json"), "utf8")).toBe(
      `${canonicalJson(snapshot?.container)}\n`,
    )
    expect(await readFile(join(run.journalPath, "receipt.json"), "utf8")).toBe(
      `${canonicalJson(result.receipt)}\n`,
    )
    expect(await run.createIntentOrdinals()).toEqual([1])
  }, 60_000)

  it("keeps adoption metadata outside the strict v1 receipt", async () => {
    const run = await v1Run({})
    expect((await run.execute()).kind).toBe("observed")

    const receiptPath = join(run.journalPath, "receipt.json")
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>
    delete receipt["content_digest"]
    receipt["container_create"] = { calls: 2, adopted: true }
    receipt["content_digest"] = calculateLengthPrefixedSha256([
      "goppi:docker-process-receipt:v1",
      canonicalJson(receipt),
    ])
    await writeFile(receiptPath, `${canonicalJson(receipt)}\n`)

    await expect(run.journal()).rejects.toThrow("DOCKER_RECEIPT_INVALID")
  }, 60_000)

  it("adopts the container a create it gave up on left, and starts it once", async () => {
    const run = await v1Run({ createHang: { count: 1, ms: LATE_MS, materialize: "before" } })

    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      receipt: {
        termination_reason: "completed",
        exit_code: 0,
      },
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 1 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.fake.calls()).find((call) => call.argv[0] === "create")?.journal).toContain(
      "05-container-create-intent-00000001.json",
    )
    expect(Object.keys((await run.fake.state()).containers)).toHaveLength(0)
  }, 60_000)

  it("adopts a POST accepted despite response loss without issuing another create", async () => {
    const run = await v1Run({ createNonzeroAfterAccept: { hideFromInspects: 2 } })

    expect(await run.execute()).toMatchObject({
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      receipt: {
        termination_reason: "completed",
      },
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 1 })
    expect((await run.journal())?.receipt).toMatchObject({
      container_id: (await run.journal())?.containerCreateOutcome?.container_id,
    })
    expect(Object.keys((await run.fake.state()).containers)).toHaveLength(0)
  }, 60_000)

  it.each(["{not-json", '{"Id":"not-a-container-id"}'])(
    "adopts after an accepted POST returns malformed create output: %s",
    async (output) => {
      const run = await v1Run({
        createMalformedResponseAfterAccept: { output, hideFromInspects: 2 },
      })

      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
      })
      expect((await run.journal())?.containerCreateOutcome).toMatchObject({
        calls: 1,
        adopted: true,
      })
      expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 1 })
      expect(Object.keys((await run.fake.state()).containers)).toHaveLength(0)
    },
    60_000,
  )

  it.each([true, "unsupported_flag"] as const)(
    "keeps a nonzero create result unresolved without retrying: %s",
    async (createNonzeroWithoutAccept) => {
      const run = await v1Run({ createNonzeroWithoutAccept })

      expect(await run.execute()).toMatchObject({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
        retryable: true,
      })
      expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
      expect(await run.createIntentOrdinals()).toEqual([1])
      expect((await run.journal())?.receipt).toBeNull()
    },
    60_000,
  )

  it("conflicts on a late container with a different owner label", async () => {
    const run = await v1Run({
      createOwnerLabelMismatchAfterAccept: { hideFromInspects: 0 },
    })

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "CONTAINER_IDENTITY_MISMATCH",
      retryable: false,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.journal())?.receipt).toBeNull()
    expect(Object.keys((await run.fake.state()).containers)).toHaveLength(1)
  }, 60_000)

  it("does not create again when repeated inspections still miss a dispatched create", async () => {
    const run = await v1Run({ createHang: { count: 1, ms: LATE_MS, materialize: "never" } })

    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
      retryable: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.journal())?.receipt).toBeNull()
  }, 60_000)

  it("adopts a late registration after repeated unique-name inspections", async () => {
    const run = await v1Run({
      createHang: {
        count: 1,
        ms: LATE_MS,
        materialize: "after_inspects",
        registerAfterInspects: 2,
      },
    })

    expect(await run.execute()).toMatchObject({
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      receipt: {
        termination_reason: "completed",
      },
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 1 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.journal())?.receipt).not.toHaveProperty("container_create")
    expect(
      (await run.fake.calls()).filter(
        (call) => call.argv[0] === "container" && call.argv[1] === "inspect",
      ).length,
    ).toBeGreaterThanOrEqual(3)
  }, 60_000)

  it("keeps the v2 harness and private environment when adopting one late create", async () => {
    const run = await v2Run({
      createHang: {
        count: 1,
        ms: LATE_MS,
        materialize: "after_inspects",
        registerAfterInspects: 1,
      },
    })

    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      receipt: {
        termination_reason: "completed",
      },
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
    })
    const creates = (await run.fake.calls()).filter((call) => call.argv[0] === "create")
    expect(creates).toHaveLength(1)
    expect(creates[0]?.argv).toContain("TEST_SECRET")
    expect(creates[0]?.argv.some((argument) => argument.includes("/goppi/harness"))).toBe(true)
    expect(creates[0]?.argv.join(" ")).not.toContain("secret-value")
    expect(run.privateEnvironmentCalls()).toBe(1)
    expect(await run.createIntentOrdinals()).toEqual([1])
    const eventCall = (await run.fake.calls()).find((call) => call.argv[0] === "events")
    expect(eventCall).toBeDefined()
    if (eventCall === undefined) return
    const eventWindowMs =
      Date.parse(eventCall.argv[eventCall.argv.indexOf("--until") + 1] ?? "") -
      Date.parse(eventCall.argv[eventCall.argv.indexOf("--since") + 1] ?? "")
    const windowWithoutPreStartElapsed =
      30_000 +
      30_000 +
      (1 + 1 + END_ATTEMPT_DOCKER_CALLS + 1 + 1) *
        DOCKER_DAEMON_SESSION_CALL_FACTOR *
        CLI_LIMIT_MS +
      LATE_OOM_REPORT_WAIT_MS
    expect(eventWindowMs).toBeGreaterThan(windowWithoutPreStartElapsed + 2_000)
  }, 60_000)

  it("leaves an ambiguous first create unresolved after its bounded checks", async () => {
    const run = await v1Run({ createHang: { count: 99, ms: LATE_MS, materialize: "never" } })
    const startedAt = Date.now()

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
      retryable: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.journal())?.receipt).toBeNull()
    // One create, three bounded inspections and two short pauses cover this recovery path.
    expect(Date.now() - startedAt).toBeLessThan(6 * CLI_LIMIT_MS * 4 + 3_000)
  }, 60_000)

  it.each(["not-a-container-id", '{"Id":"not-a-container-id"}'])(
    "keeps malformed JSON/CID create output unresolved without retrying: %s",
    async (createOutput) => {
      const run = await v1Run({ createAnswersId: createOutput })

      expect(await run.execute()).toMatchObject({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
        retryable: true,
      })
      expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
      expect(await run.createIntentOrdinals()).toEqual([1])
      expect((await run.journal())?.receipt).toBeNull()
    },
    60_000,
  )

  it("preserves unresolved create as busy through the paired execution boundary", async () => {
    const run = await v1Run({
      createHang: { count: 99, ms: LATE_MS, materialize: "never" },
    })

    await expect(executeOrRecover(run.invocation)).rejects.toMatchObject({
      code: "EXECUTION_RECOVERY_REQUIRED",
    })
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])

    await run.markOwnerGone()
    await expect(executeOrRecover(run.invocation)).rejects.toMatchObject({
      code: "EXECUTION_RECOVERY_REQUIRED",
    })
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
  }, 60_000)

  it("keeps a generic nonzero create result unresolved after its owner dies", async () => {
    const run = await v1Run({ createNonzeroWithoutAccept: true })

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })

    await run.markOwnerGone()
    expect(await run.recover()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
  }, 60_000)

  it("keeps a persisted create intent unresolved after a controller stops before dispatch", async () => {
    const run = await v1Run({})
    await run.createIntentBeforeExecution()
    await run.markOwnerGone()

    expect(await run.recover()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
      retryable: true,
    })
    expect((await run.journal())?.containerCreateIntents.map((intent) => intent.ordinal)).toEqual([
      1,
    ])
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 0, start: 0 })
  }, 60_000)

  it("never starts a container another client started, and concludes it as it does today", async () => {
    const run = await v1Run({
      createHang: { count: 1, ms: LATE_MS, materialize: "before" },
      createStarted: true,
    })

    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "transport_failed" },
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    const snapshot = await run.journal()
    expect(snapshot?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
      container_id: snapshot?.container?.container_id,
      owner_instance_id: snapshot?.reservation.owner.instance_id,
    })
    expect(snapshot?.receipt?.termination_reason).toBe("transport_failed")
  }, 60_000)

  it("recovers a started owned container as unknown without starting it again", async () => {
    const run = await v1Run({
      createHang: {
        count: 1,
        ms: LATE_MS,
        materialize: "after_inspects",
        registerAfterInspects: 4,
      },
      createStarted: true,
    })

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect((await run.journal())?.container).toBeNull()
    expect((await run.journal())?.containerCreateOutcome).toBeNull()

    await run.markOwnerGone()
    expect(await run.recover()).toMatchObject({
      kind: "recovered",
      receipt: {
        container_id: expect.any(String),
        termination_reason: "outcome_unknown_after_start",
        observed_started_at: expect.any(String),
      },
      cleanup: "removed",
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: null,
      adopted: true,
      container_id: (await run.journal())?.container?.container_id,
      owner_instance_id: (await run.journal())?.reservation.owner.instance_id,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(Object.keys((await run.fake.state()).containers)).toHaveLength(0)
  }, 60_000)

  it.each([2, null] as const)(
    "keeps historical two-intent calls=%s receipts read-only during recovery",
    async (calls) => {
      const run = await v1Run({})
      await run.createIntentBeforeExecution()
      const intentPath = join(run.journalPath, "05-container-create-intent-00000001.json")
      const firstIntent = JSON.parse(await readFile(intentPath, "utf8")) as Record<string, unknown>
      const { content_digest: _firstDigest, ...firstPayload } = firstIntent
      const secondPayload = { ...firstPayload, ordinal: 2 }
      const secondIntent = {
        ...secondPayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-container-create-intent:v1",
          canonicalJson(secondPayload),
        ]),
      }
      await writeFile(
        join(run.journalPath, "05-container-create-intent-00000002.json"),
        `${canonicalJson(secondIntent)}\n`,
        { mode: 0o600 },
      )
      await run.markOwnerGone()

      const snapshot = await run.journal()
      if (
        snapshot === null ||
        snapshot.daemonBinding === null ||
        snapshot.reservationEnvelopeDigest === null
      )
        throw new Error("historical create snapshot missing")
      const containerId = "e".repeat(64)
      const outcomePayload = {
        schema: "goppi.docker_container_create_outcome.v1" as const,
        attempt_id: run.request.attempt_id,
        request_digest: snapshot.reservation.request_digest,
        owner_instance_id: snapshot.reservation.owner.instance_id,
        reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
        daemon_binding: snapshot.daemonBinding,
        container_id: containerId,
        calls,
        adopted: true,
      }
      const outcome = {
        ...outcomePayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-container-create-outcome:v1",
          canonicalJson(outcomePayload),
        ]),
      }
      const checkpoint = {
        schema: "goppi.docker_container_created.v1",
        container_id: containerId,
        container_name: snapshot.reservation.container_name,
        image_id: snapshot.reservation.image_id,
      }
      const receipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: run.request.attempt_id,
        request_digest: snapshot.reservation.request_digest,
        image_repo_digest: snapshot.reservation.image_repo_digest,
        image_id: snapshot.reservation.image_id,
        platform: snapshot.reservation.platform,
        architecture: snapshot.reservation.architecture,
        container_id: containerId,
        termination_reason: "interrupted_before_start",
        exit_code: null,
        oom_killed: false,
        output_available: false,
        stdout_digest: null,
        stderr_digest: null,
        observed_started_at: null,
        observed_finished_at: "2026-11-25T00:00:00.000Z",
        duration_ms: null,
      })
      await writeFile(
        join(run.journalPath, "06-container-create-outcome.json"),
        `${canonicalJson(outcome)}\n`,
        { mode: 0o600 },
      )
      await writeFile(
        join(run.journalPath, "10-container-created.json"),
        `${canonicalJson(checkpoint)}\n`,
        { mode: 0o600 },
      )
      await writeFile(join(run.journalPath, "receipt.json"), `${canonicalJson(receipt)}\n`, {
        mode: 0o600,
      })
      await writeFile(
        join(run.journalPath, "40-receipt-persisted.json"),
        `${canonicalJson({
          schema: "goppi.docker_receipt_persisted.v1",
          receipt_digest: receipt.content_digest,
        })}\n`,
        { mode: 0o600 },
      )

      const beforeRecovery = await run.fake.calls()
      expect(await run.recover()).toMatchObject({
        kind: "recorded",
        cleanup: "pending",
        receipt: { termination_reason: "interrupted_before_start", container_id: containerId },
      })
      expect(await run.fake.calls()).toEqual(beforeRecovery)
      await expect(
        readFile(join(run.journalPath, "50-container-cleaned.json")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    },
    60_000,
  )

  it("does not reserve or contact Docker for two create intents without an outcome", async () => {
    const run = await v1Run({})
    await run.createIntentBeforeExecution()
    const intentPath = join(run.journalPath, "05-container-create-intent-00000001.json")
    const firstIntent = JSON.parse(await readFile(intentPath, "utf8")) as Record<string, unknown>
    const { content_digest: _firstDigest, ...firstPayload } = firstIntent
    const secondPayload = { ...firstPayload, ordinal: 2 }
    const secondIntent = {
      ...secondPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-container-create-intent:v1",
        canonicalJson(secondPayload),
      ]),
    }
    await writeFile(
      join(run.journalPath, "05-container-create-intent-00000002.json"),
      `${canonicalJson(secondIntent)}\n`,
      { mode: 0o600 },
    )
    await run.markOwnerGone()

    const beforeFiles = (await readdir(run.journalPath)).sort()
    const beforeCalls = await run.fake.calls()
    expect(await run.recover()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    expect(await run.fake.calls()).toEqual(beforeCalls)
    expect((await readdir(run.journalPath)).sort()).toEqual(beforeFiles)
  }, 60_000)

  it("does not inspect Docker or recover when the owner namespace sidecar is damaged", async () => {
    const run = await v1Run({
      createHang: {
        count: 1,
        ms: LATE_MS,
        materialize: "after_inspects",
        registerAfterInspects: 4,
      },
      createStarted: true,
    })

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    await run.markOwnerGone()
    await writeFile(join(run.journalPath, "01-owner-pid-namespace.json"), "{broken\n", {
      mode: 0o600,
    })
    const beforeCalls = await run.fake.calls()
    const beforeFiles = (await readdir(run.journalPath)).sort()

    expect(await run.recover()).toMatchObject({ kind: "unavailable", code: "OWNER_ALIVE" })
    expect(await run.fake.calls()).toEqual(beforeCalls)
    expect((await readdir(run.journalPath)).sort()).toEqual(beforeFiles)
  }, 60_000)

  it("does not inspect Docker when owner scope changes after the recovery lock", async () => {
    let run: Awaited<ReturnType<typeof v1Run>> | undefined
    let callsAtLock: FakeDockerPiCall[] | undefined
    run = await v1Run(
      {
        createHang: {
          count: 1,
          ms: LATE_MS,
          materialize: "after_inspects",
          registerAfterInspects: 4,
        },
      },
      {},
      {
        afterRecoveryReserved: async () => {
          if (run === undefined) throw new Error("recovery fixture not initialized")
          callsAtLock = await run.fake.calls()
          await writeFile(join(run.journalPath, "01-owner-pid-namespace.json"), "{broken\n", {
            mode: 0o600,
          })
        },
      },
    )
    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    await run.markOwnerGone()

    expect(await run.recover()).toMatchObject({ kind: "unavailable", code: "OWNER_ALIVE" })
    expect(callsAtLock).toBeDefined()
    expect(await run.fake.calls()).toEqual(callsAtLock)
    expect(await readdir(run.journalPath)).toContain("recovery-00000000-reserved.json")
    expect(await readdir(run.journalPath)).not.toContain("recovery-00000000-released.json")
  }, 60_000)

  it("treats only --pull=never missing image as confirmed no-create", async () => {
    const run = await v1Run({ removeImageBeforeCreate: IMAGE, pullable: IMAGES })

    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "transport_failed" },
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.fake.state()).pulls ?? 0).toBe(0)
  }, 60_000)

  it("creates no more once the caller aborts while a create goes unanswered", async () => {
    const run = await v1Run(
      { createHang: { count: 99, ms: CANCEL_CREATE_MS, materialize: "never" } },
      { dockerCliTimeoutMs: CANCEL_CLI_LIMIT_MS },
    )
    const abort = new AbortController()

    const execution = run.execute({ signal: abort.signal })
    await until(async () => (await run.dockerCalls()).create === 1)
    const cancelledAt = Date.now()
    abort.abort()
    expect(await execution).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
      retryable: true,
    })
    expect(Date.now() - cancelledAt).toBeLessThan(5_000)
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(await run.createIntentOrdinals()).toEqual([1])
    expect((await run.journal())?.receipt).toBeNull()
    await run.markOwnerGone()
    expect(await run.recover()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
  }, 60_000)

  it("does not start a container that exists when the caller cancels the create", async () => {
    const run = await v1Run(
      { createHang: { count: 1, ms: CANCEL_CREATE_MS, materialize: "before" } },
      { dockerCliTimeoutMs: CANCEL_CLI_LIMIT_MS },
    )
    const abort = new AbortController()

    const execution = run.execute({ signal: abort.signal })
    // The fake logs a create as its process starts and registers the container only afterwards. A
    // cancel in between kills that create first, leaving no container: the unanswered-create case
    // above. So this waits for the container itself, not the logged call.
    await until(async () => Object.keys((await run.fake.state()).containers).length === 1)
    const cancelledAt = Date.now()
    abort.abort()

    expect(await execution).toMatchObject({
      kind: "observed",
      receipt: {
        termination_reason: "aborted",
      },
      cleanup: "removed",
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: 1,
      adopted: true,
    })
    expect(Date.now() - cancelledAt).toBeLessThan(5_000)
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
    expect(Object.keys((await run.fake.state()).containers)).toHaveLength(0)
  }, 60_000)

  it("recovers a container that registers after its live owner is dead", async () => {
    const run = await v1Run({
      createHang: {
        count: 1,
        ms: LATE_MS,
        materialize: "after_inspects",
        registerAfterInspects: 4,
      },
    })

    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    expect((await run.journal())?.receipt).toBeNull()
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })

    await run.markOwnerGone()
    expect(await run.recover()).toMatchObject({
      kind: "recovered",
      receipt: {
        container_id: expect.any(String),
        termination_reason: "interrupted_before_start",
      },
      cleanup: "removed",
    })
    expect((await run.journal())?.containerCreateOutcome).toMatchObject({
      calls: null,
      adopted: true,
    })
    expect(await run.dockerCalls()).toMatchObject({ create: 1, start: 0 })
  }, 60_000)
})

async function v1Run(
  config: Omit<FakeDockerPiConfig, "journal">,
  options: Readonly<{ dockerCliTimeoutMs?: number }> = {},
  dockerAttemptStoreTestOptions?: DockerAttemptStoreTestOptions,
) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-create-retry-"))
  roots.add(root)
  const attemptId = `run-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const fake = await createFakeDockerPi(root, IMAGES, {
    ...config,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
  })
  const request = v1Request(attemptId, options.dockerCliTimeoutMs)
  const executor = createLocalDockerExecutor({
    projectRoot,
    dockerExecutable: fake.executable,
    ...(dockerAttemptStoreTestOptions === undefined ? {} : { dockerAttemptStoreTestOptions }),
  })
  return {
    fake,
    projectRoot,
    request,
    journalPath: join(projectRoot, ".goppi/docker-attempts", attemptId),
    invocation: { backend: "docker" as const, request, executor },
    execute: (options?: Readonly<{ signal: AbortSignal }>) => executor.execute(request, options),
    recover: () => executor.recover(attemptId),
    markOwnerGone: () =>
      markAttemptOwnerGone(join(projectRoot, ".goppi/docker-attempts", attemptId)),
    createIntentBeforeExecution: async () => {
      const store = await createDockerAttemptStore(projectRoot)
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error("fixture request invalid")
      await store.reserve(
        {
          attempt_id: attemptId,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: IMAGE_ID,
          platform: "linux",
          architecture: "amd64",
          container_name: dockerContainerName(store.projectScopeId, attemptId),
          project_scope_id: store.projectScopeId,
        },
        DAEMON_BINDING,
      )
      await store.persistContainerCreateIntent(attemptId)
    },
    journal: async () => (await openDockerAttemptReader(projectRoot)).inspect(attemptId),
    createIntentOrdinals: async () =>
      (
        await (await openDockerAttemptReader(projectRoot)).inspect(attemptId)
      )?.containerCreateIntents.map((intent) => intent.ordinal) ?? [],
    /** The executor's create and attached-start calls, counted from the fake's call log. */
    dockerCalls: async () => {
      const calls = await fake.calls()
      return {
        create: calls.filter((call) => call.argv[0] === "create").length,
        start: calls.filter((call) => call.argv[0] === "start").length,
      }
    },
  }
}

async function markAttemptOwnerGone(journal: string): Promise<void> {
  // The fixture changes the sealed reservation owner to model process exit, so rebind its intents
  // to the replacement envelope before recovery reads this synthetic journal.
  const path = join(journal, "00-reserved.json")
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  if (stored["schema"] !== "goppi.docker_attempt_reservation_bound.v1")
    throw new Error("fixture reservation is not daemon-bound")
  const reservation = stored["reservation"] as Record<string, unknown>
  const payload = {
    schema: stored["schema"],
    reservation: {
      ...reservation,
      owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
    },
    daemon_binding: stored["daemon_binding"],
  }
  const envelopeDigest = calculateLengthPrefixedSha256([
    "goppi:docker-attempt-reservation-bound:v1",
    canonicalJson(payload),
  ])
  const reservationText = `${canonicalJson({ ...payload, content_digest: envelopeDigest })}\n`
  await writeFile(path, reservationText)
  await rebindDockerOwnerScopeFixture(journal, previousReservationText)
  for (let ordinal = 1; ordinal <= DOCKER_CONTAINER_CREATE_INTENTS_MAX; ordinal += 1) {
    const intentPath = join(
      journal,
      `05-container-create-intent-${String(ordinal).padStart(8, "0")}.json`,
    )
    let storedIntent: Record<string, unknown>
    try {
      storedIntent = JSON.parse(await readFile(intentPath, "utf8")) as Record<string, unknown>
    } catch {
      continue
    }
    const { content_digest: _contentDigest, ...intentPayload } = storedIntent
    const reboundPayload = {
      ...intentPayload,
      reservation_envelope_digest: envelopeDigest,
    }
    await writeFile(
      intentPath,
      `${canonicalJson({
        ...reboundPayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-container-create-intent:v1",
          canonicalJson(reboundPayload),
        ]),
      })}\n`,
    )
  }
}

async function v2Run(config: Omit<FakeDockerPiConfig, "journal">) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-create-retry-v2-"))
  roots.add(root)
  const attemptId = `run-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const harness = join(projectRoot, "harness")
  await mkdir(harness, { mode: 0o700 })
  await writeFile(join(harness, "system-prompt.md"), "system\n")
  const workspace = join(projectRoot, ".goppi/workspaces/docker-run")
  for (const directory of [
    join(projectRoot, ".goppi"),
    join(projectRoot, ".goppi/workspaces"),
    workspace,
  ]) {
    await mkdir(directory, { mode: 0o700 })
    await chmod(directory, 0o700)
  }
  const snapshot = await exportBaselineSnapshot(
    workspace,
    await inventoryHarness(projectRoot, "harness"),
  )
  const fake = await createFakeDockerPi(root, IMAGES, {
    ...config,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
  })
  const request: DockerProcessRequestV2 = {
    ...v1Request(attemptId),
    schema: "goppi.docker_process_request.v2",
    harness_snapshot: snapshot.bind,
    work_tmpfs_bytes: 16 * 1_024 * 1_024,
    private_environment_names: ["TEST_SECRET"],
  }
  const executor = createLocalDockerExecutor({ projectRoot, dockerExecutable: fake.executable })
  let privateEnvironmentCalls = 0
  return {
    fake,
    execute: (options?: Readonly<{ signal: AbortSignal }>) =>
      executor.execute(request, {
        ...options,
        privateEnvironment: () => {
          privateEnvironmentCalls += 1
          return { TEST_SECRET: "secret-value" }
        },
      }),
    privateEnvironmentCalls: () => privateEnvironmentCalls,
    journal: async () => (await openDockerAttemptReader(projectRoot)).inspect(attemptId),
    createIntentOrdinals: async () =>
      (
        await (await openDockerAttemptReader(projectRoot)).inspect(attemptId)
      )?.containerCreateIntents.map((intent) => intent.ordinal) ?? [],
  }
}

function v1Request(attemptId: string, dockerCliTimeoutMs = CLI_LIMIT_MS): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: attemptId,
    operation: "conformance",
    image_repo_digest: IMAGE,
    executable: "/usr/local/bin/node",
    argv: ["-e", "process.stdout.write('ok')"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 4_096 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 30_000,
      docker_cli_timeout_ms: dockerCliTimeoutMs,
      output_bytes: 64 * 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
  }
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  for (const startedAt = Date.now(); !(await condition()); ) {
    if (Date.now() - startedAt > 30_000) throw new Error("condition not reached")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
