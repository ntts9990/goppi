import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { initializeProject } from "../../../src/application/init.js"
import type { LocalExecutionProgressEvent } from "../../../src/application/live-execution/cancellation.js"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import * as declaredModel from "../../../src/application/live-execution/pi-declared-model.js"
import * as piProfile from "../../../src/application/live-execution/pi-profile.js"
import {
  createLocalDockerCyclePlan,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import * as preparation from "../../../src/application/live-execution/preparation.js"
import { storeLocalReference } from "../../../src/application/live-execution/references.js"
import { readAuthenticatedPairedStageEvidence } from "../../../src/application/live-execution/repeat-replay.js"
import { loadLocalRunInventories } from "../../../src/application/live-execution/run-inventories.js"
import {
  loadLocalRunReservation,
  loadLocalRunResult,
  localRunResultExists,
} from "../../../src/application/live-execution/run-store.js"
import {
  DELEGATION_CONDUCT_EVIDENCE_LIMITATION,
  localRunView,
  resumeReplayLimitation,
} from "../../../src/application/live-execution/run-view.js"
import { readAuthenticatedLocalPreparedStage } from "../../../src/application/live-execution/stage-store.js"
import type { TransportWaitPorts } from "../../../src/application/live-execution/transport-wait.js"
import { loadApprovedEvalset } from "../../../src/evalset/storage.js"
import { ProjectConfigSchema } from "../../../src/project/contracts.js"
import { loadStoredProposal } from "../../../src/proposals/load.js"
import { DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES } from "../../../src/runner/pi-live.js"
import {
  DOCKER_CREATE_UNRESOLVED_DETAIL,
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
  verifyDockerProcessReceipt,
} from "../../../src/runtime/docker-contracts.js"
import { createDockerAttemptStore, dockerContainerName } from "../../../src/runtime/docker-store.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { DOCKER_CYCLE_CREDENTIAL, prepareDockerPiCycle } from "./docker-cycle-fixture.js"
import { claimRecords } from "./run-claim-fixtures.js"

/**
 * The cycle builds its own Docker executor. Swapping the factory is the one seam that lets a
 * whole cycle run with a scripted runner: every other piece -- the ledger, the wait, the wait
 * store, the observation store, the sealed result and its validation -- is the real one.
 */
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
const stageStoreCrash = vi.hoisted(() => ({
  afterPut: undefined as ((stage: string) => void) | undefined,
}))
vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})
vi.mock("../../../src/application/live-execution/stage-store.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../src/application/live-execution/stage-store.js")>()
  return {
    ...original,
    createLocalStageStore: (input: Parameters<typeof original.createLocalStageStore>[0]) => {
      const store = original.createLocalStageStore(input)
      return {
        ...store,
        artifactStore: {
          ...store.artifactStore,
          async put(artifact: Parameters<typeof store.artifactStore.put>[0]) {
            await store.artifactStore.put(artifact)
            stageStoreCrash.afterPut?.(artifact.stage)
          },
        },
      }
    },
  }
})

const DIGEST = `sha256:${"a".repeat(64)}`
/** Every scripted turn answers with 7 output tokens, so it costs the 0.01 US dollars it reports. */
const SCRIPTED_PRICES = { input: 0, output: 10_000 / 7, cache_read: 0, cache_write: 0 }
const roots = new Set<string>()
/** A whole cycle takes a few seconds alone and more under the parallel suite. */
const CYCLE_TIMEOUT_MS = 60_000

