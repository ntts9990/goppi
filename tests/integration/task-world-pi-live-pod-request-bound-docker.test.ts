import { rm } from "node:fs/promises"

import { afterEach, describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { taskWorldPiLiveAttemptOutcome } from "../../src/runtime/docker-pi-live-journal.js"
import {
  executeTaskWorldPiLivePod,
  type TaskWorldPiLivePodContext,
} from "../../src/runtime/docker-pi-live-pod-owner.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import { SYNTHETIC_KEY } from "../runtime/task-world-pi-live-harness.js"
import {
  attemptResources,
  createLivePodFixture,
  DOCKER,
  type LivePodFixture,
  removeAttemptResources,
} from "./task-world-pi-live-pod-fixture.js"

// Opt-in: the v6 live pod owner with the request's own (production) gateway and relay programs, as
// `task run` wires it. The binding check refuses right after the gateway starts, so no candidate
// exists, nothing sends the gateway a request and the relay is never asked to dial; the held key is
// synthetic. Every record that binds a program digest is written before that refusal.
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const fixtures = new Set<LivePodFixture>()

afterEach(async () => {
  for (const fixture of fixtures) {
    await removeAttemptResources(fixture.attemptId)
    await rm(fixture.root, { recursive: true, force: true })
  }
  fixtures.clear()
})

/** The owner's production context: no test programs, so it runs the request-bound ones. */
function productionContext(fixture: LivePodFixture): TaskWorldPiLivePodContext {
  let store: ReturnType<typeof createDockerAttemptStore> | undefined
  return {
    getStore: () => {
      store ??= createDockerAttemptStore(fixture.projectRoot)
      return store
    },
    executable: DOCKER,
    roots: { projectRoot: fixture.projectRoot, workspaceRoot: fixture.workspaceRoot },
  }
}

describe.skipIf(!enabled)("v6 live Pi pod on Docker (request-bound programs)", () => {
  it("journals the request's own relay and gateway by their sealed digests", async () => {
    // No upstream: the production relay dials only the declared endpoint, and this run never reaches a request.
    const fixture = await createLivePodFixture({ upstreamPort: 0 })
    fixtures.add(fixture)
    const result = await executeTaskWorldPiLivePod(productionContext(fixture), fixture.request, {
      confirmBinding: () => false,
      privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: SYNTHETIC_KEY }),
    })
    expect(result, canonicalJson(result)).toEqual({
      kind: "unavailable",
      code: "INPUT_BINDING_MISMATCH",
      retryable: false,
    })
    const store = await createDockerAttemptStore(fixture.projectRoot)
    const snapshot = await store.inspectTaskWorldPiLive(fixture.attemptId)
    if (snapshot === null) throw new Error("journal missing")
    const { journal } = snapshot
    expect(journal.relayCreated).toMatchObject({
      program_source: "request_bound",
      source_digest: fixture.request.relay.source_digest,
    })
    expect(journal.relayStarted).not.toBeNull()
    expect(journal.gatewayChecked).toMatchObject({
      program_source: "request_bound",
      source_digest: fixture.request.gateway.source_digest,
    })
    expect(journal.gatewayStartIntent).not.toBeNull()
    expect(journal.precreate).toMatchObject({
      status: "binding_unconfirmed",
      binding_check: "caller_rejected",
    })
    expect(journal.candidate).toBeNull()
    expect(snapshot.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(snapshot.cleanup).toBe("removed")
    expect(taskWorldPiLiveAttemptOutcome(journal)).toMatchObject({
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      programs: { gateway: "request_bound", relay: "request_bound" },
    })
    expect(await attemptResources(fixture.attemptId)).toEqual([])
  }, 600_000)
})
