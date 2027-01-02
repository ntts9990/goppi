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
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1))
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
    // The local view digest was computed again on 2026-12-22: the v6 view adds the comparison result
    // and the pair outcomes, and then `cut_answers` with its line in the report. The other four values
    // did not change. The last change is only the name `stopped_before_answer` in `cut_answers`.
    // Then the limitation for a criterion that can pass more often than alpha got easier words. Again,
    // only the local view digest changed.
    // Computed again on 2026-12-24 for `private_data_access` and its line. Without these two, the
    // view has the digest that it had before.
    // Then the first cost line of the report began to repeat the cost line of the accounting. With the
    // old line, the view has the digest that it had before.
    // Then the view began to name the planned arm order: `arm_order` and one section in the report.
    // Without these two, the view has the digest that it had before.
    // Computed once again on 2026-12-29 when removed local_run_result.v1 was dropped and the
    // stored fixture moved to current local_run_result.v4, and then when fixed-order docker v4
    // plans were removed and the fixture moved to scheduled docker v5. `result_digest` and
    // `canonical_report_digest` stayed identical. The unmeasured claims note only changes local_view_sha256.
    // Computed again on 2026-12-31 for `unplanned_image_failures`. Without this field, the view has the
    // digest that it had before.
    expect({
      result_digest: result.cycle.content_digest,
      result_bytes_sha256: sha256(storedBefore),
      result_authentication_tag: result.authentication_tag,
      canonical_report_digest: view.report_digest,
      local_view_sha256: sha256(canonicalJson(view)),
    }).toEqual({
      result_digest: "sha256:a58d7e314e96986b5d9fc72f0bec50f840fec3c3b84e93e3a91e4fe2373bbbfb",
      result_bytes_sha256:
        "sha256:c2636ae36c52a9eb75c414a2addfa903e08ac032fcff2a6491597abfb6eb7f70",
      result_authentication_tag:
        "sha256:2566cce3ee5abc8f732d51b2104f3c786b035c332511b02ed595852a634509c9",
      canonical_report_digest:
        "sha256:89e34d8a80f60ff7438fff0cea7b30df6a1cd9759302e71f08e1ebc7690c4b83",
      local_view_sha256: "sha256:0ef51cad63a32ac369fc5ef2d772fe9b4bea96e911b38c4c54a22340f7b5fcf2",
    })
    expect(await readFile(resultPath, "utf8")).toBe(storedBefore)
  })
})

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}
