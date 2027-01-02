import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

import { renderApplicationCommand } from "../../src/application/command-presentation.js"

const OUTPUTS = new URL("../rsi-gate/goppi-gate-output/", import.meta.url)

/** The text of a stored `goppi gate --json-envelope` output, with another effect if one is given. */
async function effectLine(
  name: string,
  observedEffect?: unknown,
  view: Readonly<Record<string, unknown>> = {},
): Promise<string | undefined> {
  const output = JSON.parse(await readFile(new URL(`${name}.json`, OUTPUTS), "utf8"))
  if (observedEffect !== undefined) output.data.accounting.observed_effect = observedEffect
  Object.assign(output.data, view)
  return renderApplicationCommand(output)
    .split("\n")
    .find((line) => line.startsWith("Observed effect: "))
}

describe("the line for the observed effect", () => {
  it.each([
    ["worse", "-1", "held_in"],
    ["unchanged", "0", "held_in"],
    ["better", "1", "held_out"],
    ["worse-held-in", "-0.5", "held_out"],
  ])("shows the measured value of a run that is %s", async (name, value, stage) => {
    expect(await effectLine(name)).toBe(
      `Observed effect: ${value} (share of passed pairs, candidate minus baseline, in ${stage})`,
    )
  })

  it("keeps the value of a complete run whose sealed classification applies", async () => {
    const view = {
      classification: "screened",
      quality_exit_code: 0,
      comparison_result: "not_available",
      comparison_result_reason: "sealed_classification_applies",
    }
    expect(await effectLine("better", undefined, view)).toContain("Observed effect: 1 (share of ")
  })

  it("says that nothing was measured only when no stage was measured", async () => {
    expect(await effectLine("worse", { status: "not_measured" })).toBe(
      "Observed effect: not measured",
    )
  })

  /** The one complete pair of five can give the best value there is, which nobody may read as a result. */
  it("gives no number for a comparison with missing pairs", async () => {
    const effect = { status: "observed", stage: "same_batch", complete_pairs: 1, estimate: 1 }
    expect(await effectLine("incomplete", effect)).toBe(
      "Observed effect: not available (the evidence is incomplete)",
    )
  })

  it("refuses a removed local_run_view.v5 with VERSION_NOT_READ guidance", async () => {
    const output = JSON.parse(await readFile(new URL("incomplete.json", OUTPUTS), "utf8"))
    Object.assign(output.data, {
      schema: "goppi.local_run_view.v5",
      comparison_result: undefined,
      comparison_result_reason: undefined,
    })
    const rendered = renderApplicationCommand(output)
    expect(rendered).toContain("VERSION_NOT_READ")
    expect(rendered).toContain("goppi.local_run_view.v5")
    expect(rendered).toContain("Make the view again from the run.")
  })

  it("gives no number when a stage closed before its evaluation", async () => {
    const view = { comparison_result: "not_available", comparison_result_reason: "stage_closed" }
    expect(await effectLine("unchanged", undefined, view)).toBe(
      "Observed effect: not available (a stage closed before its evaluation)",
    )
  })

  it("shows a value with many digits as four digits", async () => {
    const observed = { status: "observed", stage: "held_in", complete_pairs: 3 }
    expect(await effectLine("worse", { ...observed, estimate: 1 / 3 })).toContain(": 0.3333 (")
  })
})