afterEach(async () => {
  scripted.executor = undefined
  stageStoreCrash.afterPut = undefined
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("connectivity waits through a whole local Docker cycle", () => {
  it(
    "scans the credential snapshot handed to the runner when the resolver object later mutates",
    async () => {
      const project = await piProject()
      const original = "goppi-resolver-snapshot-canary-012345"
      const resolved: Record<string, string> = { EXAMPLE_PROVIDER_API_KEY: original }
      const runner = scriptedRunner({ transportAttempts: [], answerText: () => original })
      scripted.executor = {
        ...runner.executor,
        async execute(request, options) {
          await options?.privateEnvironment?.()
          // biome-ignore lint/complexity/useLiteralKeys: Record keys require indexed access.
          resolved["EXAMPLE_PROVIDER_API_KEY"] = "goppi-mutated-after-handoff-012345"
          return runner.executor.execute(request, options)
        },
      }

      await expect(
        runLocalDockerCycle({
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "credential-snapshot",
          resolveCredential: async () => resolved,
        }),
      ).rejects.toMatchObject({ code: "CREDENTIAL_LEAK_DETECTED" })
    },
    CYCLE_TIMEOUT_MS,
  )

  it.each([
    [
      "found the key",
      "CREDENTIAL_LEAK_DETECTED",
      { answerText: () => `the key is ${DOCKER_CYCLE_CREDENTIAL}` },
      /contained the provider key.*did not store that output/u,
      /what printed the key/u,
    ],
    [
      "could not finish the search",
      "CREDENTIAL_SCAN_FAILED",
      // A terminal sequence that never ends, longer than the part that the search joins.
      { stderrText: `\u001b]0;${"a".repeat(20_000)}` },
      /could not finish the search for the provider key.*did not store that output/u,
      /not known whether the key was printed/u,
    ],
  ] as const)(
    "tells why a Docker Pi cycle stopped when the scan %s, and that its alias is used",
    async (_label, code, output, message, cause) => {
      const project = await piProject()
      scripted.executor = scriptedRunner({ transportAttempts: [], ...output }).executor
      await storeLocalReference(
        project.root,
        "plan",
        project.plan.plan_id,
        project.plan.content_digest,
      )
      const args = ["--docker-plan", project.plan.plan_id, "--run", "key-scan"]
      const stopped = await project.command("cycle", args)
      expect(stopped).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: { failure_code: code, message: expect.stringMatching(message) },
      })
      const { remediation } = stopped.data as { remediation: string }
      expect(remediation).toMatch(/^Do not run the same command again: /u)
      expect(remediation).toMatch(cause)
      expect(remediation).toMatch(/new run alias/u)
      expect(remediation).not.toMatch(/grant|Claude/u)
      expect(JSON.stringify(stopped)).not.toContain(DOCKER_CYCLE_CREDENTIAL)
      const again = await project.command("cycle", args)
      expect(again.status).toBe("refused")
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "initializes a missing config without replacing authored work, then runs the same alias",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({ transportAttempts: [] })
      scripted.executor = runner.executor
      await storeLocalReference(
        project.root,
        "plan",
        project.plan.plan_id,
        project.plan.content_digest,
      )
      const configPath = join(project.root, ".goppi", "config.json")
      const originalConfig = await readFile(configPath)
      const before = await readTree(join(project.root, ".goppi"))
      await rm(configPath)

      const failed = await project.command("cycle", [
        "--docker-plan",
        project.plan.plan_id,
        "--run",
        "config-recovery",
      ])
      expect(failed).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { failure_code: "PROJECT_CONFIG_MISSING" },
      })
      expect((failed.data as { remediation: string }).remediation).toContain("goppi init --target")
      expect(runner.runnerAttemptIds).toEqual([])
      expect(await readTree(join(project.root, ".goppi"))).toEqual(
        new Map([...before].filter(([path]) => path !== configPath)),
      )

      const recovered = await initializeProject(project.root, "./harness")
      expect(recovered.created).toContain(".goppi/config.json")
      expect(await readFile(configPath)).toEqual(originalConfig)
      const after = await readTree(join(project.root, ".goppi"))
      for (const [path, bytes] of before) expect(after.get(path)).toBe(bytes)

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "config-recovery",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
      })
      expect(runner.runnerAttemptIds.length).toBeGreaterThan(0)
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(loadLocalRunResult(project.root, "config-recovery", key)).resolves.toEqual(
        result,
      )
      const runDirectory = join(project.root, ".goppi/runs", result.cycle.run_id.slice(7))
      for (const name of [
        "docker-observations",
        "transport-waits",
        "resume-replays",
        "inventory-presence.json",
      ])
        await rm(join(runDirectory, name), { recursive: true, force: true })
      const beforeReplay = await readTree(join(project.root, ".goppi"))
      const attemptsBeforeReplay = [...runner.runnerAttemptIds]
      const replay = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "config-recovery",
        dockerExecutable: "/missing-docker-on-sealed-replay",
        resolveCredential: async () => {
          throw new Error("sealed replay resolved a model credential")
        },
      })
      expect(replay).toEqual(result)
      expect(runner.runnerAttemptIds).toEqual(attemptsBeforeReplay)
      expect(await readTree(join(project.root, ".goppi"))).toEqual(beforeReplay)
    },
    CYCLE_TIMEOUT_MS,
  )

  it("reports invalid project config with static recovery guidance and no private bytes", async () => {
    const project = await piProject()
    const runner = scriptedRunner({ transportAttempts: [] })
    scripted.executor = runner.executor
    await storeLocalReference(
      project.root,
      "plan",
      project.plan.plan_id,
      project.plan.content_digest,
    )
    const path = join(project.root, ".goppi", "config.json")
    const original = JSON.parse(await readFile(path, "utf8"))
    const privateCanary = "PRIVATE_CONFIG_CANARY_DO_NOT_REPORT"

    for (const content of [
      `{${privateCanary}`,
      JSON.stringify({ ...original, schema: privateCanary }),
      JSON.stringify({ ...original, content_digest: `sha256:${"0".repeat(64)}` }),
    ]) {
      await writeFile(path, content)
      const before = await readTree(join(project.root, ".goppi"))
      const failed = await project.command("cycle", [
        "--docker-plan",
        project.plan.plan_id,
        "--run",
        "config-recovery",
      ])
      expect(failed).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { failure_code: "PROJECT_CONFIG_INVALID" },
      })
      expect((failed.data as { remediation: string }).remediation).toContain(
        "goppi config migrate --check",
      )
      expect(JSON.stringify(failed)).not.toContain(privateCanary)
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          ...failed,
          schema: "goppi.command_result.v1",
          command: "cycle",
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(human).toContain("PROJECT_CONFIG_INVALID")
      expect(human).not.toContain(privateCanary)
      expect(await readTree(join(project.root, ".goppi"))).toEqual(before)
    }
    expect(runner.runnerAttemptIds).toEqual([])
  })

  it("reports an oversized valid config before any runner attempt", async () => {
    const project = await piProject()
    const runner = scriptedRunner({ transportAttempts: [] })
    scripted.executor = runner.executor
    await storeLocalReference(
      project.root,
      "plan",
      project.plan.plan_id,
      project.plan.content_digest,
    )
    const path = join(project.root, ".goppi", "config.json")
    const original = await readFile(path, "utf8")
    await writeFile(path, `${original}${" ".repeat(64 * 1024 + 1 - Buffer.byteLength(original))}`)
    const before = await readTree(join(project.root, ".goppi"))

    const failed = await project.command("cycle", [
      "--docker-plan",
      project.plan.plan_id,
      "--run",
      "oversized-config",
    ])
    expect(failed).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: { failure_code: "PROJECT_CONFIG_TOO_LARGE" },
    })
    expect((failed.data as { remediation: string }).remediation).toContain("64 KiB")
    expect((failed.data as { remediation: string }).remediation).toContain(
      "possible charges before resuming",
    )
    expect(await readTree(join(project.root, ".goppi"))).toEqual(before)
    expect(runner.runnerAttemptIds).toEqual([])
  })

  it(
    "records the wait under the run, seals it into the result and loads it back",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({ transportAttempts: [1] })
      scripted.executor = runner.executor
      const events: LocalExecutionProgressEvent[] = []

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "transport-wait-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([false, true]),
        onProgress: (event) => {
          events.push(event)
        },
      })

      const failed = runner.runnerAttemptIds[0]
      expect(failed).toBeDefined()
      // The wait is on disk under the run, keyed by the attempt it followed.
      const waitFiles = await readdir(
        join(project.root, ".goppi", "runs", result.cycle.run_id.slice(7), "transport-waits"),
      )
      expect(waitFiles).toEqual([`${failed}.json`])
      // ...sealed into the result with the probes it took...
      expect(result.transport_waits).toMatchObject([
        {
          attempt_id: failed,
          outcome: "connected",
          waited_seconds: 15,
          probes: [
            { delay_seconds: 0, connected: false },
            { delay_seconds: 15, connected: true },
          ],
        },
      ])
      // ...next to the transport failure it followed...
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const observations = await loadLocalObservations(project.root, result.cycle.run_id, key)
      expect(
        observations.find((observation) => observation.receipt.attempt_id === failed)?.unknown_cost,
      ).toMatchObject({
        kind: "transport_error",
        provider_error: { kind: "connection_failed", status_code: null },
      })
      // ...and loaded back through the sealed result's own validation.
      await expect(loadLocalRunResult(project.root, "transport-wait-run", key)).resolves.toEqual(
        result,
      )
      const view = await localRunView(project.root, result, "report", { integrityKey: key })
      const runnerObservations = observations.filter((item) => item.operation === "runner")
      const knownRunnerUsage = runnerObservations.filter((item) => item.usage !== undefined).length
      expect(view.accounting.cost).toMatchObject({
        status: "measured",
        lower_bound: true,
        usage_coverage: {
          runner_attempts: runnerObservations.length,
          runner_attempts_with_usage: knownRunnerUsage,
          runner_attempts_with_unknown_cost: 1,
        },
      })
      expect(view.markdown).toContain("Pi-reported cost estimate: at least $")
      expect(view.limitations).toContain(
        "Docker receipt finish-time provenance is not sealed. A non-null finish in an older receipt may be Docker-reported or a local-clock fallback; this report cannot distinguish them from the timestamp or digest alone.",
      )
      expect(view.markdown).toContain("unknown cost")
      expect(view.limitations).toEqual(
        expect.arrayContaining([expect.stringContaining("lower bound")]),
      )
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "gate",
          status: "success",
          code: "COMMAND_COMPLETED",
          exit_code: 0,
          data: { ...view, action: "gate" },
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(human).toContain("Pi-reported cost estimate: at least $")
      expect(human).toContain("unknown cost")
      if (result.schema !== "goppi.local_run_result.v4") throw new Error("expected v4 fixture")
      const overflowObservations = result.observations.map((observation, index) => {
        if (observation.receipt.schema !== "goppi.docker_process_receipt.v1")
          throw new Error("expected Docker fixture")
        const { content_digest: _digest, ...receipt } = observation.receipt
        const resealed = sealDockerProcessReceipt({
          ...receipt,
          duration_ms: index < 2 ? Number.MAX_SAFE_INTEGER : 0,
        })
        expect(verifyDockerProcessReceipt(resealed)).toEqual(resealed)
        return { ...observation, receipt: resealed }
      })
      expect(overflowObservations.length).toBeGreaterThanOrEqual(2)
      const overflowView = await localRunView(
        project.root,
        { ...result, observations: overflowObservations },
        "report",
        { integrityKey: key },
      )
      expect(overflowView.accounting.duration).toEqual({ status: "not_measured" })
      expect(overflowView.markdown).toContain("Docker-observed duration: not measured")
      expect(overflowView.limitations).toEqual(
        expect.arrayContaining([expect.stringContaining("exact integer precision")]),
      )
      const missingFinishObservations = result.observations.map((observation, index) => {
        if (index !== 0) return observation
        if (observation.receipt.schema !== "goppi.docker_process_receipt.v1")
          throw new Error("expected Docker fixture")
        const { content_digest: _digest, ...receipt } = observation.receipt
        return {
          ...observation,
          receipt: sealDockerProcessReceipt({
            ...receipt,
            observed_finished_at: null,
            duration_ms: null,
            duration_unavailable_reason: "docker_finish_time_missing",
          }),
        }
      })
      const missingFinishView = await localRunView(
        project.root,
        { ...result, observations: missingFinishObservations },
        "report",
        { integrityKey: key },
      )
      expect(missingFinishView.accounting.duration).toEqual({ status: "not_measured" })
      expect(missingFinishView.markdown).toContain("not measured (Docker finish time missing)")
      expect(missingFinishView.limitations).toContain(
        "Docker-reported finish time is missing for 1 receipt(s); duration is not measured for those attempts.",
      )
      expect(missingFinishView.limitations).toContain(
        "Docker receipt finish-time provenance is not sealed. A non-null finish in an older receipt may be Docker-reported or a local-clock fallback; this report cannot distinguish them from the timestamp or digest alone.",
      )
      const runnerIndex = result.observations.findIndex(
        (item) => item.operation === "runner" && item.usage !== undefined,
      )
      const verifierIndex = result.observations.findIndex((item) => item.operation === "verifier")
      expect(runnerIndex).toBeGreaterThanOrEqual(0)
      expect(verifierIndex).toBeGreaterThanOrEqual(0)
      const mixedObservations = result.observations.map((observation, index) => {
        if (index === runnerIndex) {
          if (observation.receipt.schema !== "goppi.docker_process_receipt.v1")
            throw new Error("expected Docker fixture")
          const { content_digest: _digest, ...receipt } = observation.receipt
          return {
            ...observation,
            receipt: sealDockerProcessReceipt({
              ...receipt,
              termination_reason: "timeout",
              exit_code: 137,
            }),
          }
        }
        if (index === verifierIndex) {
          return {
            ...observation,
            usage: {
              input_tokens: 1,
              output_tokens: 0,
              total_tokens: 1,
              pi_reported_cost_usd: 0.1,
            },
          }
        }
        return observation
      })
      const mixedView = await localRunView(
        project.root,
        { ...result, observations: mixedObservations },
        "gate",
        { integrityKey: key },
      )
      expect(mixedView.accounting.cost).toMatchObject({
        status: "measured",
        lower_bound: true,
        usage_coverage: {
          verifier_attempts_with_usage: 1,
          partial_usage_attempts: 1,
        },
      })
      const mixedHuman = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "gate",
          status: "success",
          code: "COMMAND_COMPLETED",
          exit_code: 0,
          data: mixedView,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(mixedHuman).toContain("verifier usage 1/")
      expect(mixedHuman).toContain("1 partial usage")
      expect(
        events.filter((event) => event.phase === "transport_wait").map((event) => event.outcome),
      ).toEqual(["waiting", "waiting", "connected"])
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * An attempt is billed for a turn and then the provider connection goes away, so the
   * container exits 0 and only the stream says what happened. The unit is lost either way
   * because there is no model turn to score and no per-unit retry, so the run records the
   * cause and waits for the endpoint before trying the same transport again.
   */
  it(
    "fails the command when no case of a Pi run has an outcome",
    async () => {
      const project = await piProject()
      const alias = "nothing-measured-run"
      // Pi settles, but its stream is not the protocol, so every attempt is an execution error.
      scripted.executor = scriptedRunner({ transportAttempts: [], unreadable: true }).executor
      expect(
        await project.command("cycle", [
          "--docker-plan",
          project.plan.content_digest,
          "--run",
          alias,
        ]),
      ).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "RUN_MEASURED_NOTHING",
          message: "No finished stage of this comparison has a case with an outcome on both sides.",
          remediation: expect.stringContaining(`goppi run show --run ${alias} --include-attempts`),
          run_alias: alias,
          classification: "incomplete",
          accounting: { paired: 0 },
        },
      })
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "waits out a provider connection that dropped after an attempt was billed",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({ transportAttempts: [], outageAttempts: [1] })
      scripted.executor = runner.executor
      const probe = vi.fn(async () => true)

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "provider-outage-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: { probe, sleep: async () => undefined, now: () => new Date(0) },
      })

      // The endpoint was asked before the next attempt started.
      expect(probe).toHaveBeenCalled()
      const waits = result.transport_waits ?? []
      expect(waits).toHaveLength(1)
      expect(waits[0]?.attempt_id).toBe(runner.runnerAttemptIds[0])

      const dropped = result.observations.find(
        (observation) => observation.receipt.attempt_id === runner.runnerAttemptIds[0],
      )
      // The cause is in the sealed record, beside the usage rather than instead of it: the
      // completed turn was billed, so the cost is measured and only the reason was missing.
      expect(dropped?.provider_outage).toMatchObject({
        provider_error: { kind: "connection_failed", status_code: null },
        completed_assistant_messages: 1,
      })
      expect(dropped?.usage).toBeDefined()
      expect(dropped?.unknown_cost).toBeUndefined()
      // The completed turn named the model, so the names of the arm stay checked.
      expect(dropped?.response_model?.other_names).toEqual(["served-model-a"])

      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(loadLocalRunResult(project.root, "provider-outage-run", key)).resolves.toEqual(
        result,
      )
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * The two failure counters exist to close a run whose spend it can no longer bound. A billed
   * attempt's spend is measured, so an outage must not move them; otherwise a flaky connection
   * would end a run that can still account for every dollar it has spent.
   */
  it(
    "does not spend the transport failure budget on attempts the provider billed",
    async () => {
      const project = await piProject()
      // More outages in a row than `max_consecutive_transport_failures` allows.
      const runner = scriptedRunner({ transportAttempts: [], outageAttempts: [1, 2, 3, 4] })
      scripted.executor = runner.executor

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "outage-budget-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: {
          probe: async () => true,
          sleep: async () => undefined,
          now: () => new Date(0),
        },
      })

      expect(runner.runnerAttemptIds.length).toBeGreaterThan(4)
      const bounded = result.observations.filter(
        (observation) => observation.unknown_cost !== undefined,
      )
      expect(bounded).toHaveLength(0)
      const limitations = JSON.stringify(result.cycle)
      expect(limitations).not.toContain("transport")
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "omits the key entirely from a result that never waited",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({ transportAttempts: [] })
      scripted.executor = runner.executor
      const probe = vi.fn(async () => true)

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "no-wait-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: { probe },
      })

      expect(runner.runnerAttemptIds.length).toBeGreaterThan(0)
      expect("transport_waits" in result).toBe(false)
      expect("resume_replays" in result).toBe(false)
      expect(probe).not.toHaveBeenCalled()
      const summary = await loadRunSummarySource({
        projectRoot: project.root,
        alias: "no-wait-run",
        generatedAt: "2026-10-28T00:00:00.000Z",
      })
      expect(summary.view.limitations).toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
      expect(renderMarkdown(buildRunSummaryTable(summary))).toContain(
        `실행이 기록한 한계: ${DELEGATION_CONDUCT_EVIDENCE_LIMITATION}`,
      )
      const runFiles = await readdir(
        join(project.root, ".goppi", "runs", result.cycle.run_id.slice(7)),
      )
      expect(runFiles).toContain("transport-waits")
      expect(
        await readdir(
          join(project.root, ".goppi", "runs", result.cycle.run_id.slice(7), "transport-waits"),
        ),
      ).toEqual([])
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * Goppi 0.0.5 launched Pi with the level `max` when a plan at OpenRouter named none, and gave Pi a
   * context length of 128,000 in its control file. Everything else was the same. Another plan under the same alias is refused
   * too, and the command says what to do in both cases.
   */
  it(
    "refuses to continue a run of another Goppi version or another plan, and says what to do",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-transport-cycle-"))
      roots.add(root)
      const project = await prepareDockerPiCycle(root, {
        runner: { endpoint: "https://openrouter.ai/api/v1", declared_model: undefined },
      })
      const earlier = scriptedRunner({ transportAttempts: [], crashAtAttempt: 1 })
      scripted.executor = earlier.executor
      const materialize = piProfile.materializePiProfileForDescriptor
      const goppi005 = vi
        .spyOn(piProfile, "materializePiProfileForDescriptor")
        .mockImplementation((...input) => {
          const profile = materialize(...input)
          const { models } = profile.controlFiles
          const content = models.content.replace(
            '"contextWindow":1000000000',
            '"contextWindow":128000',
          )
          expect(content).not.toBe(models.content)
          const sha256 = `sha256:${createHash("sha256").update(content).digest("hex")}`
          const argv = profile.argv.map((value) =>
            value === models.sha256.slice(7) ? sha256.slice(7) : value.replace(/:off$/u, ":max"),
          )
          return {
            ...profile,
            argv,
            controlFiles: { ...profile.controlFiles, models: { ...models, content, sha256 } },
          }
        })
      await expect(
        runLocalDockerCycle({
          projectRoot: root,
          plan: project.plan,
          runAlias: "other-identity",
          resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        }),
      ).rejects.toThrow("host crashed")
      goppi005.mockRestore()

      const current = scriptedRunner({ transportAttempts: [] })
      scripted.executor = current.executor
      const {
        content_digest: _digest,
        measurement_policy_digest: _measurement,
        gate_policy_digest: _gateDigest,
        gate_policy: { content_digest: _gate, ...gatePolicy },
        ...stored
      } = project.plan
      const otherPlan = await storeLocalDockerCyclePlan(
        root,
        createLocalDockerCyclePlan(
          {
            ...stored,
            schema: "goppi.local_docker_cycle_plan_authoring.v1",
            plan_id: "other-plan",
            gate_policy: gatePolicy,
          },
          { approvedDraftDigest: stored.approved_draft, proposalDigest: stored.proposal },
        ),
      )
      for (const [plan, reason] of [
        [project.plan, "was started with another Goppi version or with other inputs"],
        [otherPlan, "was started with another plan"],
      ] as const) {
        await storeLocalReference(root, "plan", plan.plan_id, plan.content_digest)
        const refused = await project.command("cycle", [
          "--docker-plan",
          plan.plan_id,
          "--run",
          "other-identity",
        ])
        expect(refused).toMatchObject({
          status: "refused",
          code: "COMMAND_FAILED",
          exit_code: 3,
          data: { failure_code: "LOCAL_RUN_IDENTITY_CONFLICT" },
        })
        const text = renderApplicationCommand(
          sealApplicationCommandResult({
            ...refused,
            schema: "goppi.command_result.v1",
            command: "cycle",
            human_review: "required",
            merge_authorized: false,
            revert_authorized: false,
          }),
        )
        expect(text).toContain("refused (LOCAL_RUN_IDENTITY_CONFLICT)")
        expect(text).toContain(reason)
        expect(text).toContain("start again with a new run alias")
        expect(text).toContain("Goppi called no model for this command.")
        expect(text).not.toContain("then retry")
      }

      // Nothing started this alias, so the same fault is not about another version or plan.
      vi.spyOn(preparation, "prepareLocalDockerCycle").mockRejectedValueOnce(
        new TypeError("DOCKER_SNAPSHOT_DIGEST_MISMATCH"),
      )
      const neverStarted = ["--docker-plan", project.plan.plan_id, "--run", "never-started"]
      expect(await project.command("cycle", neverStarted)).toMatchObject({
        status: "refused",
        data: { failure_code: "LOCAL_COMMAND_FAILED" },
      })
      expect(current.runnerAttemptIds).toEqual([])
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * The owner's host drops mid-run. A resume under the same alias must not execute a stored
   * attempt again: a second execution cannot reproduce the stored receipt, and the observation
   * store would refuse it with LOCAL_OBSERVATION_CONFLICT. The resumed run finishes and seals
   * the wait the first process recorded before it died.
   */
  it(
    "resumes a crashed run to a sealed result without running stored attempts again",
    async () => {
      const project = await piProject()
      const first = scriptedRunner({ transportAttempts: [1], crashAtAttempt: 3 })
      scripted.executor = first.executor

      await expect(
        runLocalDockerCycle({
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "crashed-run",
          resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
          transportWait: ports([true]),
        }),
      ).rejects.toThrow("host crashed")
      const stored = first.runnerAttemptIds.slice(0, 2)
      expect(stored).toHaveLength(2)

      const configPath = join(project.root, ".goppi", "config.json")
      const originalConfig = await readFile(configPath, "utf8")
      await writeFile(
        configPath,
        `${originalConfig}${" ".repeat(64 * 1024 + 1 - Buffer.byteLength(originalConfig))}`,
      )
      const beforeRefusal = await readTree(join(project.root, ".goppi"))
      const blocked = scriptedRunner({ transportAttempts: [] })
      scripted.executor = blocked.executor
      const resolveBlockedCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL,
      }))
      await expect(
        runLocalDockerCycle({
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "crashed-run",
          resolveCredential: resolveBlockedCredential,
        }),
      ).rejects.toMatchObject({ code: "PROJECT_CONFIG_TOO_LARGE" })
      expect(await readTree(join(project.root, ".goppi"))).toEqual(beforeRefusal)
      expect(resolveBlockedCredential).not.toHaveBeenCalled()
      expect(blocked.runnerAttemptIds).toEqual([])
      await writeFile(configPath, originalConfig)

      // The second process's receipts are an hour later, so any repeat would conflict.
      const second = scriptedRunner({ transportAttempts: [], receiptOffsetSeconds: 3_600 })
      scripted.executor = second.executor
      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "crashed-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([]),
      })

      expect(second.runnerAttemptIds.some((attemptId) => stored.includes(attemptId))).toBe(false)
      expect(second.runnerAttemptIds.length).toBeGreaterThan(0)
      expect(result.transport_waits).toMatchObject([
        { attempt_id: stored[0], outcome: "connected" },
      ])
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const observations = await loadLocalObservations(project.root, result.cycle.run_id, key)
      expect(
        observations.filter((observation) => observation.unknown_cost !== undefined),
      ).toHaveLength(1)
      // The settled second attempt lost its answer to the resume; the sealed result names it,
      // and the run view states what the resume cost instead of calling it infrastructure.
      expect(result.resume_replays).toEqual([stored[1]])
      const view = await localRunView(project.root, result, "report", { integrityKey: key })
      expect(view.limitations).toContain(resumeReplayLimitation(1))
      expect(resumeReplayLimitation(1)).toContain(
        "This run was resumed after an interruption: 1 runner attempts stored before it had no stored answer",
      )
      await expect(loadLocalRunResult(project.root, "crashed-run", key)).resolves.toEqual(result)
    },
    CYCLE_TIMEOUT_MS,
  )

  it("refuses a crashed run whose single stored observation was deleted", async () => {
    const project = await piProject()
    const first = scriptedRunner({ transportAttempts: [1], crashAtAttempt: 3 })
    scripted.executor = first.executor
    await expect(
      runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "lost-observation",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([true]),
      }),
    ).rejects.toThrow("host crashed")
    const stored = first.runnerAttemptIds.slice(0, 2)
    expect(stored).toHaveLength(2)
    const reservation = await loadLocalRunReservation(project.root, "lost-observation")
    const missingAttemptId = stored[1]
    if (missingAttemptId === undefined) throw new Error("fixture requires two runner attempts")
    await persistDockerAttemptJournal(project.root, reservation.run_id, missingAttemptId)
    await rm(
      join(
        project.root,
        ".goppi",
        "runs",
        reservation.run_id.slice(7),
        "docker-observations",
        `${missingAttemptId}.json`,
      ),
    )
    const before = await readRecordsWithoutClaims(project.root)
    const resumed = scriptedRunner({ transportAttempts: [] })
    scripted.executor = resumed.executor
    const resolveCredential = vi.fn(async () => ({
      EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL,
    }))

    const outcome = await runLocalDockerCycle({
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "lost-observation",
      resolveCredential,
    }).then(
      () => "completed",
      (cause: unknown) =>
        cause instanceof Error && "code" in cause ? String(cause.code) : "unknown_error",
    )
    expect(outcome).toBe("LOCAL_RUN_INVENTORY_PRESENCE_INVALID")
    expect(await readRecordsWithoutClaims(project.root)).toEqual(before)
    expect(await claimRecords(project.root, "lost-observation")).toEqual(REFUSED_AFTER_CLAIM)
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(resumed.runnerAttemptIds).toEqual([])
  })

  it("checks a reused completed stage before later-stage spending", async () => {
    const project = await piProject()
    const first = scriptedRunner({ transportAttempts: [] })
    scripted.executor = first.executor
    stageStoreCrash.afterPut = (stage) => {
      if (stage === "same_batch") throw new Error("crash after completed stage")
    }
    await expect(
      runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "reused-stage-lost",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
      }),
    ).rejects.toThrow("crash after completed stage")
    stageStoreCrash.afterPut = undefined
    const reservation = await loadLocalRunReservation(project.root, "reused-stage-lost")
    const attemptId = first.runnerAttemptIds.at(-1)
    if (attemptId === undefined) throw new Error("fixture requires a completed runner attempt")
    await persistDockerAttemptJournal(project.root, reservation.run_id, attemptId)
    await rm(
      join(
        project.root,
        ".goppi/runs",
        reservation.run_id.slice(7),
        "docker-observations",
        `${attemptId}.json`,
      ),
    )
    const before = await readRecordsWithoutClaims(project.root)
    const resumed = scriptedRunner({ transportAttempts: [] })
    scripted.executor = resumed.executor
    const resolveCredential = vi.fn(async () => ({
      EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL,
    }))

    await expect(
      runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "reused-stage-lost",
        resolveCredential,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(await readRecordsWithoutClaims(project.root)).toEqual(before)
    expect(await claimRecords(project.root, "reused-stage-lost")).toEqual(REFUSED_AFTER_CLAIM)
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(resumed.runnerAttemptIds).toEqual([])
  })

  it.each([
    { name: "trailing transport failure", fromLast: 0, limit: 1, expectFresh: false },
    {
      name: "transport failure followed by observed usage",
      fromLast: 1,
      limit: 2,
      expectFresh: true,
    },
  ])(
    "restores a completed stage's $name after a crash",
    async ({ fromLast, limit, expectFresh }) => {
      const project = await piProject({
        maximumCaseDropRate: 0.5,
        maxConsecutiveTransportFailures: limit,
      })
      const approved = await loadApprovedEvalset(
        join(project.root, "goppi.project.json"),
        project.plan.approved_draft,
      )
      const exploreCount = approved.partition.assignments.filter(
        (assignment) => assignment.split === "explore",
      ).length
      const lastSameBatchRunner = exploreCount * 2
      const first = scriptedRunner({ transportAttempts: [lastSameBatchRunner - fromLast] })
      scripted.executor = first.executor
      stageStoreCrash.afterPut = (stage) => {
        if (stage === "same_batch") throw new Error("crash after completed stage publication")
      }

      await expect(
        runLocalDockerCycle({
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "boundary-streak",
          resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
          transportWait: ports([true]),
        }),
      ).rejects.toThrow("crash after completed stage publication")
      expect(first.runnerAttemptIds).toHaveLength(lastSameBatchRunner)

      stageStoreCrash.afterPut = undefined
      const second = scriptedRunner({ transportAttempts: [], receiptOffsetSeconds: 3_600 })
      scripted.executor = second.executor
      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "boundary-streak",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([]),
      })

      expect(result.cycle.stage_artifacts.length).toBeGreaterThan(1)
      if (expectFresh) {
        expect(second.runnerAttemptIds.length).toBeGreaterThan(0)
        expect(second.runnerAttemptIds.some((id) => first.runnerAttemptIds.includes(id))).toBe(
          false,
        )
      } else {
        expect(second.runnerAttemptIds).toEqual([])
        expect(result.cycle.stage_artifacts[1]).toMatchObject({
          status: "closed",
          stop_receipt: {
            reason: "partial",
            limitations: [expect.stringContaining("1 consecutive attempts")],
          },
        })
      }
    },
    CYCLE_TIMEOUT_MS,
  )
})

