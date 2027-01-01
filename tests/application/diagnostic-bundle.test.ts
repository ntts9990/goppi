import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../src/application/live-execution/run-view.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/application/live-execution/run-view.js")>()
  return {
    ...actual,
    localRunView: vi.fn(async () => {
      throw new Error("a diagnostic bundle must not build a run view")
    }),
  }
})

import { initializeProject } from "../../src/application/init.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import {
  DiagnoseRunResultDataSchema,
  GetRunResultDataSchema,
  RunListResultDataSchema,
} from "../../src/application/usability-contracts.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./live-execution/historical-run-artifacts.js"

import { recordFixtureGate } from "./live-execution/plan-version-fixtures.js"
import {
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./live-execution/stored-run-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const HOST = { node_version: "24.20.0", platform: "linux" }
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("diagnostic bundle", () => {
  it("carries the identifiers a support request needs", async () => {
    // Given
    const root = await project()
    const planDigest = `sha256:${"c".repeat(64)}`
    await publishHistoricalLocalRunReservation(root, reservation("interrupted", DIGEST, planDigest))

    // When
    const data = await diagnose(root, "interrupted")

    // Then
    expect(data).toMatchObject({
      schema: "goppi.diagnostic_bundle.v1",
      run_alias: "interrupted",
      storage_state: "reserved",
      assessment_status: "indeterminate",
      activity: "unknown",
      tool: { name: "@ntts9990/goppi", node_version: "24.20.0", platform: "linux" },
      reservation: { plan_digest: planDigest },
    })
    expect(data.project_config_digest).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(data.reason_codes).toContain("inventory_coverage_unavailable")
    expect(data.next_actions).toEqual([])
    expect(data.requires_user_decision).toBe(false)
  })

  it("keeps a native diagnostic resume action composable with the MCP evaluate tool", async () => {
    const root = await project()
    const key = await loadLocalIntegrityKey(root, { create: true })
    await recordFixtureGate(root, "native", DIGEST)
    await reserveLocalRun(root, resumableReservation("native", DIGEST, "native"), key, null)

    const data = await diagnose(root, "native")

    expect(data.next_actions).toEqual([
      {
        action: "evaluate",
        arguments: { plan: DIGEST, run_alias: "native" },
      },
    ])
    expect(data.requires_user_decision).toBe(true)
  })

  it("admits no value that is not an identifier, a state or a version", async () => {
    // A redaction pass can only remove text it is given. This shape is never given any: the
    // assertion is that every string in a finished bundle is a digest, an enumerated state, a
    // version or the alias the caller already knew. A prompt, a model answer, a verifier
    // transcript, an environment value or a credential has no shape here to arrive in.
    const root = await project()
    const cycle = await storeCompletedRun(root, "complete")

    // When
    const data = await diagnose(root, "complete")

    // Then
    expect(data.storage_state).toBe("complete")
    expect(data.outcome).toBeDefined()
    expect(data.evidence_refs).toEqual(
      [
        `.goppi/runs/${cycle.run_id.slice("sha256:".length)}/local-result.json`,
        ".goppi/runs/by-alias/complete.json",
      ].sort(),
    )
    expect(data.next_actions).toEqual([
      { action: "review_result", arguments: { run_alias: "complete" } },
    ])
    for (const [path, value] of strings(data)) {
      expect(
        { path, value, recognised: isIdentifierLike(value) },
        `${path} carries free text`,
      ).toMatchObject({ recognised: true })
    }
  })

  it("refuses a field the shape does not declare rather than passing it through", async () => {
    // Given a bundle that some later change tried to enrich with a free-text field.
    const root = await project()
    await publishHistoricalLocalRunReservation(root, reservation("interrupted"))
    const data = await diagnose(root, "interrupted")

    // When
    const enriched = { ...data, operator_note: "EXAMPLE_PROVIDER_API_KEY=sk-live-0123456789" }

    // Then
    expect(() => DiagnoseRunResultDataSchema.parse(enriched)).toThrowError()
  })

  it("reports an unreadable reservation as invalid rather than as missing", async () => {
    // Given
    const root = await project()
    await publishHistoricalLocalRunReservation(root, reservation("damaged"))
    await writeFile(join(root, ".goppi/runs/by-alias/damaged.json"), "{broken\n")

    // When
    const data = await diagnose(root, "damaged")

    // Then
    expect(data).toMatchObject({
      storage_state: "invalid",
      assessment_status: "indeterminate",
      reason_codes: ["run_reservation_invalid"],
    })
    expect(data.reservation).toBeUndefined()
    expect(data.next_actions).toEqual([])
  })

  it("reports a damaged result without unsupported recovery guidance", async () => {
    const root = await project()
    await loadLocalIntegrityKey(root, { create: true })
    await publishHistoricalLocalRunReservation(root, reservation("damaged-result"))
    const resultDirectory = join(root, ".goppi/runs", DIGEST.slice("sha256:".length))
    await mkdir(resultDirectory, { recursive: true })
    await writeFile(join(resultDirectory, "local-result.json"), "{broken\n")

    const data = await diagnose(root, "damaged-result")

    expect(data).toMatchObject({
      storage_state: "invalid",
      assessment_status: "indeterminate",
      reason_codes: ["run_result_invalid"],
      next_actions: [],
      requires_user_decision: false,
    })
    expect(data.outcome).toBeUndefined()
    const retrieved = GetRunResultDataSchema.parse(
      (await executeReadQuery(root, { action: "get_run", run_alias: "damaged-result" }, HOST)).data,
    )
    expect(data.next_actions).toEqual(retrieved.next_actions)
  })

  it.each(["missing", "altered"] as const)(
    "keeps the %s integrity key failure distinct from a bad result",
    async (change) => {
      const root = await project()
      await storeCompletedRun(root, "key-check")
      const keyPath = join(root, ".goppi/local-integrity/key.json")
      if (change === "missing") await rm(keyPath)
      else
        await writeFile(
          keyPath,
          `${JSON.stringify({ schema: "goppi.local_integrity_key.v1", key_hex: "b".repeat(64) })}\n`,
        )

      const diagnosed = await diagnose(root, "key-check")
      const retrieved = GetRunResultDataSchema.parse(
        (await executeReadQuery(root, { action: "get_run", run_alias: "key-check" }, HOST)).data,
      )
      const listed = RunListResultDataSchema.parse(
        (await executeReadQuery(root, { action: "list_runs" }, HOST)).data,
      )

      expect(diagnosed.reason_codes).toEqual(["integrity_material_unavailable"])
      expect(diagnosed.reason_codes).toEqual(retrieved.reason_codes)
      expect(listed.items.find((item) => item.run_alias === "key-check")?.reason_codes).toEqual(
        diagnosed.reason_codes,
      )
      expect(diagnosed.storage_state).toBe("invalid")
      expect(diagnosed.next_actions).toEqual([])
      expect(diagnosed.next_actions).toEqual(retrieved.next_actions)
      expect(diagnosed.outcome).toBeUndefined()
    },
  )

  it("points a caller with no such alias at the listing", async () => {
    // Given
    const root = await project()

    // When
    const data = await diagnose(root, "absent")

    // Then
    expect(data).toMatchObject({
      storage_state: "missing",
      assessment_status: "unavailable",
      reason_codes: ["run_not_found"],
      next_actions: [{ action: "list_runs", arguments: {} }],
      requires_user_decision: false,
    })
  })

  it("names a project whose configuration cannot be read instead of inventing a digest", async () => {
    // Given
    const root = await project()
    await writeFile(join(root, ".goppi/config.json"), "{broken\n")
    await publishHistoricalLocalRunReservation(root, reservation("interrupted"))

    // When
    const data = await diagnose(root, "interrupted")

    // Then
    expect(data.project_config_digest).toBeUndefined()
    expect(data.run_alias).toBe("interrupted")
  })

  it("states what it does and does not contain, in the bundle itself", async () => {
    // The reader is deciding whether to send this somewhere. That decision needs the statement to
    // travel with the artifact, not to live in documentation they may not have.
    const root = await project()
    await publishHistoricalLocalRunReservation(root, reservation("interrupted"))

    const data = await diagnose(root, "interrupted")

    expect(data.redaction).toContain("no field for prompts")
    expect(data.redaction).toContain("credentials")
  })
})

async function diagnose(root: string, alias: string) {
  const result = await executeReadQuery(root, { action: "diagnose_run", run_alias: alias }, HOST)
  return DiagnoseRunResultDataSchema.parse(result.data)
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-diagnostic-"))
  roots.add(root)
  await initializeProject(root, "./harness")
  return root
}

function reservation(alias: string, runId = DIGEST, planDigest = DIGEST, backend?: "native") {
  return createHistoricalLocalRunReservation({
    schema: "goppi.local_run_reservation.v1",
    ...(backend === undefined ? {} : { backend }),
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
  })
}

function resumableReservation(
  alias: string,
  planDigest = DIGEST,
  backend: "native" | "docker" = "docker",
) {
  return createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    for_self_improvement_gate: true,
    backend,
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: DIGEST,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
}

async function storeCompletedRun(root: string, alias: string) {
  const key = await loadLocalIntegrityKey(root, { create: true })
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1))
  const reserved = await reserveFixtureRun(root, plan, cycle, alias)
  await publishHistoricalLocalRunResult(
    root,
    {
      schema: "goppi.local_run_result.v1",
      reservation: reserved,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    key,
  )
  return cycle
}

