import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../src/application/live-execution/repeat-replay.js", () => ({
  findCandidateCodeFailureClaimInLocalRunEvidence: vi.fn(async () => false),
  verifyLocalRepeatedEvidence: vi.fn(async () => undefined),
  verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim: vi.fn(async () => false),
}))

import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import type { LocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import { fixtureAuthoring, reserveFixtureRun, runFixtureCycle } from "./stored-run-fixtures.js"

type EvidenceScope = Readonly<{
  result_authentication: "checked" | "not_checked"
  stages: readonly Readonly<{
    source_binding: "checked" | "not_captured" | "unavailable"
    evidence_kind?: "isolated_json_comparison"
  }>[]
}>

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local evidence view authentication boundary", () => {
  it("does not treat a caller-held result as authenticated or claim checked sources", async () => {
    const fixture = await storedHistoricalRun()
    const before = await storageSnapshot(fixture.root)

    const view = await localRunView(fixture.root, fixture.result, "report")

    expect(view).toMatchObject({
      schema: "goppi.local_run_view.v5",
      evidence_scope: { result_authentication: "not_checked" },
    })
    const scope = evidenceScope(view)
    expect(scope.stages.every((stage) => stage.source_binding !== "checked")).toBe(true)
    expect(scope.stages.every((stage) => stage.evidence_kind === undefined)).toBe(true)
    expect(await storageSnapshot(fixture.root)).toEqual(before)
  })

  it.each(["report", "gate"] as const)(
    "marks the stored CLI %s view authenticated only after loading it",
    async (command) => {
      const fixture = await storedHistoricalRun()
      const resolveCredential = vi.fn(async () => {
        throw new Error("stored views must not resolve credentials")
      })
      const execute = createLocalDockerCommandPort({ resolveCredential })
      const before = await storageSnapshot(fixture.root)

      const outcome = await execute(request(fixture.root, command, fixture.alias))

      expect(outcome).toMatchObject({
        status: "success",
        data: {
          schema: "goppi.local_run_view.v5",
          action: command,
          evidence_scope: { result_authentication: "checked" },
        },
      })
      expect(resolveCredential).not.toHaveBeenCalled()
      expect(await storageSnapshot(fixture.root)).toEqual(before)
    },
  )

  it("marks the get_run gate view authenticated after its stored-result load", async () => {
    const fixture = await storedHistoricalRun()
    const before = await storageSnapshot(fixture.root)

    const shown = await executeReadQuery(fixture.root, {
      action: "get_run",
      run_alias: fixture.alias,
    })

    expect(shown.data).toMatchObject({
      storage_state: "complete",
      view: {
        schema: "goppi.local_run_view.v5",
        action: "gate",
        evidence_scope: { result_authentication: "checked" },
      },
    })
    expect(await storageSnapshot(fixture.root)).toEqual(before)
  })

  it("shows the same bounded trust meaning in human gate and report text", async () => {
    const fixture = await storedHistoricalRun()
    const execute = createLocalDockerCommandPort({
      resolveCredential: () => {
        throw new Error("read-only views must not resolve credentials")
      },
    })
    for (const action of ["gate", "report"] as const) {
      const outcome = await execute(request(fixture.root, action, fixture.alias))
      expect(outcome.status).toBe("success")
      const text = renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: action,
          ...outcome,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(text).toContain("Local result authentication: checked (local integrity check only).")
      expect(text).toContain("source binding not_captured")
      expect(text).toContain("Producer origin, verifier correctness")
    }
  })
})

async function storedHistoricalRun(): Promise<
  Readonly<{
    root: string
    alias: string
    result: LocalRunResult
  }>
> {
  const root = await mkdtemp(join(tmpdir(), "goppi-local-evidence-view-"))
  roots.add(root)
  const key = await loadLocalIntegrityKey(root, { create: true })
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v3", 1))
  const alias = "local-evidence-view"
  const reservation = await reserveFixtureRun(root, plan, cycle, alias)
  const result = await publishHistoricalLocalRunResult(
    root,
    {
      schema: "goppi.local_run_result.v1",
      reservation,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    key,
  )
  return { root, alias, result }
}

function request(
  root: string,
  command: "report" | "gate",
  alias: string,
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args: ["--run", alias],
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
  }
}

function evidenceScope(view: unknown): EvidenceScope {
  const scope = (view as { readonly evidence_scope?: EvidenceScope }).evidence_scope
  expect(scope).toBeDefined()
  if (scope === undefined) throw new Error("expected local evidence scope")
  return scope
}

async function storageSnapshot(root: string): Promise<readonly string[]> {
  const entries: string[] = []
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const path = join(root, entry.name)
    entries.push(`${entry.isDirectory() ? "directory" : "file"}:${entry.name}`)
    if (entry.isDirectory()) entries.push(...(await storageSnapshot(path)))
    else entries.push((await readFile(path)).toString("base64"))
  }
  return entries
}
