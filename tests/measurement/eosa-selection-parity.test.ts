import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  AnalysisPlanSchema,
  StatisticsSelectionInputSchema,
} from "../../src/measurement/analysis-plan.js"
import { exampleAnalysisPlan } from "./analysis-plan-fixture.js"

type Json = Record<string, unknown>
type Case = Readonly<{ name: string; changes: Json; eosa_code?: string }>

const fixtures = new URL("../fixtures/eosa-statistics-selection/", import.meta.url)
const cases = JSON.parse(readFileSync(new URL("selection-cases.json", fixtures), "utf8")) as {
  base: Json
  accepted: readonly Case[]
  refused: readonly Case[]
  result_value_keys: readonly string[]
}

/** Sets each dot path of `changes` in a copy of `base`, as the Eosa tests do. */
function declaration(base: Json, changes: Json): Json {
  const document = structuredClone(base)
  for (const [path, value] of Object.entries(changes)) {
    const parts = path.split(".")
    const leaf = parts.pop() as string
    let target = document
    for (const part of parts) target = target[part] as Json
    target[leaf] = value
  }
  return document
}

describe("Eosa statistics_selection_input.v1 parity", () => {
  it("accepts the unmodified Eosa example declaration", () => {
    const bytes = readFileSync(new URL("selection-input.json", fixtures))
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "81f9de643b09608ee36a56972b39fbbed0877c658a3eff2fe4b8f878e56e3c2f",
    )
    expect(StatisticsSelectionInputSchema.safeParse(JSON.parse(bytes.toString())).success).toBe(
      true,
    )
  })

  it.each(cases.accepted.map((item) => [item.name, item] as const))(
    "accepts what Eosa accepts: %s",
    (_name, item) => {
      const result = StatisticsSelectionInputSchema.safeParse(declaration(cases.base, item.changes))
      expect(result.error).toBeUndefined()
    },
  )

  it.each(cases.refused.map((item) => [`${item.name} (${item.eosa_code})`, item] as const))(
    "refuses what Eosa refuses: %s",
    (_name, item) => {
      expect(
        StatisticsSelectionInputSchema.safeParse(declaration(cases.base, item.changes)).success,
      ).toBe(false)
    },
  )

  // Declarations that an earlier Goppi check sealed and Eosa then refused.
  it.each([
    [
      "11 complete cases with no unavailable slot",
      { "counts.complete_cases": 11, "counts.unavailable_slots": 0 },
    ],
    [
      "12 complete cases with 2 unavailable slots",
      { "counts.complete_cases": 12, "counts.unavailable_slots": 2 },
    ],
    [
      "one arm paired by case",
      { "structure.arms": 1, "counts.unavailable_slots": 0, "counts.complete_cases": 12 },
    ],
    ["20000 runs", { "counts.runs": 20_000 }],
    ["10001 judges", { "counts.judges": 10_001 }],
    ["10001 dimensions", { "counts.dimensions": 10_001 }],
    ["10001 agent configurations", { "counts.agent_configs": 10_001 }],
    [
      "640001 unavailable slots",
      { "counts.complete_cases": 0, "counts.unavailable_slots": 640_001 },
    ],
  ])("refuses %s, as Eosa does", (_name, changes) => {
    const base = exampleAnalysisPlan()["selection_input"] as Json
    expect(StatisticsSelectionInputSchema.safeParse(declaration(base, changes)).success).toBe(false)
  })

  it("uses no Eosa result-value key anywhere in the analysis plan", () => {
    const keys = new Set<string>()
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(visit)
      else if (typeof node === "object" && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          if (key === "properties" && typeof value === "object" && value !== null)
            for (const name of Object.keys(value)) keys.add(name)
          visit(value)
        }
      }
    }
    visit(z.toJSONSchema(AnalysisPlanSchema))
    expect(keys.has("choice")).toBe(true)
    expect([...keys].filter((key) => cases.result_value_keys.includes(key))).toEqual([])
  })
})
