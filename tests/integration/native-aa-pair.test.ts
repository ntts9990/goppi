import { once } from "node:events"
import { chmod, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { finalizeLocalAaPairCommit, runLocalAaPair } from "../../src/application/local-aa/index.js"
import { LocalAaPairResultV2Schema } from "../../src/application/local-aa/native-result.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import * as nativeExecutor from "../../src/runtime/native-executor.js"
import {
  createNativeAaFixture,
  readNativeAaObservations,
} from "../application/local-aa/native-fixtures.js"
import {
  assertNativeProcessGone,
  nativeMarkerRunner,
  observeNativeRunner,
  spawnNativeAaController,
} from "../application/local-aa/native-process-fixtures.js"
import { AA_PRIVATE_CANARY } from "../application/local-aa/service-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
describe("native local A/A", () => {
  it("runs and replays native A/A with authenticated distinct process identities", async () => {
    // Given one frozen harness and binary cases, with no Docker executable.
    const value = await createNativeAaFixture({ ownedExecutable: true })
    roots.push(value.root)
    // When both arms execute through the real native adapter.
    const result = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: value.root,
      plan: value.plan,
      alias: "native",
      dockerExecutable: "/must-not-run/docker",
    })
    // Then the public result names native evidence and all authenticated attempts.
    expect(result).toMatchObject({
      schema: "goppi.local_aa_pair_summary.v2",
      backend: "native",
      status: "complete",
      complete_pairs: 2,
      missing_pairs: 0,
      // Nothing of the system kept the two programs from the private data.
      private_data_access: "possible",
      execution_assurance: {
        backend: "native",
        process_separation: "observed",
        same_harness_bytes: true,
        confirmation_authorized: false,
        merge_authorized: false,
        revert_authorized: false,
      },
    })
    const directory = join(value.root, ".goppi/aa-pairs/native")
    const observations = await readNativeAaObservations(value.root, "native")
    expect(observations).toHaveLength(8)
    expect(new Set(observations.map((value) => value.receipt.snapshot_digest)).size).toBe(1)
    expect(new Set(observations.map((item) => item.receipt.process_instance_id)).size).toBe(8)
    expect(new Set(observations.map((item) => item.receipt.attempt_id)).size).toBe(8)
    expect(
      observations.every(
        (item) =>
          item.receipt.backend === "native" &&
          item.receipt.observed_pid !== null &&
          item.receipt.observed_pid > 0 &&
          !("container_id" in item.receipt),
      ),
    ).toBe(true)
    const publicBytes = (
      await Promise.all(
        ["plan.json", "enrollment.json", "result.json", "completed.json"].map((name) =>
          readFile(join(directory, name), "utf8"),
        ),
      )
    ).join("")
    expect(publicBytes).not.toContain(AA_PRIVATE_CANARY)
    vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation(() => {
      throw new Error("offline replay cannot initialize execution")
    })
    await rm(value.executablePath)
    await rm(join(value.root, ".goppi/config.json"))
    await rm(join(value.root, ".goppi/policy.json"))
    await rm(join(value.root, ".goppi/evalset/private"), { recursive: true })
    await writeFile(join(value.root, "harness/tools/task-runner.mjs"), "throw new Error('offline')")
    expect(
      canonicalJson(
        await runLocalAaPair({
          forSelfImprovementGate: true,
          projectRoot: value.root,
          plan: value.plan,
          alias: "native",
          dockerExecutable: "/must-not-run/docker",
        }),
      ),
    ).toBe(canonicalJson(result))
    await rm(join(directory, "completed.json"))
    expect(
      canonicalJson(await finalizeLocalAaPairCommit({ projectRoot: value.root, alias: "native" })),
    ).toBe(canonicalJson(result))
  }, 90000)
  it("rejects harness drift and tampered assurance on committed replay", async () => {
    // Given an authenticated completed pair.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: value.root,
      plan: value.plan,
      alias: "tampered",
    })
    const path = join(value.root, ".goppi/aa-pairs/tampered/result.json")
    const result = LocalAaPairResultV2Schema.parse(JSON.parse(await readFile(path, "utf8")))
    const changed = {
      ...result,
      execution_assurance: {
        ...result.execution_assurance,
        process_separation: "not_fully_observed",
      },
    }
    await writeFile(path, `${canonicalJson(changed)}\n`, { mode: 0o600 })
    // When replay encounters changed result bytes.
    // Then authentication fails closed.
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: value.root,
        plan: value.plan,
        alias: "tampered",
      }),
    ).rejects.toThrow("LOCAL_AA_COMMITTED_RESULT_INVALID")
  }, 90000)
  it("rejects harness drift before the second arm starts", async () => {
    // Given a real executor that observes the baseline's final verifier before host drift.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    const original = nativeExecutor.createLocalNativeExecutor
    let calls = 0
    vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation((input) => {
      const execute = original(input)
      return {
        ...execute,
        execute: async (request, options) => {
          const result = await execute.execute(request, options)
          calls += 1
          if (calls === 4) {
            const path = join(
              value.root,
              request.harness_snapshot.source_leaf_relative,
              "tools/task-runner.mjs",
            )
            await chmod(path, 0o600)
            await writeFile(path, "export function runTask(){return 'drift'}\n")
            await chmod(path, 0o444)
          }
          return result
        },
      }
    })
    // When candidate execution encounters the changed frozen snapshot.
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: value.root,
        plan: value.plan,
        alias: "drift",
      }),
    ).rejects.toThrow("SNAPSHOT_IDENTITY_MISMATCH")
    // Then only the baseline reserved real attempts and no result was committed.
    expect(await readdir(join(value.root, ".goppi/native-attempts"))).toHaveLength(4)
    await expect(
      stat(join(value.root, ".goppi/aa-pairs/drift/completed.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 90000)
  it("cancels a live native runner and replays without duplicate attempts", async () => {
    // Given a runner that announces real OS startup through its owned work directory.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    const firstCase = value.approved.partition.explore_case_ids[0]
    if (firstCase === undefined) throw new Error("expected explore case")
    await writeFile(
      join(value.root, "harness/tools/task-runner.mjs"),
      nativeMarkerRunner(`answer:${firstCase}`, join(value.root, ".goppi/started.pid")),
    )
    const controller = new AbortController()
    const observer = observeNativeRunner(value.root)
    const start = observer.started.then(() => controller.abort())
    // When cancellation follows the real workload's start event.
    try {
      await expect(
        runLocalAaPair({
          forSelfImprovementGate: true,
          projectRoot: value.root,
          plan: value.plan,
          alias: "cancel",
          signal: controller.signal,
        }),
      ).rejects.toThrow("LOCAL_EXECUTION_CANCELLED")
    } finally {
      observer.close()
    }
    // Then cleanup completed and restart records the first runner without starting it twice.
    await start
    const attempts = await readdir(join(value.root, ".goppi/native-attempts"))
    expect(attempts).toHaveLength(1)
    const first = attempts[0]
    if (first === undefined) throw new Error("expected the real cancelled attempt")
    expect(
      await stat(join(value.root, ".goppi/native-attempts", first, "cleanup.json")),
    ).toBeDefined()
    const replay = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: value.root,
      plan: value.plan,
      alias: "cancel",
    })
    expect(replay.status).toBe("partial")
    const observed = await readdir(join(value.root, ".goppi/aa-pairs/cancel/observations"))
    expect(observed).toContain(`${first}.json`)
    expect(new Set(await readdir(join(value.root, ".goppi/native-attempts"))).size).toBe(
      observed.length,
    )
  }, 90000)
  it("recovers controller death without rerunning an ambiguous native attempt", async () => {
    // Given an owned controller and a runner that publishes its actual process identity.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    const firstCase = value.approved.partition.explore_case_ids[0]
    if (firstCase === undefined) throw new Error("expected explore case")
    await writeFile(
      join(value.root, "harness/tools/task-runner.mjs"),
      nativeMarkerRunner(`answer:${firstCase}`, join(value.root, ".goppi/started.pid")),
    )
    const observer = observeNativeRunner(value.root)
    const worker = spawnNativeAaController({
      root: value.root,
      plan: value.plan,
      alias: "dead-owner",
    })
    observer.observeController(worker)
    try {
      const started = await observer.started
      const exit = once(worker, "close")
      // When the retained controller handle is killed after a real workload starts.
      expect(worker.kill("SIGKILL")).toBe(true)
      await exit
      await assertNativeProcessGone(started.pid)
      const initialAttempts = await readdir(join(value.root, ".goppi/native-attempts"))
      expect(initialAttempts.length).toBeGreaterThan(0)
      // Then fresh owner election preserves the unknown attempt and commits honest partial evidence.
      const replay = await runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: value.root,
        plan: value.plan,
        alias: "dead-owner",
      })
      expect(replay).toMatchObject({
        status: "partial",
        missing_pairs: 1,
        execution_assurance: {
          process_separation: "not_fully_observed",
          confirmation_authorized: false,
        },
      })
      const recovered = (await readNativeAaObservations(value.root, "dead-owner")).filter(
        (value) => value.receipt.termination_reason === "outcome_unknown_after_start",
      )
      expect(recovered).toHaveLength(1)
      const observation = recovered[0]
      if (observation === undefined) throw new Error("expected recovered observation")
      const originalAttempt = observation.receipt.attempt_id
      expect(initialAttempts).toContain(originalAttempt)
      expect(observation.receipt.termination_reason).toBe("outcome_unknown_after_start")
      const attempts = await readdir(join(value.root, ".goppi/native-attempts"))
      const observations = await readdir(
        join(value.root, ".goppi/aa-pairs/dead-owner/observations"),
      )
      expect(new Set(attempts).size).toBe(observations.length)
      expect(attempts.filter((id) => id === originalAttempt)).toHaveLength(1)
    } finally {
      observer.close()
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL")
    }
  }, 90000)
})