describe("an unresolved Docker create through a whole local Docker cycle", () => {
  it(
    "stops the paired run recovery-required, never seals it and never sends the runner again",
    async () => {
      const project = await piProject()
      // The runtime's answer when the daemon may have accepted a create it never reported.
      const unresolved = {
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: true,
        detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
      } as const
      const runnerAttemptIds: string[] = []
      const recovered: string[] = []
      scripted.executor = {
        execute: async (request) => {
          if (request.operation !== "verifier") runnerAttemptIds.push(request.attempt_id)
          // The executor keeps the journal: the same attempt asked again is still in progress.
          return runnerAttemptIds.length === 1
            ? unresolved
            : { kind: "unavailable", code: "ATTEMPT_IN_PROGRESS", retryable: true }
        },
        recover: async (attemptId) => {
          recovered.push(attemptId)
          return unresolved
        },
      }
      const run = () =>
        runLocalDockerCycle({
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "unresolved-create",
          resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        })

      await expect(run()).rejects.toMatchObject({ code: "EXECUTION_RECOVERY_REQUIRED" })
      const reservation = await loadLocalRunReservation(project.root, "unresolved-create")
      // No partial arm stop sealed the run as incomplete, and no stage was stored.
      expect(await localRunResultExists(project.root, reservation.run_id)).toBe(false)
      const runDirectory = join(project.root, ".goppi", "runs", reservation.run_id.slice(7))
      expect(
        (await readdir(runDirectory, { recursive: true })).some((entry) =>
          String(entry).includes("stage"),
        ),
      ).toBe(false)
      expect(runnerAttemptIds).toHaveLength(1)

      // The same alias recovers the same attempt instead of creating another one, and the command
      // names the unresolved create and how a final evaluation differs.
      await storeLocalReference(
        project.root,
        "plan",
        project.plan.plan_id,
        project.plan.content_digest,
      )
      const refused = await project.command("cycle", [
        "--docker-plan",
        project.plan.plan_id,
        "--run",
        "unresolved-create",
      ])
      expect(refused).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { failure_code: "EXECUTION_RECOVERY_REQUIRED" },
      })
      const remediation = (refused.data as { remediation: string }).remediation
      expect(remediation).toContain("rerun the same alias")
      expect(remediation).toContain("A final evaluation never recovers an attempt")
      expect(runnerAttemptIds).toEqual([runnerAttemptIds[0], runnerAttemptIds[0]])
      expect(recovered).toEqual([runnerAttemptIds[0]])
      expect(await localRunResultExists(project.root, reservation.run_id)).toBe(false)
    },
    CYCLE_TIMEOUT_MS,
  )
})

