import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("stored local projection identity", () => {
  it("keeps one stored result and canonical report stable while projecting the local report view", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-scope-characterization-"))
    roots.add(root)
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v3", 1))
    const reservation = await reserveFixtureRun(root, plan, cycle, "local-scope-characterization")
    await publishHistoricalLocalRunResult(
      root,
      {
        schema: "goppi.local_run_result.v1",
        reservation,
        cycle,
        profile: "synthetic_conformance",
        observations: [],
      },
      FIXTURE_KEY,
    )

    const resultPath = join(root, ".goppi/runs", cycle.run_id.slice(7), "local-result.json")
    const storedBefore = await readFile(resultPath, "utf8")
    const result = await loadLocalRunResult(root, reservation.alias, FIXTURE_KEY)
    const view = await localRunView(root, result, "report")

    // Computed once again on 2026-12-08, when the fixture began binding a sealed project config
    // and a stored proposal and leaving the evidence the historical reader reopens.
    expect({
      result_digest: result.cycle.content_digest,
      result_bytes_sha256: sha256(storedBefore),
      result_authentication_tag: result.authentication_tag,
      canonical_report_digest: view.report_digest,
      local_view_sha256: sha256(canonicalJson(view)),
    }).toEqual({
      result_digest: "sha256:a58d7e314e96986b5d9fc72f0bec50f840fec3c3b84e93e3a91e4fe2373bbbfb",
      result_bytes_sha256:
        "sha256:9835886a04fac800cce2cd4f7908e0986d0033dbc7028ab382e5a148b3be9f2e",
      result_authentication_tag:
        "sha256:36ee85e42e390e849950c2c18646670f38bbb2df43e1635691e05aeeed934017",
      canonical_report_digest:
        "sha256:89e34d8a80f60ff7438fff0cea7b30df6a1cd9759302e71f08e1ebc7690c4b83",
      local_view_sha256: "sha256:d92c9157541c1b189199abd366bf4327bfc396482e4506e6d3687a30dbc439a6",
    })
    expect(await readFile(resultPath, "utf8")).toBe(storedBefore)
  })
})

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}
