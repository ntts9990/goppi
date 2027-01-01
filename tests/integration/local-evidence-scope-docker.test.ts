import { rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import { runLocalDockerCycle } from "../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { loadLocalObservations } from "../../src/application/live-execution/observation-store.js"
import { loadAuthenticatedLocalRunView } from "../../src/application/live-execution/run-view.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import { isolatedCycleProject } from "../application/live-execution/isolated-cycle-fixture.js"
import { recordStartHolds } from "./docker-start-holds.js"

const describeDocker =
  Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1" ? describe : describe.skip
const roots = new Set<string>()

afterAll(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
})

describeDocker("local evidence scope over real Docker receipts", () => {
  recordStartHolds()
  it("checks one isolated stage and refuses a subsequently missing scorer observation", async () => {
    const project = await isolatedCycleProject({
      caseCount: 2,
      repeats: 1,
      holdoutExposure: true,
      realDockerRunner: true,
    })
    roots.add(project.root)
    const alias = "real-docker-scope"
    const result = await runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: alias,
      dockerExecutable: "docker",
      resolveCredential: async () => ({}),
    })
    expect(result.cycle.stage_artifacts[0]?.stage).toBe("same_batch")

    const { view } = await loadAuthenticatedLocalRunView(project.root, alias, "gate")
    expect(view.schema).toBe("goppi.local_run_view.v6")
    expect(view.evidence_scope.result_authentication).toBe("checked")
    expect(view.evidence_scope.stages.find((stage) => stage.stage === "same_batch")).toMatchObject({
      source_binding: "checked",
      evidence_kind: "isolated_json_comparison",
      coverage: { status: "measured", planned: 2, checked: 2 },
      scorer_attempt_separation: "distinct_docker_attempts_observed",
    })

    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const observations = await loadLocalObservations(project.root, result.reservation.run_id, key)
    const scorer = observations.find((observation) => observation.operation === "verifier")
    if (scorer === undefined) throw new Error("real Docker scorer observation missing")
    await rm(
      join(
        project.root,
        ".goppi/runs",
        result.reservation.run_id.slice("sha256:".length),
        "docker-observations",
        `${scorer.receipt.attempt_id}.json`,
      ),
    )
    await expect(loadAuthenticatedLocalRunView(project.root, alias, "gate")).rejects.toThrow(
      "LOCAL_EVIDENCE_SOURCE_INVALID",
    )
    const execute = createLocalDockerCommandPort({
      resolveCredential: () => {
        throw new Error("stored gate must not resolve credentials")
      },
    })
    const refused = await execute({
      schema: "goppi.command_request.v1",
      command: "gate",
      args: ["--run", alias],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: project.root,
        env: {},
        node_version: "24.20.0",
        platform: process.platform,
      },
    })
    expect(refused).toMatchObject({
      status: "refused",
      data: { failure_code: "LOCAL_EVIDENCE_SOURCE_INVALID" },
    })
    expect((refused.data as { remediation: string }).remediation).toContain("Preserve the original")
    const shown = await executeReadQuery(project.root, { action: "get_run", run_alias: alias })
    expect(shown.data).toMatchObject({ storage_state: "invalid" })
  }, 120_000)

  it("starts the two containers of each case in the sealed order", async () => {
    // Given a plan that seals which arm starts each case
    const project = await isolatedCycleProject({
      caseCount: 2,
      repeats: 1,
      armSchedule: true,
      realDockerRunner: true,
    })
    roots.add(project.root)
    const alias = "real-docker-arm-order"
    // When
    const result = await runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: alias,
      dockerExecutable: "docker",
      resolveCredential: async () => ({}),
    })
    // Then the start times that Docker reported give the sealed order for every pair
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const sessions = (
      await loadLocalObservations(project.root, result.reservation.run_id, key)
    ).filter((observation) => observation.operation === "runner")
    expect(sessions.length).toBeGreaterThanOrEqual(4)
    const { view } = await loadAuthenticatedLocalRunView(project.root, alias, "gate")
    expect(view.arm_order).toMatchObject({
      planned: "sealed_first_arm_per_case",
      observed: {
        pairs_in_planned_order: sessions.length / 2,
        pairs_in_other_order: 0,
        pairs_without_two_start_times: 0,
      },
    })
  }, 120_000)
})
