import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import {
  commandOutput,
  filesWithProviderText,
  providerTextIn,
} from "../../support/provider-text-scan.js"

const RUN = ["--run", "stored-paired"]
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Writes a project as the published version left it. `capture.ts` beside the file made it. */
async function publishedProject(version: string) {
  const fixture = JSON.parse(
    await readFile(
      new URL(`../../fixtures/provider-error-records/goppi-${version}.json`, import.meta.url),
      "utf8",
    ),
  ) as { producer: unknown; files: Record<string, string> }
  expect(fixture.producer).toEqual({ package: "@ntts9990/goppi", version })
  const work = await mkdtemp(join(tmpdir(), "goppi-published-provider-errors-"))
  roots.push(work)
  const root = join(work, "project")
  for (const [path, text] of Object.entries(fixture.files)) {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, path), text, { mode: 0o600 })
  }
  return { work, root, files: Object.entries(fixture.files) }
}

describe.each(["0.0.3", "0.0.5"])("a run that the published Goppi %s stored", (version) => {
  it("shows the kind and the status code of its provider errors, and never their text", async () => {
    const { work, root, files } = await publishedProject(version)
    // The old records do hold the text, in the result and in each of the two runner observations.
    expect((await filesWithProviderText(root)).found).toHaveLength(3)

    const show = await commandOutput(root, "run", ["show", ...RUN, "--include-attempts"])
    expect(show.data).toMatchObject({
      attempt_diagnostics: {
        provider_errors: [
          { kind: "authentication", status_code: 401, attempts: 1 },
          { kind: "request_rejected", status_code: 400, attempts: 1 },
        ],
      },
    })
    expect(show.text).toContain("(authentication, status code 401)")
    expect(show.text).toContain("(request_rejected, status code 400)")

    const exported = join(work, "exported")
    const outputs = [
      show,
      await commandOutput(root, "run", ["show", ...RUN]),
      await commandOutput(root, "run", ["state", ...RUN]),
      await commandOutput(root, "run", ["diagnose", ...RUN]),
      await commandOutput(root, "report", RUN),
      await commandOutput(root, "run", ["export-paired", ...RUN, "--output", exported]),
    ]
    const table = renderMarkdown(
      buildRunSummaryTable(
        await loadRunSummarySource({
          projectRoot: root,
          alias: "stored-paired",
          generatedAt: "2026-12-22T00:00:00.000Z",
        }),
      ),
    )
    expect([table, ...outputs.map((output) => output.text)].flatMap(providerTextIn)).toEqual([])
    const written = await filesWithProviderText(exported)
    expect(written.scanned).toBeGreaterThan(0)
    expect(written.found).toEqual([])

    // Reading an authenticated record does not rewrite it.
    for (const [path, text] of files) expect(await readFile(join(root, path), "utf8")).toBe(text)
  })
})
