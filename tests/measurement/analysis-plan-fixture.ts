import { readFileSync } from "node:fs"

/** The synthetic compare-versions analysis plan; a fresh copy on every call. */
export function exampleAnalysisPlan(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      new URL("../fixtures/analysis-plan/compare-versions.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>
}
