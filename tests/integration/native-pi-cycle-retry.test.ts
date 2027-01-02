import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import type { IncomingHttpHeaders } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { runLocalNativeCycle } from "../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { loadLocalObservations } from "../../src/application/live-execution/observation-store.js"
import {
  loadLocalRunReservation,
  loadLocalRunResult,
  localRunResultExists,
} from "../../src/application/live-execution/run-store.js"
import { localRunView } from "../../src/application/live-execution/run-view.js"
import { openNativeAttemptReader } from "../../src/runtime/native-store.js"
import { preparePairedTrajectoryCycleFixture } from "../application/live-execution/paired-trajectory-fixture.js"
import { respondToPiLoopbackRequest } from "../e2e/pi-loopback-response.mjs"
import {
  installLoopbackExtension,
  loopbackFaultPlan,
  startLoopbackProvider,
} from "../support/pi-loopback.js"

type FaultMode = "rate_limit" | "failure" | "drop_before_headers" | "drop_after_partial" | "success"
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("Pi 1.8.0 transport faults through one native application attempt", () => {
  it.each(["rate_limit", "failure", "drop_before_headers", "drop_after_partial"] as const)(
    "keeps %s on its original attempt when the run resumes",
    async (mode) => {
      const root = await mkdtemp(join(tmpdir(), `goppi-p2-${mode}-`))
      roots.add(root)
      const loopback = await startFaultServer(mode)
      try {
        const fixture = await preparePairedTrajectoryCycleFixture(root, {
          prepareHarness: () => installLoopbackExtension(root, loopback.baseUrl),
        })
        const plan = await loopbackFaultPlan(root, fixture.plan)
        const runAlias = `p2-${mode.replaceAll("_", "-")}`
        await expect(
          runLocalNativeCycle({
            forSelfImprovementGate: true,
            projectRoot: root,
            plan,
            runAlias,
            resolveCredential: fixture.resolveCredential,
            transportWait: { probe: async () => true },
            beforeStagePublication: () => {
              throw new Error("P2_AFTER_OBSERVATION_BEFORE_STAGE_PUBLICATION")
            },
          }),
        ).rejects.toThrow("P2_AFTER_OBSERVATION_BEFORE_STAGE_PUBLICATION")

        expect(loopback.requests).toHaveLength(1)
        const request = loopback.requests[0]
        if (request === undefined) throw new Error("missing loopback request")
        const attemptId = oneHeader(request.headers, "x-goppi-attempt-id")
        const processId = Number(oneHeader(request.headers, "x-goppi-process-id"))
        expect(attemptId).toMatch(/^[a-f0-9]{64}$/u)
        expect(Number.isSafeInteger(processId) && processId > 0).toBe(true)
        expect(request.path).toContain("/v1/")
        const key = await loadLocalIntegrityKey(root, { create: false })
        const reservation = await loadLocalRunReservation(root, runAlias)
        expect(await localRunResultExists(root, reservation.run_id)).toBe(false)
        const observations = await loadLocalObservations(root, reservation.run_id, key, "native")
        const runner = observations.filter((item) => item.operation === "runner")
        expect(runner).toHaveLength(1)
        expect(runner[0]).toMatchObject({
          receipt: {
            attempt_id: attemptId,
            observed_pid: processId,
            termination_reason: "completed",
            exit_code: 0,
          },
          unknown_cost: {
            kind: "transport_error",
            completed_assistant_messages: 0,
            lower_bound: {
              input_tokens: 0,
              output_tokens: 0,
              total_tokens: 0,
              pi_reported_cost_usd: 0,
            },
          },
        })
        expect(runner[0]?.usage).toBeUndefined()
        const native = await (await openNativeAttemptReader(root)).inspect(attemptId)
        expect(native?.receipt).toEqual(runner[0]?.receipt)
        expect(native?.reservation.metadata.attempt_id).toBe(attemptId)
        expect(native?.cleanup).toBe("complete")
        expect(await readdir(join(root, ".goppi/native-attempts"))).toEqual([attemptId])

        const result = await runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          runAlias,
          resolveCredential: async () => {
            throw new Error("resume requested a new credential")
          },
          transportWait: { probe: async () => true },
        })
        expect(loopback.requests).toHaveLength(1)
        expect(await readdir(join(root, ".goppi/native-attempts"))).toEqual([attemptId])
        expect(result.cycle.status).toBe("stopped")
        expect(result.cycle.stage_artifacts[0]).toMatchObject({
          status: "closed",
          stop_receipt: {
            reason: "partial",
            limitations: [expect.stringContaining("1 consecutive attempts (agent_transport)")],
          },
        })
        expect(result.observations).toEqual(observations)
        expect(await localRunResultExists(root, reservation.run_id)).toBe(true)
        await expect(loadLocalRunResult(root, runAlias, key)).resolves.toEqual(result)
        const view = await localRunView(root, result, "report", { integrityKey: key })
        expect(view.accounting.cost).toMatchObject({
          status: "not_measured",
          usage_coverage: { runner_attempts: 1, runner_attempts_with_unknown_cost: 1 },
        })
      } finally {
        await loopback.close()
      }
    },
    90_000,
  )

  it("keeps a tool continuation's two HTTP requests inside one native attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-p2-tool-control-"))
    roots.add(root)
    const loopback = await startFaultServer("success")
    try {
      const fixture = await preparePairedTrajectoryCycleFixture(root, {
        prepareHarness: () => installLoopbackExtension(root, loopback.baseUrl),
      })
      const plan = await loopbackFaultPlan(root, fixture.plan)
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          runAlias: "p2-tool-control",
          resolveCredential: fixture.resolveCredential,
          onSettledAnswer: () => {
            throw new Error("P2_AFTER_ONE_SETTLED_ANSWER")
          },
        }),
      ).rejects.toThrow("P2_AFTER_ONE_SETTLED_ANSWER")
      expect(loopback.requests).toHaveLength(2)
      const first = loopback.requests[0]
      const second = loopback.requests[1]
      if (first === undefined || second === undefined) throw new Error("missing tool continuation")
      const attemptId = oneHeader(first.headers, "x-goppi-attempt-id")
      expect(oneHeader(second.headers, "x-goppi-attempt-id")).toBe(attemptId)
      expect(oneHeader(second.headers, "x-goppi-process-id")).toBe(
        oneHeader(first.headers, "x-goppi-process-id"),
      )
      const body = second.body as { messages?: Array<{ role?: string; tool_call_id?: string }> }
      expect(
        body.messages?.some(
          (message) => message.role === "tool" && message.tool_call_id === "trajectory-call-1",
        ),
      ).toBe(true)
      const key = await loadLocalIntegrityKey(root, { create: false })
      const reservation = await loadLocalRunReservation(root, "p2-tool-control")
      const observations = await loadLocalObservations(root, reservation.run_id, key, "native")
      expect(observations.filter((item) => item.operation === "runner")).toMatchObject([
        {
          receipt: { attempt_id: attemptId },
          // Both loopback usage chunks, as the real Pi 1.8.0 binary reported them.
          usage: { input_tokens: 56, output_tokens: 12, total_tokens: 68 },
        },
      ])
      expect(await readdir(join(root, ".goppi/native-attempts"))).toEqual([attemptId])
    } finally {
      await loopback.close()
    }
  }, 90_000)

  it("refuses a corrupted observation before credential access or another request", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-p2-corrupt-"))
    roots.add(root)
    const loopback = await startFaultServer("rate_limit")
    try {
      const fixture = await preparePairedTrajectoryCycleFixture(root, {
        prepareHarness: () => installLoopbackExtension(root, loopback.baseUrl),
      })
      const plan = await loopbackFaultPlan(root, fixture.plan)
      const runAlias = "p2-corrupt-observation"
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          runAlias,
          resolveCredential: fixture.resolveCredential,
          transportWait: { probe: async () => true },
          beforeStagePublication: () => {
            throw new Error("P2_AFTER_OBSERVATION_BEFORE_STAGE_PUBLICATION")
          },
        }),
      ).rejects.toThrow("P2_AFTER_OBSERVATION_BEFORE_STAGE_PUBLICATION")
      expect(loopback.requests).toHaveLength(1)
      const request = loopback.requests[0]
      if (request === undefined) throw new Error("missing original request")
      const attemptId = oneHeader(request.headers, "x-goppi-attempt-id")
      const reservation = await loadLocalRunReservation(root, runAlias)
      const path = join(
        root,
        ".goppi/runs",
        reservation.run_id.slice(7),
        "native-observations",
        `${attemptId}.json`,
      )
      const original = await readFile(path, "utf8")
      const envelope = JSON.parse(original) as { observation: { case_id: string } }
      const corrupted = `${JSON.stringify({
        ...envelope,
        observation: { ...envelope.observation, case_id: "tampered-case" },
      })}\n`
      expect(corrupted).not.toBe(original)
      await writeFile(path, corrupted)
      let credentialCalls = 0
      await expect(
        runLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          runAlias,
          resolveCredential: async () => {
            credentialCalls += 1
            throw new Error("corrupt resume requested a credential")
          },
          transportWait: { probe: async () => true },
        }),
      ).rejects.toThrow("LOCAL_OBSERVATION_AUTHENTICATION_FAILED")
      expect(credentialCalls).toBe(0)
      expect(loopback.requests).toHaveLength(1)
      expect(await readdir(join(root, ".goppi/native-attempts"))).toEqual([attemptId])
    } finally {
      await loopback.close()
    }
  }, 90_000)
})

function oneHeader(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name]
  if (typeof value !== "string") throw new Error(`missing ${name}`)
  return value
}

function startFaultServer(mode: FaultMode) {
  return startLoopbackProvider((received) =>
    respondToPiLoopbackRequest({
      mode,
      ...received,
      cancel: () => {
        throw new Error("unexpected cancellation fixture")
      },
    }),
  )
}