describe("the cost cap through a whole local Docker cycle", () => {
  it.each([
    ["passes", 0.015],
    ["equals", 0.02],
  ])(
    "stops when the cost at the declared prices %s the cap",
    async (_name, rolloutCostUsd) => {
      const project = await piProject({ rolloutCostUsd })
      const runner = scriptedRunner({ transportAttempts: [] })
      scripted.executor = runner.executor
      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "docker-cost-cap",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
      })
      expect(runner.runnerAttemptIds).toHaveLength(2)
      expect(result.cycle.stage_artifacts[0]).toMatchObject({
        status: "closed",
        stop_receipt: { reason: "budget" },
      })
      const view = await localRunView(project.root, result, "report")
      expect(view.accounting.cost).toMatchObject({
        status: "measured",
        pi_reported_estimate_usd: expect.closeTo(0.02, 9),
        cost_source: "user_declared_token_prices",
      })
      expect(view).toMatchObject({ thinking_level_sent: "not_sent" })
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "records a response without usage as unknown and starts no other attempt",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({ transportAttempts: [], unreportedAttempts: [2] })
      scripted.executor = runner.executor
      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "docker-unknown-cost",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
      })
      expect(runner.runnerAttemptIds).toHaveLength(2)
      expect(
        result.observations.flatMap(({ unknown_cost }) =>
          unknown_cost ? [unknown_cost.kind] : [],
        ),
      ).toEqual(["usage_not_reported"])
      // The names do not need the usage.
      expect(
        result.observations.flatMap(({ operation, response_model }) =>
          operation === "runner" ? [response_model?.other_names] : [],
        ),
      ).toEqual(expect.arrayContaining([[], ["served-model-a"]]))
      const view = await localRunView(project.root, result, "report")
      expect(view.accounting.cost).toMatchObject({
        status: "measured",
        pi_reported_estimate_usd: expect.closeTo(0.01, 9),
        lower_bound: true,
        usage_coverage: { runner_attempts: 2, runner_attempts_with_unknown_cost: 1 },
      })
    },
    CYCLE_TIMEOUT_MS,
  )

  it("refuses a sealed plan without token prices before it reserves the run", async () => {
    const olderGoppi = vi
      .spyOn(declaredModel, "assertPiModelDeclaration")
      .mockImplementation(() => undefined)
    const project = await piProject({ declaredModel: null })
    olderGoppi.mockRestore()
    const runner = scriptedRunner({ transportAttempts: [] })
    scripted.executor = runner.executor
    const before = await readTree(join(project.root, ".goppi"))
    const refused = await project.command("cycle", [
      "--docker-plan",
      project.plan.content_digest,
      "--run",
      "docker-without-prices",
    ])
    expect(refused).toMatchObject({
      status: "refused",
      data: {
        failure_code: "TOKEN_PRICES_REQUIRED",
        message: expect.stringContaining("cannot keep the cost cap"),
        remediation: expect.stringContaining("token_prices_usd_per_million"),
      },
    })
    expect(runner.runnerAttemptIds).toEqual([])
    expect(await readTree(join(project.root, ".goppi"))).toEqual(before)
  })

  it("refuses a case cost limit of 0 for a model that has a price", async () => {
    const project = await piProject({ caseCostUsd: 0 })
    const runner = scriptedRunner({ transportAttempts: [] })
    scripted.executor = runner.executor
    const refused = await project.command("cycle", [
      "--docker-plan",
      project.plan.content_digest,
      "--run",
      "docker-case-limit",
    ])
    expect(refused).toMatchObject({
      status: "refused",
      data: {
        failure_code: "CASE_COST_LIMIT_REQUIRED",
        remediation: expect.stringContaining("budget.max_cost_usd above 0"),
      },
    })
    expect(runner.runnerAttemptIds).toEqual([])
    expect(await readdir(join(project.root, ".goppi", "runs"))).toEqual([])
  })
})

