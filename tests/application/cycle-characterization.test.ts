import { createHash } from "node:crypto"

import { expect, it, vi } from "vitest"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { createFixture, stoppedStage } from "./cycle-fixtures.js"

it("preserves the sealed cycle bytes and stage identity across pause and resume", async () => {
  const root = await temporaryDirectory("goppi-cycle-characterization-")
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
    content_digest: "sha256:d97fe89412936e1f4e63e78be30c3eead98f06c40d1cb711271befbd0152e0d6",
  })
  expect(resumed).toMatchObject({
    schema: "goppi.manual_cycle_result.v1",
    status: "stopped",
    classification: "indeterminate",
    lifecycle_state: "screened",
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
    content_digest: "sha256:1a1211893f699464f7050f4aa5f648c6fde513fff3022be6293c94563b710553",
  })
  expect(resumed.run_id).toBe(
    "sha256:542f957184df998693c0389237d9ee8650265e9c655eabf8208b511a6b9db8ca",
  )
  expect(
    resumed.stage_artifacts.map((artifact) => [artifact.stage, artifact.content_digest]),
  ).toEqual([
    ["same_batch", "sha256:d7d6efdfa91886c0be3140fc65fa614d0ae87ee724ff7d113d27e7b2487869c5"],
    ["held_in", "sha256:152d899fc9fd481ea955bc52c80d2586c17a2092f457d0e4cb26807fd59c3661"],
    ["held_out", "sha256:45bba2a4e2671b8204b71d592003bc5ec83ea4eec4ad445b6eb2acab51dd8f41"],
  ])
  const bytes = canonicalJson(resumed)
  expect(Buffer.byteLength(bytes)).toBe(21787)
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "e4b02a76848678d853baab7beec5aef8bf92f5f5bf04120232c6645e8667593b",
  )
  expect(canonicalJson(replayed)).toBe(bytes)
})

it("preserves closed stop evidence without redispatch on replay", async () => {
  const root = await temporaryDirectory("goppi-cycle-stop-characterization-")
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
    content_digest: "sha256:d899d3080c48c4fc4db6c95ba6f71a171638e5ac7fcf3d69c4882c3763de162f",
  })
  expect(stopped.stage_artifacts).toHaveLength(1)
  const artifact = stopped.stage_artifacts[0]
  expect(artifact?.status).toBe("closed")
  if (artifact?.status !== "closed") throw new TypeError("expected closed stage")
  expect(artifact.content_digest).toBe(
    "sha256:253d04d6158e27378b1dd5c4c1d5d365d1c192abf34292b8d9dcec5c435257a1",
  )
  expect(artifact.stop_receipt.content_digest).toBe(
    "sha256:70c96291024df9b1a140bb748f6f30882c4876e1148024f5da0c9afd4040c306",
  )
  const bytes = canonicalJson(stopped)
  expect(Buffer.byteLength(bytes)).toBe(1438)
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "2f9f5cfe822d0a06283ff07cdac35687d25f229db17cac76b16cdd701f3f9bb0",
  )
  expect(canonicalJson(replayed)).toBe(bytes)
})
