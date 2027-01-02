import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, onTestFinished, vi } from "vitest"

import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

vi.mock("../../../src/application/live-execution/run-view.js", async (original) => {
  const actual =
    await original<typeof import("../../../src/application/live-execution/run-view.js")>()
  return {
    ...actual,
    loadAuthenticatedLocalRunView: async (
      ...args: Parameters<typeof actual.loadAuthenticatedLocalRunView>
    ) => {
      const loaded = await actual.loadAuthenticatedLocalRunView(...args)
      return {
        ...loaded,
        result: { ...loaded.result, backend: "docker" as const },
      }
    },
  }
})

it("rejects a v3 Docker comparison run in goppi gate with export_unsupported_backend and exit 3", async () => {
  const dir = await mkdtemp(join(tmpdir(), "v3-docker-gate-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const projectRoot = await mkdtemp(join(dir, "project-"))
  const fixture = await preparePairedTrajectoryCycleFixture(projectRoot, {
    comparison: true,
    exploreCases: 2,
    confirmCases: 1,
    repeats: 1,
  })
  const alias = "docker-v3-run"
  await runLocalNativeCycle({
    projectRoot,
    plan: fixture.plan,
    runAlias: alias,
    nativeExecutor: fixture.executor,
    resolveCredential: fixture.resolveCredential,
  })

  const execute = createLocalCommandPort({})
  const outcome = await execute({
    schema: "goppi.command_request.v1",
    command: "gate",
    args: ["--run", alias],
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: {
      cwd: projectRoot,
      env: {},
      node_version: process.versions.node,
      platform: process.platform,
    },
  })

  expect(outcome.status).toBe("success")
  expect(outcome.data).toMatchObject({
    schema: "goppi.local_run_view.v7",
    action: "gate",
    quality_exit_code: 3,
    gate: { conclusion: "rejected", reason: "export_unsupported_backend" },
    eosa_check: {
      status: "not_checked",
      cause: "export_unsupported_backend",
      executable: null,
      detail: "backend docker",
      json_path: null,
    },
  })
})