describe("answer attribution through a whole local Docker cycle", () => {
  it(
    "reopens one-arm missingness and opposite answer failure from the same stored run",
    async () => {
      const exploreCaseIds = [
        "synthetic-arithmetic-002",
        "synthetic-arithmetic-003",
        "synthetic-arithmetic-006",
        "synthetic-arithmetic-007",
      ] as const
      const project = await piProject({
        maximumCaseDropRate: 0.2,
        caseIds: ["synthetic-arithmetic-001", ...exploreCaseIds],
      })
      const runner = scriptedRunner({ transportAttempts: [5], silentAttempts: [2] })
      scripted.executor = runner.executor
      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "stored-missingness-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([true]),
      })
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      const stored = await loadLocalRunResult(project.root, "stored-missingness-run", key)
      expect(stored).toEqual(result)
      if (stored.reservation.schema !== "goppi.local_run_reservation.v3")
        throw new Error("expected a current Docker reservation")
      const inventories = await loadLocalRunInventories(project.root, stored.reservation, key)
      expect(inventories.observations).toEqual(stored.observations)

      const evaluated = stored.cycle.stage_artifacts.filter(
        (artifact) => artifact.status === "evaluated",
      )
      expect(evaluated).toHaveLength(1)
      const resultStage = evaluated[0]
      if (resultStage?.stage !== "same_batch")
        throw new Error("expected only the four-case same-batch evaluation")
      const prepared = await readAuthenticatedLocalPreparedStage({
        projectRoot: project.root,
        key,
        executionIdentityDigest: stored.reservation.execution_identity_digest,
        runId: stored.cycle.run_id,
        stage: "same_batch",
        stageInputDigest: resultStage.stage_input_digest,
      })
      expect(prepared.artifact).toEqual(resultStage)
      const stage = prepared.artifact
      if (stage.status !== "evaluated" || stage.stage !== "same_batch")
        throw new Error("expected an authenticated same-batch stage")
      const storedPlan = await loadLocalDockerCyclePlan(
        project.root,
        stored.reservation.plan_digest,
      )
      const facts = await readAuthenticatedPairedStageEvidence({
        projectRoot: project.root,
        stage,
        context: {
          plan: storedPlan,
          approved: await loadApprovedEvalset(
            join(project.root, "goppi.project.json"),
            storedPlan.approved_draft,
          ),
          proposal: await loadStoredProposal(project.root, storedPlan.proposal),
          config: ProjectConfigSchema.parse(
            JSON.parse(await readFile(join(project.root, ".goppi/config.json"), "utf8")),
          ),
        },
      })
      expect(facts).toMatchObject({
        stage: "same_batch",
        stageRunId: stored.cycle.run_id,
        stageInputDigest: stage.stage_input_digest,
        plannedCaseIds: exploreCaseIds,
        repeats: [{ repeatIndex: 0, repeatRunId: stored.cycle.run_id, proof: "v1_primary_only" }],
      })
      const primary = facts.repeats[0]
      if (primary === undefined) throw new Error("missing primary arm bundles")
      if (stage.execution_attestation.schema !== "goppi.stage_execution_attestation.v1")
        throw new Error("expected one-repeat stage attestation")
      expect(primary.baseline.content_digest).toBe(
        stage.execution_attestation.baseline.evidence_digest,
      )
      expect(primary.baseline.content_digest).toBe(
        stage.measurement_receipt.baseline_evidence_digest,
      )
      expect(primary.baseline.content_digest).toBe(stage.evidence.baseline.verifier_evidence_digest)
      expect(primary.candidate.content_digest).toBe(
        stage.execution_attestation.candidate.evidence_digest,
      )
      expect(primary.candidate.content_digest).toBe(
        stage.measurement_receipt.candidate_evidence_digest,
      )
      expect(primary.candidate.content_digest).toBe(
        stage.evidence.candidate.verifier_evidence_digest,
      )

      const runnerObservations = inventories.observations.filter(
        (item) => item.operation === "runner" && item.stage === "same_batch",
      )
      expect(runner.runnerAttemptIds).toHaveLength(8)
      expect(new Set(runner.runnerAttemptIds).size).toBe(8)
      expect(runnerObservations).toHaveLength(8)
      // The measurement receipt has counts, not process IDs. Join this single-attempt fixture
      // through the authenticated observation tuple and the reopened arm bundles instead.
      const expectedUnits = [
        ...exploreCaseIds.map((caseId) => ({ variant: "baseline", case_id: caseId })),
        ...exploreCaseIds.map((caseId) => ({ variant: "candidate", case_id: caseId })),
      ]
      for (const [index, unit] of expectedUnits.entries()) {
        const observation = runnerObservations.find(
          (item) => item.receipt.attempt_id === runner.runnerAttemptIds[index],
        )
        expect(observation).toMatchObject(unit)
        expect(observation).not.toHaveProperty("repeat_index")
      }
      const transport = runnerObservations.find(
        (item) => item.receipt.attempt_id === runner.runnerAttemptIds[4],
      )
      expect(transport?.unknown_cost).toMatchObject({ kind: "transport_error" })

      const baseline = new Map(
        primary.baseline.outcomes.map((outcome) => [outcome.case_id, outcome]),
      )
      const candidate = new Map(
        primary.candidate.outcomes.map((outcome) => [outcome.case_id, outcome]),
      )
      expect(
        primary.baseline.outcomes.every(
          (outcome) =>
            outcome.run_id === stored.cycle.run_id &&
            outcome.variant_id === "baseline" &&
            outcome.split === "same_batch",
        ),
      ).toBe(true)
      expect(
        primary.candidate.outcomes.every(
          (outcome) =>
            outcome.run_id === stored.cycle.run_id &&
            outcome.variant_id === "candidate" &&
            outcome.split === "same_batch",
        ),
      ).toBe(true)
      expect(baseline.get("synthetic-arithmetic-003")?.outcome).toMatchObject({
        kind: "unknown",
        reason: "agent_answer",
        detail: "no_answer",
      })
      expect(candidate.get("synthetic-arithmetic-002")?.outcome).toMatchObject({
        kind: "unknown",
        reason: "agent_transport",
      })
      for (const caseId of exploreCaseIds.filter((caseId) => caseId !== "synthetic-arithmetic-003"))
        expect(baseline.get(caseId)?.outcome).toEqual({ kind: "binary", value: true })
      for (const caseId of exploreCaseIds.filter((caseId) => caseId !== "synthetic-arithmetic-002"))
        expect(candidate.get(caseId)?.outcome).toEqual({ kind: "binary", value: true })

      const receipt = stage.measurement_receipt
      expect(receipt.observations).toEqual({ tasks: 4, runs_per_task: 1, paired: 3, missing: 1 })
      expect(receipt.accounting).toEqual({
        unique_cases: 4,
        planned_primary_pairs: 4,
        primary_complete_pairs: 3,
        all_complete_pairs: 3,
        variant_attempts: 8,
        missing_units: {
          total: 1,
          baseline: 0,
          candidate: 1,
          by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
        },
        endpoint_failures: {
          total: 1,
          baseline: 1,
          candidate: 0,
          by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
        },
      })
      expect(receipt.missingness_sensitivity).toMatchObject({
        planned_cases: 4,
        complete_cases: 3,
        missingness: {
          baseline_missing: 0,
          candidate_missing: 1,
          baseline_missing_rate: 0,
          candidate_missing_rate: 0.25,
          arm_missing_rate_difference: 0.25,
          absolute_arm_missing_rate_difference: 0.25,
        },
        confirmation_eligible: false,
        reasons: expect.arrayContaining(["arm_missing_rate_difference_exceeds_limit"]),
      })
      expect(storedPlan.measurement_policy.completeness.maximum_case_drop_rate).toBe(0.2)
      const view = await localRunView(project.root, stored, "report", { integrityKey: key })
      expect(view.accounting).toMatchObject({ paired: 3, missing: 1 })
      expect(view.markdown).toContain(
        "arm missing-rate difference 0.25; confirmation eligible false",
      )
      expect(view.markdown).toContain("arm_missing_rate_difference_exceeds_limit")
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * The verifier runs private material, so a reason it does not document may carry it. Nothing
   * of that text may reach any file the run stores -- not the raw string, not a sanitised copy
   * -- only the fixed token that says an undocumented reason was replaced.
   */
  it(
    "stores only the fixed token for an undocumented verifier reason",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({
        transportAttempts: [],
        verifierOutcome: () => ({ kind: "unknown", reason: "Private Verifier Canary: 42 != 41" }),
      })
      scripted.executor = runner.executor

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "private-reason-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([true]),
      })

      const stored = await readTree(join(project.root, ".goppi"))
      const everything = [...stored.values()].join("\n")
      expect(/private.?verifier.?canary/iu.test(everything)).toBe(false)
      expect(everything.includes("42 != 41")).toBe(false)
      expect(everything.includes("42_41")).toBe(false)
      expect(everything.includes('"detail":"unrecognized_verifier_reason"')).toBe(true)
      const evaluated = result.cycle.stage_artifacts.filter(
        (artifact) => artifact.status === "evaluated",
      )
      expect(evaluated.length).toBeGreaterThan(0)
      for (const artifact of evaluated) {
        if (artifact.status !== "evaluated") continue
        const accounting = artifact.measurement_receipt.accounting
        expect(accounting.missing_units.by_reason.verifier_infra).toBe(
          accounting.missing_units.total,
        )
        expect(accounting.endpoint_failures.total).toBe(0)
        // No refusal anywhere, so the sealed count carries no `agent_answer` key at all.
        expect("agent_answer" in accounting.endpoint_failures.by_reason).toBe(false)
      }
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(loadLocalRunResult(project.root, "private-reason-run", key)).resolves.toEqual(
        result,
      )
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "seals a refused answer and a silent run as agent_answer and loads the result back",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({
        transportAttempts: [],
        silentAttempts: [2],
        verifierOutcome: (attempt) =>
          attempt === 1 ? { kind: "indeterminate", reason: "answer_path_not_allowed" } : undefined,
      })
      scripted.executor = runner.executor

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "answer-attribution-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([true]),
      })

      const stored = [...(await readTree(join(project.root, ".goppi"))).values()].join("\n")
      // Stored evidence is canonical JSON, so the keys are sorted.
      expect(
        stored.includes(
          '{"detail":"answer_path_not_allowed","kind":"indeterminate","reason":"agent_answer"}',
        ),
      ).toBe(true)
      expect(
        stored.includes('{"detail":"no_answer","kind":"unknown","reason":"agent_answer"}'),
      ).toBe(true)
      const endpoint = result.cycle.stage_artifacts.flatMap((artifact) =>
        artifact.status === "evaluated" ? [artifact.measurement_receipt.accounting] : [],
      )
      const refusals = endpoint.reduce(
        (total, accounting) => total + (accounting.endpoint_failures.by_reason.agent_answer ?? 0),
        0,
      )
      expect(refusals).toBeGreaterThanOrEqual(2)
      for (const accounting of endpoint) {
        expect(accounting.missing_units.by_reason.verifier_infra).toBe(0)
      }
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(
        loadLocalRunResult(project.root, "answer-attribution-run", key),
      ).resolves.toEqual(result)
      const view = await localRunView(project.root, result, "report", { integrityKey: key })
      expect(view.classification).toBeDefined()
    },
    CYCLE_TIMEOUT_MS,
  )

  /**
   * One agent behaviour, answering too much, gets one attribution wherever goppi
   * notices it -- text over the runner's answer limit, or an answer that makes the verifier
   * request too large once escaped. Both seal as `agent_answer` / `answer_byte_limit`, and the
   * answer itself is stored nowhere.
   */
  it(
    "seals oversized answers from the runner and from the verifier request as answer_byte_limit",
    async () => {
      const project = await piProject()
      const runner = scriptedRunner({
        transportAttempts: [],
        answerText: (attempt) =>
          attempt === 1
            ? "x".repeat(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES + 1)
            : attempt === 2
              ? '"'.repeat(600_000)
              : undefined,
      })
      scripted.executor = runner.executor

      const result = await runLocalDockerCycle({
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "answer-size-run",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
        transportWait: ports([true]),
      })

      const stored = [...(await readTree(join(project.root, ".goppi"))).values()].join("\n")
      expect(
        stored.includes('{"detail":"answer_byte_limit","kind":"unknown","reason":"agent_answer"}'),
      ).toBe(true)
      expect(stored.includes("x".repeat(64))).toBe(false)
      expect(stored.includes('\\"'.repeat(64))).toBe(false)
      const endpoint = result.cycle.stage_artifacts.flatMap((artifact) =>
        artifact.status === "evaluated" ? [artifact.measurement_receipt.accounting] : [],
      )
      const oversized = endpoint.reduce(
        (total, accounting) => total + (accounting.endpoint_failures.by_reason.agent_answer ?? 0),
        0,
      )
      expect(oversized).toBeGreaterThanOrEqual(2)
      for (const accounting of endpoint) {
        expect(accounting.missing_units.total).toBe(0)
      }
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(loadLocalRunResult(project.root, "answer-size-run", key)).resolves.toEqual(
        result,
      )
    },
    CYCLE_TIMEOUT_MS,
  )
})