/** Every string the bundle carries, with the path that produced it, so a failure names the field. */
function strings(value: unknown, path = "$"): readonly (readonly [string, string])[] {
  if (typeof value === "string") return [[path, value]]
  if (Array.isArray(value))
    return value.flatMap((entry, index) => strings(entry, `${path}[${index}]`))
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, entry]) => strings(entry, `${path}.${key}`))
  return []
}

const IDENTIFIER_SHAPES = [
  /^sha256:[0-9a-f]{64}$/u, // digests
  /^[0-9a-f]{64}$/u, // the workspace namespace
  /^goppi\.[a-z_]+\.v[0-9]+$/u, // schema names
  /^[a-z_]+$/u, // actions, states, reason codes, classifications
  /^@ntts9990\/goppi$/u, // the package name
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u, // versions
  /^[a-z0-9-]+$/u, // the alias the caller passed in
  // Evidence references: a project-relative path under .goppi naming the artifact that was read.
  // The contract already forbids absolute paths and traversal, and the only caller-supplied part
  // is the alias, which is constrained in turn.
  /^\.goppi\/[A-Za-z0-9._/-]+$/u,
]

function isIdentifierLike(value: string): boolean {
  return value === REDACTION || IDENTIFIER_SHAPES.some((shape) => shape.test(value))
}

const REDACTION =
  "Identifiers only. This bundle carries digests, enumerated states and version strings; it has no field for prompts, model answers, verifier text, environment values or credentials."
