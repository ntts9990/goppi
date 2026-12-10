import { createHash } from "node:crypto"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, vi } from "vitest"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { createFixture, stoppedStage } from "./cycle-fixtures.js"

it("preserves the sealed cycle bytes and stage identity across pause and resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-cycle-characterization-"))
  const fixture = createFixture(root)
  const paused = await runManualCycle(
    { ...fixture.input, pause_after_stage: "same_batch" },
    fixture.ports,
  )
  const resumed = await runManualCycle(
    { ...fixture.input, resume_run_id: paused.run_id },
    fixture.ports,
  )
  const replayed = await runManualCycle(fixture.input, fixture.ports)

  expect(paused).toMatchObject({
    schema: "goppi.manual_cycle_result.v1",
    status: "paused",
    classification: "screened",
    next_stage: "held_in",
    content_digest: "sha256:56f6f1ca5fb69918d58f85b6dcb8e6615b862878b784d61eac731a9de4be9ac5",
  })
  expect(resumed).toMatchObject({
    schema: "goppi.manual_cycle_result.v1",
    status: "stopped",
    classification: "indeterminate",
    lifecycle_state: "screened",
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
    content_digest: "sha256:1ab123307275a88cd4ec430eac618ffce6043361bfd9472d511873deaf5ff3c9",
  })
  expect(resumed.run_id).toBe(
    "sha256:a3c6bf84602fe4a35bd9cde4c00f9164d0c138c24a1afdc4e767b41f64d0e672",
  )
  expect(
    resumed.stage_artifacts.map((artifact) => [artifact.stage, artifact.content_digest]),
  ).toEqual([
    ["same_batch", "sha256:5e3d02b9856c5ecf7d329291d6506e66101089339d8421895afa17b18f019f68"],
    ["held_in", "sha256:97366e38eac5bc8e30b066e383edaef5feb0170af2b69fead8e6d4980a61dd14"],
    ["held_out", "sha256:263da3740d26bee18ab83bbe3732c27bf3e0ac0dd5308ff3c9c76a4ed8304b52"],
  ])
  const bytes = canonicalJson(resumed)
  expect(Buffer.byteLength(bytes)).toBe(21423)
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "3e91be39430fd9ed6e4f07bce33cefadcac574a2b9c02af9c6cd5822e876cdaa",
  )
  expect(canonicalJson(replayed)).toBe(bytes)
})

it("preserves closed stop evidence without redispatch on replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-cycle-stop-characterization-"))
  const fixture = createFixture(root)
  const executeStage = vi.fn(async (request: Parameters<typeof stoppedStage>[0]) =>
    stoppedStage(request, "partial", []),
  )
  const ports = { ...fixture.ports, executeStage }

  const stopped = await runManualCycle(fixture.input, ports)
  const replayed = await runManualCycle({ ...fixture.input, resume_run_id: stopped.run_id }, ports)

  expect(executeStage).toHaveBeenCalledTimes(1)
  expect(stopped).toMatchObject({
    status: "stopped",
    classification: "indeterminate",
    lifecycle_state: "proposed",
    human_review: "required",
    merge_authorized: false,
    content_digest: "sha256:37f84c3e124b0625d9d23a06decc0317c46697663a43cc41855cbf55141f2887",
  })
  expect(stopped.stage_artifacts).toHaveLength(1)
  const artifact = stopped.stage_artifacts[0]
  expect(artifact?.status).toBe("closed")
  if (artifact?.status !== "closed") throw new TypeError("expected closed stage")
  expect(artifact.content_digest).toBe(
    "sha256:5eb91aee01270f4d1fcbc4660b0fdfedf3d973b07b5bd2bee6747ddc9fdd20b1",
  )
  expect(artifact.stop_receipt.content_digest).toBe(
    "sha256:5eb63773e065e840c1ab3d2a4ef02ff767bf5b938fdcc605b1c07d8da8799a27",
  )
  const bytes = canonicalJson(stopped)
  expect(Buffer.byteLength(bytes)).toBe(1438)
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "753aa9fb6f386aebb18f946c19e13120959acf192140d082810e9c861729fa9e",
  )
  expect(canonicalJson(replayed)).toBe(bytes)
})
