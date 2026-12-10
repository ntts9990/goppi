/**
 * The D4 loader's drift guard: it renders the review report itself and refuses when that
 * rendering's digest disagrees with the one the run's own view reports.
 *
 * This lives in its own file because the disagreement cannot be produced from stored data.
 * Both renderings call one pure function with identical arguments — the same schema choice,
 * the same `cycle`, the same empty `condition_audits`, the same proposal, and a plan both
 * sides resolve from `result.reservation.plan_digest` — so on any real run they agree, which
 * is exactly why the guard exists: it fires the day someone changes one of the two call sites
 * and not the other. Reaching it therefore needs the view to be replaced, and replacing it
 * through `vi.mock` keeps that out of the product: no injection point, no test-only option,
 * nothing a caller could pass. The mock wraps the real authenticated view loader and alters one field of
 * its result, so everything else the loader checks still runs against a real project.
 *
 * No Docker.
 */

import { rm } from "node:fs/promises"

import { afterEach, describe, expect, it, vi } from "vitest"

const FORGED_DIGEST = `sha256:${"f".repeat(64)}`

vi.mock("../../src/application/live-execution/run-view.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/application/live-execution/run-view.js")>()
  return {
    ...actual,
    loadAuthenticatedLocalRunView: async (
      ...args: Parameters<typeof actual.loadAuthenticatedLocalRunView>
    ) => {
      const loaded = await actual.loadAuthenticatedLocalRunView(...args)
      return {
        ...loaded,
        view: { ...(loaded.view as Record<string, unknown>), report_digest: FORGED_DIGEST },
      }
    },
  }
})

const { RunSummaryError } = await import("../../scripts/run-summary-table/errors.js")
const { loadRunSummarySource } = await import("../../scripts/run-summary-table/load.js")
const { createRunProject } = await import("./run-summary-fixtures.js")

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("run summary table: the two report renderings must agree", () => {
  it("refuses, naming both digests, when the view reports a different report digest", async () => {
    const created = await createRunProject()
    roots.push(created.root)

    const failure = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: "2026-09-18T00:00:00.000Z",
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(RunSummaryError)
    const message = String(failure)
    expect(message).toContain(FORGED_DIGEST)
    expect(message).toContain(`run "${created.alias}" reports report digest`)
    expect(message).toContain("Two renderings of one run disagree")
    expect(message).toContain("no table is written")
    // The refusal claims no more than it can: the values are a rendering either way, so the
    // message must not promise that anything was read back from a sealed artifact.
    expect(message).not.toContain("did not seal")
  })
})