async function persistDockerAttemptJournal(
  root: string,
  runId: string,
  attemptId: string,
): Promise<void> {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const observations = await loadLocalObservations(root, runId, key)
  const observed = observations.find((item) => item.receipt.attempt_id === attemptId)
  if (observed === undefined || observed.receipt.schema !== "goppi.docker_process_receipt.v1")
    throw new Error("fixture requires a stored Docker runner observation")
  const store = await createDockerAttemptStore(root)
  const reserved = await store.reserve({
    attempt_id: attemptId,
    request_digest: observed.receipt.request_digest,
    image_repo_digest: observed.receipt.image_repo_digest,
    image_id: observed.receipt.image_id,
    platform: observed.receipt.platform,
    architecture: observed.receipt.architecture,
    container_name: dockerContainerName(store.projectScopeId, attemptId),
    project_scope_id: store.projectScopeId,
  })
  expect(reserved.kind).toBe("reserved")
  await store.persistReceipt(attemptId, observed.receipt)
  await expect(store.inspect(attemptId)).resolves.toMatchObject({
    receipt: { attempt_id: attemptId },
  })
}

/**
 * The first controller crashed after taking and releasing the alias's claim; the refused resume took
 * the next generation and released it. These two refusals come after the claim, because the
 * runner-attempt audit needs the prepared stages, so the claim history is the one change they make.
 */
