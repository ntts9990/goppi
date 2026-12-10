import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  type FixturePlanSchema,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

export const LEGACY_CASES = [
  { plan: "v1", repeats: 1, paused: true },
  { plan: "v1", repeats: 1, paused: false },
  { plan: "v2", repeats: 2, paused: true },
  { plan: "v2", repeats: 2, paused: false },
  { plan: "v3", repeats: 1, paused: true },
  { plan: "v3", repeats: 1, paused: false },
  { plan: "v3", repeats: 2, paused: true },
  { plan: "v3", repeats: 2, paused: false },
] as const satisfies readonly {
  plan: FixturePlanSchema
  repeats: number
  paused: boolean
}[]

export type LegacyVector = Readonly<{
  plan_digest: string
  run_id: string
  result_schema: string
  authentication_tag: string
  result_bytes_digest: string
  view_schema: string
  report_view_digest: string
  gate_view_digest: string
}>

export function legacyCaseName(entry: (typeof LEGACY_CASES)[number]): string {
  return `${entry.plan}-r${entry.repeats}-${entry.paused ? "paused" : "full"}`
}

export function sealedLegacyPlanDigest(plan: FixturePlanSchema, repeats: number): string {
  return createLocalDockerCyclePlan(fixtureAuthoring(plan, repeats), {
    approvedDraftDigest: `sha256:${"a".repeat(64)}`,
    proposalDigest: `sha256:${"b".repeat(64)}`,
  }).content_digest
}

/** Publishes historical fixture bytes, then computes views through the product reader path. */
export async function computeLegacyVector(
  entry: (typeof LEGACY_CASES)[number],
  roots: Set<string>,
): Promise<LegacyVector> {
  const root = await mkdtemp(join(tmpdir(), `goppi-legacy-${legacyCaseName(entry)}-`))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring(entry.plan, entry.repeats), {
    ...(entry.paused ? { pauseAfterStage: "same_batch" as const } : {}),
  })
  const alias = `legacy-${legacyCaseName(entry)}`
  const reservation = await reserveFixtureRun(root, plan, cycle, alias)
  const common = { reservation, profile: "synthetic_conformance" as const, observations: [] }
  await publishHistoricalLocalRunResult(
    root,
    cycle.schema === "goppi.manual_cycle_result.v2"
      ? { schema: "goppi.local_run_result.v2" as const, cycle, ...common }
      : { schema: "goppi.local_run_result.v1" as const, cycle, ...common },
    FIXTURE_KEY,
  )
  const result = await loadLocalRunResult(root, alias, FIXTURE_KEY)
  const stored = await readFile(
    join(root, ".goppi/runs", result.cycle.run_id.slice(7), "local-result.json"),
    "utf8",
  )
  const report = await localRunView(root, result, "report")
  const gate = await localRunView(root, result, "gate")
  return {
    plan_digest: plan.content_digest,
    run_id: result.cycle.run_id,
    result_schema: result.schema,
    authentication_tag: result.authentication_tag,
    result_bytes_digest: digest(stored),
    view_schema: report.schema,
    report_view_digest: digest(canonicalJson(report)),
    gate_view_digest: digest(canonicalJson(gate)),
  }
}

function digest(value: string): string {
  return calculateLengthPrefixedSha256(["goppi:test-legacy-vector:v1", value])
}
