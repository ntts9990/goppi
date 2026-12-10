import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  sealScorerSettlement,
  verifyScorerSettlement,
} from "../../src/application/live-execution/scorer-settlement.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { PREPARED_CASE_TEST_KEY } from "../application/live-execution/evaluation-checkpoint-fixtures.js"
import { scorerSettlementFixture } from "../application/live-execution/scorer-settlement-fixture.js"
import { NODE_24_IMAGE } from "../verifier/compare-verifier-fixture.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const describeDocker =
  Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1" ? describe : describe.skip
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeDocker(
  "isolated JSON scorer settlement with actual Docker receipt",
  { timeout: 120_000 },
  () => {
    it("accepts the fixed scorer's pass and binds the exact decoded stdout", async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-scorer-receipt-"))
      roots.add(root)
      const input = scorerSettlementFixture({}, NODE_24_IMAGE)
      const request = {
        ...input.scorer_request,
        limits: {
          ...input.scorer_request.limits,
          workload_timeout_ms: 60_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
        },
      }
      const execution = await createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable: "docker",
      }).execute(request)
      if (execution.kind !== "observed" || execution.process.kind !== "completed") {
        throw new Error(`scorer execution unavailable: ${execution.kind}`)
      }
      expect(execution.process.exitCode).toBe(0)
      expect(execution.receipt.container_id).not.toBeNull()
      const settlement = sealScorerSettlement(
        {
          ...input,
          scorer_request: request,
          scorer_receipt: execution.receipt,
          response: execution.output.stdout,
        },
        PREPARED_CASE_TEST_KEY,
      )
      expect(settlement.parsed_result).toMatchObject({
        classification: "success",
        verdict: "pass",
        outcome: { outcome: { kind: "binary", value: true } },
      })
      expect(
        verifyScorerSettlement(
          settlement,
          { ...input, scorer_request: request, scorer_receipt: execution.receipt },
          PREPARED_CASE_TEST_KEY,
        ),
      ).toEqual(settlement)
    })
  },
)