const REFUSED_AFTER_CLAIM = [
  "00000000-claimed.json",
  "00000000-released.json",
  "00000001-claimed.json",
  "00000001-released.json",
]

/** Every stored record of the project except its run aliases' execution claims. */
async function readRecordsWithoutClaims(root: string): Promise<Map<string, string>> {
  const claims = join(root, ".goppi", "run-claims")
  return new Map(
    [...(await readTree(join(root, ".goppi")))].filter(([path]) => !path.startsWith(claims)),
  )
}

async function readTree(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) for (const [name, text] of await readTree(path)) found.set(name, text)
    else if (entry.isFile()) found.set(path, await readFile(path, "utf8"))
  }
  return found
}

async function piProject(
  options: Omit<Parameters<typeof prepareDockerPiCycle>[1] & object, "runner"> &
    Readonly<{
      /** `null` leaves the model undeclared, as a plan of Goppi 0.0.5 or earlier did. */
      declaredModel?: null
    }> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-transport-cycle-"))
  roots.add(root)
  const { declaredModel, ...rest } = options
  return prepareDockerPiCycle(root, {
    ...rest,
    runner: {
      declared_model:
        declaredModel === null ? undefined : exampleDeclaredModel({ prices: SCRIPTED_PRICES }),
    },
  })
}

