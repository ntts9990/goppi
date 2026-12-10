import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { calculateRunId, parseCycleRequest } from "../../src/application/cycle/boundaries.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { createFixture } from "./cycle-fixtures.js"

const EXECUTION_A = `sha256:${"a".repeat(64)}`
const EXECUTION_B = `sha256:${"b".repeat(64)}`

describe("manual cycle execution identity", () => {
  it("preserves the shipped v1 run digest and excludes execution metadata", async () => {
    const fixture = createFixture(join(tmpdir(), "goppi-cycle-identity-readonly"))
    const approved = await fixture.ports.loadApproved()
    const context = fixture.ports.context
    expect(
      calculateRunId({
        request: parseCycleRequest(fixture.input),
        approval: approved.receipt,
        projectConfigDigest: context.projectConfigDigest,
        gatePolicy: context.gatePolicy,
        measurementPolicy: context.measurementPolicy,
      }),
    ).toBe("sha256:a3c6bf84602fe4a35bd9cde4c00f9164d0c138c24a1afdc4e767b41f64d0e672")
    expect(() =>
      parseCycleRequest({ ...fixture.input, execution_identity_digest: EXECUTION_A }),
    ).toThrow()
  })

  it("requires a valid execution digest in v2", () => {
    const fixture = createFixture(join(tmpdir(), "goppi-cycle-identity-readonly"))
    const request = { ...fixture.input, schema: "goppi.manual_cycle_request.v2" }
    expect(() => parseCycleRequest(request)).toThrow()
    expect(() => parseCycleRequest({ ...request, execution_identity_digest: "unsealed" })).toThrow()
    expect(parseCycleRequest({ ...request, execution_identity_digest: EXECUTION_A }).schema).toBe(
      "goppi.manual_cycle_request.v2",
    )
  })

  it("reuses only the same execution and rejects a stale resume identifier", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-execution-"))
    try {
      const fixture = createFixture(root)
      const executeStage = vi.fn(fixture.ports.executeStage)
      const ports = { ...fixture.ports, executeStage }
      const request = {
        ...fixture.input,
        schema: "goppi.manual_cycle_request.v2",
        execution_identity_digest: EXECUTION_A,
      }
      const first = await runManualCycle(request, ports)
      const calls = executeStage.mock.calls.length
      const repeated = await runManualCycle({ ...request, resume_run_id: first.run_id }, ports)
      expect(repeated).toEqual(first)
      expect(executeStage).toHaveBeenCalledTimes(calls)
      await expect(
        runManualCycle(
          { ...request, execution_identity_digest: EXECUTION_B, resume_run_id: first.run_id },
          ports,
        ),
      ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
      expect(executeStage).toHaveBeenCalledTimes(calls)
      const fresh = await runManualCycle(
        { ...request, execution_identity_digest: EXECUTION_B },
        ports,
      )
      expect(fresh.run_id).not.toBe(first.run_id)
      expect(executeStage).toHaveBeenCalledTimes(calls * 2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