/**
 * A Docker executor that plays Pi. Runner attempts are numbered from 1 in the order they run;
 * the listed ones die at transport level before any assistant message completes, and
 * `crashAtAttempt` throws before that attempt starts, the way a host that lost power would
 * never return.
 */
function scriptedRunner(
  plan: Readonly<{
    transportAttempts: readonly number[]
    /** Runner attempts billed for one turn, then cut short by the provider connection. */
    outageAttempts?: readonly number[]
    crashAtAttempt?: number
    /** Every runner attempt settles with output that is not the Pi stream. */
    unreadable?: true
    receiptOffsetSeconds?: number
    /** Runner attempts that settle cleanly with no text in the final message. */
    silentAttempts?: readonly number[]
    /** The final text of the numbered runner attempt; `undefined` keeps the settled answer. */
    answerText?: (attempt: number) => string | undefined
    /** What every runner attempt writes on standard error. */
    stderrText?: string
    /** Replaces the verifier's `true` for the numbered verifier attempt; `undefined` keeps it. */
    verifierOutcome?: (attempt: number) => unknown
    /**
     * Runner attempts whose final message carries the block of zeros that Pi writes without usage,
     * and another model name than the requested one.
     */
    unreportedAttempts?: readonly number[]
  }>,
) {
  const runnerAttemptIds: string[] = []
  let verifierAttempts = 0
  const executor: LocalDockerExecutor = {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      if (request.operation === "verifier") {
        verifierAttempts += 1
        const outcome = plan.verifierOutcome?.(verifierAttempts)
        const stdout =
          outcome === undefined
            ? verifierResponse(request)
            : JSON.stringify({ ...JSON.parse(verifierResponse(request)), outcome })
        return completed(request, validated.requestDigest, stdout, plan)
      }
      const attempt = runnerAttemptIds.length + 1
      if (attempt === plan.crashAtAttempt) throw new Error("host crashed")
      runnerAttemptIds.push(request.attempt_id)
      const text = plan.answerText?.(attempt)
      const stdout =
        plan.unreadable === true
          ? "not a Pi stream\n"
          : plan.transportAttempts.includes(attempt)
            ? transportErrorStdout()
            : plan.outageAttempts?.includes(attempt) === true
              ? providerOutageStdout()
              : plan.unreportedAttempts?.includes(attempt) === true
                ? stream({
                    ...withoutUsage(assistant("stop", 0, "an answer without usage")),
                    responseModel: "served-model-a",
                  })
                : plan.silentAttempts?.includes(attempt) === true
                  ? stream(assistant("stop", 0.01, ""))
                  : text === undefined
                    ? settledStdout()
                    : stream(assistant("stop", 0.01, text))
      options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      return completed(request, validated.requestDigest, stdout, plan)
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
  return { executor, runnerAttemptIds }
}

function completed(
  request: DockerProcessRequest,
  requestDigest: string,
  stdout: string,
  plan: Readonly<{ receiptOffsetSeconds?: number; stderrText?: string }>,
): Awaited<ReturnType<LocalDockerExecutor["execute"]>> {
  const at = (seconds: number) =>
    new Date(
      Date.UTC(2026, 8, 16) + ((plan.receiptOffsetSeconds ?? 0) + seconds) * 1_000,
    ).toISOString()
  return {
    kind: "observed",
    process: { kind: "completed", exitCode: 0 },
    output: capturedOutput(stdout, request.operation === "runner" ? (plan.stderrText ?? "") : ""),
    cleanup: "removed",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: requestDigest,
      image_repo_digest: request.image_repo_digest,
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
      observed_started_at: at(0),
      observed_finished_at: at(1),
      duration_ms: 1_000,
    }),
  }
}

function verifierResponse(request: DockerProcessRequest): string {
  const protocol = JSON.parse(request.stdin.content)
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: protocol.expected.case_id,
    run_id: protocol.expected.run_id,
    variant_id: protocol.expected.variant_id,
    config_hash: protocol.expected.config_hash,
    trace_digest: protocol.expected.trace_digest,
    verifier: protocol.expected.verifier,
    verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
    outcome: { kind: "binary", value: true },
  })
}

function assistant(stopReason: "stop" | "error" | "toolUse", costTotal: number, text: string) {
  return {
    role: "assistant",
    content: text.length === 0 ? [] : [{ type: "text", text }],
    api: "openai-completions",
    provider: "example-provider",
    model: "example-model-1",
    usage: {
      input: stopReason === "error" ? 0 : 11,
      output: stopReason === "error" ? 0 : 7,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: stopReason === "error" ? 0 : 18,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
    },
    stopReason,
    ...(stopReason === "error" ? { errorMessage: "Connection error." } : {}),
    timestamp: 0,
  }
}

function withoutUsage(message: ReturnType<typeof assistant>) {
  return { ...message, usage: { ...message.usage, input: 0, output: 0, totalTokens: 0 } }
}

function stream(message: unknown): string {
  return streamOf([message])
}

function streamOf(messages: readonly unknown[]): string {
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...messages.flatMap((message) => [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message },
      { type: "turn_end", message, toolResults: [] },
    ]),
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function settledStdout(): string {
  return stream(assistant("stop", 0.01, "a settled answer"))
}

/** One assistant message, ended by the provider error, nothing completed. */
function transportErrorStdout(): string {
  return stream(assistant("error", 0, ""))
}

/**
 * A turn completes and is billed, then the provider connection goes away and Pi closes the
 * attempt on an error. The container still exits 0, so nothing outside the stream says what
 * happened.
 */
function providerOutageStdout(): string {
  // The first turn asks for a tool, which is what lets a second turn exist at all, and is
  // billed. The provider then goes away and Pi closes the attempt on the error.
  return streamOf([
    { ...assistant("toolUse", 0.01, "working on it"), responseModel: "served-model-a" },
    assistant("error", 0, ""),
  ])
}

/** Probes answer in order; anything past the end is unreachable. The clock moves only on sleep. */
function ports(answers: readonly boolean[]): TransportWaitPorts {
  let index = 0
  let clock = Date.UTC(2026, 8, 16, 12)
  return {
    probe: async () => answers[index++] ?? false,
    sleep: async (seconds) => {
      clock += seconds * 1_000
    },
    now: () => new Date(clock),
  }
}
